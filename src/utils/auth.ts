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

import memoize from 'memoizee';

import { getPassthrough } from './index.ts';
import { BALENA_API_INTERNAL_HOST, VPN_AUTH_CACHE_TIMEOUT } from './config.ts';
import { pooledRequest } from './request.ts';

class ExpectedAuthError extends Error {
	public statusCode: number;
	constructor(statusCode: number) {
		super();
		this.statusCode = statusCode;
	}
}

const $checkDeviceAuth = memoize(
	async (username: string, password: string) => {
		const { status: statusCode } = await pooledRequest(
			`${BALENA_API_INTERNAL_HOST}/services/vpn/auth/${username}`,
			getPassthrough(`Bearer ${password}`),
		);
		if ([200, 401, 403].includes(statusCode)) {
			return statusCode;
		}
		if (statusCode === 503) {
			// 503 is an expected error code but we don't want to cache it, so we throw a special error that will not be cached
			// but will be caught and and have the actual status code returned to the client so it can do normal failure handling
			// (eg delaying to reduce load).
			throw new ExpectedAuthError(statusCode);
		}
		throw new Error(`Unexpected status code from the API: ${statusCode}`);
	},
	{
		maxAge: VPN_AUTH_CACHE_TIMEOUT,
		primitive: true,
		promise: true,
	},
);

/**
 * Checks a device's credentials with the API, caching the result, and resolves with the API's
 * status code (200 when authorised). Rejects if the API couldn't be asked.
 */
export const checkDeviceAuth = async (username: string, password: string) => {
	try {
		return await $checkDeviceAuth(username, password);
	} catch (err) {
		if (err instanceof ExpectedAuthError) {
			return err.statusCode;
		}
		throw err;
	}
};
