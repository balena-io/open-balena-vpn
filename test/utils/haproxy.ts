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
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout } from 'node:timers/promises';
import 'mocha';

import { HAProxy } from '../../src/utils/haproxy.ts';

interface FakeServer {
	addr: string;
	port: number;
	state: 'maint' | 'ready' | 'drain';
}

/**
 * A fake of haproxy's non-interactive CLI: it runs the `;`-separated commands of a line one at a
 * time, a little later each, writes each one's response, and closes the connection after the line.
 * Like haproxy, it drops the remaining commands if the client has closed the connection by then.
 */
const startFakeHAProxy = async (servers: Map<string, FakeServer>) => {
	const runCommand = (command: string) => {
		const match =
			/^set server (\S+) (?:addr (\S+) port (\d+)|state (\S+))$/.exec(command);
		const server = match != null ? servers.get(match[1]) : undefined;
		if (match == null) {
			return 'Unknown command.\n';
		}
		if (server == null) {
			return 'No such server.\n';
		}
		if (match[4] != null) {
			server.state = match[4] as FakeServer['state'];
			return '';
		}
		server.addr = match[2];
		server.port = parseInt(match[3], 10);
		return `IP changed for ${match[1]}\n`;
	};
	const fake = net.createServer((socket) => {
		let closed = false;
		socket.on('close', () => {
			closed = true;
		});
		socket.on('error', () => {
			// The client went away
		});
		let buffered = '';
		socket.on('data', async (data) => {
			buffered += data.toString();
			const end = buffered.indexOf('\n');
			if (end === -1) {
				return;
			}
			for (const command of buffered.slice(0, end).split(';')) {
				await setTimeout(10);
				if (closed) {
					return;
				}
				socket.write(`${runCommand(command)}\n`);
			}
			socket.end();
		});
	});
	fake.listen(0, '127.0.0.1');
	await once(fake, 'listening');
	return {
		haproxy: new HAProxy({
			host: '127.0.0.1',
			port: (fake.address() as net.AddressInfo).port,
		}),
		close: () => fake.close(),
	};
};

export default () => {
	describe('HAProxy', () => {
		let servers: Map<string, FakeServer>;
		let haproxy: HAProxy;
		let close: () => void;

		beforeEach(async () => {
			servers = new Map([
				[
					'vpn-workers/vpn1',
					{ addr: '127.0.0.1', port: 10000, state: 'maint' },
				],
				[
					'vpn-workers/vpn2',
					{ addr: '127.0.0.1', port: 10000, state: 'maint' },
				],
			]);
			({ haproxy, close } = await startFakeHAProxy(servers));
		});

		afterEach(() => {
			close();
		});

		describe('.register()', () => {
			it('should resolve once haproxy has set the address and made the server ready', async () => {
				await haproxy.register('vpn-workers/vpn2', 10002);
				expect(servers.get('vpn-workers/vpn2')).to.deep.equal({
					addr: '127.0.0.1',
					port: 10002,
					state: 'ready',
				});
				expect(servers.get('vpn-workers/vpn1')).to.have.property(
					'state',
					'maint',
				);
			});

			it('should register several servers at once', async () => {
				await Promise.all([
					haproxy.register('vpn-workers/vpn1', 10001),
					haproxy.register('vpn-workers/vpn2', 10002),
				]);
				expect(servers.get('vpn-workers/vpn1')).to.deep.equal({
					addr: '127.0.0.1',
					port: 10001,
					state: 'ready',
				});
				expect(servers.get('vpn-workers/vpn2')).to.deep.equal({
					addr: '127.0.0.1',
					port: 10002,
					state: 'ready',
				});
			});
		});

		describe('.drain()', () => {
			it('should resolve once haproxy has put the server into drain mode', async () => {
				servers.get('vpn-workers/vpn1')!.state = 'ready';
				await haproxy.drain('vpn-workers/vpn1');
				expect(servers.get('vpn-workers/vpn1')).to.have.property(
					'state',
					'drain',
				);
			});

			it("should reject with haproxy's error when it fails", async () => {
				let err;
				try {
					await haproxy.drain('vpn-workers/vpn3');
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'haproxy failed to set vpn-workers/vpn3 into drain mode: "No such server."',
				);
			});

			it('should reject if haproxy closes the connection without running the command', async () => {
				const closer = net.createServer((socket) => {
					socket.once('data', () => {
						socket.end();
					});
				});
				closer.listen(0, '127.0.0.1');
				await once(closer, 'listening');
				let err;
				try {
					await new HAProxy({
						host: '127.0.0.1',
						port: (closer.address() as net.AddressInfo).port,
					}).drain('vpn-workers/vpn1');
				} catch (e) {
					err = e;
				} finally {
					closer.close();
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'haproxy failed to set vpn-workers/vpn1 into drain mode: ""',
				);
			});
		});
	});
};
