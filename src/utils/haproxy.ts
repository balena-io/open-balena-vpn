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

// How long to wait for haproxy to answer and close the connection
const RESPONSE_TIMEOUT = 10000;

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
	protected async send(commands: string[]): Promise<string> {
		const line = commands.join(';');
		return await new Promise((resolve, reject) => {
			let response = '';
			const socket = net.createConnection(this.connectOpts);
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

	public async register(name: string, port: number, host = '127.0.0.1') {
		const preamble = `set server ${name}`;
		await this.send([
			`${preamble} addr ${host} port ${port}`,
			`${preamble} state ready`,
		]);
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
