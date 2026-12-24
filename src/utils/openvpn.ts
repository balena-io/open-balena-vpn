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
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import * as timers from 'node:timers';
import {
	VPN_API_PORT,
	VPN_DOWNRATE,
	VPN_UPRATE,
	LEARN_ADDRESS_DEBUG,
	VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS,
} from './config.ts';
import type { Netmask } from './netmask.ts';

import { setTimeout } from 'node:timers/promises';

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
const MANAGEMENT_CONNECT_TIMEOUT = 5 * SECONDS;
// openvpn only reads commands once it has written all queued notifications, so replies can take
// seconds when it's busy
const COMMAND_TIMEOUT = 30 * SECONDS;
const INIT_TIMEOUT = 30 * SECONDS;

/**
 * Where openvpn's management interface listens: a unix socket, which only this process's user can
 * connect to, or (only for tests, as anyone on the host could connect) a TCP port
 */
export type ManagementAddress =
	{ path: string } | { host: string; port: number };

const describeAddress = (address: ManagementAddress) =>
	'path' in address ? address.path : `${address.host}:${address.port}`;

const canConnect = (address: ManagementAddress, timeout: number) =>
	new Promise<boolean>((resolve) => {
		const socket = net.connect(address);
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

/** Resolves once the address accepts connections, or throws a `TimeoutError` after `timeout` ms */
export const waitForListener = async (
	address: ManagementAddress,
	timeout: number,
) => {
	const deadline = Date.now() + timeout;
	// Clamp waits to the time left so that they can't run past the deadline, but to at least 1ms
	// since `socket.setTimeout(0)` would disable the attempt's timeout
	const remaining = () => Math.max(deadline - Date.now(), 1);
	while (
		!(await canConnect(address, Math.min(CONNECT_ATTEMPT_TIMEOUT, remaining())))
	) {
		if (Date.now() >= deadline) {
			throw new TimeoutError(
				`${describeAddress(address)} did not accept connections within ${timeout}ms`,
			);
		}
		await setTimeout(Math.min(CONNECT_RETRY_DELAY, remaining()));
	}
};

/**
 * Creates the directory if needed and checks that only this process's user can use it, since
 * anyone who can connect to the management interface can authorise any client and sees every
 * client's credentials
 */
export const ensurePrivateDirectory = async (dir: string) => {
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const stats = await fs.promises.lstat(dir);
	if (
		!stats.isDirectory() ||
		stats.uid !== process.getuid?.() ||
		// Any permission bits for the group or others
		stats.mode % 0o100 !== 0
	) {
		throw new Error(
			`${dir} must be a directory (not a symlink) owned by uid ${process.getuid?.()} that no one else can access`,
		);
	}
};

export declare interface VpnManagerEvents {
	on(event: 'process:error', callback?: (err: Error) => void): this;
	on(
		event: 'process:exit',
		callback?: (code?: number, signal?: string) => void,
	): this;
	on(event: 'manager:connect', callback?: () => void): this;
	on(event: 'manager:close', callback?: (err?: Error) => void): this;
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
	private socket?: net.Socket;
	/** Commands awaiting their `SUCCESS:`/`ERROR:` reply, which openvpn sends in order */
	private readonly pendingCommands: Array<{
		command: string;
		resolve: (reply: string) => void;
		reject: (err: Error) => void;
		timer: NodeJS.Timeout;
	}> = [];
	private buf = '';
	private readonly pidFile: string;
	private instanceId: number;
	private vpnPort: number;
	private management: ManagementAddress;
	private subnet: Netmask;
	private gateway?: string;

	constructor(
		instanceId: number,
		vpnPort: number,
		management: ManagementAddress,
		subnet: Netmask,
		gateway?: string,
		debug?: boolean,
	) {
		super();
		this.instanceId = instanceId;
		this.vpnPort = vpnPort;
		this.management = management;
		this.subnet = subnet;
		this.gateway = gateway;
		this.pidFile = `/var/run/openvpn/server-${this.instanceId}.pid`;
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
			...('path' in this.management
				? [
						this.management.path,
						'unix',
						// openvpn binds the socket as root before dropping privileges, and then only
						// accepts connections from this process's user
						'--management-client-user',
						os.userInfo().username,
					]
				: [this.management.host, `${this.management.port}`]),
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
		if ('path' in this.management) {
			await ensurePrivateDirectory(path.dirname(this.management.path));
		}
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
		await waitForListener(this.management, STARTUP_TIMEOUT);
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
		if (this.socket != null) {
			throw new Error('already connected to the management interface');
		}
		const socket = net.connect(this.management);
		try {
			await once(socket, 'connect', {
				signal: AbortSignal.timeout(MANAGEMENT_CONNECT_TIMEOUT),
			});
		} catch (err) {
			socket.destroy();
			if (err.name === 'AbortError') {
				throw new TimeoutError(
					`could not connect to the management interface within ${MANAGEMENT_CONNECT_TIMEOUT}ms`,
					{ cause: err },
				);
			}
			throw err;
		}
		this.socket = socket;
		// Decode as a stream so that multi-byte characters split across chunks stay intact
		socket.setEncoding('utf8');
		socket.on('data', this.onManagementData);
		let socketError: Error | undefined;
		socket.on('error', (err) => {
			socketError = err;
		});
		socket.on('close', () => {
			this.socket = undefined;
			this.buf = '';
			for (const { command, reject, timer } of this.pendingCommands.splice(0)) {
				timers.clearTimeout(timer);
				reject(
					new Error(
						`management connection closed before the reply to '${command}'`,
						{ cause: socketError },
					),
				);
			}
			this.emit('manager:close', socketError);
		});
		this.emit('manager:connect');
	}

	public disconnect() {
		this.socket?.destroy();
	}

	private onManagementData = (data: string) => {
		const lines = (this.buf + data).split(/\r?\n/);
		this.buf = lines.pop()!;
		for (const rawLine of lines) {
			const line = rawLine.trim();
			// Replies are matched here rather than in `dataHandler`, which is swapped out while
			// a `>CLIENT:` block is being collected
			if (line.startsWith('SUCCESS:') || line.startsWith('ERROR:')) {
				const pending = this.pendingCommands.shift();
				if (pending != null) {
					timers.clearTimeout(pending.timer);
					if (line.startsWith('SUCCESS:')) {
						pending.resolve(line);
					} else {
						pending.reject(new Error(`'${pending.command}' failed: ${line}`));
					}
				}
			}
			this.emit('manager:data', line);
		}
	};

	/**
	 * Sends a management command and resolves with its `SUCCESS:` reply, or rejects with its
	 * `ERROR:` reply. Only for commands that reply with exactly one `SUCCESS:`/`ERROR:` line; any
	 * other output (such as the history after `log on all`) is only emitted as `manager:data`.
	 * A command that replies without one (`help`, `status`, `version`, `version <n>`, `exit`,
	 * `quit`) would take the next command's reply, so don't send those through here
	 */
	public exec(command: string, timeout = COMMAND_TIMEOUT): Promise<string> {
		// openvpn ignores empty lines and comments without replying
		if (/[\r\n]|^\s*(?:[#;]|$)/.test(command)) {
			return Promise.reject(
				new Error(
					'management commands must be a single line that is not empty or a comment',
				),
			);
		}
		const socket = this.socket;
		if (socket?.writable !== true) {
			return Promise.reject(
				new Error('not connected to the management interface'),
			);
		}
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		// A command that times out keeps its place in the queue so that its late reply isn't
		// matched to the next command; settling the promise again is a no-op
		const timer = timers.setTimeout(() => {
			reject(new TimeoutError(`no reply to '${command}' within ${timeout}ms`));
		}, timeout);
		this.pendingCommands.push({ command, resolve, reject, timer });
		socket.write(`${command}\n`);
		return promise;
	}

	public async enableLogging() {
		await this.exec('log on all');
	}

	public async enableBytecountReporting(interval: number) {
		await this.exec(`bytecount ${interval}`);
	}

	/**
	 * Releases the management hold and resolves once openvpn has initialised: it replies to
	 * `hold release` before it loads plugins, opens the tun device and binds the VPN port, and
	 * only reports the CONNECTED state once that's done
	 */
	public async releaseHold() {
		const {
			promise: initialised,
			resolve,
			reject,
		}: PromiseWithResolvers<void> = Promise.withResolvers();
		// Avoid an unhandled rejection if it fails while a command is still awaited below
		initialised.catch(() => undefined);
		const onData = (line: string) => {
			// >STATE:{timestamp},{state},{detail},...
			if (line.startsWith('>STATE:') && line.split(',', 2)[1] === 'CONNECTED') {
				resolve();
			}
		};
		const onClose = () => {
			reject(
				new Error(
					'management connection closed before openvpn finished initialising',
				),
			);
		};
		const timer = timers.setTimeout(() => {
			reject(
				new TimeoutError(`openvpn did not initialise within ${INIT_TIMEOUT}ms`),
			);
		}, INIT_TIMEOUT);
		this.on('manager:data', onData);
		this.on('manager:close', onClose);
		try {
			await this.exec('state on');
			await this.exec('hold release');
			await initialised;
		} finally {
			timers.clearTimeout(timer);
			this.off('manager:data', onData);
			this.off('manager:close', onClose);
		}
	}

	public async killClient(cn: string) {
		await this.exec(`kill ${cn}`);
	}
}
