/*
	Copyright (C) 2018 Balena Ltd.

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

import '../src/init-instrumentation.ts';

import Bluebird from 'bluebird';
import * as chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import http from 'http';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import type { CompletedRequest } from 'mockttp';
import vpnClient from 'openvpn-client';
import { ProxyAgent } from 'undici';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

chai.use(chaiAsPromised);
const { expect } = chai;

import { service } from '../src/utils/service.ts';
import { VpnManager } from '../src/utils/openvpn.ts';
import { DeviceSessions } from '../src/utils/device-sessions.ts';
import { getLogger } from '../src/utils/index.ts';
import { HAProxy, isServerReady } from '../src/utils/haproxy.ts';
import { Netmask } from '../src/utils/netmask.ts';

import proxyWorker from '../src/proxy-worker.ts';
import { VpnWorker } from '../src/vpn-worker.ts';
import {
	DELAY_ON_AUTH_FAIL,
	VPN_BASE_IP,
	VPN_BASE_MASK,
	VPN_BASE_PORT,
	VPN_HAPROXY_SOCKET,
	VPN_INSTANCE_SUBNET_BITMASK,
} from '../src/utils/config.ts';
import { optionalVar } from '@balena/env-parsing';
import { apiHostname, mockApi, startMockApi, stopMockApi } from './mock-api.ts';

const vpnHost = optionalVar('VPN_HOST', '127.0.0.1');
const vpnPort = optionalVar('VPN_PORT', '443');
const caCertPath = optionalVar('CA_CERT_PATH', '/etc/openvpn/ca.crt');

let instance: typeof service;
let vpnWorker: VpnWorker;

// VPN usernames are device uuids, which the api requires to be 32 (or 62) lowercase hex characters
const user2 = '00000000000000000000000000000002';
const user3 = '00000000000000000000000000000003';
const user4 = '00000000000000000000000000000004';
const user5 = '00000000000000000000000000000005';

const vpnDefaultOpts = [
	'--client',
	'--remote',
	vpnHost,
	vpnPort,
	'--ca',
	caCertPath,
	'--dev',
	'tun',
	'--proto',
	'tcp-client',
	'--comp-lzo',
	'--verb',
	'3',
];

const expectTraceParent = (headers: CompletedRequest['headers']) => {
	// Check that we are forwarding the traceparent header
	expect(headers).to.have.property('traceparent').that.is.a('string');
};

const jsonOrTextResponse = (body: string | object) =>
	typeof body === 'string'
		? { statusCode: 200, body }
		: { statusCode: 200, json: body };

// `@opentelemetry/instrumentation-http` starts a (rooted, if there's no active
// span) span for every outgoing request and injects its own traceparent header
// regardless of application intent - nock never exercised this because it fully
// intercepted requests before they reached the instrumented http module, so
// those calls never carried a traceparent even where the app didn't add one
// itself. Going through a real proxy (mockttp) exercises the instrumented path
// for real, so a traceparent is always present here; only the header this app's
// own `getPassthrough()` adds is worth asserting on.
const checkTraceParentReturningBody =
	(body: string | object) => (req: CompletedRequest) => {
		expectTraceParent(req.headers);
		return jsonOrTextResponse(body);
	};

before(async () => {
	await startMockApi();
});

after(async () => {
	await stopMockApi();
	vpnWorker?.stop();
});

// Registers the mock rule and waits for it to be active before returning,
// since (unlike nock) mockttp rule registration is asynchronous - the
// caller must await this before triggering the real openvpn event that
// will hit it. Returns a thunk rather than the event promise itself,
// since returning a promise directly from an async function makes the
// caller's `await` chain onto it too - which would block here, before
// the real event that resolves it has even been triggered.
async function prepareEvent(
	name: string,
	uuid: string,
): Promise<() => Promise<Record<string, unknown>>> {
	let resolveEvent!: (body: Record<string, unknown>) => void;
	const eventPromise = new Promise<Record<string, unknown>>((resolve) => {
		resolveEvent = resolve;
	});

	await mockApi
		.forPost(`/services/vpn/client-${name}`)
		.forHostname(apiHostname)
		.matching(async (req) =>
			new RegExp(`"uuids":.*"${uuid}"`).test((await req.body.getText()) ?? ''),
		)
		.once()
		.thenCallback(async (req) => {
			expectTraceParent(req.headers);
			resolveEvent((await req.body.getJson<Record<string, unknown>>())!);
			return { statusCode: 200, body: 'OK' };
		});

	return () => eventPromise;
}

describe('vpn worker', function () {
	this.timeout(30 * 1000);

	before(async () => {
		await mockApi
			.forPost('/v7/service_instance')
			.forHostname(apiHostname)
			.once()
			.thenJson(200, {
				id: Math.floor(1 + Math.random() * 1023),
			});
	});

	it('should resolve true when ready', async () => {
		instance = await service.register();
		vpnWorker = new VpnWorker(
			1,
			instance.getId(),
			new DeviceSessions(instance.getId(), getLogger('vpn', instance.getId())),
		);
		await vpnWorker.start();
	});

	it('should serve the management interface on a socket that only root can reach', async () => {
		const dir = await fs.promises.lstat('/run/openvpn-management');
		expect(dir.isDirectory()).to.equal(true);
		expect(dir.uid).to.equal(0);
		expect(dir.mode % 0o1000).to.equal(0o700);
		const socket = await fs.promises.lstat(
			'/run/openvpn-management/server-1.sock',
		);
		expect(socket.isSocket()).to.equal(true);
	});

	it('should restart openvpn when it exits', async () => {
		const pid = vpnWorker.pid();
		expect(pid).to.be.a('number');
		const started = once(vpnWorker, 'started');
		process.kill(pid!, 'SIGKILL');
		await started;
		expect(vpnWorker.pid()).to.be.a('number').that.does.not.equal(pid);
	});
});

describe('tunnel worker', () =>
	it('should startup successfully', () => {
		proxyWorker(instance.getId());
	}));

describe('VPN Events', function () {
	this.timeout(30 * 1000);

	before(async () => {
		await mockApi
			.forGet(`/services/vpn/auth/${user2}`)
			.forHostname(apiHostname)
			.once()
			.thenCallback(checkTraceParentReturningBody('OK'));
	});

	function verifyEvent(body: Record<string, unknown>) {
		expect(body).to.have.property('serviceId').that.equals(instance.getId());
		expect(body).to.have.property('uuids').that.deep.equals([user2]);
		expect(body).to.not.have.property('real_address');
		expect(body).to.not.have.property('virtual_address');
	}

	it('should send a client-connect event', async function () {
		this.client = vpnClient.create(vpnDefaultOpts);
		this.client.authenticate(user2, 'pass');
		const getEvent = await prepareEvent('connect', user2);
		await this.client.connect();
		verifyEvent(await getEvent());
	});

	it('should send a client-disconnect event', async function () {
		const getEvent = await prepareEvent('disconnect', user2);
		await this.client.disconnect();
		verifyEvent(await getEvent());
	});
});

describe('More than one client', function () {
	this.timeout(30 * 1000);

	before(async () => {
		await mockApi
			.forGet(/\/services\/vpn\/auth\/0{31}[23]$/)
			.forHostname(apiHostname)
			.twice()
			.thenReply(200, 'OK');
	});
	it('should connect two clients', async function () {
		this.client = vpnClient.create(vpnDefaultOpts);
		this.client.authenticate(user2, 'pass');

		this.anotherClient = vpnClient.create(vpnDefaultOpts);
		this.anotherClient.authenticate(user3, 'pass');
		await this.client.connect();
		return this.anotherClient.connect();
	});
	it('should disconnect two clients', async function () {
		await this.client.disconnect();
		return this.anotherClient.disconnect();
	});
});

describe('Invalid username', function () {
	this.timeout(DELAY_ON_AUTH_FAIL + 30 * 1000);

	it('should reject a username that is not a device uuid', async function () {
		const scope = await mockApi
			.forGet(/\/services\/vpn\/auth\/not-a-uuid/)
			.forHostname(apiHostname)
			.thenReply(200, 'OK');
		const client = vpnClient.create(vpnDefaultOpts);
		client.authenticate('not-a-uuid', 'pass');
		let output = '';
		client.on('data', (data: Buffer) => {
			output += data.toString();
		});
		let err;
		try {
			await client.connect();
		} catch (e) {
			err = e;
		}
		expect(err).to.not.equal(undefined);
		expect(output).to.include('AUTH_FAILED');
		expect(await scope.getSeenRequests()).to.have.lengthOf(0);
	});
});

describe('Lost management connection', function () {
	this.timeout(30 * 1000);

	it('should reconnect without restarting openvpn, and keep authorising clients', async function () {
		const user6 = '00000000000000000000000000000006';
		await mockApi
			.forGet(`/services/vpn/auth/${user6}`)
			.forHostname(apiHostname)
			.once()
			.thenReply(200, 'OK');
		const pid = vpnWorker.pid();
		// Private, as only this test needs to drop the connection
		await vpnWorker['vpn']!.disconnect();
		// It reconnects after 1s; a CONNECT sent before then would be lost, and the client disconnected
		await setTimeout(3000);
		const client = vpnClient.create(vpnDefaultOpts);
		client.authenticate(user6, 'pass');
		await client.connect();
		await client.disconnect();
		expect(vpnWorker.pid()).to.equal(pid);
	});
});

describe('VPN proxy', function () {
	this.timeout(30 * 1000);

	const vpnTest = async (
		credentials: { user: string; pass: string },
		func: () => any,
	): Promise<void> => {
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { 'Content-type': 'text/plain' });
			res.end('hello from 8080');
		});

		await Bluebird.using(
			vpnClient.connect(credentials, vpnDefaultOpts),
			async () => {
				await new Promise<void>((resolve) => server.listen(8080, resolve));
				await func();
				await new Promise<void>((resolve, reject) =>
					server.close((err) => {
						if (err) {
							reject(err);
						} else {
							resolve();
						}
					}),
				);
			},
		);
	};

	// Makes a request to `url` tunnelled through the VPN proxy via CONNECT
	const tunnelRequest = async (
		url: string,
		{
			proxy = 'http://localhost:3128',
			proxyHeaders,
		}: { proxy?: string; proxyHeaders?: Record<string, string> } = {},
	) => {
		const dispatcher = new ProxyAgent({
			uri: proxy,
			// undici only tunnels plain http requests via CONNECT when explicitly told to
			proxyTunnel: true,
			headers: proxyHeaders,
		});
		try {
			const response = await fetch(url, { dispatcher });
			return { status: response.status, body: await response.text() };
		} finally {
			await dispatcher.close();
		}
	};

	beforeEach(async () => {
		// The equivalent nock rule also matched `/services/vpn/client-(dis)?connect`
		// with a `common_name=user[345]` body regex, but `setConnected` posts a JSON
		// `{ uuids: [...] }` body that never contains that text, so it never matched
		// there either - dropped rather than ported as dead weight.
		await mockApi
			.forGet(/\/services\/vpn\/auth\/0{31}[345]$/)
			.forHostname(apiHostname)
			.once()
			.thenCallback(checkTraceParentReturningBody('OK'));
	});

	describe('web accessible device', () => {
		beforeEach(async () => {
			await mockApi
				.forGet('/v7/device(@id)')
				.forHostname(apiHostname)
				.withQuery({
					$select: 'id',
					$filter: 'is_connected_to_vpn',
					'@id': '1',
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 1,
							},
						],
					}),
				);

			await mockApi
				.forPost('/v7/device(uuid=@uuid)/canAccess')
				.forHostname(apiHostname)
				.withQuery({ '@uuid': "'deadbeef1'" })
				.withJsonBody({
					action: { or: ['tunnel-any', 'tunnel-8080'] },
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 1,
							},
						],
					}),
				);
		});

		it('should allow port 8080 without authentication (.balena)', async () => {
			await vpnTest({ user: user3, pass: 'pass' }, async () => {
				const response = await tunnelRequest(
					'http://deadbeef1.balena:8080/test',
				);
				expect(response).to.have.property('status').that.equals(200);
				expect(response)
					.to.have.property('body')
					.that.equals('hello from 8080');
			});
		});

		it('should allow port 8080 without authentication (.resin)', async () => {
			await vpnTest({ user: user3, pass: 'pass' }, async () => {
				const response = await tunnelRequest(
					'http://deadbeef1.resin:8080/test',
				);
				expect(response).to.have.property('status').that.equals(200);
				expect(response)
					.to.have.property('body')
					.that.equals('hello from 8080');
			});
		});
	});

	describe('tunnel forwarding', () => {
		beforeEach(async () => {
			await mockApi
				.forGet('/v7/device(@id)')
				.forHostname(apiHostname)
				.withQuery({
					$select: 'id',
					$filter: 'is_connected_to_vpn',
					'@id': '3',
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 3,
							},
						],
					}),
				);

			await mockApi
				.forPost('/v7/device(uuid=@uuid)/canAccess')
				.forHostname(apiHostname)
				.withQuery({ '@uuid': "'c0ffeec0ffeec0ffee'" })
				.withJsonBody({
					action: { or: ['tunnel-any', 'tunnel-8080'] },
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 3,
							},
						],
					}),
				);
		});

		it('should refuse to forward via itself', async () => {
			const scope = await mockApi
				.forGet('/v7/service_instance')
				.forHostname(apiHostname)
				.withQuery({
					$select: 'id,ip_address',
					$filter:
						"manages__device/any(d:d/uuid eq 'c0ffeec0ffeec0ffee' and d/is_connected_to_vpn)",
				})
				.once()
				.thenJson(200, {
					d: [{ id: instance.getId(), ip_address: '127.0.0.1' }],
				});

			await vpnTest(
				{ user: user3, pass: 'pass' },
				() =>
					expect(tunnelRequest('http://c0ffeec0ffeec0ffee.balena:8080/test')).to
						.eventually.be.rejected,
			);
			expect((await scope.getSeenRequests()).length).to.be.greaterThan(0);
		});

		it('should detect forward loops', async () => {
			const scope = await mockApi
				.forGet('/v7/service_instance')
				.forHostname(apiHostname)
				.withQuery({
					$select: 'id,ip_address',
					$filter:
						"manages__device/any(d:d/uuid eq 'c0ffeec0ffeec0ffee' and d/is_connected_to_vpn)",
				})
				.once()
				.thenJson(200, {
					d: [{ id: 0, ip_address: '127.0.0.1' }],
				});

			await vpnTest(
				{ user: user3, pass: 'pass' },
				() =>
					expect(
						tunnelRequest('http://c0ffeec0ffeec0ffee.balena:8080/test', {
							proxyHeaders: {
								Forwarded: `By=open-balena-vpn(${instance.getId()})`,
							},
						}),
					).to.eventually.be.rejected,
			);
			expect((await scope.getSeenRequests()).length).to.be.greaterThan(0);
		});
	});

	describe('not web accessible device', () => {
		beforeEach(async () => {
			await mockApi
				.forGet('/v7/device(@id)')
				.forHostname(apiHostname)
				.withQuery({
					$select: 'id',
					$filter: 'is_connected_to_vpn',
					'@id': '2',
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 2,
							},
						],
					}),
				);
		});

		it('should not allow port 8080 without authentication', async () => {
			const scope = await mockApi
				.forPost('/v7/device(uuid=@uuid)/canAccess')
				.forHostname(apiHostname)
				.withQuery({ '@uuid': "'deadbeef2'" })
				.withJsonBody({
					action: { or: ['tunnel-any', 'tunnel-8080'] },
				})
				.once()
				.thenCallback(checkTraceParentReturningBody({ d: [] }));

			await vpnTest(
				{ user: user4, pass: 'pass' },
				() =>
					expect(tunnelRequest('http://deadbeef2.balena:8080/test')).to
						.eventually.be.rejected,
			);
			expect((await scope.getSeenRequests()).length).to.be.greaterThan(0);
		});

		it('should allow port 8080 with authentication', async () => {
			const scope = await mockApi
				.forPost('/v7/device(uuid=@uuid)/canAccess')
				.forHostname(apiHostname)
				.withQuery({ '@uuid': "'deadbeef2'" })
				.withJsonBody({
					action: { or: ['tunnel-any', 'tunnel-8080'] },
				})
				.once()
				.thenCallback(
					checkTraceParentReturningBody({
						d: [
							{
								id: 2,
							},
						],
					}),
				);

			await vpnTest({ user: user5, pass: 'pass' }, async () => {
				const response = await tunnelRequest(
					'http://deadbeef2.balena:8080/test',
					{ proxy: 'http://BALENA_api:test_api_key@localhost:3128' },
				);
				expect(response).to.have.property('status').that.equals(200);
				expect(response)
					.to.have.property('body')
					.that.equals('hello from 8080');
				expect((await scope.getSeenRequests()).length).to.be.greaterThan(0);
			});
		});
	});
});

describe('orphaned openvpn', function () {
	this.timeout(30 * 1000);

	// A second instance, so that the worker's openvpn is left alone
	const instanceId = 2;
	const createManager = () =>
		new VpnManager(
			instanceId,
			VPN_BASE_PORT + instanceId,
			{ path: `/run/openvpn-management/server-${instanceId}.sock` },
			new Netmask(VPN_BASE_IP, VPN_BASE_MASK).split(
				VPN_INSTANCE_SUBNET_BITMASK,
			)[instanceId - 1],
		);
	const waitForExit = (vpn: VpnManager) =>
		new Promise<void>((resolve) => {
			vpn.once('process:exit', () => {
				resolve();
			});
		});
	const stop = async (vpn: VpnManager) => {
		const exited = waitForExit(vpn);
		vpn.stop();
		await exited;
	};

	it('should start after a killed openvpn left its pid file behind', async () => {
		const killed = createManager();
		await killed.start();
		const exited = waitForExit(killed);
		process.kill(killed.pid()!, 'SIGKILL');
		await exited;

		const vpn = createManager();
		try {
			await vpn.start();
		} finally {
			await stop(vpn);
		}
	});

	it('should wait for a running openvpn to exit before starting', async () => {
		const orphan = createManager();
		await orphan.start();
		let orphanExited = false;
		void waitForExit(orphan).then(() => {
			orphanExited = true;
		});

		const vpn = createManager();
		try {
			await vpn.start();
			expect(orphanExited).to.equal(true);
		} finally {
			await stop(vpn);
		}
	});

	it('should not signal a process that is not the openvpn of the pid file', async () => {
		// As if the pid in a stale pid file had been reused
		const other = spawn('sleep', ['30']);
		try {
			await fs.promises.writeFile(
				`/var/run/openvpn/server-${instanceId}.pid`,
				`${other.pid}\n`,
			);
			const vpn = createManager();
			try {
				await vpn.start();
			} finally {
				await stop(vpn);
			}
			expect(other.exitCode).to.equal(null);
			expect(other.signalCode).to.equal(null);
		} finally {
			other.kill('SIGKILL');
		}
	});
});

// Last, as the worker doesn't run openvpn any more after this
describe('vpn worker drain', function () {
	this.timeout(30 * 1000);

	it('should disconnect its clients and report them as disconnected', async () => {
		const user7 = '00000000000000000000000000000007';
		await mockApi
			.forGet(`/services/vpn/auth/${user7}`)
			.forHostname(apiHostname)
			.once()
			.thenReply(200, 'OK');
		const getConnect = await prepareEvent('connect', user7);
		const getDisconnect = await prepareEvent('disconnect', user7);
		const client = vpnClient.create(vpnDefaultOpts);
		client.authenticate(user7, 'pass');
		// Outside the try, as disconnect() never settles if openvpn has already exited
		await client.connect();
		try {
			// Reported first, as a disconnect before then could replace the connect report
			await getConnect();

			await vpnWorker.drain();

			// drain() carries on if haproxy refuses, so check that it didn't
			const state = await new HAProxy(VPN_HAPROXY_SOCKET).getServerState(
				vpnWorker.haproxyServer,
			);
			expect(isServerReady(state!)).to.equal(false);
			expect(await getDisconnect())
				.to.have.property('serviceId')
				.that.equals(instance.getId());
			expect(vpnWorker['clients']!.clientIds()).to.deep.equal([]);
		} finally {
			await client.disconnect();
		}
	});

	it('should not restart openvpn once drained', async () => {
		await vpnWorker.drain();
		const pid = vpnWorker.pid();
		expect(pid).to.be.a('number');
		process.kill(pid!, 'SIGKILL');
		while (vpnWorker.pid() != null) {
			await setTimeout(100);
		}
		// Long enough for a restart to have spawned openvpn again
		await setTimeout(3000);
		expect(vpnWorker.pid()).to.equal(undefined);
	});
});
