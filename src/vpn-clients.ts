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

import { metrics } from '@balena/node-metrics-gatherer';
import { setTimeout } from 'node:timers/promises';
import type winston from 'winston';

import {
	authFailureMessage,
	checkDeviceAuth,
	type DeviceAuthResult,
	INVALID_USERNAME,
} from './utils/auth.ts';
import { DELAY_ON_AUTH_FAIL, VPN_BYTECOUNT_INTERVAL } from './utils/config.ts';
import type { DeviceSessions } from './utils/device-sessions.ts';
import { captureException } from './utils/errors.ts';
import { withSpan } from './utils/index.ts';
import { Metrics, recordSessionBitrate } from './utils/metrics.ts';
import type {
	ClientEnv,
	VpnClientBytecountData,
	VpnManager,
	VpnStatusClient,
} from './utils/openvpn.ts';

// How many times to try reconnecting to the management interface, and how long to wait before each
// attempt, before giving up
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY = 1000;

/**
 * This "flattens" a string. It instantiates it in its own memory and removes references
 * to other strings, eg in the case of a substring it is stored as a reference into that
 * larger string and will block garbage collection of that larger string by default.
 * Usually that is more performant as substrings will usually be short lived but in the
 * case of a long lived substring it can result in unnecessary memory usage.
 */
const flatstr = (s: string): string => Buffer.from(s).toString();

/** A client that has been authorised and connected */
interface Session {
	uuid: string;
	bytesReceived: number;
	bytesSent: number;
	/** When the byte counts were last updated, in seconds */
	ts: number;
}

/**
 * The latest CONNECT or REAUTH of a client that hasn't been answered, or has been authorised but
 * hasn't connected yet (for CONNECT), or has been denied but hasn't disconnected yet
 */
interface PendingAuth {
	keyId: number;
	/**
	 * Aborted when the client disconnects, or openvpn has gone. Shared by all of a client's keys,
	 * as each of them still waits for its own decision
	 */
	controller: AbortController;
	/** Set once any of the client's keys has been authorised as this device */
	uuid?: string;
	/** The command that answers it, once decided */
	decision?: string;
	/**
	 * Whether the decision has been sent. One that couldn't be (eg while the management connection
	 * was lost) is sent again once reconnected, if the client is still there
	 */
	sent?: boolean;
	/**
	 * Whether to forget it once the decision has been sent, rather than wait for ESTABLISHED or
	 * DISCONNECT
	 */
	removeWhenSent?: boolean;
}

const toNumber = (value: string | undefined) => {
	const parsed = Number(value);
	return value != null && value !== '' && Number.isFinite(parsed)
		? parsed
		: undefined;
};

/**
 * Authorises an openvpn instance's clients through its management interface (it must be run with
 * `--management-client-auth`), and keeps track of its connected clients. openvpn sends a
 * `>CLIENT:DISCONNECT` for every client it sent a `>CLIENT:CONNECT` for, so sessions are only ever
 * added and removed here.
 */
export class VpnClients {
	private readonly vpn: VpnManager;
	private readonly instanceId: number;
	private readonly devices: DeviceSessions;
	private readonly logger: winston.Logger;
	private readonly delayOnAuthFail: number;
	private readonly reconnectAttempts: number;
	private readonly reconnectDelay: number;
	/** Aborted by `close()` */
	private readonly closeController = new AbortController();
	private reconnecting = false;
	private readonly sessions = new Map<number, Session>();
	private readonly pendingAuths = new Map<number, PendingAuth>();
	private closed = false;

	constructor(
		vpn: VpnManager,
		instanceId: number,
		devices: DeviceSessions,
		logger: winston.Logger,
		{
			delayOnAuthFail = DELAY_ON_AUTH_FAIL,
			reconnectAttempts = RECONNECT_ATTEMPTS,
			reconnectDelay = RECONNECT_DELAY,
		} = {},
	) {
		this.vpn = vpn;
		this.instanceId = instanceId;
		this.devices = devices;
		this.logger = logger;
		this.delayOnAuthFail = delayOnAuthFail;
		this.reconnectAttempts = reconnectAttempts;
		this.reconnectDelay = reconnectDelay;

		vpn.on('client:connect', (clientId, keyId, env) => {
			this.authenticate(clientId, keyId, env, false);
		});
		vpn.on('client:reauth', (clientId, keyId, env) => {
			this.authenticate(clientId, keyId, env, true);
		});
		vpn.on('client:established', (clientId, env) => {
			this.established(clientId, env);
		});
		vpn.on('client:disconnect', (clientId, env) => {
			this.disconnected(clientId, env);
		});
		vpn.on('client:bytecount', (clientId, data) => {
			this.writeBandwidthMetrics(clientId, data);
		});
	}

	/** The ids of the connected clients */
	public clientIds() {
		return Array.from(this.sessions.keys());
	}

	/**
	 * Drops every session and pending decision, once openvpn has gone. Nothing more is sent to
	 * openvpn after this.
	 */
	public close() {
		this.closed = true;
		this.closeController.abort();
		for (const pending of this.pendingAuths.values()) {
			pending.controller.abort();
		}
		this.pendingAuths.clear();
		for (const clientId of Array.from(this.sessions.keys())) {
			this.removeSession(clientId);
		}
	}

	private sessionKey(clientId: number) {
		return `${this.instanceId}:${clientId}`;
	}

	private authenticate(
		clientId: number,
		keyId: number,
		env: ClientEnv,
		reauth: boolean,
	) {
		if (this.closed) {
			return;
		}
		// A client can renegotiate before its previous key has been answered. openvpn fails the
		// connection if any of its keys fails, or is left waiting, so the previous key's decision
		// still goes ahead
		const previous = this.pendingAuths.get(clientId);
		const pending: PendingAuth = {
			keyId,
			controller: previous?.controller ?? new AbortController(),
			uuid: previous?.uuid,
		};
		this.pendingAuths.set(clientId, pending);
		void this.decide(clientId, pending, env, reauth);
	}

	private async decide(
		clientId: number,
		pending: PendingAuth,
		env: ClientEnv,
		reauth: boolean,
	) {
		const { signal } = pending.controller;
		const username = env.get('username');
		const password = env.get('password');
		let statusCode: DeviceAuthResult | undefined;
		if (env.count('username') > 1 || env.count('password') > 1) {
			// openvpn sends the client's peer info first, so a client could try to make its own
			// credentials be checked for another device's username
			this.logger.warning(
				`AUTH FAIL: client_id=${clientId} sent more than one username or password`,
			);
			statusCode = INVALID_USERNAME;
		} else {
			// Errors are captured within the span, so that they're reported with its trace id
			statusCode = await withSpan('client-auth', async () => {
				try {
					// A missing username or password is rejected as invalid without asking the API
					return await checkDeviceAuth(username ?? '', password ?? '');
				} catch (err) {
					captureException(err, 'api-auth-error');
				}
			});
		}
		if (signal.aborted) {
			return;
		}

		if (statusCode === 200) {
			// We need to flatten the uuid because otherwise it's a sliced string and keeps the
			// original, rather large, string in memory forever
			pending.uuid = flatstr(username!);
			const current = this.pendingAuths.get(clientId);
			if (current?.controller === pending.controller) {
				// A later key of the same client, which may be the one that connects
				current.uuid ??= pending.uuid;
			}
			pending.decision = `client-auth-nt ${clientId} ${pending.keyId}`;
			// No ESTABLISHED follows a REAUTH
			pending.removeWhenSent = reauth;
			await this.sendDecision(clientId, pending);
			return;
		}

		if (statusCode != null) {
			this.logger.info(authFailureMessage(statusCode, username));
			metrics.inc(Metrics.AuthFailures);
			try {
				await setTimeout(this.delayOnAuthFail, undefined, { signal });
			} catch {
				// The client disconnected, or openvpn has gone
				return;
			}
		}
		// Kept until its DISCONNECT, as openvpn still lists the client for a few seconds, and
		// `reconcile` would otherwise take it for one whose CONNECT was lost
		pending.decision = `client-deny ${clientId} ${pending.keyId} "auth failed"`;
		await this.sendDecision(clientId, pending);
	}

	private async sendDecision(clientId: number, pending: PendingAuth) {
		if (this.closed || pending.decision == null) {
			return;
		}
		try {
			await this.vpn.exec(pending.decision);
		} catch (err) {
			// Most likely the client disconnected meanwhile, and its DISCONNECT will forget it, or the
			// management connection was lost, and reconnecting will send it again
			this.logger.info(
				`failed to send the decision for client_id=${clientId}: ${err.message}`,
			);
			return;
		}
		pending.sent = true;
		if (pending.removeWhenSent && this.pendingAuths.get(clientId) === pending) {
			this.pendingAuths.delete(clientId);
		}
	}

	private async killClient(clientId: number, reason: string) {
		this.logger.warning(`disconnecting client_id=${clientId}, ${reason}`);
		try {
			await this.vpn.killClientId(clientId);
		} catch (err) {
			this.logger.info(
				`failed to disconnect client_id=${clientId}: ${err.message}`,
			);
		}
	}

	/**
	 * Once openvpn has initialised, reconnects to the management interface whenever the connection
	 * is lost, and then catches up with what was missed meanwhile. Calls `onLost` each time it has
	 * failed `reconnectAttempts` times in a row, which returns whether to keep trying.
	 */
	public watchConnection(onLost: () => boolean) {
		this.vpn.on('manager:close', () => {
			if (!this.closed && !this.reconnecting) {
				void this.reconnect(onLost);
			}
		});
	}

	private async reconnect(onLost: () => boolean) {
		this.reconnecting = true;
		try {
			for (let attempt = 1; ; attempt++) {
				try {
					await setTimeout(this.reconnectDelay, undefined, {
						signal: this.closeController.signal,
					});
				} catch {
					// openvpn has gone
					return;
				}
				try {
					await this.vpn.connect();
					// openvpn keeps the env filter across management connections, but this doesn't rely on
					// it. Bytecount reporting is reset with each connection
					await this.vpn.enableClientEnvFilter();
					await this.vpn.enableBytecountReporting(VPN_BYTECOUNT_INTERVAL);
					// Reconcile as soon as the reply has been read, before handling the notifications
					// that followed it
					await this.vpn.status((clients) => {
						if (!this.closed) {
							this.reconcile(clients);
						}
					});
					if (this.closed) {
						return;
					}
					this.logger.notice('reconnected to the management interface');
					return;
				} catch (err) {
					this.logger.warning(
						`failed to reconnect to the management interface (attempt ${attempt} of ${this.reconnectAttempts}): ${err.message}`,
					);
					// Wait for it to close, so that its `manager:close` doesn't start reconnecting again
					await this.vpn.disconnect();
				}
				if (attempt === this.reconnectAttempts) {
					if (this.closed || !onLost()) {
						return;
					}
					attempt = 0;
				}
			}
		} finally {
			this.reconnecting = false;
		}
	}

	/**
	 * Catches up with the notifications that were lost while the management connection was down,
	 * from openvpn's list of its clients. openvpn drops notifications while no one is connected, and
	 * clients waiting to be authorised wait for an answer to a CONNECT that may never have arrived.
	 * A lost REAUTH can't be told apart from a connected client, so it's left unanswered: openvpn
	 * disconnects the client once its deferred authentication expires (after `hand-window`, or half
	 * of `reneg-sec` if that's longer), and the client reconnects.
	 */
	public reconcile(clients: VpnStatusClient[]) {
		const listed = new Map(clients.map((client) => [client.clientId, client]));
		for (const clientId of Array.from(this.sessions.keys())) {
			if (!listed.has(clientId)) {
				// Its DISCONNECT was lost
				this.removeSession(clientId);
			}
		}
		for (const [clientId, pending] of this.pendingAuths) {
			if (!listed.has(clientId)) {
				pending.controller.abort();
				this.pendingAuths.delete(clientId);
			}
		}
		for (const client of clients) {
			const { clientId } = client;
			const pending = this.pendingAuths.get(clientId);
			if (!this.sessions.has(clientId)) {
				if (client.virtualAddress !== '') {
					// openvpn only assigns an address once the client has been authorised and connected
					const uuid = pending?.uuid;
					if (uuid == null) {
						void this.killClient(
							clientId,
							'which is connected but was not authorised here',
						);
						continue;
					}
					// Its ESTABLISHED was lost
					this.takeConnectedPending(clientId);
					this.addSession(clientId, uuid, client);
				} else if (pending == null) {
					// openvpn sends the CONNECT just before it records the username, which is UNDEF
					// until then, while the client is still in its handshake
					if (client.username !== 'UNDEF') {
						// Its CONNECT was lost, so it would wait for an answer until it gives up
						void this.killClient(clientId, 'whose CONNECT was lost');
					}
					continue;
				}
			}
			// Only the latest key's decision is kept to be sent again
			if (pending?.decision != null && pending.sent !== true) {
				void this.sendDecision(clientId, pending);
			}
		}
	}

	/** Forgets the pending auth of a client that has connected, once it has been answered */
	private takeConnectedPending(clientId: number) {
		const pending = this.pendingAuths.get(clientId);
		if (pending == null) {
			return;
		}
		if (pending.decision != null && pending.sent === true) {
			this.pendingAuths.delete(clientId);
		} else {
			// A later key that hasn't been answered yet, which still needs its decision
			pending.removeWhenSent = true;
		}
		return pending;
	}

	private established(clientId: number, env: ClientEnv) {
		const uuid = this.takeConnectedPending(clientId)?.uuid;
		if (uuid == null) {
			// Only clients authorised here can connect
			this.logger.warning(
				`ignoring client_id=${clientId} (username=${env.get('username')}), which connected without being authorised`,
			);
			return;
		}
		this.logger.info(
			`connection established with client_id=${clientId} uuid=${uuid}`,
		);
		this.addSession(clientId, uuid);
	}

	private addSession(
		clientId: number,
		uuid: string,
		{ bytesReceived = 0, bytesSent = 0 } = {},
	) {
		this.sessions.set(clientId, {
			uuid,
			bytesReceived,
			bytesSent,
			ts: process.hrtime()[0],
		});
		this.devices.add(uuid, this.sessionKey(clientId));
	}

	private disconnected(clientId: number, env: ClientEnv) {
		this.pendingAuths.get(clientId)?.controller.abort();
		this.pendingAuths.delete(clientId);
		const session = this.sessions.get(clientId);
		if (session == null) {
			// Disconnected before it was authorised and connected
			return;
		}
		// Count the bytes since the last bytecount
		const bytesReceived = toNumber(env.get('bytes_received'));
		const bytesSent = toNumber(env.get('bytes_sent'));
		if (bytesReceived != null && bytesReceived >= session.bytesReceived) {
			metrics.inc(Metrics.RxBytes, bytesReceived - session.bytesReceived);
		}
		if (bytesSent != null && bytesSent >= session.bytesSent) {
			metrics.inc(Metrics.TxBytes, bytesSent - session.bytesSent);
		}
		const duration = toNumber(env.get('time_duration'));
		if (duration != null) {
			metrics.histogram(Metrics.SessionDuration, duration);
		}
		this.removeSession(clientId);
	}

	private removeSession(clientId: number) {
		const session = this.sessions.get(clientId);
		if (session == null) {
			return;
		}
		this.sessions.delete(clientId);
		this.devices.remove(session.uuid, this.sessionKey(clientId));
	}

	private writeBandwidthMetrics(
		clientId: number,
		data: VpnClientBytecountData,
	) {
		const session = this.sessions.get(clientId);
		if (session == null) {
			this.logger.warning(
				`unable to write bandwidth metrics for unknown client_id=${clientId}`,
			);
			return;
		}
		const { bytes_received: bytesReceived, bytes_sent: bytesSent } = data;
		const rxDelta = bytesReceived - session.bytesReceived;
		const txDelta = bytesSent - session.bytesSent;
		const timeDelta = process.hrtime()[0] - session.ts;
		metrics.inc(Metrics.RxBytes, rxDelta);
		metrics.inc(Metrics.TxBytes, txDelta);
		if (timeDelta > 0) {
			recordSessionBitrate(
				session.uuid,
				(rxDelta * 8) / timeDelta,
				(txDelta * 8) / timeDelta,
			);
		}
		session.bytesReceived = bytesReceived;
		session.bytesSent = bytesSent;
		session.ts += timeDelta;
	}
}
