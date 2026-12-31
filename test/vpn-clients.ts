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

import 'mocha';
import { metrics } from '@balena/node-metrics-gatherer';
import { expect } from 'chai';
import { once } from 'node:events';
import net from 'node:net';
import readline from 'node:readline';
import { setTimeout } from 'node:timers/promises';

import { DeviceSessions } from '../src/utils/device-sessions.ts';
import { getLogger } from '../src/utils/index.ts';
import { Metrics, observeSessionBitrates } from '../src/utils/metrics.ts';
import { Netmask } from '../src/utils/netmask.ts';
import { VpnManager } from '../src/utils/openvpn.ts';
import { VpnClients } from '../src/vpn-clients.ts';
import { apiHostname, mockApi } from './mock-api.ts';

const DELAY_ON_AUTH_FAIL = 300;
const RECONNECT_DELAY = 200;

/** A `status 3` reply listing these clients, whose usernames are `UNDEF` until they've sent them */
const statusReply = (
	clients: Array<{ clientId: number; uuid: string; address: string }>,
) =>
	[
		'TITLE\tOpenVPN 2.6.14',
		...clients.map(({ clientId, uuid, address }) =>
			[
				'CLIENT_LIST',
				uuid,
				'10.0.0.1:1234',
				address,
				'',
				'100',
				'200',
				'2026-12-21 11:00:00',
				'1766314800',
				uuid,
				`${clientId}`,
				'0',
				'AES-256-GCM',
			].join('\t'),
		),
		'END',
		'',
	].join('\r\n');

// Results are cached per username and password, so each test uses its own device
let lastDevice = 0x100;
const nextUuid = () => (lastDevice++).toString(16).padStart(32, '0');

/** The lines of a `>CLIENT:` notification */
const notification = (header: string, env: Record<string, string> = {}) =>
	[
		`>CLIENT:${header}`,
		...Object.entries(env).map(([key, value]) => `>CLIENT:ENV,${key}=${value}`),
		'>CLIENT:ENV,END',
		'',
	].join('\r\n');

/** The value of a counter or gauge, or of a histogram's `_count` or `_sum` */
const metricValue = async (
	name: string,
	suffix: '' | '_count' | '_sum' = '',
) => {
	const values = (await metrics.getMetric(name)?.get())?.values ?? [];
	const sample = values.find(
		(value) =>
			('metricName' in value ? value.metricName : name) === `${name}${suffix}`,
	);
	return sample?.value ?? 0;
};

export default () => {
	describe('VpnClients', function () {
		this.timeout(10 * 1000);

		let server: net.Server;
		let connection: net.Socket;
		let manager: VpnManager;
		let clients: VpnClients;
		/** The `setConnected` calls made by `DeviceSessions` */
		let reported: Array<[string, boolean]>;
		/** The command lines the fake management interface has received */
		let commands: AsyncIterator<string>;
		const nextCommand = async () => (await commands.next()).value as string;

		/** Asserts that nothing was sent for a while, by checking that a marker command is next */
		const expectNoCommand = async (ms: number) => {
			await setTimeout(ms);
			const marker = manager.exec('version 3');
			expect(await nextCommand()).to.equal('version 3');
			connection.write('SUCCESS: version 3\r\n');
			await marker;
		};

		/** Answers the next command, which must be `command`, with SUCCESS */
		const answer = async (command: string) => {
			expect(await nextCommand()).to.equal(command);
			connection.write(
				`SUCCESS: ${command.split(' ')[0]} command succeeded\r\n`,
			);
		};

		/** Mocks the API's answer to a device's auth check */
		const mockAuth = (uuid: string, statusCode: number) =>
			mockApi
				.forGet(`/services/vpn/auth/${uuid}`)
				.forHostname(apiHostname)
				.thenReply(statusCode, statusCode === 200 ? 'OK' : '');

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
			reported = [];
			const logger = getLogger('vpn', 1, 1);
			clients = new VpnClients(
				manager,
				1,
				new DeviceSessions(1, logger, (uuid, _serviceId, connected) => {
					reported.push([uuid, connected]);
				}),
				logger,
				{
					delayOnAuthFail: DELAY_ON_AUTH_FAIL,
					reconnectAttempts: 2,
					reconnectDelay: RECONNECT_DELAY,
				},
			);
		});

		afterEach(async () => {
			clients.close();
			connection.destroy();
			if (server.listening) {
				server.close();
				await once(server, 'close');
			}
		});

		/** Drops the management connection, and returns once the client has reconnected */
		const dropConnection = async () => {
			const closed = new Promise((resolve) => {
				manager.once('manager:close', resolve);
			});
			const reconnected = once(server, 'connection') as Promise<[net.Socket]>;
			connection.destroy();
			await closed;
			return async () => {
				[connection] = await reconnected;
				commands = readline
					.createInterface({ input: connection })
					[Symbol.asyncIterator]();
				await answer('env-filter 2');
				await answer('bytecount 60');
				expect(await nextCommand()).to.equal('status 3');
			};
		};

		it('should authorise a device the API accepts, and report it connected until it disconnects', async () => {
			const uuid = nextUuid();
			const auth = await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,1,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 1 0');
			const [request] = await auth.getSeenRequests();
			expect(request.headers.authorization).to.equal('Bearer key');

			connection.write(notification('ESTABLISHED,1', { username: uuid }));
			await expectNoCommand(0);
			expect(reported).to.deep.equal([[uuid, true]]);
			expect(clients.clientIds()).to.deep.equal([1]);

			connection.write(
				notification('DISCONNECT,1', {
					bytes_received: '10',
					bytes_sent: '20',
					time_duration: '30',
				}),
			);
			await expectNoCommand(0);
			expect(reported).to.deep.equal([
				[uuid, true],
				[uuid, false],
			]);
			expect(clients.clientIds()).to.deep.equal([]);
		});

		it('should deny a device the API rejects after the delay', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 401);
			const start = Date.now();
			connection.write(
				notification('CONNECT,2,0', { username: uuid, password: 'key' }),
			);
			await answer('client-deny 2 0 "auth failed"');
			expect(Date.now() - start).to.be.at.least(DELAY_ON_AUTH_FAIL);
			expect(reported).to.deep.equal([]);
		});

		it('should not deny a device that disconnected during the delay', async () => {
			const uuid = nextUuid();
			const auth = await mockAuth(uuid, 401);
			connection.write(
				notification('CONNECT,3,0', { username: uuid, password: 'key' }),
			);
			while ((await auth.getSeenRequests()).length === 0) {
				await setTimeout(10);
			}
			connection.write(notification('DISCONNECT,3'));
			await expectNoCommand(DELAY_ON_AUTH_FAIL + 200);
		});

		it('should deny a device at once if the API could not be asked', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 500);
			const start = Date.now();
			connection.write(
				notification('CONNECT,4,0', { username: uuid, password: 'key' }),
			);
			await answer('client-deny 4 0 "auth failed"');
			expect(Date.now() - start).to.be.below(DELAY_ON_AUTH_FAIL);
		});

		const invalidCredentials: Record<string, Record<string, string>> = {
			'an invalid username': { username: 'not-a-uuid', password: 'key' },
			'no password': { username: '0'.repeat(32) },
		};
		for (const [name, env] of Object.entries(invalidCredentials)) {
			it(`should deny ${name} after the delay without asking the API`, async () => {
				const auth = await mockApi
					.forGet(/\/services\/vpn\/auth\/(?:not-a-uuid|0{32})$/)
					.forHostname(apiHostname)
					.thenReply(200, 'OK');
				const start = Date.now();
				connection.write(notification('CONNECT,5,0', env));
				await answer('client-deny 5 0 "auth failed"');
				expect(Date.now() - start).to.be.at.least(DELAY_ON_AUTH_FAIL);
				expect(await auth.getSeenRequests()).to.have.lengthOf(0);
			});
		}

		it('should deny a client that sends its username or password more than once, without asking the API', async () => {
			// With env-filter above 0 the client's peer info comes first, and can repeat any key
			const victim = nextUuid();
			const attacker = nextUuid();
			const auth = await mockApi
				.forGet(new RegExp(`^/services/vpn/auth/(?:${victim}|${attacker})$`))
				.forHostname(apiHostname)
				.thenReply(200, 'OK');
			connection.write(
				[
					'>CLIENT:CONNECT,6,0',
					`>CLIENT:ENV,username=${attacker}`,
					'>CLIENT:ENV,password=attacker-key',
					`>CLIENT:ENV,username=${victim}`,
					'>CLIENT:ENV,password=wrong',
					'>CLIENT:ENV,END',
					'',
				].join('\r\n'),
			);
			await answer('client-deny 6 0 "auth failed"');
			expect(await auth.getSeenRequests()).to.have.lengthOf(0);
		});

		it('should answer a REAUTH with its own key id, without another session', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,7,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 7 0');
			connection.write(notification('ESTABLISHED,7', { username: uuid }));
			connection.write(
				notification('REAUTH,7,1', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 7 1');
			expect(reported).to.deep.equal([[uuid, true]]);
			expect(clients.clientIds()).to.deep.equal([7]);
		});

		it('should keep a device connected until its last session disconnects', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			for (const clientId of [8, 9]) {
				connection.write(
					notification(`CONNECT,${clientId},0`, {
						username: uuid,
						password: 'key',
					}),
				);
				await answer(`client-auth-nt ${clientId} 0`);
				connection.write(
					notification(`ESTABLISHED,${clientId}`, { username: uuid }),
				);
			}
			connection.write(notification('DISCONNECT,8'));
			await expectNoCommand(0);
			expect(reported).to.deep.equal([
				[uuid, true],
				[uuid, true],
			]);
			connection.write(notification('DISCONNECT,9'));
			await expectNoCommand(0);
			expect(reported).to.deep.equal([
				[uuid, true],
				[uuid, true],
				[uuid, false],
			]);
		});

		it('should ignore a client that connects without being authorised here', async () => {
			connection.write(
				notification('ESTABLISHED,10', { username: nextUuid() }),
			);
			await expectNoCommand(0);
			expect(reported).to.deep.equal([]);
			expect(clients.clientIds()).to.deep.equal([]);
		});

		it("should still answer a client's earlier key once it renegotiates, and connect it as the device it was authorised as", async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,60,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 60 0');
			// The first key's approval is enough for it to connect, before the second key is answered
			connection.write(
				notification('CONNECT,60,1', { username: uuid, password: 'key' }) +
					notification('ESTABLISHED,60', { username: uuid }),
			);
			await answer('client-auth-nt 60 1');
			expect(reported).to.deep.equal([[uuid, true]]);
			expect(clients.clientIds()).to.deep.equal([60]);
		});

		it("should not answer a connected client's later key once it disconnects", async () => {
			const uuid = nextUuid();
			await mockApi
				.forGet(`/services/vpn/auth/${uuid}`)
				.forHostname(apiHostname)
				.thenCallback(({ headers }) =>
					headers.authorization === 'Bearer key'
						? { statusCode: 200, body: 'OK' }
						: { statusCode: 401 },
				);
			connection.write(
				notification('CONNECT,63,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 63 0');
			connection.write(
				notification('CONNECT,63,1', { username: uuid, password: 'wrong' }) +
					notification('ESTABLISHED,63', { username: uuid }),
			);
			await expectNoCommand(0);
			expect(clients.clientIds()).to.deep.equal([63]);
			connection.write(notification('DISCONNECT,63'));
			await expectNoCommand(DELAY_ON_AUTH_FAIL + 200);
			expect(clients.clientIds()).to.deep.equal([]);
		});

		it("should deny each of a rejected client's keys, unless it disconnects", async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 401);
			connection.write(
				notification('CONNECT,61,0', { username: uuid, password: 'key' }) +
					notification('CONNECT,61,1', { username: uuid, password: 'key' }),
			);
			await answer('client-deny 61 0 "auth failed"');
			await answer('client-deny 61 1 "auth failed"');

			connection.write(
				notification('CONNECT,62,0', { username: uuid, password: 'key' }) +
					notification('CONNECT,62,1', { username: uuid, password: 'key' }) +
					notification('DISCONNECT,62'),
			);
			await expectNoCommand(DELAY_ON_AUTH_FAIL + 200);
		});

		it('should drop every session and pending decision once closed', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,11,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 11 0');
			connection.write(notification('ESTABLISHED,11', { username: uuid }));
			const rejected = nextUuid();
			const auth = await mockAuth(rejected, 401);
			connection.write(
				notification('CONNECT,12,0', { username: rejected, password: 'key' }),
			);
			while ((await auth.getSeenRequests()).length === 0) {
				await setTimeout(10);
			}
			clients.close();
			expect(reported).to.deep.equal([
				[uuid, true],
				[uuid, false],
			]);
			expect(clients.clientIds()).to.deep.equal([]);
			await expectNoCommand(DELAY_ON_AUTH_FAIL + 200);
		});

		it('should reconnect after losing the management connection, and catch up with what it missed', async () => {
			clients.watchConnection(() => {
				expect.fail('should have reconnected');
			});
			const gone = nextUuid();
			const missed = nextUuid();
			await mockAuth(gone, 200);
			await mockAuth(missed, 200);
			connection.write(
				notification('CONNECT,20,0', { username: gone, password: 'key' }),
			);
			await answer('client-auth-nt 20 0');
			connection.write(notification('ESTABLISHED,20', { username: gone }));
			connection.write(
				notification('CONNECT,21,0', { username: missed, password: 'key' }),
			);
			await answer('client-auth-nt 21 0');

			const reconnected = await dropConnection();
			// Meanwhile client 20 disconnected, client 21 connected and client 22 asked to be authorised
			await reconnected();
			connection.write(
				statusReply([
					{ clientId: 21, uuid: missed, address: '100.64.0.21' },
					{ clientId: 22, uuid: nextUuid(), address: '' },
				]),
			);
			await answer('client-kill 22');
			expect(reported).to.deep.equal([
				[gone, true],
				[gone, false],
				[missed, true],
			]);
			expect(clients.clientIds()).to.deep.equal([21]);
		});

		it('should send a decision that it could not send while disconnected once it has reconnected', async () => {
			clients.watchConnection(() => {
				expect.fail('should have reconnected');
			});
			const uuid = nextUuid();
			const { promise: answered, resolve: answerAuth } =
				Promise.withResolvers<undefined>();
			const { promise: requested, resolve: onRequest } =
				Promise.withResolvers<undefined>();
			await mockApi
				.forGet(`/services/vpn/auth/${uuid}`)
				.forHostname(apiHostname)
				.thenCallback(async () => {
					onRequest(undefined);
					await answered;
					return { statusCode: 200, body: 'OK' };
				});
			connection.write(
				notification('CONNECT,30,0', { username: uuid, password: 'key' }),
			);
			await requested;
			const reconnected = await dropConnection();
			// Decided while disconnected, well before reconnecting
			answerAuth(undefined);
			await reconnected();
			connection.write(statusReply([{ clientId: 30, uuid, address: '' }]));
			await answer('client-auth-nt 30 0');
			connection.write(notification('ESTABLISHED,30', { username: uuid }));
			await expectNoCommand(0);
			expect(reported).to.deep.equal([[uuid, true]]);
		});

		/** A client in the reply to `status 3` */
		const listed = (
			clientId: number,
			username: string,
			virtualAddress: string,
		) => ({
			clientId,
			commonName: username,
			virtualAddress,
			bytesReceived: 0,
			bytesSent: 0,
			username,
		});

		it('should disconnect a connected client that was not authorised here', async () => {
			clients.reconcile([listed(40, nextUuid(), '100.64.0.40')]);
			await answer('client-kill 40');
			expect(reported).to.deep.equal([]);
		});

		it('should not disconnect a denied client that openvpn has not closed yet', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 401);
			connection.write(
				notification('CONNECT,43,0', { username: uuid, password: 'key' }),
			);
			await answer('client-deny 43 0 "auth failed"');
			await expectNoCommand(0);
			clients.reconcile([listed(43, uuid, '')]);
			await expectNoCommand(0);

			// Forgotten once it disconnects
			connection.write(notification('DISCONNECT,43'));
			await expectNoCommand(0);
			clients.reconcile([listed(43, uuid, '')]);
			await answer('client-kill 43');
		});

		it('should not disconnect a client that is still in its handshake', async () => {
			clients.reconcile([listed(41, 'UNDEF', '')]);
			await expectNoCommand(0);
		});

		it('should not disconnect a connected client that is listed without an address', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,42,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 42 0');
			connection.write(notification('ESTABLISHED,42', { username: uuid }));
			await expectNoCommand(0);
			clients.reconcile([listed(42, uuid, '')]);
			await expectNoCommand(0);
			expect(clients.clientIds()).to.deep.equal([42]);
		});

		it('should handle the notifications read just after the status reply once it has caught up', async () => {
			clients.watchConnection(() => {
				expect.fail('should have reconnected');
			});
			const gone = nextUuid();
			const late = nextUuid();
			await mockAuth(gone, 200);
			await mockAuth(late, 200);
			connection.write(
				notification('CONNECT,50,0', { username: gone, password: 'key' }),
			);
			await answer('client-auth-nt 50 0');
			connection.write(notification('ESTABLISHED,50', { username: gone }));
			const reconnected = await dropConnection();
			await reconnected();
			// Client 50 disconnects and client 51 asks to be authorised just after the status reply
			connection.write(
				statusReply([{ clientId: 50, uuid: gone, address: '100.64.0.50' }]) +
					notification('DISCONNECT,50') +
					notification('CONNECT,51,0', { username: late, password: 'key' }),
			);
			await answer('client-auth-nt 51 0');
			expect(reported).to.deep.equal([
				[gone, true],
				[gone, false],
			]);
		});

		it('should give up if it cannot reconnect', async () => {
			const { promise: lost, resolve: onLost } =
				Promise.withResolvers<undefined>();
			let lostCount = 0;
			clients.watchConnection(() => {
				lostCount++;
				onLost(undefined);
				return false;
			});
			server.close();
			const start = Date.now();
			connection.destroy();
			await lost;
			expect(Date.now() - start).to.be.at.least(2 * RECONNECT_DELAY);
			await setTimeout(3 * RECONNECT_DELAY);
			expect(lostCount).to.equal(1);
		});

		it('should keep trying to reconnect for as long as it is told to, and then catch up', async () => {
			const uuid = nextUuid();
			await mockAuth(uuid, 200);
			connection.write(
				notification('CONNECT,70,0', { username: uuid, password: 'key' }),
			);
			await answer('client-auth-nt 70 0');
			connection.write(notification('ESTABLISHED,70', { username: uuid }));
			await expectNoCommand(0);

			const { port } = server.address() as net.AddressInfo;
			const { promise: lostTwice, resolve: onLostTwice } =
				Promise.withResolvers<undefined>();
			let lostCount = 0;
			clients.watchConnection(() => {
				lostCount++;
				if (lostCount === 2) {
					onLostTwice(undefined);
				}
				return true;
			});
			const serverClosed = once(server, 'close');
			server.close();
			const reconnected = await dropConnection();
			await serverClosed;
			await lostTwice;
			expect(reported).to.deep.equal([[uuid, true]]);

			// The client disconnected meanwhile
			server.listen(port, '127.0.0.1');
			await reconnected();
			connection.write(statusReply([]));
			await expectNoCommand(0);
			expect(reported).to.deep.equal([
				[uuid, true],
				[uuid, false],
			]);
		});

		describe('session metrics', () => {
			beforeEach(() => {
				// Drop any bitrate samples and values left by earlier tests
				observeSessionBitrates();
				metrics.reset();
			});

			/** Authorises a client and connects it */
			const connectClient = async (clientId: number, uuid: string) => {
				await mockAuth(uuid, 200);
				connection.write(
					notification(`CONNECT,${clientId},0`, {
						username: uuid,
						password: 'key',
					}),
				);
				await answer(`client-auth-nt ${clientId} 0`);
				connection.write(
					notification(`ESTABLISHED,${clientId}`, { username: uuid }),
				);
				await expectNoCommand(0);
			};

			const disconnectClient = async (
				clientId: number,
				env?: Record<string, string>,
			) => {
				connection.write(notification(`DISCONNECT,${clientId}`, env));
				await expectNoCommand(0);
			};

			const byteCount = async (
				clientId: number,
				received: number,
				sent: number,
			) => {
				connection.write(`>BYTECOUNT_CLI:${clientId},${received},${sent}\r\n`);
				await expectNoCommand(0);
			};

			const bytes = async () => [
				await metricValue(Metrics.RxBytes),
				await metricValue(Metrics.TxBytes),
			];

			const devices = async () => [
				await metricValue(Metrics.OnlineDevices),
				await metricValue(Metrics.TotalDevices),
			];

			it('should count a device as online once, and each of its sessions in the total', async () => {
				const uuid = nextUuid();
				await connectClient(80, uuid);
				await connectClient(81, uuid);
				expect(await devices()).to.deep.equal([1, 2]);

				await disconnectClient(80);
				expect(await devices()).to.deep.equal([1, 2]);

				await disconnectClient(81);
				expect(await devices()).to.deep.equal([0, 2]);
			});

			it("should count a session's bytes once, from its bytecounts and then its disconnect", async () => {
				await connectClient(82, nextUuid());
				await byteCount(82, 100, 200);
				expect(await bytes()).to.deep.equal([100, 200]);
				await byteCount(82, 150, 260);
				expect(await bytes()).to.deep.equal([150, 260]);

				await disconnectClient(82, {
					bytes_received: '180',
					bytes_sent: '300',
				});
				expect(await bytes()).to.deep.equal([180, 300]);
			});

			it('should record how long a session lasted when it disconnects', async () => {
				await connectClient(83, nextUuid());
				await disconnectClient(83, { time_duration: '30' });

				expect(await metricValue(Metrics.SessionDuration, '_count')).to.equal(
					1,
				);
				expect(await metricValue(Metrics.SessionDuration, '_sum')).to.equal(30);
			});

			it("should record a device's average bitrate across its sessions", async () => {
				const uuid = nextUuid();
				const [start] = process.hrtime();
				await connectClient(84, uuid);
				await connectClient(87, uuid);
				// Bitrates are measured over whole seconds, so this is at least 2 of them
				await setTimeout(2100);
				await byteCount(84, 1000, 2000);
				await byteCount(87, 1000, 2000);
				const elapsed = process.hrtime()[0] - start;

				observeSessionBitrates();

				expect(await metricValue(Metrics.SessionRxBitrate, '_count')).to.equal(
					1,
				);
				expect(await metricValue(Metrics.SessionTxBitrate, '_count')).to.equal(
					1,
				);
				const rx = await metricValue(Metrics.SessionRxBitrate, '_sum');
				// The average of the two, each being 8000 bits over 2 to `elapsed` seconds
				expect(rx)
					.to.be.at.least(8000 / elapsed)
					.and.at.most(4000);
				expect(await metricValue(Metrics.SessionTxBitrate, '_sum')).to.equal(
					2 * rx,
				);
			});

			it('should count only the later bytes of a session whose ESTABLISHED was lost', async () => {
				const uuid = nextUuid();
				await mockAuth(uuid, 200);
				connection.write(
					notification('CONNECT,88,0', { username: uuid, password: 'key' }),
				);
				await answer('client-auth-nt 88 0');
				// Until the reply has been read, reconciling would send the decision again
				await expectNoCommand(0);
				clients.reconcile([
					{
						...listed(88, uuid, '100.64.0.88'),
						bytesReceived: 100,
						bytesSent: 200,
					},
				]);

				await byteCount(88, 150, 260);

				expect(await bytes()).to.deep.equal([50, 60]);
			});

			it('should count rejected credentials as auth failures, but not API errors', async () => {
				const rejected = nextUuid();
				await mockAuth(rejected, 401);
				const failed = nextUuid();
				await mockAuth(failed, 500);

				connection.write(
					notification('CONNECT,85,0', { username: rejected, password: 'key' }),
				);
				await answer('client-deny 85 0 "auth failed"');
				connection.write(
					notification('CONNECT,86,0', { username: failed, password: 'key' }),
				);
				await answer('client-deny 86 0 "auth failed"');

				expect(await metricValue(Metrics.AuthFailures)).to.equal(1);
			});
		});
	});
};
