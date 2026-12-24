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
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// The fixture records a span and a metric
const fixture = new URL('./fixtures/record-span.ts', import.meta.url);

// Runs the fixture in a fresh process with a local OTLP collector, resolving with the requests the
// collector got by the time the process had shut the SDK down
const collectedRequests = async (env: Record<string, string>) => {
	const requests: string[] = [];
	const collector = http.createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		req.resume();
		res.end('{}');
	});
	collector.listen(0, '127.0.0.1');
	await once(collector, 'listening');
	try {
		const { port } = collector.address() as AddressInfo;
		await promisify(execFile)(process.execPath, [fileURLToPath(fixture)], {
			env: {
				OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
				// Longer than the test, so that only the shutdown can send what was batched
				OTEL_BSP_SCHEDULE_DELAY: '600000',
				...env,
			},
		});
	} finally {
		collector.close();
		collector.closeAllConnections();
	}
	return requests;
};

export default () => {
	describe('OpenTelemetry shutdown', function () {
		// Each test starts a Node process that loads the SDK
		this.timeout(10_000);

		it('should not record traces or send metrics by default', async () => {
			expect(await collectedRequests({})).to.deep.equal([]);
		});

		it('should not record traces when OTEL_TRACES_SAMPLER is empty', async () => {
			expect(
				await collectedRequests({ OTEL_TRACES_SAMPLER: '' }),
			).to.deep.equal([]);
		});

		it('should not record traces when OTEL_TRACES_SAMPLER is blank', async () => {
			expect(
				await collectedRequests({ OTEL_TRACES_SAMPLER: ' ' }),
			).to.deep.equal([]);
		});

		it('should send the recorded traces, and no metrics, when OTEL_TRACES_SAMPLER is set', async () => {
			expect(
				await collectedRequests({ OTEL_TRACES_SAMPLER: 'always_on' }),
			).to.deep.equal(['POST /v1/traces']);
		});
	});
};
