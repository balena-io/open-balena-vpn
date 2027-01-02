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

import { EventEmitter } from 'node:events';
import { setTimeout } from 'timers/promises';
import type winston from 'winston';
import {
	SIGTERM_DRAIN_TIMEOUT_MS,
	MAXIMUM_DRAIN_DELAY,
	VPN_BASE_IP,
	VPN_BASE_MASK,
	VPN_BASE_PORT,
	VPN_BYTECOUNT_INTERVAL,
	VPN_GATEWAY,
	VPN_HAPROXY_SOCKET,
	VPN_INSTANCE_SUBNET_BITMASK,
} from './utils/config.ts';

import { getLogger, isVerbose } from './utils/index.ts';
import { VpnManager, type ManagementAddress } from './utils/openvpn.ts';
import { Netmask } from './utils/netmask.ts';
import { HAProxy } from './utils/haproxy.ts';
import type { DeviceSessions } from './utils/device-sessions.ts';
import { VpnClients } from './vpn-clients.ts';

const getInstanceSubnet = (instanceId: number) => {
	const network = new Netmask(VPN_BASE_IP, VPN_BASE_MASK);
	return network.split(VPN_INSTANCE_SUBNET_BITMASK)[instanceId - 1];
};

// Only root can use this directory, as the management interface carries every device's credentials
const MANAGEMENT_SOCKET_DIR = '/run/openvpn-management';

// How long to wait before starting openvpn again after it exited or failed to start
const RESTART_DELAY = 1000;
// How many times to try registering with haproxy, RESTART_DELAY apart, before restarting openvpn
const HAPROXY_REGISTER_ATTEMPTS = 5;

/**
 * Runs one openvpn instance and restarts it whenever it exits, until the worker is drained or
 * stopped. Emits 'started' each time openvpn has started and been registered with haproxy.
 */
export class VpnWorker extends EventEmitter<{ started: [] }> {
	private readonly instanceId: number;
	private readonly serviceId: number;
	private readonly logger: winston.Logger;
	private readonly vpnPort: number;
	private readonly management: ManagementAddress;
	/** This instance's haproxy server, as `<backend>/<server>` */
	public readonly haproxyServer: string;
	private readonly devices: DeviceSessions;
	private vpn: VpnManager | undefined;
	private clients: VpnClients | undefined;
	private running = false;
	private stopping = false;
	private draining: Promise<void> | undefined;
	private registering: Promise<boolean> | undefined;
	// Aborted when draining starts, to stop an in-progress registration from delaying the drain
	private readonly drainController = new AbortController();

	constructor(instanceId: number, serviceId: number, devices: DeviceSessions) {
		super();
		this.devices = devices;
		this.instanceId = instanceId;
		this.serviceId = serviceId;
		this.logger = getLogger('vpn', serviceId, instanceId);
		this.vpnPort = VPN_BASE_PORT + instanceId;
		this.management = {
			path: `${MANAGEMENT_SOCKET_DIR}/server-${instanceId}.sock`,
		};
		this.haproxyServer = `vpn-workers/vpn${instanceId}`;
	}

	/**
	 * Starts openvpn, resolving once it has started for the first time. Failures to start are
	 * logged and retried rather than thrown.
	 */
	public async start() {
		const started = new Promise<void>((resolve) => {
			this.once('started', resolve);
		});
		void this.run();
		await started;
	}

	/** Whether openvpn has started and been registered with haproxy, and hasn't exited since */
	public isReady() {
		return this.running;
	}

	public pid() {
		return this.vpn?.pid();
	}

	/**
	 * Puts this instance's haproxy server into drain mode and disconnects its clients, spaced out
	 * over SIGTERM_DRAIN_TIMEOUT_MS. openvpn isn't restarted after this.
	 */
	public drain() {
		this.draining ??= this.drainConnections();
		return this.draining;
	}

	/** Stops openvpn without draining it. openvpn isn't restarted after this. */
	public stop() {
		this.stopping = true;
		this.vpn?.stop();
	}

	private async run() {
		while (!this.stopping) {
			const vpn = new VpnManager(
				this.instanceId,
				this.vpnPort,
				this.management,
				getInstanceSubnet(this.instanceId),
				VPN_GATEWAY,
			);
			this.vpn = vpn;
			const clients = new VpnClients(
				vpn,
				this.instanceId,
				this.devices,
				this.logger,
			);
			this.clients = clients;
			// Aborted once openvpn has exited, to stop registering a dead openvpn with haproxy
			const exitController = new AbortController();
			const exited = new Promise<string>((resolve) => {
				vpn.on('process:exit', (code, signal) => {
					let msg = `openvpn process (pid=${vpn.pid()})`;
					if (code != null) {
						msg = `${msg} exited (code=${code})`;
					} else if (signal != null) {
						msg = `${msg} terminated (signal=${signal})`;
					} else {
						msg = `${msg} exited`;
					}
					exitController.abort();
					resolve(msg);
				});
				vpn.on('process:error', (err) => {
					exitController.abort();
					resolve(`openvpn process error: ${err.message}`);
				});
			});
			this.addClientListeners(vpn);
			const logExit = (msg: string) => {
				if (this.stopping) {
					this.logger.notice(msg);
				} else {
					this.logger.crit(msg);
				}
			};
			const starting = this.startVpn(vpn, clients, exitController.signal);
			try {
				const exitedWhileStarting = await Promise.race([
					starting.then(() => undefined),
					exited,
				]);
				if (exitedWhileStarting != null) {
					logExit(`${exitedWhileStarting} while starting`);
					// Let the attempt give up before the next one, so that they don't overlap
					await Promise.allSettled([starting]);
				} else {
					if (await starting) {
						this.running = true;
						this.emit('started');
					}
					logExit(await exited);
				}
			} catch (err) {
				this.logger.crit(`failed to start openvpn: ${err.message}`);
			}
			// Ignore anything more from this openvpn, and make sure it's gone in case it failed to start
			// but is still running
			this.running = false;
			vpn.removeAllListeners();
			void vpn.disconnect();
			vpn.stop();
			this.vpn = undefined;
			// Its clients have gone with it
			clients.close();
			this.clients = undefined;
			if (!this.stopping) {
				this.logger.notice(`restarting openvpn in ${RESTART_DELAY}ms`);
				await setTimeout(RESTART_DELAY);
			}
		}
	}

	/**
	 * Resolves with whether openvpn was started and registered with haproxy, which it isn't if the
	 * worker was drained or stopped meanwhile, or openvpn exited (`exitSignal`) while registering
	 */
	private async startVpn(
		vpn: VpnManager,
		clients: VpnClients,
		exitSignal: AbortSignal,
	) {
		this.logger.notice('starting...');
		await vpn.start();
		this.logger.info(`openvpn process (pid=${vpn.pid()}) started`);
		if (this.stopping) {
			// Drained or stopped before there was a process to stop
			vpn.stop();
			return false;
		}
		// connect to vpn management console, setup client notifications and bytecount reporting, then
		// release management hold
		await vpn.connect();
		await vpn.enableClientEnvFilter();
		await vpn.enableBytecountReporting(VPN_BYTECOUNT_INTERVAL);
		await vpn.releaseHold();
		this.logger.info(`management hold released, openvpn initialised`);
		clients.watchConnection(() => {
			if (this.stopping) {
				// Restarting would disconnect every client at once, rather than drain them, so keep
				// trying until the drain ends, as disconnects aren't reported until it has reconnected
				this.logger.crit(
					'could not reconnect to the management interface while draining, still trying',
				);
				return true;
			}
			this.logger.crit(
				'could not reconnect to the management interface, stopping openvpn to restart it',
			);
			vpn.stop();
			return false;
		});
		if (this.stopping) {
			// Draining started meanwhile, so the haproxy server must stay in drain mode
			return false;
		}
		// register as haproxy backend
		this.registering = this.registerWithHAProxy(exitSignal);
		if (!(await this.registering)) {
			return false;
		}
		this.logger.info(
			`registered as haproxy backend server ${this.haproxyServer}`,
		);
		this.logger.notice(`waiting for clients...`);
		return true;
	}

	/**
	 * Registers openvpn as this instance's haproxy server, retrying a few times before rejecting, which
	 * restarts openvpn. Resolves with false if the worker was drained or stopped meanwhile, or openvpn
	 * exited (`exitSignal`), which stops the checks and retries but not the commands sent to haproxy.
	 */
	private async registerWithHAProxy(exitSignal: AbortSignal) {
		const haproxy = new HAProxy(VPN_HAPROXY_SOCKET);
		const stopSignal = AbortSignal.any([
			exitSignal,
			this.drainController.signal,
		]);
		for (let attempt = 1; ; attempt++) {
			try {
				// Not passing a `signal`, so that the commands are never abandoned in flight, which could let
				// haproxy apply them after a drain's command
				await haproxy.register(this.haproxyServer, this.vpnPort, {
					checkSignal: stopSignal,
				});
				return true;
			} catch (err) {
				if (this.stopping || exitSignal.aborted) {
					// Rejecting would make run() stop openvpn, which a drain still needs to disconnect its
					// clients, and run() already handles openvpn having exited
					return false;
				}
				if (attempt >= HAPROXY_REGISTER_ATTEMPTS) {
					throw err;
				}
				this.logger.warning(
					`failed to register as haproxy backend server ${this.haproxyServer} (attempt ${attempt} of ${HAPROXY_REGISTER_ATTEMPTS}), retrying in ${RESTART_DELAY}ms: ${err.message}`,
				);
			}
			try {
				await setTimeout(RESTART_DELAY, undefined, { signal: stopSignal });
			} catch {
				// openvpn exited or draining started
				return false;
			}
			if (this.stopping) {
				return false;
			}
		}
	}

	private addClientListeners(vpn: VpnManager) {
		vpn.on('manager:data', (data) => {
			if (isVerbose()) {
				console.debug(data);
			}
		});

		vpn.on('manager:close', (err) => {
			this.logger.warning(
				`management connection closed${err != null ? ` (${err.message})` : ''}`,
			);
		});

		vpn.on('log', (level, message) => {
			if (
				isVerbose() ||
				this.logger.levels[level] <= this.logger.levels.warning
			) {
				this.logger.log(level, message);
			}
		});
	}

	private async drainConnections() {
		this.stopping = true;

		this.logger.info(
			`setting haproxy for '${this.instanceId}' into drain mode`,
		);
		// Otherwise a registration still in flight could make the server ready again after this. Only
		// its checks and retries are stopped: its commands still run to completion first, so that haproxy
		// can't apply them after the drain.
		this.drainController.abort();
		await Promise.allSettled([this.registering]);
		try {
			await new HAProxy(VPN_HAPROXY_SOCKET).drain(this.haproxyServer);
		} catch (err) {
			// Disconnect the clients anyway, as the process is about to exit
			this.logger.warning(
				`failed to set haproxy server ${this.haproxyServer} into drain mode: ${err.message}`,
			);
		}

		const { vpn } = this;
		const clientIds = this.clients?.clientIds() ?? [];
		const clientCount = clientIds.length;

		if (vpn != null && clientCount > 0) {
			this.logger.info(
				`attempt to drain ${clientCount} connected clients in ${SIGTERM_DRAIN_TIMEOUT_MS}ms`,
			);
			const delayMs = Math.min(
				MAXIMUM_DRAIN_DELAY,
				SIGTERM_DRAIN_TIMEOUT_MS / clientCount,
			);
			this.logger.info(
				`connection draining ${clientCount} clients, spaced by ${delayMs}ms`,
			);
			for (const clientId of clientIds) {
				if (this.vpn !== vpn) {
					this.logger.warning('openvpn exited while draining its clients');
					break;
				}
				// Trigger the disconnecting the client in the background so as to avoid it delaying
				// the overall cadence of disconnections but whilst still having error handling for it
				void (async () => {
					try {
						this.logger.info(`connection draining client_id=${clientId}`);
						await vpn.killClientId(clientId);
					} catch (err) {
						this.logger.warning(
							`${err} while killing client_id=${clientId} on worker ${this.serviceId}`,
						);
					}
				})();

				// Wait for the delay before moving on to the next client
				await setTimeout(delayMs);
			}
		}

		this.logger.info(`${clientCount} client(s) disconnected`);
	}
}
