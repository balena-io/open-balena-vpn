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
import type { EventEmitter } from 'eventemitter3';
import 'mocha';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { TimeoutError } from 'p-timeout';

import { Netmask } from '../../src/utils/netmask.ts';
import {
	ensurePrivateDirectory,
	VpnManager,
	waitForListener,
} from '../../src/utils/openvpn.ts';

// `VpnManager` uses eventemitter3, whose typings don't satisfy `once` from `node:events`
const nextEvent = (emitter: EventEmitter, event: string) =>
	new Promise<unknown[]>((resolve) => {
		emitter.once(event, (...args: unknown[]) => {
			resolve(args);
		});
	});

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
	describe('waitForListener', () => {
		it('should resolve once the port accepts connections', async () => {
			const port = await getClosedPort();
			const server = net.createServer((socket) => socket.end());
			try {
				const waiting = waitForListener({ host: '127.0.0.1', port }, 5000);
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
				await waitForListener({ host: '127.0.0.1', port }, 300);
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
				await waitForListener({ host: '127.0.0.1', port }, 0);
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
					await waitForListener({ host: '127.0.0.1', port }, 300);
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

	describe('ensurePrivateDirectory', () => {
		let tmp: Awaited<ReturnType<typeof fs.mkdtempDisposable>>;
		beforeEach(async () => {
			tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'private-dir-'));
		});
		afterEach(async () => {
			await tmp.remove();
		});

		const rejection = async (dir: string, message = /must be a directory/) => {
			let err;
			try {
				await ensurePrivateDirectory(dir);
			} catch (e) {
				err = e;
			}
			expect(err).to.be.instanceOf(Error);
			expect(err.message).to.match(message);
		};

		it('should create a missing directory that only this user can access', async () => {
			const dir = path.join(tmp.path, 'a', 'management');
			await ensurePrivateDirectory(dir);
			const stats = await fs.lstat(dir);
			expect(stats.isDirectory()).to.equal(true);
			expect(stats.mode % 0o1000).to.equal(0o700);
		});

		it('should accept an existing directory that only this user can access', async () => {
			const dir = path.join(tmp.path, 'management');
			await fs.mkdir(dir, { mode: 0o700 });
			await ensurePrivateDirectory(dir);
		});

		it('should reject a directory that others can access', async () => {
			const dir = path.join(tmp.path, 'management');
			await fs.mkdir(dir);
			await fs.chmod(dir, 0o750);
			await rejection(dir);
		});

		it('should reject a symlink, even to a private directory', async () => {
			const target = path.join(tmp.path, 'target');
			await fs.mkdir(target, { mode: 0o700 });
			const dir = path.join(tmp.path, 'management');
			await fs.symlink(target, dir);
			await rejection(dir);
		});

		it('should reject a file', async () => {
			const file = path.join(tmp.path, 'management');
			await fs.writeFile(file, '', { mode: 0o600 });
			// mkdir fails before the check
			await rejection(file, /EEXIST/);
		});
	});

	describe('management interface', () => {
		let server: net.Server;
		let connection: net.Socket;
		let manager: VpnManager;
		/** The command lines the fake management interface has received */
		let commands: AsyncIterator<string>;
		const nextCommand = async () => (await commands.next()).value;

		beforeEach(async () => {
			server = net.createServer().listen(0, '127.0.0.1');
			await once(server, 'listening');
			const { port } = server.address() as net.AddressInfo;
			manager = new VpnManager(
				1,
				0,
				{ host: '127.0.0.1', port },
				new Netmask('10.240.0.0', 24),
			);
			const [[socket]] = await Promise.all([
				once(server, 'connection') as Promise<[net.Socket]>,
				manager.connect(),
			]);
			connection = socket;
			commands = readline
				.createInterface({ input: connection })
				[Symbol.asyncIterator]();
		});

		afterEach(async () => {
			connection.destroy();
			server.close();
			await once(server, 'close');
		});

		it('should resolve with SUCCESS and reject with ERROR replies, in order', async () => {
			const bytecount = manager.exec('bytecount 60');
			const killError = manager.killClient('abc').then(
				() => undefined,
				(e: Error) => e,
			);
			expect(await nextCommand()).to.equal('bytecount 60');
			expect(await nextCommand()).to.equal('kill abc');
			connection.write(
				"SUCCESS: bytecount interval changed\r\nERROR: common name 'abc' not found\r\n",
			);
			expect(await bytecount).to.equal('SUCCESS: bytecount interval changed');
			const err = await killError;
			expect(err).to.be.instanceOf(Error);
			expect(err?.message).to.equal(
				"'kill abc' failed: ERROR: common name 'abc' not found",
			);
		});

		it('should emit notifications that arrive between and around replies', async () => {
			const bytecounts: unknown[] = [];
			manager.on('client:bytecount', (clientId, data) => {
				bytecounts.push([clientId, data]);
			});
			const established = nextEvent(manager, 'client:established');
			const bytecount = manager.enableBytecountReporting(60);
			expect(await nextCommand()).to.equal('bytecount 60');
			connection.write(
				'>BYTECOUNT_CLI:3,100,200\r\n>CLIENT:ESTABLISHED,3\r\n>CLIENT:ENV,common_name=a',
			);
			// Give the rest of the line its own chunk
			await setTimeout(50);
			connection.write(
				'bc\r\n>CLIENT:ENV,END\r\nSUCCESS: bytecount interval changed\r\n',
			);
			await bytecount;
			expect(await established).to.deep.equal([3, { common_name: 'abc' }]);
			expect(bytecounts).to.deep.equal([
				[3, { bytes_received: 100, bytes_sent: 200 }],
			]);
		});

		it("should keep a timed-out command's place so its late reply isn't taken by the next", async () => {
			const firstError = manager.exec('first', 100).then(
				() => undefined,
				(e: Error) => e,
			);
			const second = manager.exec('second');
			expect(await nextCommand()).to.equal('first');
			expect(await nextCommand()).to.equal('second');
			expect(await firstError).to.be.instanceOf(TimeoutError);
			connection.write('SUCCESS: first\r\nSUCCESS: second\r\n');
			expect(await second).to.equal('SUCCESS: second');
		});

		it('should reject pending and later commands once the connection closes', async () => {
			const closed = nextEvent(manager, 'manager:close');
			const pendingError = manager.exec('bytecount 60').then(
				() => undefined,
				(e: Error) => e,
			);
			expect(await nextCommand()).to.equal('bytecount 60');
			connection.destroy();
			const err = await pendingError;
			expect(err).to.be.instanceOf(Error);
			expect(err?.message).to.equal(
				"management connection closed before the reply to 'bytecount 60'",
			);
			await closed;

			let laterError;
			try {
				await manager.exec('hold release');
			} catch (e) {
				laterError = e;
			}
			expect(laterError).to.be.instanceOf(Error);
			expect(laterError.message).to.equal(
				'not connected to the management interface',
			);
		});

		it('should keep a multi-byte character that is split across chunks', async () => {
			const lines: string[] = [];
			manager.on('manager:data', (line) => {
				lines.push(line);
			});
			const bytes = Buffer.from('>INFO:café\r\n');
			const split = bytes.indexOf(Buffer.from('é')) + 1;
			connection.write(bytes.subarray(0, split));
			// Give the rest of the character its own chunk
			await setTimeout(50);
			connection.write(bytes.subarray(split));
			await nextEvent(manager, 'manager:data');
			expect(lines).to.deep.equal(['>INFO:café']);
		});

		it('should refuse commands that openvpn would not reply to', async () => {
			for (const command of [
				'kill abc\nsignal SIGTERM',
				'kill abc\r',
				'',
				'  ',
				'# comment',
				'; comment',
			]) {
				let err;
				try {
					await manager.exec(command);
				} catch (e) {
					err = e;
				}
				expect(err, JSON.stringify(command)).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'management commands must be a single line that is not empty or a comment',
				);
			}
			// None of them was sent
			const bytecount = manager.exec('bytecount 60');
			expect(await nextCommand()).to.equal('bytecount 60');
			connection.write('SUCCESS: bytecount interval changed\r\n');
			await bytecount;
		});

		it('should only finish releasing the hold once openvpn reports that it has initialised', async () => {
			let released = false;
			const release = manager.releaseHold().then(() => {
				released = true;
			});
			expect(await nextCommand()).to.equal('state on');
			connection.write('SUCCESS: real-time state notification set to ON\r\n');
			expect(await nextCommand()).to.equal('hold release');
			connection.write(
				'SUCCESS: hold release succeeded\r\n>STATE:1700000000,ASSIGN_IP,,100.64.0.1,,,,\r\n',
			);
			// openvpn still has to load plugins, open the tun device and bind the VPN port
			await setTimeout(100);
			expect(released).to.equal(false);
			connection.write(
				'>STATE:1700000001,CONNECTED,SUCCESS,100.64.0.1,,,,\r\n',
			);
			await release;
			expect(manager.listenerCount('manager:data')).to.equal(1);
			expect(manager.listenerCount('manager:close')).to.equal(0);
		});

		it('should fail to release the hold if the connection closes before openvpn has initialised', async () => {
			const releaseError = manager.releaseHold().then(
				() => undefined,
				(e: Error) => e,
			);
			expect(await nextCommand()).to.equal('state on');
			connection.write('SUCCESS: real-time state notification set to ON\r\n');
			expect(await nextCommand()).to.equal('hold release');
			connection.write('SUCCESS: hold release succeeded\r\n');
			connection.destroy();
			const err = await releaseError;
			expect(err).to.be.instanceOf(Error);
			expect(err?.message).to.equal(
				'management connection closed before openvpn finished initialising',
			);
		});
	});
};
