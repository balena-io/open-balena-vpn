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
import { expect } from 'chai';
import type { MockedEndpoint } from 'mockttp';

import {
	authFailureMessage,
	checkDeviceAuth,
	INVALID_PASSWORD,
	INVALID_USERNAME,
} from '../src/utils/auth.ts';
import { apiHostname, mockApi } from './mock-api.ts';

const invalidCredentials: Record<
	string,
	[string, string, typeof INVALID_USERNAME | typeof INVALID_PASSWORD]
> = {
	'an uppercase username': ['A'.repeat(32), 'key', INVALID_USERNAME],
	'a username that is too short': ['0'.repeat(31), 'key', INVALID_USERNAME],
	'a username between the uuid lengths': [
		'0'.repeat(33),
		'key',
		INVALID_USERNAME,
	],
	'a username with a slash': [`${'0'.repeat(31)}/`, 'key', INVALID_USERNAME],
	'a username with dots': ['..', 'key', INVALID_USERNAME],
	'a username with a query': [`${'0'.repeat(31)}?`, 'key', INVALID_USERNAME],
	'a username with a percent': [`${'0'.repeat(30)}%2`, 'key', INVALID_USERNAME],
	'an invalid username and password': ['..', '', INVALID_USERNAME],
	'an empty password': ['0'.repeat(32), '', INVALID_PASSWORD],
	'a password with a space': ['0'.repeat(32), 'k y', INVALID_PASSWORD],
	'a password not valid in a header': ['0'.repeat(32), 'k€y', INVALID_PASSWORD],
};

export default () => {
	describe('checkDeviceAuth', () => {
		let authEndpoint: MockedEndpoint;

		before(async () => {
			authEndpoint = await mockApi
				// Only the valid uuids below, as the first matching rule wins and other suites mock this
				// endpoint too. Invalid credentials would be requested at other paths, which no rule
				// matches, so checkDeviceAuth would throw
				.forGet(/^\/services\/vpn\/auth\/(?:0{31}|0{61})a$/)
				.forHostname(apiHostname)
				.thenReply(200, 'OK');
		});

		it('should check a device uuid and api key with the API', async () => {
			// Results are cached per username and password, so use credentials no other test uses
			const shortUuid = '0'.repeat(31) + 'a';
			const longUuid = '0'.repeat(61) + 'a';
			expect(await checkDeviceAuth(shortUuid, 'key!~')).to.equal(200);
			expect(await checkDeviceAuth(longUuid, 'key')).to.equal(200);
			const paths = (await authEndpoint.getSeenRequests()).map(
				({ path }) => path,
			);
			expect(paths).to.deep.equal([
				`/services/vpn/auth/${shortUuid}`,
				`/services/vpn/auth/${longUuid}`,
			]);
		});

		for (const [name, [username, password, result]] of Object.entries(
			invalidCredentials,
		)) {
			it(`should reject ${name} without asking the API`, async () => {
				const before = (await authEndpoint.getSeenRequests()).length;
				expect(await checkDeviceAuth(username, password)).to.equal(result);
				expect(await authEndpoint.getSeenRequests()).to.have.lengthOf(before);
			});
		}
	});

	describe('authFailureMessage', () => {
		const uuid = '0'.repeat(32);

		it('should not log an invalid username', () => {
			expect(authFailureMessage(INVALID_USERNAME, '../x')).to.equal(
				'AUTH FAIL: Invalid username.',
			);
		});

		it('should log the uuid for an invalid password', () => {
			expect(authFailureMessage(INVALID_PASSWORD, uuid)).to.equal(
				`AUTH FAIL: Invalid API key for ${uuid}`,
			);
		});

		it('should log the uuid when the API denies it', () => {
			expect(authFailureMessage(401, uuid)).to.equal(
				`AUTH FAIL: API Authentication failed for ${uuid}`,
			);
		});
	});
};
