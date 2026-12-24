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

import { setTimeout } from 'node:timers/promises';

/**
 * Drains every worker at once. Resolves with true as soon as all have finished, whether they
 * succeeded or failed, or with false if some are still draining after `timeoutMs`.
 */
export const drainAll = async (
	workers: Array<{ drain: () => Promise<unknown> }>,
	timeoutMs: number,
): Promise<boolean> => {
	const timer = new AbortController();
	try {
		return await Promise.race([
			Promise.allSettled(workers.map((worker) => worker.drain())).then(
				() => true,
			),
			setTimeout(timeoutMs, false, { signal: timer.signal }),
		]);
	} finally {
		timer.abort();
	}
};

/**
 * Runs the flushers, such as the ones for Sentry and OpenTelemetry, at once and resolves when they
 * have all finished, whether they succeeded or failed, or after `timeoutMs`, as an exporter
 * that can't reach its collector keeps retrying for much longer.
 */
export const flushAll = async (
	flushers: Array<() => unknown>,
	timeoutMs: number,
): Promise<void> => {
	const timer = new AbortController();
	try {
		await Promise.race([
			// Promise.try, so that a flusher that throws synchronously can't skip the others
			Promise.allSettled(flushers.map((flush) => Promise.try(flush))),
			setTimeout(timeoutMs, undefined, { signal: timer.signal }),
		]);
	} finally {
		timer.abort();
	}
};
