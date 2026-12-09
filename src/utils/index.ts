/*
	Copyright (C) 2017 Balena Ltd.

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

import winston from 'winston';

import PinejsClientFetch from 'pinejs-client-fetch';
export { RequestError } from 'pinejs-client-fetch';
import { BALENA_API_INTERNAL_HOST, VPN_VERBOSE_LOGS } from './config.ts';
import type { PineClient as BalenaPineClient } from 'balena-sdk';

import packageJSON from '../../package.json' with { type: 'json' };
import { context, propagation } from '@opentelemetry/api';
export const VERSION = packageJSON.version;

export const balenaApi = new PinejsClientFetch({
	apiPrefix: `${BALENA_API_INTERNAL_HOST}/v7/`,
}) satisfies BalenaPineClient as BalenaPineClient;

let verbose = VPN_VERBOSE_LOGS;
export const isVerbose = () => verbose;
// Toggled by SIGUSR2
export const toggleVerbose = () => {
	verbose = !verbose;
	return verbose;
};

export const getPassthrough = (auth: string | undefined) => {
	const headers: Record<string, string> = {};
	// Propogate the active trace context to the api
	propagation.inject(context.active(), headers);

	if (auth != null) {
		headers.Authorization = auth;
	}
	return { headers };
};

export const getLogger = (
	service: string,
	serviceId?: number,
	workerId?: string | number,
) => {
	let label = service;
	if (serviceId != null) {
		label = `${label}-${serviceId}`;
		if (workerId != null) {
			label = `${label}.${workerId}`;
		}
	}
	const transport = new winston.transports.Console({
		format: winston.format.combine(
			winston.format.label({
				label,
				message: true,
			}),
			winston.format.simple(),
		),
		level: 'debug',
	});
	// Uncaught exceptions are logged by the process's own handler, as an `exceptionHandlers` entry
	// would add a process listener, and log every exception, for each logger
	return winston.createLogger({
		transports: [transport],
		levels: winston.config.syslog.levels,
	});
};
