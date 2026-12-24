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

import { HAProxy, isServerReady } from '../../src/utils/haproxy.ts';

interface FakeServer {
	addr: string;
	port: number;
	state: 'maint' | 'ready' | 'drain';
}

// The header of `show servers state` (haproxy's SRV_STATE_FILE_FIELD_NAMES)
const STATE_FIELDS =
	'be_id be_name srv_id srv_name srv_addr srv_op_state srv_admin_state srv_uweight srv_iweight srv_time_since_last_change srv_check_status srv_check_result srv_check_health srv_check_state srv_agent_state bk_f_forced_id srv_f_forced_id srv_fqdn srv_port srvrecord srv_use_ssl srv_check_port srv_check_addr srv_agent_addr srv_agent_port';
// srv_admin_state of a server that is `disabled` in the config (SRV_ADMF_CMAINT) for each state
const ADMIN_STATES = { maint: 0x05, ready: 0x04, drain: 0x0c };

const showServersState = (
	servers: Map<string, FakeServer>,
	backend: string,
) => {
	if (
		!Array.from(servers.keys()).some((name) => name.startsWith(`${backend}/`))
	) {
		return "Can't find backend.\n";
	}
	const rows = Array.from(servers, ([name, server], i) => {
		const [beName, srvName] = name.split('/');
		if (beName !== backend) {
			return '';
		}
		const opState = server.state === 'maint' ? 0 : 2;
		return `3 ${beName} ${i + 1} ${srvName} ${server.addr} ${opState} ${ADMIN_STATES[server.state]} 1 1 7 1 0 0 0 0 0 0 - ${server.port} - 0 0 - - 0\n`;
	});
	return `1\n# ${STATE_FIELDS}\n${rows.join('')}`;
};

/**
 * A fake of haproxy's non-interactive CLI: it runs the `;`-separated commands of a line one at a
 * time, a little later each, writes each one's response, and closes the connection after the line.
 * Like haproxy, it drops the remaining commands if the client has closed the connection by then.
 * It ignores the commands in `behaviour.droppedCommands`, as if they had been lost, and, like haproxy
 * 3.0, applies `set server <name> addr` asynchronously, `behaviour.addrDelay` ms later.
 */
const startFakeHAProxy = async (
	servers: Map<string, FakeServer>,
	behaviour: { droppedCommands: Set<string>; addrDelay: number },
) => {
	const runCommand = (command: string) => {
		if (behaviour.droppedCommands.has(command)) {
			return '';
		}
		const show = /^show servers state (\S+)$/.exec(command);
		if (show != null) {
			return showServersState(servers, show[1]);
		}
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
		const [, , addr, port] = match;
		void setTimeout(behaviour.addrDelay).then(() => {
			server.addr = addr;
			server.port = parseInt(port, 10);
		});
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
			const line = buffered.slice(0, end);
			buffered = buffered.slice(end + 1);
			for (const command of line.split(';')) {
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
		let behaviour: { droppedCommands: Set<string>; addrDelay: number };
		let haproxy: HAProxy;
		let close: () => void;

		beforeEach(async () => {
			behaviour = { droppedCommands: new Set(), addrDelay: 0 };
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
			({ haproxy, close } = await startFakeHAProxy(servers, behaviour));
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

		describe('.getServerState()', () => {
			it("should resolve with the server's fields", async () => {
				const state = await haproxy.getServerState('vpn-workers/vpn2');
				expect(state).to.include({
					be_name: 'vpn-workers',
					srv_name: 'vpn2',
					srv_addr: '127.0.0.1',
					srv_port: '10000',
					srv_admin_state: '5',
				});
			});

			it("should resolve with undefined for a server haproxy doesn't list", async () => {
				expect(await haproxy.getServerState('vpn-workers/vpn3')).to.equal(
					undefined,
				);
			});

			it("should reject with haproxy's response for a backend it doesn't list", async () => {
				let err;
				try {
					await haproxy.getServerState('other-backend/vpn1');
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'haproxy didn\'t list the servers of backend other-backend (haproxy said: "Can\'t find backend.")',
				);
			});
		});

		describe('.getServerStates()', () => {
			it("should resolve with the fields of each of the backend's servers by name", async () => {
				const states = await haproxy.getServerStates('vpn-workers');
				expect(Array.from(states.keys())).to.deep.equal(['vpn1', 'vpn2']);
				expect(states.get('vpn1')).to.include({
					be_name: 'vpn-workers',
					srv_name: 'vpn1',
					srv_port: '10000',
					srv_admin_state: '5',
				});
			});

			it("should reject with haproxy's response for a backend it doesn't list", async () => {
				let err;
				try {
					await haproxy.getServerStates('other-backend');
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'haproxy didn\'t list the servers of backend other-backend (haproxy said: "Can\'t find backend.")',
				);
			});
		});

		describe('isServerReady()', () => {
			it('should be true only for a ready server, not one in maintenance or drain mode', async () => {
				servers.get('vpn-workers/vpn1')!.state = 'ready';
				servers.get('vpn-workers/vpn2')!.state = 'drain';
				const states = await haproxy.getServerStates('vpn-workers');
				expect(isServerReady(states.get('vpn1')!)).to.equal(true);
				expect(isServerReady(states.get('vpn2')!)).to.equal(false);
				servers.get('vpn-workers/vpn2')!.state = 'maint';
				const maint = await haproxy.getServerStates('vpn-workers');
				expect(isServerReady(maint.get('vpn2')!)).to.equal(false);
			});

			it('should be false for a missing or malformed admin state', () => {
				expect(isServerReady({})).to.equal(false);
				expect(isServerReady({ srv_admin_state: '-' })).to.equal(false);
			});
		});

		describe('.register() verification', () => {
			it('should wait for haproxy to apply the address change', async () => {
				behaviour.addrDelay = 200;
				await haproxy.register('vpn-workers/vpn2', 10002);
				expect(servers.get('vpn-workers/vpn2')).to.deep.equal({
					addr: '127.0.0.1',
					port: 10002,
					state: 'ready',
				});
			});

			it('should reject with an AbortError once the signal is aborted', async () => {
				behaviour.droppedCommands.add(
					'set server vpn-workers/vpn2 state ready',
				);
				const controller = new AbortController();
				const registering = haproxy.register('vpn-workers/vpn2', 10002, {
					signal: controller.signal,
				});
				await setTimeout(100);
				controller.abort();
				let err;
				try {
					await registering;
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.name).to.equal('AbortError');
			});

			it('should stop checking once the check signal is aborted', async () => {
				behaviour.droppedCommands.add(
					'set server vpn-workers/vpn2 state ready',
				);
				const controller = new AbortController();
				const registering = haproxy.register('vpn-workers/vpn2', 10002, {
					checkSignal: controller.signal,
				});
				await setTimeout(100);
				controller.abort();
				const start = performance.now();
				let err;
				try {
					await registering;
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.name).to.equal('AbortError');
				// Without the abort it would keep checking for another ~500ms
				expect(performance.now() - start).to.be.lessThan(200);
			});

			it('should still run the commands when the check signal is aborted while sending them', async () => {
				const controller = new AbortController();
				const registering = haproxy.register('vpn-workers/vpn2', 10002, {
					checkSignal: controller.signal,
				});
				controller.abort();
				let err;
				try {
					await registering;
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.name).to.equal('AbortError');
				// It rejected only once haproxy had run both commands, so none can land after a later one
				expect(servers.get('vpn-workers/vpn2')).to.deep.equal({
					addr: '127.0.0.1',
					port: 10002,
					state: 'ready',
				});
			});

			it("should reject if haproxy didn't make the server ready", async () => {
				behaviour.droppedCommands.add(
					'set server vpn-workers/vpn2 state ready',
				);
				let err;
				try {
					await haproxy.register('vpn-workers/vpn2', 10002);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.match(
					/^haproxy server vpn-workers\/vpn2 isn't ready at 127\.0\.0\.1:10002 after registering it .*"srv_admin_state":"5"/,
				);
			});

			it("should reject if haproxy didn't set the address", async () => {
				behaviour.droppedCommands.add(
					'set server vpn-workers/vpn2 addr 127.0.0.1 port 10002',
				);
				let err;
				try {
					await haproxy.register('vpn-workers/vpn2', 10002);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.match(/"srv_port":"10000"/);
			});

			it("should reject if haproxy doesn't know the server", async () => {
				let err;
				try {
					await haproxy.register('vpn-workers/vpn3', 10003);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'haproxy server vpn-workers/vpn3 isn\'t ready at 127.0.0.1:10003 after registering it (haproxy said: "No such server.\\n\\nNo such server."; server state: undefined)',
				);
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
