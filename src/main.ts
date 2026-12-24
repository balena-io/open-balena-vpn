/*
	Copyright (C) 2018 Balena Ltd.

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU Affero General Public License as published
	by the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.

	This program is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY; without even the implied warranty of
	MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
	GNU Affero General Public License for more details.

	You should have received a copy of the GNU Affero General Public License
	along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { metrics } from '@balena/node-metrics-gatherer';
import express from 'express';

import { sdk } from './init-instrumentation.ts';
import { apiServer } from './api.ts';
import proxyWorker from './proxy-worker.ts';
import { VpnWorker } from './vpn-worker.ts';
import { getLogger, toggleVerbose, VERSION } from './utils/index.ts';
import {
	SIGTERM_DRAIN_TIMEOUT_MS,
	TRUST_PROXY,
	VPN_API_PORT,
	VPN_HAPROXY_SOCKET,
	VPN_INSTANCE_COUNT,
	VPN_SERVICE_ADDRESS,
} from './utils/config.ts';
import { HAProxy } from './utils/haproxy.ts';
import {
	pingHandler,
	readyHandler,
	shareServerStates,
} from './utils/health.ts';

import {
	describeMetrics,
	Metrics,
	observeSessionBitrates,
} from './utils/metrics.ts';
import { Sentry } from './utils/errors.ts';
import { service } from './utils/service.ts';
import { drainAll, flushAll } from './utils/shutdown.ts';

const masterLogger = getLogger('master');

// Below the liveness probe's 3s curl timeout, so that it gets the reason
const HEALTH_CHECK_TIMEOUT = 2000;
// How long health checks reuse haproxy's answer, so that their request rate doesn't set its query rate
const HEALTH_CHECK_MAX_AGE = 1000;

describeMetrics();

const vpnWorkers: VpnWorker[] = [];

process.on('SIGUSR2', () => {
	masterLogger.notice('caught SIGUSR2, toggling log verbosity');
	const verbose = toggleVerbose();
	masterLogger.notice(`verbose logging ${verbose ? 'enabled' : 'disabled'}`);
});

// process.exit() skips the exporters' own shutdown, which would lose what they have batched
const flushAndExit = async (code: number) => {
	await flushAll([() => Sentry.flush(2000), () => sdk.shutdown()], 2000);
	process.exit(code);
};

let shuttingDown = false;
const shutdown = async () => {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	masterLogger.notice(
		`draining ${vpnWorkers.length} openvpn instance(s) for up to ${SIGTERM_DRAIN_TIMEOUT_MS}ms`,
	);
	// Exit as soon as every instance has drained, which is straight away when it has no clients,
	// but not later than the drain budget, as the kubelet and s6 would otherwise kill us with SIGKILL
	const drained = await drainAll(vpnWorkers, SIGTERM_DRAIN_TIMEOUT_MS);
	if (drained) {
		masterLogger.notice(`all ${vpnWorkers.length} openvpn instance(s) drained`);
	} else {
		masterLogger.warning(
			`openvpn instance(s) still draining after ${SIGTERM_DRAIN_TIMEOUT_MS}ms, exiting`,
		);
	}
	await flushAndExit(0);
};

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => {
		masterLogger.notice(`received ${signal}`);
		void shutdown();
	});
}
// Log and carry on, as the cluster primary did, since exiting would disconnect every device
process.on('uncaughtException', (err) => {
	masterLogger.crit(`uncaught exception: ${err.stack ?? err}`);
});

masterLogger.notice(
	`open-balena-vpn@${VERSION} process started with pid=${process.pid}`,
);
masterLogger.debug('registering as service instance...');
try {
	const serviceId = (await service.register(VPN_SERVICE_ADDRESS)).getId();
	const serviceLogger = getLogger('master', serviceId);
	serviceLogger.info(
		`registered as service instance with id=${serviceId} ipAddress=${VPN_SERVICE_ADDRESS}`,
	);

	serviceLogger.info('spawning vpn authentication api server...');
	const api = apiServer(serviceId);
	await new Promise<void>((resolve) => api.listen(VPN_API_PORT, resolve));
	serviceLogger.info(
		`starting ${VPN_INSTANCE_COUNT} openvpn instance${
			VPN_INSTANCE_COUNT > 1 ? 's' : ''
		}`,
	);
	for (let instanceId = 1; instanceId <= VPN_INSTANCE_COUNT; instanceId++) {
		const vpnWorker = new VpnWorker(instanceId, serviceId);
		vpnWorkers.push(vpnWorker);
		void vpnWorker.start();
	}

	proxyWorker(serviceId);

	const app = express();
	app.set('trust proxy', TRUST_PROXY);
	app.disable('x-powered-by');
	// haproxy forwards `/ping` and `/ready` here, for the liveness probe (and docker-hc) and the
	// readiness probe respectively
	const healthHandlerOptions = {
		isDraining: () => shuttingDown,
		workers: vpnWorkers,
		haproxy: shareServerStates(new HAProxy(VPN_HAPROXY_SOCKET), {
			maxAge: HEALTH_CHECK_MAX_AGE,
			timeout: HEALTH_CHECK_TIMEOUT,
		}),
		logger: serviceLogger,
		timeout: HEALTH_CHECK_TIMEOUT,
	};
	app.get('/ping', pingHandler(healthHandlerOptions));
	app.get('/ready', readyHandler(healthHandlerOptions));

	// Still named for the cluster it used to aggregate, as haproxy and the scrapers use this path
	app
		.get('/cluster_metrics', async (_req, res) => {
			observeSessionBitrates();
			try {
				const promMetrics = await metrics.client.register.metrics();
				res.set('Content-Type', metrics.client.register.contentType);
				res.send(promMetrics);
				metrics.reset(Metrics.SessionRxBitrate);
				metrics.reset(Metrics.SessionTxBitrate);
			} catch (err) {
				serviceLogger.warning(`error in /cluster_metrics: ${err}`);
				res.status(500).send();
			}
		})
		.listen(8080);

	void service.scheduleHeartbeat();
} catch (err) {
	console.error('Error starting:', err);
	await flushAndExit(1);
}
