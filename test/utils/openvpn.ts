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
	type ClientEnv,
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
			manager.on('client:bytecount', (id, data) => {
				bytecounts.push([id, data]);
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
			const [clientId, env] = (await established) as [number, ClientEnv];
			expect(clientId).to.equal(3);
			expect(env.get('common_name')).to.equal('abc');
			expect(bytecounts).to.deep.equal([
				[3, { bytes_received: 100, bytes_sent: 200 }],
			]);
		});

		it('should emit CONNECT and REAUTH notifications with their client and key ids and env', async () => {
			const connect = nextEvent(manager, 'client:connect');
			const reauth = nextEvent(manager, 'client:reauth');
			connection.write(
				[
					'>CLIENT:CONNECT,7,1',
					'>CLIENT:ENV,username=uuid',
					'>CLIENT:ENV,password=a=b=',
					'>CLIENT:ENV,flag',
					'>CLIENT:ENV,END',
					'>CLIENT:REAUTH,7,2',
					'>CLIENT:ENV,username=uuid',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			const [clientId, keyId, env] = (await connect) as [
				number,
				number,
				ClientEnv,
			];
			expect([clientId, keyId]).to.deep.equal([7, 1]);
			expect(env.get('username')).to.equal('uuid');
			// Only split on the first '='
			expect(env.get('password')).to.equal('a=b=');
			expect(env.get('flag')).to.equal('');
			expect(env.get('missing')).to.equal(undefined);
			const [reauthClientId, reauthKeyId, reauthEnv] = (await reauth) as [
				number,
				number,
				ClientEnv,
			];
			expect([reauthClientId, reauthKeyId]).to.deep.equal([7, 2]);
			expect(reauthEnv.get('username')).to.equal('uuid');
			expect(reauthEnv.get('password')).to.equal(undefined);
		});

		it('should not give a value for a key that appears more than once', async () => {
			const connect = nextEvent(manager, 'client:connect');
			// With env-filter above 0 the client's peer info comes first, and can use any key
			connection.write(
				[
					'>CLIENT:CONNECT,7,1',
					'>CLIENT:ENV,username=other',
					'>CLIENT:ENV,password=other',
					'>CLIENT:ENV,__proto__=x',
					'>CLIENT:ENV,username=uuid',
					'>CLIENT:ENV,password=key',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			const [, , env] = (await connect) as [number, number, ClientEnv];
			expect(env.get('username')).to.equal(undefined);
			expect(env.count('username')).to.equal(2);
			expect(env.get('password')).to.equal(undefined);
			expect(env.count('password')).to.equal(2);
			expect(env.get('__proto__')).to.equal('x');
		});

		it('should emit ADDRESS, which has no env, and DISCONNECT notifications', async () => {
			const address = nextEvent(manager, 'client:address');
			const disconnect = nextEvent(manager, 'client:disconnect');
			connection.write(
				[
					'>CLIENT:ADDRESS,7,100.64.0.5,1',
					'>CLIENT:DISCONNECT,7',
					'>CLIENT:ENV,bytes_received=10',
					'>CLIENT:ENV,time_duration=60',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			expect(await address).to.deep.equal([7, '100.64.0.5', true]);
			const [clientId, env] = (await disconnect) as [number, ClientEnv];
			expect(clientId).to.equal(7);
			expect(env.get('bytes_received')).to.equal('10');
			expect(env.get('time_duration')).to.equal('60');
		});

		it('should drop an unfinished notification when the next one starts', async () => {
			const connects: unknown[] = [];
			manager.on('client:connect', (id) => {
				connects.push(id);
			});
			const warning = nextEvent(manager, 'log');
			const established = nextEvent(manager, 'client:established');
			connection.write(
				[
					'>CLIENT:CONNECT,7,1',
					'>CLIENT:ENV,username=uuid',
					'>CLIENT:ESTABLISHED,8',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			expect(await warning).to.deep.equal([
				'warning',
				'dropping an unfinished >CLIENT:CONNECT notification',
			]);
			const [clientId] = await established;
			expect(clientId).to.equal(8);
			expect(connects).to.deep.equal([]);
		});

		it('should ignore client notifications with invalid ids', async () => {
			const warnings: unknown[] = [];
			manager.on('log', (level, message) => {
				warnings.push([level, message]);
			});
			const connects: unknown[] = [];
			manager.on('client:connect', (...args) => {
				connects.push(args);
			});
			const established = nextEvent(manager, 'client:established');
			connection.write(
				[
					'>CLIENT:CONNECT,-1,1',
					'>CLIENT:ENV,END',
					'>CLIENT:CONNECT,7,x',
					'>CLIENT:ENV,END',
					'>CLIENT:ESTABLISHED,8',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			await established;
			expect(connects).to.deep.equal([]);
			expect(warnings).to.deep.equal([
				['warning', 'ignoring >CLIENT:CONNECT with an invalid client id: -1'],
				[
					'warning',
					'ignoring >CLIENT:CONNECT with an invalid key id: client_id=7 key_id=x',
				],
			]);
		});

		it('should ignore address and bytecount notifications with invalid fields', async () => {
			const warnings: unknown[] = [];
			manager.on('log', (level, message) => {
				warnings.push([level, message]);
			});
			const received: unknown[] = [];
			manager.on('client:address', (...args) => {
				received.push(args);
			});
			manager.on('client:bytecount', (...args) => {
				received.push(args);
			});
			const invalid = [
				'>CLIENT:ADDRESS,x,100.64.0.5,1',
				'>CLIENT:ADDRESS,7,,1',
				'>CLIENT:ADDRESS,7,100.64.0.5,2',
				'>CLIENT:ADDRESS,7,100.64.0.5',
				'>BYTECOUNT_CLI:x,100,200',
				'>BYTECOUNT_CLI:7,100x,200',
				'>BYTECOUNT_CLI:7,100,',
				'>BYTECOUNT_CLI:7,100',
			];
			const established = nextEvent(manager, 'client:established');
			connection.write(
				[
					...invalid,
					'>CLIENT:ADDRESS,7,100.64.0.5,1',
					'>BYTECOUNT_CLI:7,100,200',
					'>CLIENT:ESTABLISHED,8',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			await established;
			expect(received).to.deep.equal([
				[7, '100.64.0.5', true],
				[7, { bytes_received: 100, bytes_sent: 200 }],
			]);
			expect(warnings).to.deep.equal(
				invalid.map((line) => [
					'warning',
					`ignoring an invalid notification: ${line}`,
				]),
			);
		});

		for (const [field, index, value] of [
			['virtual address', 3, '100.64.0'],
			['received byte count', 5, '1x'],
			['sent byte count', 6, ''],
			['client id', 10, '-1'],
		] as const) {
			it(`should reject a reply to status with an invalid ${field}`, async () => {
				const fields = [
					'CLIENT_LIST',
					'uuid1',
					'10.0.0.1:1234',
					'100.64.0.5',
					'',
					'100',
					'200',
					'2026-12-21 11:59:59',
					'1766318399',
					'uuid1',
					'3',
					'0',
					'AES-256-GCM',
				];
				fields[index] = value;
				const line = fields.join('\t');
				const error = manager.status().then(
					() => undefined,
					(err: Error) => err.message,
				);
				expect(await nextCommand()).to.equal('status 3');
				connection.write(`${line}\r\nEND\r\n`);
				expect(await error).to.equal(`unexpected status line: ${line}`);
			});
		}

		it('should redact passwords from the data it emits', async () => {
			const lines: string[] = [];
			manager.on('manager:data', (line) => {
				lines.push(line);
			});
			const connect = nextEvent(manager, 'client:connect');
			connection.write(
				'>CLIENT:CONNECT,7,1\r\n>CLIENT:ENV,password=secret\r\n>CLIENT:ENV,END\r\n',
			);
			const [, , env] = (await connect) as [number, number, ClientEnv];
			expect(env.get('password')).to.equal('secret');
			expect(lines).to.deep.equal([
				'>CLIENT:CONNECT,7,1',
				'>CLIENT:ENV,password=[redacted]',
				'>CLIENT:ENV,END',
			]);
		});

		it('should list the clients in the reply to status, in order with earlier replies and the notifications around it', async () => {
			const order: string[] = [];
			const lastDisconnect = Promise.withResolvers<undefined>();
			manager.on('client:disconnect', (clientId) => {
				order.push(`disconnect ${clientId}`);
				if (clientId === 6) {
					lastDisconnect.resolve(undefined);
				}
			});
			const bytecount = manager.exec('bytecount 60');
			const status = manager.status((clients) => {
				order.push(`status ${clients.length}`);
			});
			expect(await nextCommand()).to.equal('bytecount 60');
			expect(await nextCommand()).to.equal('status 3');
			const row = (...fields: string[]) => fields.join('\t');
			connection.write(
				[
					'SUCCESS: bytecount interval changed',
					'>CLIENT:DISCONNECT,5',
					'>CLIENT:ENV,END',
					row('TITLE', 'OpenVPN 2.6.14'),
					row('TIME', '2026-12-21 12:00:00', '1766318400'),
					row(
						'HEADER',
						'CLIENT_LIST',
						'Common Name',
						'Real Address',
						'Virtual Address',
						'Virtual IPv6 Address',
						'Bytes Received',
						'Bytes Sent',
						'Connected Since',
						'Connected Since (time_t)',
						'Username',
						'Client ID',
						'Peer ID',
						'Data Channel Cipher',
					),
					row(
						'CLIENT_LIST',
						'uuid1',
						'10.0.0.1:1234',
						'100.64.0.5',
						'',
						'100',
						'200',
						'2026-12-21 11:00:00',
						'1766314800',
						'uuid1',
						'3',
						'0',
						'AES-256-GCM',
					),
					row(
						'CLIENT_LIST',
						'UNDEF',
						'10.0.0.2:1234',
						'',
						'',
						'10',
						'20',
						'2026-12-21 11:59:59',
						'1766318399',
						'UNDEF',
						'4',
						'1',
						'AES-256-GCM',
					),
					row('HEADER', 'ROUTING_TABLE', 'Virtual Address', 'Common Name'),
					row('ROUTING_TABLE', '100.64.0.5', 'uuid1', '10.0.0.1:1234'),
					row('GLOBAL_STATS', 'Max bcast/mcast queue length', '0'),
					'END',
					'>CLIENT:DISCONNECT,6',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			await bytecount;
			await lastDisconnect.promise;
			// The status reply is handled as soon as it's read, before the notification after it
			expect(order).to.deep.equal(['disconnect 5', 'status 2', 'disconnect 6']);
			expect(await status).to.deep.equal([
				{
					clientId: 3,
					commonName: 'uuid1',
					virtualAddress: '100.64.0.5',
					bytesReceived: 100,
					bytesSent: 200,
					username: 'uuid1',
				},
				{
					clientId: 4,
					commonName: 'UNDEF',
					virtualAddress: '',
					bytesReceived: 10,
					bytesSent: 20,
					username: 'UNDEF',
				},
			]);
			// The queue is back to single line replies
			const later = manager.exec('bytecount 60');
			expect(await nextCommand()).to.equal('bytecount 60');
			connection.write('SUCCESS: bytecount interval changed\r\n');
			expect(await later).to.equal('SUCCESS: bytecount interval changed');
		});

		it('should kill a client by its id', async () => {
			const kill = manager.killClientId(7);
			expect(await nextCommand()).to.equal('client-kill 7');
			connection.write('SUCCESS: client-kill command succeeded\r\n');
			await kill;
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
			expect(manager.listenerCount('manager:data')).to.equal(0);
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
