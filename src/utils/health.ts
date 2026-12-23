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

import type { RequestHandler } from 'express';

import { type HAProxy, isServerReady } from './haproxy.ts';

export interface HealthCheckedWorker {
	/** Whether its openvpn has started and been registered with haproxy, and hasn't exited since */
	isReady(): boolean;
	/** Its haproxy server, as `<backend>/<server>` */
	readonly haproxyServer: string;
}

/** Resolves or rejects like `promise`, but rejects with `signal`'s reason as soon as it aborts */
const untilAborted = <T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> => {
	if (signal == null) {
		return promise;
	}
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason as Error);
			return;
		}
		const onAbort = () => {
			reject(signal.reason as Error);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(err: Error) => {
				signal.removeEventListener('abort', onAbort);
				reject(err);
			},
		);
	});
};

interface SharedQuery {
	result: Promise<Map<string, Record<string, string>>>;
	/** When `result` settled, from performance.now() */
	settledAt?: number;
}

/**
 * Wraps `haproxy` so that getServerStates() calls for a backend share one query while it's running
 * and for `maxAge` ms after it settles, whether it resolved or rejected. `/ping` and `/ready` need no
 * auth, so this keeps however often they're requested from setting how often Node connects to
 * haproxy's admin socket. The shared query gets its own `timeout`, in ms, while each caller stops
 * waiting as soon as its own signal aborts.
 */
export const shareServerStates = (
	haproxy: Pick<HAProxy, 'getServerStates'>,
	{ maxAge, timeout }: { maxAge: number; timeout: number },
): Pick<HAProxy, 'getServerStates'> => {
	const queries = new Map<string, SharedQuery>();
	return {
		getServerStates: (backend, signal) => {
			let query = queries.get(backend);
			if (
				query == null ||
				(query.settledAt != null &&
					performance.now() - query.settledAt >= maxAge)
			) {
				const newQuery: SharedQuery = {
					result: haproxy.getServerStates(
						backend,
						AbortSignal.timeout(timeout),
					),
				};
				const settle = () => {
					newQuery.settledAt = performance.now();
				};
				newQuery.result.then(settle, settle);
				queries.set(backend, newQuery);
				query = newQuery;
			}
			return untilAborted(query.result, signal);
		},
	};
};

/**
 * Resolves with the reason the service is unhealthy, or undefined if it's healthy, for `/ping`.
 *
 * It's healthy while draining, as draining puts every haproxy server into drain mode on purpose and
 * failing then would get the container restarted, disconnecting all the clients still waiting to be
 * drained at once. Otherwise it's healthy if at least one openvpn is running and haproxy reports its
 * server as ready, so that it can get new clients.
 */
export const checkHealth = async ({
	draining,
	workers,
	haproxy,
	signal,
}: {
	draining: boolean;
	workers: Iterable<HealthCheckedWorker>;
	haproxy: Pick<HAProxy, 'getServerStates'>;
	signal?: AbortSignal;
}): Promise<string | undefined> => {
	if (draining) {
		return;
	}
	const serversByBackend = new Map<string, string[]>();
	for (const worker of workers) {
		if (!worker.isReady()) {
			continue;
		}
		const [backend, server] = worker.haproxyServer.split('/');
		const servers = serversByBackend.get(backend) ?? [];
		servers.push(server);
		serversByBackend.set(backend, servers);
	}
	if (serversByBackend.size === 0) {
		return 'no openvpn instance is running';
	}
	for (const [backend, servers] of serversByBackend) {
		const states = await haproxy.getServerStates(backend, signal);
		if (
			servers.some((server) => {
				const state = states.get(server);
				return state != null && isServerReady(state);
			})
		) {
			return;
		}
	}
	return 'no running openvpn instance has a ready haproxy server';
};

/**
 * Resolves with the reason the service isn't ready for new clients, or undefined if it is, for
 * `/ready`. Unlike checkHealth it isn't ready while draining, so that new clients go elsewhere.
 */
export const checkReadiness = async ({
	draining,
	...rest
}: Parameters<typeof checkHealth>[0]): Promise<string | undefined> => {
	if (draining) {
		return 'draining';
	}
	return await checkHealth({ draining, ...rest });
};

interface HealthHandlerOptions {
	isDraining: () => boolean;
	workers: Iterable<HealthCheckedWorker>;
	haproxy: Pick<HAProxy, 'getServerStates'>;
	logger: {
		warning(message: string): unknown;
		notice(message: string): unknown;
	};
	/** How long to wait for haproxy, in ms: keep it below the probes' timeout */
	timeout: number;
}

/**
 * Responds 200 `OK` if `check` finds no problem, otherwise 503 with the problem. Calls `onChange`
 * when the problem changes rather than on every request, and keeps error details out of the
 * response (only passing them to `onChange`), as the health checks need no auth.
 */
const healthHandler = (
	check: typeof checkHealth,
	onChange: (problem: string | undefined, detail: string) => void,
	{ isDraining, workers, haproxy, timeout }: HealthHandlerOptions,
): RequestHandler => {
	let lastProblem: string | undefined;
	let lastStarted = 0;
	let lastReported = 0;
	return async (_req, res) => {
		const id = ++lastStarted;
		let problem;
		let detail = '';
		try {
			problem = await check({
				draining: isDraining(),
				workers,
				haproxy,
				signal: AbortSignal.timeout(timeout),
			});
		} catch (err) {
			problem = 'failed to check haproxy';
			detail = `: ${err.message}`;
		}
		if (problem != null && isDraining()) {
			// Draining may have started while haproxy was queried, putting its servers into drain mode
			problem = await check({ draining: true, workers, haproxy });
			detail = '';
		}
		// Only report changes from checks that started after the last one reported, as overlapping
		// checks can finish out of order
		if (id > lastReported) {
			lastReported = id;
			if (problem !== lastProblem) {
				lastProblem = problem;
				onChange(problem, detail);
			}
		}
		if (problem == null) {
			res.send('OK');
		} else {
			res.status(503).send(problem);
		}
	};
};

/**
 * Handles `/ping`, which haproxy forwards here for the liveness probe and docker-hc (see
 * checkHealth), logging a warning when it becomes unhealthy.
 */
export const pingHandler = (opts: HealthHandlerOptions): RequestHandler =>
	healthHandler(
		checkHealth,
		(problem, detail) => {
			if (problem == null) {
				opts.logger.notice('healthy');
			} else {
				opts.logger.warning(`unhealthy: ${problem}${detail}`);
			}
		},
		opts,
	);

/**
 * Handles `/ready`, which haproxy forwards here for the readiness probe (see checkReadiness). It only
 * logs notices, as `/ping` already warns about the problems they share and draining is intended.
 */
export const readyHandler = (opts: HealthHandlerOptions): RequestHandler =>
	healthHandler(
		checkReadiness,
		(problem, detail) => {
			if (problem == null) {
				opts.logger.notice('ready');
			} else {
				opts.logger.notice(`not ready: ${problem}${detail}`);
			}
		},
		opts,
	);
