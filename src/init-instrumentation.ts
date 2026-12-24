/*
	Copyright (C) 2025 Balena Ltd.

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

import { set } from '@balena/es-version';
// Set the desired es version for downstream modules that support it, before we import any
set('es2021');

import { optionalVar } from '@balena/env-parsing';
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';

export const sdk = new NodeSDK({
	instrumentations: [new ExpressInstrumentation(), new HttpInstrumentation()],
	// Metrics are scraped by prometheus from /cluster_metrics, so there is nothing for the default
	// OTLP metrics exporter to send them to. This also makes the SDK ignore OTEL_METRICS_EXPORTER.
	metricReaders: [],
	// Nothing collects traces unless the deployment configures it, so don't record them until it does.
	// Trimmed, as the SDK treats an empty or blank value as unset and would then record.
	sampler:
		optionalVar('OTEL_TRACES_SAMPLER', '').trim() === ''
			? new tracing.AlwaysOffSampler()
			: undefined,
});
sdk.start();
