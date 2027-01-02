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
import type { Logger } from 'winston';

import { setConnected } from './clients.ts';
import { Metrics } from './metrics.ts';

/**
 * Tracks which devices have a session on any of this process's openvpn instances, and reports a
 * device as connected while it has at least one. A device can briefly have more than one, eg when it
 * reconnects to another instance before the old session has timed out.
 */
export class DeviceSessions {
	private readonly sessions = new Map<string, Set<string>>();
	private readonly serviceId: number;
	private readonly logger: Logger;
	private readonly reportConnected: typeof setConnected;

	constructor(
		serviceId: number,
		logger: Logger,
		reportConnected = setConnected,
	) {
		this.serviceId = serviceId;
		this.logger = logger;
		this.reportConnected = reportConnected;
	}

	/** Adds a session, identified by `sessionKey`, that has connected as `uuid` */
	public add(uuid: string, sessionKey: string) {
		let sessions = this.sessions.get(uuid);
		if (sessions == null) {
			sessions = new Set();
			this.sessions.set(uuid, sessions);
			metrics.inc(Metrics.OnlineDevices);
		}
		sessions.add(sessionKey);
		metrics.inc(Metrics.TotalDevices);
		// Reported for every session, even if the device was already connected, as it may have moved
		// to another vpn service and back meanwhile, see `setConnected`
		this.reportConnected(uuid, this.serviceId, true, this.logger);
	}

	/** Removes a session, reporting the device as disconnected if it was its last one */
	public remove(uuid: string, sessionKey: string) {
		const sessions = this.sessions.get(uuid);
		if (sessions?.delete(sessionKey) !== true) {
			return;
		}
		if (sessions.size === 0) {
			this.sessions.delete(uuid);
			metrics.dec(Metrics.OnlineDevices);
			this.reportConnected(uuid, this.serviceId, false, this.logger);
		}
	}
}
