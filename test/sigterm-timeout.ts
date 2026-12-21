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
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const fixture = new URL('./fixtures/print-sigterm-timeout.ts', import.meta.url);

// Resolves the SIGTERM timeout and drain budget in a fresh process, as config.ts reads the environment on import
const resolveConfig = async (env: Record<string, string>) => {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[fileURLToPath(fixture)],
		{
			env: {
				VPN_INSTANCE_COUNT: '1',
				DEFAULT_VERBOSE_LOGS: 'false',
				BALENA_API_HOST: 'api.balena.example',
				VPN_SERVICE_API_KEY: 'test_vpn_key',
				...env,
			},
		},
	);
	return JSON.parse(stdout) as { timeout: number; drain: number };
};

export default () => {
	describe('SIGTERM timeout', function () {
		// Each test starts a Node process
		this.timeout(10_000);

		it('should default to 120 seconds', async () => {
			const { timeout } = await resolveConfig({});
			expect(timeout).to.equal(120_000);
		});

		it('should read SIGTERM_TIMEOUT_MS in milliseconds', async () => {
			const { timeout } = await resolveConfig({ SIGTERM_TIMEOUT_MS: '90500' });
			expect(timeout).to.equal(90_500);
		});

		it('should fall back to DEFAULT_SIGTERM_TIMEOUT in seconds', async () => {
			const { timeout } = await resolveConfig({
				DEFAULT_SIGTERM_TIMEOUT: '1800',
			});
			expect(timeout).to.equal(1_800_000);
		});

		it('should prefer SIGTERM_TIMEOUT_MS over DEFAULT_SIGTERM_TIMEOUT', async () => {
			const { timeout } = await resolveConfig({
				SIGTERM_TIMEOUT_MS: '1790000',
				DEFAULT_SIGTERM_TIMEOUT: '1800',
			});
			expect(timeout).to.equal(1_790_000);
		});

		it('should treat an empty SIGTERM_TIMEOUT_MS as unset', async () => {
			const { timeout } = await resolveConfig({
				SIGTERM_TIMEOUT_MS: '',
				DEFAULT_SIGTERM_TIMEOUT: '30',
			});
			expect(timeout).to.equal(30_000);
		});

		it('should leave the last 5 seconds of the timeout for exiting', async () => {
			const { drain } = await resolveConfig({ SIGTERM_TIMEOUT_MS: '1800000' });
			expect(drain).to.equal(1_795_000);
		});

		it('should leave half of a timeout shorter than 10 seconds for exiting', async () => {
			const { drain } = await resolveConfig({ SIGTERM_TIMEOUT_MS: '6000' });
			expect(drain).to.equal(3_000);
		});

		it('should refuse a timeout too short to exit within', async () => {
			let err: Error | undefined;
			try {
				await resolveConfig({ SIGTERM_TIMEOUT_MS: '4999' });
			} catch (e) {
				err = e;
			}
			expect(err).to.be.instanceOf(Error);
			expect(err?.message).to.match(/SIGTERM_TIMEOUT_MS must be at least 5000/);
		});
	});
};
