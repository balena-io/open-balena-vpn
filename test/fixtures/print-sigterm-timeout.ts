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

// Prints the SIGTERM timeout and drain budget that src/utils/config.ts resolves from the environment
import {
	SIGTERM_DRAIN_TIMEOUT_MS,
	SIGTERM_TIMEOUT_MS,
} from '../../src/utils/config.ts';

process.stdout.write(
	JSON.stringify({
		timeout: SIGTERM_TIMEOUT_MS,
		drain: SIGTERM_DRAIN_TIMEOUT_MS,
	}),
);
