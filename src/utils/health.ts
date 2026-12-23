/*
	Copyright (C) 2026 Balena Ltd.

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

import type { RequestHandler } from 'express';

import { type HAProxy, isServerReady } from './haproxy.ts';

export interface HealthCheckedWorker {
	/** Whether its openvpn has started and been registered with haproxy, and hasn't exited since */
	isReady(): boolean;
	/** Its haproxy server, as `<backend>/<server>` */
	readonly haproxyServer: string;
}

/**
 * Resolves with the reason the service is unhealthy, or undefined if it's healthy, for `/ping`.
 *
 * It's healthy while draining, as draining puts every haproxy server into drain mode on purpose and
 * failing then would get the container restarted, disconnecting all the clients still waiting to be
 * drained at once. Otherwise it's healthy if at least one openvpn is running and haproxy reports its
 * server as ready, so that it can get new clients.
 */
export const checkHealth = async ({
	draining,
	workers,
	haproxy,
	signal,
}: {
	draining: boolean;
	workers: Iterable<HealthCheckedWorker>;
	haproxy: Pick<HAProxy, 'getServerStates'>;
	signal?: AbortSignal;
}): Promise<string | undefined> => {
	if (draining) {
		return;
	}
	const serversByBackend = new Map<string, string[]>();
	for (const worker of workers) {
		if (!worker.isReady()) {
			continue;
		}
		const [backend, server] = worker.haproxyServer.split('/');
		const servers = serversByBackend.get(backend) ?? [];
		servers.push(server);
		serversByBackend.set(backend, servers);
	}
	if (serversByBackend.size === 0) {
		return 'no openvpn instance is running';
	}
	for (const [backend, servers] of serversByBackend) {
		const states = await haproxy.getServerStates(backend, signal);
		if (
			servers.some((server) => {
				const state = states.get(server);
				return state != null && isServerReady(state);
			})
		) {
			return;
		}
	}
	return 'no running openvpn instance has a ready haproxy server';
};

/**
 * Handles `/ping`, which haproxy forwards here for the liveness probe and docker-hc: 200 `OK` if
 * healthy (see checkHealth), otherwise 503 with the reason. Logs when the health changes rather than
 * on every request, and keeps error details out of the response, as `/ping` needs no auth.
 */
export const pingHandler = ({
	isDraining,
	workers,
	haproxy,
	logger,
	timeout,
}: {
	isDraining: () => boolean;
	workers: Iterable<HealthCheckedWorker>;
	haproxy: Pick<HAProxy, 'getServerStates'>;
	logger: {
		warning(message: string): unknown;
		notice(message: string): unknown;
	};
	/** How long to wait for haproxy, in ms: keep it below the liveness probe's timeout */
	timeout: number;
}): RequestHandler => {
	let lastProblem: string | undefined;
	return async (_req, res) => {
		let problem;
		let detail = '';
		try {
			problem = await checkHealth({
				draining: isDraining(),
				workers,
				haproxy,
				signal: AbortSignal.timeout(timeout),
			});
		} catch (err) {
			problem = 'failed to check haproxy';
			detail = `: ${err.message}`;
		}
		if (problem !== lastProblem) {
			lastProblem = problem;
			if (problem == null) {
				logger.notice('healthy');
			} else {
				logger.warning(`unhealthy: ${problem}${detail}`);
			}
		}
		if (problem == null) {
			res.send('OK');
		} else {
			res.status(503).send(problem);
		}
	};
};
