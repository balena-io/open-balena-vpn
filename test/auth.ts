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

import { checkDeviceAuth } from '../src/utils/auth.ts';
import { apiHostname, mockApi } from './mock-api.ts';

export default () => {
	describe('checkDeviceAuth', () => {
		let authEndpoint: MockedEndpoint;

		before(async () => {
			authEndpoint = await mockApi
				.forGet(/^\/services\/vpn\/auth\/[^/?]*$/)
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
	});
};
