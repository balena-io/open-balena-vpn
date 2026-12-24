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

// Records a span and a metric with the OpenTelemetry setup of src/init-instrumentation.ts and then shuts the SDK
// down, as src/main.ts does before exiting
import { metrics, trace } from '@opentelemetry/api';
import { sdk } from '../../src/init-instrumentation.ts';

trace.getTracer('test').startSpan('test span').end();
metrics.getMeter('test').createCounter('test_counter').add(1);
await sdk.shutdown();
