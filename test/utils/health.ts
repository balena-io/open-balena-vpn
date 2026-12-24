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
import { setTimeout } from 'node:timers/promises';
import 'mocha';
import { Agent } from 'undici';

import type { HAProxy } from '../../src/utils/haproxy.ts';
import {
	checkHealth,
	checkReadiness,
	type HealthCheckedWorker,
	pingHandler,
	readyHandler,
	shareServerStates,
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

	describe('shareServerStates()', () => {
		type ServerStates = Map<string, Record<string, string>>;

		/** A stand-in for haproxy whose queries stay pending until settled by hand */
		const pendingHAProxy = () => {
			const queries: Array<{
				backend: string;
				signal: AbortSignal | undefined;
				resolve: (states: ServerStates) => void;
				reject: (err: Error) => void;
			}> = [];
			const haproxy: Pick<HAProxy, 'getServerStates'> = {
				getServerStates: (backend, signal) =>
					new Promise((resolve, reject) => {
						queries.push({ backend, signal, resolve, reject });
						signal?.addEventListener('abort', () => {
							reject(signal.reason as Error);
						});
					}),
			};
			return { haproxy, queries };
		};

		it('should share one query between concurrent calls', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, {
				maxAge: 1000,
				timeout: 1000,
			});
			const first = shared.getServerStates('vpn-workers');
			const second = shared.getServerStates('vpn-workers');
			expect(queries).to.have.length(1);
			const states: ServerStates = new Map();
			queries[0].resolve(states);
			expect(await first).to.equal(states);
			expect(await second).to.equal(states);
		});

		it('should reuse a result until maxAge after it settled, then query again', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, { maxAge: 50, timeout: 1000 });
			const first = shared.getServerStates('vpn-workers');
			// Settling late shows that maxAge counts from when the query settled, not started
			await setTimeout(60);
			const states: ServerStates = new Map();
			queries[0].resolve(states);
			expect(await first).to.equal(states);
			expect(await shared.getServerStates('vpn-workers')).to.equal(states);
			expect(queries).to.have.length(1);
			await setTimeout(60);
			const third = shared.getServerStates('vpn-workers');
			expect(queries).to.have.length(2);
			const newStates: ServerStates = new Map();
			queries[1].resolve(newStates);
			expect(await third).to.equal(newStates);
		});

		it('should reuse a failure until maxAge after it settled', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, {
				maxAge: 1000,
				timeout: 1000,
			});
			const first = shared.getServerStates('vpn-workers');
			queries[0].reject(new Error('connect ENOENT /run/haproxy.sock'));
			for (const result of [first, shared.getServerStates('vpn-workers')]) {
				let err;
				try {
					await result;
				} catch (e) {
					err = e;
				}
				expect(err).to.have.property(
					'message',
					'connect ENOENT /run/haproxy.sock',
				);
			}
			expect(queries).to.have.length(1);
		});

		it('should query each backend separately', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, {
				maxAge: 1000,
				timeout: 1000,
			});
			const results = [
				shared.getServerStates('vpn-workers'),
				shared.getServerStates('other'),
			];
			expect(queries.map(({ backend }) => backend)).to.deep.equal([
				'vpn-workers',
				'other',
			]);
			queries[0].resolve(new Map());
			queries[1].resolve(new Map());
			await Promise.all(results);
		});

		it('should give the shared query its own timeout', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, { maxAge: 1000, timeout: 20 });
			let err;
			try {
				await shared.getServerStates('vpn-workers');
			} catch (e) {
				err = e;
			}
			expect(queries[0].signal?.aborted).to.equal(true);
			expect(err).to.have.property('name', 'TimeoutError');
		});

		it("should stop waiting when a caller's signal aborts, without affecting the others", async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, {
				maxAge: 1000,
				timeout: 1000,
			});
			const controller = new AbortController();
			const aborted = shared.getServerStates('vpn-workers', controller.signal);
			const other = shared.getServerStates('vpn-workers');
			controller.abort(new Error('gave up'));
			let err;
			try {
				await aborted;
			} catch (e) {
				err = e;
			}
			expect(err).to.have.property('message', 'gave up');
			expect(queries[0].signal?.aborted).to.equal(false);
			const states: ServerStates = new Map();
			queries[0].resolve(states);
			expect(await other).to.equal(states);
		});

		it('should reject straight away for a signal that has already aborted', async () => {
			const { haproxy, queries } = pendingHAProxy();
			const shared = shareServerStates(haproxy, {
				maxAge: 1000,
				timeout: 1000,
			});
			let err;
			try {
				await shared.getServerStates(
					'vpn-workers',
					AbortSignal.abort(new Error('already gave up')),
				);
			} catch (e) {
				err = e;
			}
			expect(err).to.have.property('message', 'already gave up');
			queries[0].resolve(new Map());
		});
	});

	describe('checkReadiness()', () => {
		it('should not be ready while draining, without asking haproxy', async () => {
			const haproxy = fakeHAProxy({ vpn1: 'ready' });
			expect(
				await checkReadiness({
					draining: true,
					workers: [worker('vpn1', true)],
					haproxy,
				}),
			).to.equal('draining');
			expect(haproxy.calls).to.equal(0);
		});

		it('should be ready if one running openvpn has a ready server', async () => {
			expect(
				await checkReadiness({
					draining: false,
					workers: [worker('vpn1', false), worker('vpn2', true)],
					haproxy: fakeHAProxy({ vpn1: 'maint', vpn2: 'ready' }),
				}),
			).to.equal(undefined);
		});

		it('should not be ready when unhealthy', async () => {
			expect(
				await checkReadiness({
					draining: false,
					workers: [worker('vpn1', true)],
					haproxy: fakeHAProxy({ vpn1: 'drain' }),
				}),
			).to.equal('no running openvpn instance has a ready haproxy server');
		});
	});

	describe('pingHandler() and readyHandler()', () => {
		let draining: boolean;
		let haproxy: Pick<HAProxy, 'getServerStates'>;
		let logs: string[];
		let url: string;
		let readyUrl: string;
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
			const options = {
				isDraining: () => draining,
				workers: [worker('vpn1', true)],
				haproxy: {
					getServerStates: (backend: string, signal?: AbortSignal) =>
						haproxy.getServerStates(backend, signal),
				},
				logger: {
					warning: (message: string) => logs.push(`warning: ${message}`),
					notice: (message: string) => logs.push(`notice: ${message}`),
				},
				timeout: 50,
			};
			const app = express();
			app.get('/ping', pingHandler(options));
			app.get('/ready', readyHandler(options));
			const server = app.listen(0, '127.0.0.1');
			await once(server, 'listening');
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			url = `${base}/ping`;
			readyUrl = `${base}/ready`;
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

		it('should respond 200 OK when ready, also to HEAD, without logging', async () => {
			const res = await fetch(readyUrl, { dispatcher });
			expect(res.status).to.equal(200);
			expect(await res.text()).to.equal('OK');
			expect(
				(await fetch(readyUrl, { method: 'HEAD', dispatcher })).status,
			).to.equal(200);
			expect(logs).to.deep.equal([]);
		});

		it('should respond 200 OK to /ping but 503 to /ready while draining, with every server in drain mode', async () => {
			draining = true;
			haproxy = fakeHAProxy({ vpn1: 'drain' });
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(200);
			expect(await res.text()).to.equal('OK');
			const readyRes = await fetch(readyUrl, { dispatcher });
			expect(readyRes.status).to.equal(503);
			expect(await readyRes.text()).to.equal('draining');
			expect((await fetch(readyUrl, { dispatcher })).status).to.equal(503);
			expect(logs).to.deep.equal(['notice: not ready: draining']);
		});

		it('should respond 503 to /ready with the reason, logging notices only when readiness changes', async () => {
			haproxy = fakeHAProxy({ vpn1: 'drain' });
			const res = await fetch(readyUrl, { dispatcher });
			expect(res.status).to.equal(503);
			expect(await res.text()).to.equal(
				'no running openvpn instance has a ready haproxy server',
			);
			expect((await fetch(readyUrl, { dispatcher })).status).to.equal(503);
			haproxy = fakeHAProxy({ vpn1: 'ready' });
			expect((await fetch(readyUrl, { dispatcher })).status).to.equal(200);
			expect((await fetch(readyUrl, { dispatcher })).status).to.equal(200);
			expect(logs).to.deep.equal([
				'notice: not ready: no running openvpn instance has a ready haproxy server',
				'notice: ready',
			]);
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

		it('should treat a check as draining if draining started while it queried haproxy', async () => {
			haproxy = {
				getServerStates: async (backend, signal) => {
					// SIGTERM arrives and puts every server into drain mode mid-query
					draining = true;
					return await fakeHAProxy({ vpn1: 'drain' }).getServerStates(
						backend,
						signal,
					);
				},
			};
			const res = await fetch(url, { dispatcher });
			expect(res.status).to.equal(200);
			expect(await res.text()).to.equal('OK');
			draining = false;
			const readyRes = await fetch(readyUrl, { dispatcher });
			expect(readyRes.status).to.equal(503);
			expect(await readyRes.text()).to.equal('draining');
			expect(logs).to.deep.equal(['notice: not ready: draining']);
		});

		it('should ignore changes from a check that finished after a later one', async () => {
			let finishSlowCheck!: () => void;
			const slowCheckStarted = new Promise<void>((resolve) => {
				haproxy = {
					getServerStates: (backend, signal) => {
						// The first check gets the earlier state, but only once a later check has finished
						haproxy = fakeHAProxy({ vpn1: 'ready' });
						resolve();
						return new Promise((resolveStates) => {
							finishSlowCheck = () => {
								resolveStates(
									fakeHAProxy({ vpn1: 'drain' }).getServerStates(
										backend,
										signal,
									),
								);
							};
						});
					},
				};
			});
			const slow = fetch(url, { dispatcher });
			await slowCheckStarted;
			expect((await fetch(url, { dispatcher })).status).to.equal(200);
			finishSlowCheck();
			expect((await slow).status).to.equal(503);
			expect(logs).to.deep.equal([]);
		});
	});
};
