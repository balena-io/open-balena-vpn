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
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import 'mocha';
import { Agent } from 'undici';

import type { HAProxy } from '../../src/utils/haproxy.ts';
import {
	checkHealth,
	type HealthCheckedWorker,
	pingHandler,
} from '../../src/utils/health.ts';

// srv_admin_state of a server that is `disabled` in the config (SRV_ADMF_CMAINT) for each state
const ADMIN_STATES = { maint: '5', ready: '4', drain: '12' };

const worker = (server: string, ready: boolean): HealthCheckedWorker => ({
	isReady: () => ready,
	haproxyServer: `vpn-workers/${server}`,
});

/** A stand-in for haproxy that lists the servers of `vpn-workers` in the given states */
const fakeHAProxy = (
	states: Record<string, keyof typeof ADMIN_STATES>,
): Pick<HAProxy, 'getServerStates'> & { calls: number } => {
	const fake = {
		calls: 0,
		getServerStates: (backend: string) => {
			fake.calls++;
			if (backend !== 'vpn-workers') {
				return Promise.reject(new Error(`unexpected backend ${backend}`));
			}
			return Promise.resolve(
				new Map(
					Object.entries(states).map(([srvName, state]) => [
						srvName,
						{
							be_name: backend,
							srv_name: srvName,
							srv_admin_state: ADMIN_STATES[state],
						},
					]),
				),
			);
		},
	};
	return fake;
};

export default () => {
	describe('checkHealth()', () => {
		it('should be healthy while draining, with every server in drain mode', async () => {
			const haproxy = fakeHAProxy({ vpn1: 'drain', vpn2: 'drain' });
			expect(
				await checkHealth({
					draining: true,
					workers: [worker('vpn1', true), worker('vpn2', true)],
					haproxy,
				}),
			).to.equal(undefined);
			expect(haproxy.calls).to.equal(0);
		});

		it('should be unhealthy with every server in drain mode when not draining', async () => {
			expect(
				await checkHealth({
					draining: false,
					workers: [worker('vpn1', true), worker('vpn2', true)],
					haproxy: fakeHAProxy({ vpn1: 'drain', vpn2: 'drain' }),
				}),
			).to.equal('no running openvpn instance has a ready haproxy server');
		});

		it('should be healthy if one running openvpn has a ready server', async () => {
			expect(
				await checkHealth({
					draining: false,
					workers: [worker('vpn1', false), worker('vpn2', true)],
					haproxy: fakeHAProxy({ vpn1: 'maint', vpn2: 'ready' }),
				}),
			).to.equal(undefined);
		});

		it('should be unhealthy if no openvpn is running, without asking haproxy', async () => {
			const haproxy = fakeHAProxy({ vpn1: 'ready', vpn2: 'ready' });
			expect(
				await checkHealth({
					draining: false,
					workers: [worker('vpn1', false), worker('vpn2', false)],
					haproxy,
				}),
			).to.equal('no openvpn instance is running');
			expect(haproxy.calls).to.equal(0);
		});

		it('should be unhealthy if only a stopped openvpn has a ready server', async () => {
			expect(
				await checkHealth({
					draining: false,
					workers: [worker('vpn1', false), worker('vpn2', true)],
					haproxy: fakeHAProxy({ vpn1: 'ready', vpn2: 'maint' }),
				}),
			).to.equal('no running openvpn instance has a ready haproxy server');
		});

		it("should be unhealthy if haproxy doesn't list the running openvpn's server", async () => {
			expect(
				await checkHealth({
					draining: false,
					workers: [worker('vpn2', true)],
					haproxy: fakeHAProxy({ vpn1: 'ready' }),
				}),
			).to.equal('no running openvpn instance has a ready haproxy server');
		});

		it('should reject if haproxy fails', async () => {
			let err;
			try {
				await checkHealth({
					draining: false,
					workers: [worker('vpn1', true)],
					haproxy: {
						getServerStates: () =>
							Promise.reject(new Error('connect ENOENT /run/haproxy.sock')),
					},
				});
			} catch (e) {
				err = e;
			}
			expect(err).to.be.instanceOf(Error);
			expect(err.message).to.equal('connect ENOENT /run/haproxy.sock');
		});
	});

	describe('pingHandler()', () => {
		let draining: boolean;
		let haproxy: Pick<HAProxy, 'getServerStates'>;
		let logs: string[];
		let url: string;
		let close: () => void;
		// Bypass the mock API's global proxy dispatcher, which would also proxy loopback requests
		let dispatcher: Agent;

		before(() => {
			dispatcher = new Agent();
		});

		after(async () => {
			await dispatcher.close();
		});

		beforeEach(async () => {
			draining = false;
			haproxy = fakeHAProxy({ vpn1: 'ready' });
			logs = [];
			const app = express();
			app.get(
				'/ping',
				pingHandler({
					isDraining: () => draining,
					workers: [worker('vpn1', true)],
					haproxy: {
						getServerStates: (backend, signal) =>
							haproxy.getServerStates(backend, signal),
					},
					logger: {
						warning: (message: string) => logs.push(`warning: ${message}`),
						notice: (message: string) => logs.push(`notice: ${message}`),
					},
					timeout: 50,
				}),
			);
			const server = app.listen(0, '127.0.0.1');
			await once(server, 'listening');
			url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping`;
			close = () => server.close();
		});

		afterEach(() => {
			close();
		});

		it('should respond 200 OK when healthy, also to HEAD, without logging', async () => {
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(200);
			expect(await res.text()).to.equal('OK');
			expect(
				(await fetch(url, { method: 'HEAD', dispatcher })).status,
			).to.equal(200);
			expect(logs).to.deep.equal([]);
		});

		it('should respond 200 OK while draining, with every server in drain mode', async () => {
			draining = true;
			haproxy = fakeHAProxy({ vpn1: 'drain' });
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(200);
			expect(await res.text()).to.equal('OK');
		});

		it('should respond 503 with the reason, logging only when the health changes', async () => {
			haproxy = fakeHAProxy({ vpn1: 'drain' });
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(503);
			expect(await res.text()).to.equal(
				'no running openvpn instance has a ready haproxy server',
			);
			expect((await fetch(url, { dispatcher })).status).to.equal(503);
			haproxy = fakeHAProxy({ vpn1: 'ready' });
			expect((await fetch(url, { dispatcher })).status).to.equal(200);
			expect((await fetch(url, { dispatcher })).status).to.equal(200);
			expect(logs).to.deep.equal([
				'warning: unhealthy: no running openvpn instance has a ready haproxy server',
				'notice: healthy',
			]);
		});

		it("should respond 503 without haproxy's error, which is only logged", async () => {
			haproxy = {
				getServerStates: () =>
					Promise.reject(new Error('connect ENOENT /run/haproxy.sock')),
			};
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(503);
			expect(await res.text()).to.equal('failed to check haproxy');
			expect(logs).to.deep.equal([
				'warning: unhealthy: failed to check haproxy: connect ENOENT /run/haproxy.sock',
			]);
		});

		it("should respond 503 once the timeout passes if haproxy doesn't answer", async () => {
			haproxy = {
				getServerStates: (_backend, signal) =>
					new Promise((_resolve, reject) => {
						signal!.addEventListener('abort', () => {
							reject(signal!.reason as Error);
						});
					}),
			};
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(503);
			expect(await res.text()).to.equal('failed to check haproxy');
			expect(logs).to.have.length(1);
			expect(logs[0]).to.match(
				/^warning: unhealthy: failed to check haproxy: /,
			);
		});
	});
};
