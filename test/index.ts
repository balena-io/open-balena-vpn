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

import 'mocha';
import authTests from './auth.ts';
import connectProxyTests from './connect-proxy/index.ts';
import serviceTests from './service.ts';
import shutdownTests from './shutdown.ts';
import sigtermTimeoutTests from './sigterm-timeout.ts';
import utilsTests from './utils/index.ts';
import telemetryTests from './telemetry.ts';
import throttlingTests from './throttling.ts';
import tracingTests from './tracing.ts';
import vpnClientsTests from './vpn-clients.ts';
import { startMockApi, stopMockApi } from './mock-api.ts';

before(async () => {
	await startMockApi();
});

after(async () => {
	await stopMockApi();
});

describe('auth', () => {
	authTests();
});
describe('connect-proxy', () => {
	connectProxyTests();
});
describe('service', () => {
	serviceTests();
});
describe('utils', () => {
	utilsTests();
});
describe('shutdown', () => {
	shutdownTests();
});
describe('sigterm-timeout', () => {
	sigtermTimeoutTests();
});
describe('telemetry', () => {
	telemetryTests();
});
describe('throttling', () => {
	throttlingTests();
});
describe('tracing', () => {
	tracingTests();
});
describe('vpn clients', () => {
	vpnClientsTests();
});
