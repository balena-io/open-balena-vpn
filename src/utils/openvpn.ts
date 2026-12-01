/*
	Copyright (C) 2019 Balena Ltd.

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

import { TimeoutError } from 'p-timeout';
import type { ChildProcess } from 'child_process';
import { spawn } from 'child_process';
import split from 'split';
import { EventEmitter } from 'eventemitter3';
import fs from 'fs';
import net from 'net';
import {
	VPN_API_PORT,
	VPN_DOWNRATE,
	VPN_UPRATE,
	LEARN_ADDRESS_DEBUG,
	VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS,
} from './config.ts';
import type { Netmask } from './netmask.ts';

import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
const require = createRequire(import.meta.url);

const Telnet =
	// This weird import is because telnet-client uses `export =` but the typings use `export default`
	require('telnet-client') as typeof import('telnet-client').default;

export interface VpnClientUntrustedData {
	username: string;
}
export interface VpnClientTrustedData {
	common_name: string;
}
export interface VpnClientBytecountData {
	/** The contents are a valid number */
	bytes_received: string;
	/** The contents are a valid number */
	bytes_sent: string;
}
// CLIENT:CONNECT
export interface VpnClientConnectData extends VpnClientUntrustedData {
	password: string;
}
// CLIENT:ESTABLISHED
export interface VpnClientEstablishedData
	extends VpnClientUntrustedData, VpnClientTrustedData {}
// CLIENT:DISCONNECT
export interface VpnClientDisconnectData
	extends
		VpnClientUntrustedData,
		Partial<VpnClientTrustedData>,
		Partial<VpnClientBytecountData> {
	/** The contents are a valid number */
	time_duration: string;
}

export const hasCommonName = <T extends object>(
	data: undefined | (T & { common_name?: string }),
): data is T & { common_name: string } => data?.common_name != null;
export const hasDurationData = <T extends object>(
	data: undefined | (T & { time_duration?: number }),
): data is T & { time_duration: number } =>
	typeof data?.time_duration === 'number';

const VpnLogLevels = {
	D: 'debug',
	I: 'info',
	n: 'notice',
	W: 'warning',
	N: 'error',
	F: 'emerg',
} as const;
type ValueOf<T> = T[keyof T];

const SECONDS = 1000;
const STARTUP_TIMEOUT = 5 * SECONDS;
const TERM_TIMEOUT = 5 * SECONDS;
const KILL_TIMEOUT = TERM_TIMEOUT * 2;
const CONNECT_ATTEMPT_TIMEOUT = 1 * SECONDS;
const CONNECT_RETRY_DELAY = 100;

const canConnect = (port: number, host: string, timeout: number) =>
	new Promise<boolean>((resolve) => {
		const socket = net.connect(port, host);
		socket.setTimeout(timeout);
		socket.on('connect', () => {
			socket.end();
			resolve(true);
		});
		for (const event of ['error', 'timeout']) {
			socket.on(event, () => {
				socket.destroy();
				resolve(false);
			});
		}
	});

/** Resolves once the port accepts connections, or throws a `TimeoutError` after `timeout` ms */
export const waitForPort = async (
	port: number,
	host: string,
	timeout: number,
) => {
	const deadline = Date.now() + timeout;
	// Clamp waits to the time left so that they can't run past the deadline, but to at least 1ms
	// since `socket.setTimeout(0)` would disable the attempt's timeout
	const remaining = () => Math.max(deadline - Date.now(), 1);
	while (
		!(await canConnect(
			port,
			host,
			Math.min(CONNECT_ATTEMPT_TIMEOUT, remaining()),
		))
	) {
		if (Date.now() >= deadline) {
			throw new TimeoutError(
				`${host}:${port} did not accept connections within ${timeout}ms`,
			);
		}
		await setTimeout(Math.min(CONNECT_RETRY_DELAY, remaining()));
	}
};

export declare interface VpnManagerEvents {
	on(event: 'process:error', callback?: (err: Error) => void): this;
	on(
		event: 'process:exit',
		callback?: (code?: number, signal?: string) => void,
	): this;
	on(event: 'manager:connect', callback?: () => void): this;
	on(event: 'manager:data', callback?: (data: string) => void): this;
	on(
		event: 'log',
		callback?: (level: ValueOf<typeof VpnLogLevels>, message: string) => void,
	): this;
	on(
		event: 'client:connect',
		callback?: (
			clientId: number,
			keyId: number,
			data: VpnClientConnectData,
		) => void,
	): this;
	on(
		event: 'client:address',
		callback?: (clientId: number, address: string, primary: boolean) => void,
	): this;
	on(
		event: 'client:established',
		callback?: (clientId: number, data: VpnClientEstablishedData) => void,
	): this;
	on(
		event: 'client:bytecount',
		callback?: (clientId: number, data: VpnClientBytecountData) => void,
	): this;
	on(
		event: 'client:disconnect',
		callback?: (clientId: number, data: VpnClientDisconnectData) => void,
	): this;
}

export class VpnManager extends EventEmitter implements VpnManagerEvents {
	private process?: ChildProcess;
	private readonly connector = new Telnet();
	private buf = '';
	private readonly pidFile: string;
	private readonly mgtHost = '127.0.0.1';
	private instanceId: number;
	private vpnPort: number;
	private mgtPort: number;
	private subnet: Netmask;
	private gateway?: string;

	constructor(
		instanceId: number,
		vpnPort: number,
		mgtPort: number,
		subnet: Netmask,
		gateway?: string,
		debug?: boolean,
	) {
		super();
		this.instanceId = instanceId;
		this.vpnPort = vpnPort;
		this.mgtPort = mgtPort;
		this.subnet = subnet;
		this.gateway = gateway;
		this.pidFile = `/var/run/openvpn/server-${this.instanceId}.pid`;
		// proxy `data` events from connector, splitting at newlines
		this.connector.on('data', (data) => {
			const lines = (this.buf + data.toString()).split(/\r?\n/);
			this.buf = lines.pop()!;
			for (const line of lines) {
				this.emit('manager:data', line.trim());
			}
		});
		if (debug) {
			this.on('manager:data', console.debug);
		}
		// subscribe to our own raw data events in order to generate structured events
		this.on('manager:data', this.dataHandler);
	}

	private args() {
		const gateway = this.gateway ?? this.subnet.first;
		return [
			'--status-version',
			'2',
			'--writepid',
			this.pidFile,
			'--status',
			`/run/openvpn/server-${this.instanceId}.status`,
			`${VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS}`,
			'--cd',
			'/etc/openvpn',
			'--config',
			'/etc/openvpn/server.conf',
			'--verb',
			'3',
			'--dev',
			`tun${this.instanceId}`,
			'--txqueuelen',
			'1000',
			'--port',
			`${this.vpnPort}`,
			'--management',
			this.mgtHost,
			`${this.mgtPort}`,
			'--management-hold',
			'--ifconfig',
			gateway,
			this.subnet.second,
			'--ifconfig-pool',
			this.subnet.third,
			this.subnet.last,
			'--route',
			this.subnet.base,
			this.subnet.mask,
			'--push',
			`route ${gateway}`,
			'--plugin',
			'/etc/openvpn/plugins/openvpn-plugin-connect-disconnect-script.so',
			'/etc/openvpn/scripts/client-connect-disconnect.sh',
			`${this.instanceId}`,
			`${VPN_API_PORT}`,
			// Only enable throttling plugin if both rates are configured
			...(VPN_DOWNRATE && VPN_UPRATE
				? [
						'--plugin',
						'/etc/openvpn/plugins/openvpn-plugin-learn-address-script.so',
						'/etc/openvpn/scripts/learn-address.sh',
						VPN_DOWNRATE,
						VPN_UPRATE,
						`tun${this.instanceId}`,
						// Conditionally add the 'debug' argument if LEARN_ADDRESS_DEBUG is true
						...(LEARN_ADDRESS_DEBUG ? ['debug'] : []),
					]
				: []),
			'--plugin',
			'/etc/openvpn/plugins/openvpn-plugin-auth-script.so',
			'/etc/openvpn/scripts/auth',
			`${VPN_API_PORT}`,
		];
	}

	private dataHandler = (data: string) => {
		if (data.startsWith('>LOG:')) {
			// >LOG:{timestamp},{level},{message}
			const logData = data.slice(5);
			const [, level, ...message] = logData.split(',');
			this.emit(
				'log',
				VpnLogLevels[(level as keyof typeof VpnLogLevels) || 'n'],
				message.join(','),
			);
		} else if (data.startsWith('>CLIENT:')) {
			// >CLIENT:{event},{clientId},{...args}
			// >CLIENT:ENV,{key}={value}
			// >CLIENT:END
			const eventData = data.slice('>CLIENT:'.length);
			for (const eventType of [
				'ESTABLISHED',
				'CONNECT',
				'ADDRESS',
				'DISCONNECT',
			]) {
				if (eventData.startsWith(eventType)) {
					const [clientId, ...eventArgs] = eventData
						.slice(eventType.length + 1)
						.split(',');
					this.off('manager:data', this.dataHandler);
					this.on(
						'manager:data',
						this.clientEventEmitterFactory(
							eventType.toLowerCase(),
							parseInt(clientId, 10),
							eventArgs,
						),
					);
					return;
				}
			}
		} else if (data.startsWith('>BYTECOUNT_CLI:')) {
			// >BYTECOUNT_CLI:{clientId},{bytesRx},{bytesTx}
			const [clientId, bytesReceived, bytesSent] = data
				.slice('>BYTECOUNT_CLI:'.length)
				.split(',');
			this.emit('client:bytecount', parseInt(clientId, 10), {
				bytes_received: parseInt(bytesReceived, 10),
				bytes_sent: parseInt(bytesSent, 10),
			});
		}
	};

	private clientEventEmitterFactory = (
		eventName: string,
		clientId: number,
		eventArgs: string[] = [],
	) => {
		const env: { [key: string]: number | string } = {};
		const emitter = (data: string) => {
			if (data.startsWith('>CLIENT:ENV') && data !== '>CLIENT:ENV,END') {
				// >CLIENT:ENV,key=val
				const envData = data.slice('>CLIENT:ENV'.length + 1);
				const [key, val] = envData.split('=');
				env[key] = val;
			} else {
				this.off('manager:data', emitter);
				this.on('manager:data', this.dataHandler);
				this.emit(`client:${eventName}`, clientId, ...eventArgs, env);
				// re-emit the last message if it was not `CLIENT:ENV,END`
				if (data !== '>CLIENT:ENV,END') {
					this.emit('manager:data', data);
				}
			}
		};
		return emitter;
	};

	private async killOrphan() {
		try {
			await fs.promises.access(this.pidFile);
		} catch {
			return;
		}

		const pid = parseInt(
			(await fs.promises.readFile(this.pidFile, 'utf8')).replace(/\D/g, ''),
			10,
		);
		if (!(pid > 0)) {
			// process.kill(0) would signal our own process group
			return;
		}
		// The pid may belong to another process by now, so only signal the openvpn that wrote this file
		let cmdline: string;
		try {
			cmdline = await fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8');
		} catch {
			// no such process
			return;
		}
		if (!cmdline.split('\0').includes(this.pidFile)) {
			return;
		}
		/** Signal 0 can be used to check the existence of the PID */
		const SIGPING = 0 as const;
		// Returns whether the process exists
		const kill = (signal?: typeof SIGPING | 'SIGTERM' | 'SIGKILL') => {
			try {
				return process.kill(pid, signal);
			} catch {
				return false;
			}
		};

		const start = Date.now();
		let alive = kill('SIGTERM');
		while (alive) {
			await setTimeout(100);
			const elapsedTime = Date.now() - start;
			if (elapsedTime < TERM_TIMEOUT) {
				alive = kill(SIGPING);
			} else if (elapsedTime < KILL_TIMEOUT) {
				alive = kill('SIGKILL');
			} else {
				throw new TimeoutError('orphan openvpn process did not go away');
			}
		}
		// the signal was unsuccessful, the pid no longer exists;
		// the process is dead, and our work here is done.
	}

	public async start() {
		await this.killOrphan();
		this.process = spawn('/usr/sbin/openvpn', this.args(), {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		// proxy logs from the child process stdout/stderr
		this.process.stdout!.pipe(split()).on('data', (data) => {
			this.emit('log', VpnLogLevels.n, data);
		});
		this.process.stderr!.pipe(split()).on('data', (data) => {
			this.emit('log', VpnLogLevels.n, data);
		});
		// proxy error events from the child process
		this.process.on('error', (err) => {
			this.emit('process:error', err);
		});
		this.process.on('exit', (code, signal) => {
			this.emit('process:exit', code, signal);
		});
		await waitForPort(this.mgtPort, this.mgtHost, STARTUP_TIMEOUT);
	}

	public pid() {
		if (this.process != null) {
			return this.process.pid;
		}
	}

	public stop() {
		if (this.process != null) {
			this.process.kill();
		}
	}

	public async connect() {
		await this.connector.connect({
			host: this.mgtHost,
			port: this.mgtPort,
			shellPrompt: '',
			negotiationMandatory: true,
			ors: '\r\n',
			sendTimeout: 3000,
		});
		this.emit('manager:connect');
	}

	public disconnect() {
		// The typings don't say so, but there's no socket until connect() has been called
		(this.connector.getSocket() as net.Socket | undefined)?.destroy();
	}

	public async exec(command: string) {
		await this.connector.send(command);
	}

	public async enableLogging() {
		await this.exec('log on all');
	}

	public async enableBytecountReporting(interval: number) {
		await this.exec(`bytecount ${interval}`);
	}

	public async releaseHold() {
		await this.exec('hold release');
	}

	public async killClient(cn: string) {
		await this.exec(`kill ${cn}`);
	}
}
