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

// Listens on 127.0.0.1 with the smallest accept queue and prints the port. Once this process is
// stopped, the queue fills up and later connection attempts hang, as for an unresponsive host.
import net from 'node:net';

const server = net
	.createServer()
	.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => {
		const { port } = server.address() as net.AddressInfo;
		process.stdout.write(`${port}\n`);
	});
