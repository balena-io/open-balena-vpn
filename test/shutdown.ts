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
import { setTimeout } from 'node:timers/promises';

import { drainAll, flushAll } from '../src/utils/shutdown.ts';

const drainedAfter = (ms: number) => ({
	drain: async () => {
		await setTimeout(ms);
	},
});
const neverDrains = { drain: () => new Promise<void>(() => undefined) };

export default () => {
	describe('drainAll()', () => {
		it('should resolve with true straight away when there is nothing to drain', async () => {
			expect(await drainAll([], 60_000)).to.equal(true);
		});

		it('should resolve with true once every worker has drained, without waiting for the timeout', async () => {
			const start = performance.now();
			expect(
				await drainAll([drainedAfter(10), drainedAfter(50)], 60_000),
			).to.equal(true);
			expect(performance.now() - start).to.be.lessThan(5_000);
		});

		it('should treat a worker whose drain failed as drained', async () => {
			const failing = { drain: () => Promise.reject(new Error('failed')) };
			expect(await drainAll([failing, drainedAfter(10)], 60_000)).to.equal(
				true,
			);
		});

		it('should resolve with false at the timeout when a worker is still draining', async () => {
			const start = performance.now();
			expect(await drainAll([drainedAfter(10), neverDrains], 200)).to.equal(
				false,
			);
			expect(performance.now() - start).to.be.at.least(190);
		});
	});

	describe('flushAll()', () => {
		it('should resolve once every flusher has finished, without waiting for the timeout', async () => {
			let flushed = 0;
			const start = performance.now();
			await flushAll(
				[
					async () => {
						await setTimeout(10);
						flushed++;
					},
					async () => {
						await setTimeout(50);
						flushed++;
					},
				],
				60_000,
			);
			expect(flushed).to.equal(2);
			expect(performance.now() - start).to.be.lessThan(5_000);
		});

		it('should run the other flushers when one throws or rejects', async () => {
			let flushed = false;
			await flushAll(
				[
					() => {
						throw new Error('threw');
					},
					() => Promise.reject(new Error('rejected')),
					() => {
						flushed = true;
					},
				],
				60_000,
			);
			expect(flushed).to.equal(true);
		});

		it('should resolve at the timeout when a flusher is still running', async () => {
			const start = performance.now();
			await flushAll([() => new Promise<void>(() => undefined)], 200);
			expect(performance.now() - start).to.be.at.least(190);
		});
	});
};
