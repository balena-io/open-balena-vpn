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
import { DELAY_ON_AUTH_FAIL } from './utils/config.ts';
import type { DeviceSessions } from './utils/device-sessions.ts';
import { captureException } from './utils/errors.ts';
import { withSpan } from './utils/index.ts';
import { Metrics, recordSessionBitrate } from './utils/metrics.ts';
import type {
	ClientEnv,
	VpnClientBytecountData,
	VpnManager,
} from './utils/openvpn.ts';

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
 * The latest CONNECT or REAUTH of a client that hasn't been answered, or (for CONNECT) has been
 * authorised but hasn't connected yet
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
	/** Whether it has been decided */
	decided?: boolean;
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
	private readonly sessions = new Map<number, Session>();
	private readonly pendingAuths = new Map<number, PendingAuth>();
	private closed = false;

	constructor(
		vpn: VpnManager,
		instanceId: number,
		devices: DeviceSessions,
		logger: winston.Logger,
		{ delayOnAuthFail = DELAY_ON_AUTH_FAIL } = {},
	) {
		this.vpn = vpn;
		this.instanceId = instanceId;
		this.devices = devices;
		this.logger = logger;
		this.delayOnAuthFail = delayOnAuthFail;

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
			pending.decided = true;
			const current = this.pendingAuths.get(clientId);
			if (current?.controller === pending.controller) {
				// A later key of the same client, which may be the one that connects
				current.uuid ??= pending.uuid;
			}
			if (reauth && current === pending) {
				// No ESTABLISHED follows a REAUTH
				this.pendingAuths.delete(clientId);
			}
			await this.send(clientId, `client-auth-nt ${clientId} ${pending.keyId}`);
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
		pending.decided = true;
		if (this.pendingAuths.get(clientId) === pending) {
			this.pendingAuths.delete(clientId);
		}
		await this.send(
			clientId,
			`client-deny ${clientId} ${pending.keyId} "auth failed"`,
		);
	}

	private async send(clientId: number, command: string) {
		if (this.closed) {
			return;
		}
		try {
			await this.vpn.exec(command);
		} catch (err) {
			// Most likely the client disconnected meanwhile
			this.logger.info(
				`failed to send the decision for client_id=${clientId}: ${err.message}`,
			);
		}
	}

	private established(clientId: number, env: ClientEnv) {
		const pending = this.pendingAuths.get(clientId);
		if (pending?.decided === true) {
			this.pendingAuths.delete(clientId);
		}
		// Otherwise it's a later key that hasn't been answered yet, which its DISCONNECT still cancels
		const uuid = pending?.uuid;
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
		this.sessions.set(clientId, {
			uuid,
			bytesReceived: 0,
			bytesSent: 0,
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
