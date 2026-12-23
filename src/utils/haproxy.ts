/*
	Copyright (C) 2019 Balena Ltd.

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

import net from 'node:net';
import { setTimeout } from 'node:timers/promises';

// How long to wait for haproxy to answer and close the connection
const RESPONSE_TIMEOUT = 10000;
// haproxy 3.0 applies `set server <name> addr` asynchronously (server_atomic_sync), so a server's
// address can still be the old one for a moment after the command has run. Check its state this
// many times, this far apart, before giving up.
const STATE_CHECKS = 10;
const STATE_CHECK_INTERVAL = 50;

// srv_admin_state flags that keep a server from getting traffic: any maintenance (SRV_ADMF_MAINT,
// 0x23) or drain (SRV_ADMF_DRAIN, 0x18) flag. See haproxy's include/haproxy/server-t.h.
// SRV_ADMF_CMAINT (0x04) isn't one of them: it stays set on servers that are `disabled` in the
// config even once they're ready.
const NOT_READY_ADMIN_FLAGS = 0x3b;

/** Whether a server's `show servers state` fields say it can get traffic, i.e. isn't in maintenance or drain mode */
export const isServerReady = (state: Record<string, string>) =>
	// A missing or malformed srv_admin_state parses to NaN, and NaN & flags is 0, so check it's a number
	/^\d+$/.test(state.srv_admin_state ?? '') &&
	// eslint-disable-next-line no-bitwise -- srv_admin_state is a set of flags
	(parseInt(state.srv_admin_state, 10) & NOT_READY_ADMIN_FLAGS) === 0;

export class HAProxy {
	private readonly connectOpts: net.NetConnectOpts;

	/** @param target the path of haproxy's stats socket, or options to connect to it */
	constructor(target: string | net.NetConnectOpts) {
		this.connectOpts = typeof target === 'string' ? { path: target } : target;
	}

	/**
	 * Sends the commands as a single line and resolves with haproxy's response once it has closed the
	 * connection, which it does in non-interactive mode after running the line's last command.
	 *
	 * haproxy runs the commands one at a time and writes each one's response before running the next,
	 * so the connection has to stay open until it's done: if it's closed early, writing a response
	 * can fail, and then the remaining commands are silently dropped.
	 */
	protected async send(
		commands: string[],
		signal?: AbortSignal,
	): Promise<string> {
		const line = commands.join(';');
		return await new Promise((resolve, reject) => {
			let response = '';
			const socket = net.createConnection({ ...this.connectOpts, signal });
			socket.setEncoding('utf8');
			socket.setTimeout(RESPONSE_TIMEOUT, () => {
				socket.destroy(
					new Error(
						`timed out after ${RESPONSE_TIMEOUT}ms waiting for haproxy to run: ${line}`,
					),
				);
			});
			socket.on('data', (data: string) => {
				response += data;
			});
			socket.on('error', reject);
			socket.on('close', () => {
				resolve(response);
			});
			socket.write(`${line}\n`);
		});
	}

	/**
	 * Resolves with the fields of `show servers state` for each server of `backend`, by server name.
	 * Rejects if haproxy doesn't list the backend's servers at all, which it signals with an error
	 * message instead of the table, e.g. for an unknown backend.
	 */
	public async getServerStates(
		backend: string,
		signal?: AbortSignal,
	): Promise<Map<string, Record<string, string>>> {
		const response = await this.send([`show servers state ${backend}`], signal);
		const lines = response.split('\n');
		// The first line is the format version, then a `# <field names>` header, which haproxy prints
		// for any backend that exists, even without servers
		const header = lines.find((line) => line.startsWith('# '));
		if (header == null) {
			throw new Error(
				`haproxy didn't list the servers of backend ${backend} (haproxy said: ${JSON.stringify(response.trim())})`,
			);
		}
		const fieldNames = header.slice(2).split(' ');
		const states = new Map<string, Record<string, string>>();
		for (const line of lines) {
			const values = line.split(' ');
			const state = Object.fromEntries(
				fieldNames.map((fieldName, i) => [fieldName, values[i]]),
			);
			if (state.be_name === backend && state.srv_name != null) {
				states.set(state.srv_name, state);
			}
		}
		return states;
	}

	/**
	 * Resolves with the fields of `show servers state` for the server named `<backend>/<server>`, or
	 * undefined if haproxy doesn't list it. Rejects if haproxy doesn't list the backend's servers at
	 * all, which it signals with an error message instead of the table, e.g. for an unknown backend.
	 */
	public async getServerState(
		name: string,
		signal?: AbortSignal,
	): Promise<Record<string, string> | undefined> {
		const [backend, server] = name.split('/');
		if (server == null) {
			throw new Error(`'${name}' isn't a <backend>/<server> name`);
		}
		return (await this.getServerStates(backend, signal)).get(server);
	}

	/**
	 * Points the server at host:port and makes it ready, then checks that haproxy reports it that way,
	 * rejecting if it doesn't. Aborting `signal` stops waiting for haproxy and rejects. Aborting
	 * `checkSignal` only stops the checks, and rejects once the commands have been run: unlike `signal`
	 * it never leaves them in flight, which could let haproxy apply them after a later command.
	 */
	public async register(
		name: string,
		port: number,
		{
			host = '127.0.0.1',
			signal,
			checkSignal,
		}: { host?: string; signal?: AbortSignal; checkSignal?: AbortSignal } = {},
	) {
		const preamble = `set server ${name}`;
		const response = await this.send(
			[`${preamble} addr ${host} port ${port}`, `${preamble} state ready`],
			signal,
		);
		const stopChecks = AbortSignal.any(
			[signal, checkSignal].filter((s) => s != null),
		);
		let state: Record<string, string> | undefined;
		for (let check = 1; check <= STATE_CHECKS; check++) {
			if (check > 1) {
				await setTimeout(STATE_CHECK_INTERVAL, undefined, {
					signal: stopChecks,
				});
			}
			state = await this.getServerState(name, stopChecks);
			if (
				state?.srv_addr === host &&
				state.srv_port === `${port}` &&
				isServerReady(state)
			) {
				return;
			}
		}
		throw new Error(
			`haproxy server ${name} isn't ready at ${host}:${port} after registering it (haproxy said: ${JSON.stringify(response.trim())}; server state: ${JSON.stringify(state)})`,
		);
	}

	public async drain(name: string) {
		const response = await this.send([`set server ${name} state drain`]);
		// `set server <name> state` prints nothing when it succeeds, so the response is just the empty
		// line that ends each command's output. Without that line haproxy didn't run the command.
		if (response !== '\n') {
			throw new Error(
				`haproxy failed to set ${name} into drain mode: ${JSON.stringify(response.trim() || response)}`,
			);
		}
	}
}
