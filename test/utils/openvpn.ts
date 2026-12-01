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

import { expect } from 'chai';
import 'mocha';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { TimeoutError } from 'p-timeout';

import { waitForPort } from '../../src/utils/openvpn.ts';

// A port that nothing listens on
const getClosedPort = async () => {
	const server = net.createServer().listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address() as net.AddressInfo;
	server.close();
	await once(server, 'close');
	return port;
};

export default () => {
	describe('waitForPort', () => {
		it('should resolve once the port accepts connections', async () => {
			const port = await getClosedPort();
			const server = net.createServer((socket) => socket.end());
			try {
				const waiting = waitForPort(port, '127.0.0.1', 5000);
				// Let it find the port closed first
				await setTimeout(300);
				server.listen(port, '127.0.0.1');
				await waiting;
			} finally {
				server.close();
			}
		});

		it('should throw a TimeoutError if the port never accepts connections', async () => {
			const port = await getClosedPort();
			const started = Date.now();
			let err;
			try {
				await waitForPort(port, '127.0.0.1', 300);
			} catch (e) {
				err = e;
			}
			expect(err).to.be.instanceOf(TimeoutError);
			expect(Date.now() - started).to.be.lessThan(2000);
		});

		it('should throw a TimeoutError when an attempt starts after the deadline', async () => {
			// With no time left, every attempt starts at or after the deadline, which used to make it
			// retry without end when it happened by chance
			const port = await getClosedPort();
			let err;
			try {
				await waitForPort(port, '127.0.0.1', 0);
			} catch (e) {
				err = e;
			}
			expect(err).to.be.instanceOf(TimeoutError);
		});

		it('should not wait past the timeout for a connection attempt that hangs', async () => {
			const listener = spawn(
				process.execPath,
				[fileURLToPath(new URL('../fixtures/listener.ts', import.meta.url))],
				{ stdio: ['ignore', 'pipe', 'inherit'] },
			);
			const sockets: net.Socket[] = [];
			try {
				const [data] = await once(listener.stdout, 'data');
				const port = parseInt(String(data), 10);
				listener.kill('SIGSTOP');
				// Fill the listener's accept queue, after which connection attempts hang
				const connects = () =>
					new Promise<boolean>((resolve) => {
						const socket = net.connect(port, '127.0.0.1');
						sockets.push(socket);
						socket.setTimeout(200, () => {
							resolve(false);
						});
						socket.once('connect', () => {
							resolve(true);
						});
					});
				let connected = true;
				for (let i = 0; i < 10 && connected; i++) {
					connected = await connects();
				}
				expect(connected, 'a connection attempt should hang').to.equal(false);

				const started = Date.now();
				let err;
				try {
					await waitForPort(port, '127.0.0.1', 300);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(TimeoutError);
				// An attempt that wasn't limited to the time left would take its full 1s
				expect(Date.now() - started).to.be.lessThan(700);
			} finally {
				for (const socket of sockets) {
					socket.destroy();
				}
				listener.kill('SIGKILL');
			}
		});
	});
};
