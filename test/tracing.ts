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
import { context, propagation, trace } from '@opentelemetry/api';
import { node } from '@opentelemetry/sdk-node';
import { expect } from 'chai';

import { DeviceSessions } from '../src/utils/device-sessions.ts';
import { getLogger } from '../src/utils/index.ts';
import { Netmask } from '../src/utils/netmask.ts';
import { ClientEnv, VpnManager } from '../src/utils/openvpn.ts';
import { VpnClients } from '../src/vpn-clients.ts';
import { apiHostname, mockApi } from './mock-api.ts';

export default () => {
	describe('requests made for openvpn notifications', function () {
		// The disconnect is reported at least 1s after the connect
		this.timeout(10 * 1000);

		before(() => {
			// Loading src/utils/errors.ts makes Sentry register its own, which the service avoids by
			// registering its own first, and the first to register wins
			trace.disable();
			context.disable();
			propagation.disable();
			// Only what's needed to create and pass on trace contexts, without exporting any spans
			new node.NodeTracerProvider().register();
		});

		after(() => {
			trace.disable();
			context.disable();
			propagation.disable();
		});

		it('should pass a trace context on to the api', async () => {
			const uuid = 'f'.repeat(32);
			const traceparents: Record<string, unknown> = {};
			const { promise: disconnectReported, resolve: onDisconnectReported } =
				Promise.withResolvers<undefined>();
			const { promise: connectReported, resolve: onConnectReported } =
				Promise.withResolvers<undefined>();
			await mockApi
				.forGet(`/services/vpn/auth/${uuid}`)
				.forHostname(apiHostname)
				.thenCallback(({ headers }) => {
					traceparents.auth = headers.traceparent;
					return { statusCode: 200, body: 'OK' };
				});
			for (const [event, onReported] of [
				['connect', onConnectReported],
				['disconnect', onDisconnectReported],
			] as const) {
				await mockApi
					.forPost(`/services/vpn/client-${event}`)
					.forHostname(apiHostname)
					.withBodyIncluding(uuid)
					.thenCallback(({ headers }) => {
						traceparents[event] = headers.traceparent;
						onReported(undefined);
						return { statusCode: 200, body: 'OK' };
					});
			}

			const logger = getLogger('vpn', 1, 1);
			const manager = new VpnManager(
				1,
				0,
				{ host: '127.0.0.1', port: 0 },
				new Netmask('10.240.0.0', 24),
			);
			const { promise: authorised, resolve: onAuthorised } =
				Promise.withResolvers<undefined>();
			manager.exec = (command) => {
				expect(command).to.equal('client-auth-nt 1 0');
				onAuthorised(undefined);
				return Promise.resolve('SUCCESS: client-auth command succeeded');
			};
			const clients = new VpnClients(
				manager,
				1,
				new DeviceSessions(1, logger),
				logger,
			);
			const env = new ClientEnv();
			env.add('username', uuid);
			env.add('password', 'key');
			manager.emit('client:connect', 1, 0, env);
			await authorised;
			manager.emit('client:established', 1, env);
			await connectReported;
			clients.close();
			await disconnectReported;

			for (const event of ['auth', 'connect', 'disconnect']) {
				expect(traceparents[event], event).to.match(
					/^00-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}$/,
				);
			}
			expect(new Set(Object.values(traceparents)).size).to.equal(3);
		});
	});
};
