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
import { z } from 'zod';

import { getPassthrough } from './index.ts';
import { BALENA_API_INTERNAL_HOST, VPN_AUTH_CACHE_TIMEOUT } from './config.ts';
import { pooledRequest } from './request.ts';

// The username and password come from the client.
// The username is a device uuid, as used in the API url path, so it must be exactly that format
// (32 or 62 lowercase hex characters, as the API enforces)
const deviceUuid = z.compile(
	z.string().regex(/^[a-f0-9]{32}(?:[a-f0-9]{30})?$/),
);
// The password is sent as a bearer token, so it must be valid in a header
const apiKey = z.compile(z.string().regex(/^[\x21-\x7e]+$/));

/** Returned by `checkDeviceAuth` for a username that isn't a valid device uuid */
export const INVALID_USERNAME = 'invalid-username';
/** Returned by `checkDeviceAuth` for a valid device uuid with a password that isn't a valid api key */
export const INVALID_PASSWORD = 'invalid-password';

export type DeviceAuthResult =
	number | typeof INVALID_USERNAME | typeof INVALID_PASSWORD;

/** The log message for a `checkDeviceAuth` result other than 200 */
export const authFailureMessage = (
	result: DeviceAuthResult,
	username: string | undefined,
) => {
	switch (result) {
		case INVALID_USERNAME:
			// Don't log the username as it isn't a valid uuid and comes from the client
			return 'AUTH FAIL: Invalid username.';
		case INVALID_PASSWORD:
			return `AUTH FAIL: Invalid API key for ${username}`;
		default:
			return `AUTH FAIL: API Authentication failed for ${username}`;
	}
};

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
			`${BALENA_API_INTERNAL_HOST}/services/vpn/auth/${encodeURIComponent(username)}`,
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
 * status code (200 when authorised), or `INVALID_USERNAME`/`INVALID_PASSWORD` without asking the
 * API when they aren't a valid device uuid and api key. Rejects if the API couldn't be asked.
 */
export const checkDeviceAuth = async (
	username: string,
	password: string,
): Promise<DeviceAuthResult> => {
	if (!deviceUuid.safeParse(username).success) {
		return INVALID_USERNAME;
	}
	if (!apiKey.safeParse(password).success) {
		return INVALID_PASSWORD;
	}
	try {
		return await $checkDeviceAuth(username, password);
	} catch (err) {
		if (err instanceof ExpectedAuthError) {
			return err.statusCode;
		}
		throw err;
	}
};
