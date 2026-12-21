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
import { z } from 'zod';
import {
	VPN_API_PORT,
	VPN_DOWNRATE,
	VPN_UPRATE,
	LEARN_ADDRESS_DEBUG,
	VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS,
} from './config.ts';
import type { Netmask } from './netmask.ts';

import { setTimeout } from 'node:timers/promises';

export interface VpnClientBytecountData {
	bytes_received: number;
	bytes_sent: number;
}

/**
 * The `>CLIENT:ENV` lines of a `>CLIENT:` notification. With `env-filter` above 0 openvpn also
 * sends a CONNECT or REAUTH client's peer info as ENV lines, and their keys only have to be
 * alphanumeric, so a client can make any key appear more than once
 */
export class ClientEnv {
	private readonly values = new Map<string, string[]>();

	public add(key: string, value: string) {
		const values = this.values.get(key);
		if (values == null) {
			this.values.set(key, [value]);
		} else {
			values.push(value);
		}
	}

	/** The value of a key that appears exactly once, and otherwise undefined */
	public get(key: string): string | undefined {
		const values = this.values.get(key);
		return values?.length === 1 ? values[0] : undefined;
	}

	public count(key: string) {
		return this.values.get(key)?.length ?? 0;
	}
}

/** A client in the reply to `status 3` */
export interface VpnStatusClient {
	clientId: number;
	commonName: string;
	/** Empty until the client has been authorised and connected */
	virtualAddress: string;
	/** `UNDEF` until the client has sent its credentials */
	username: string;
	bytesReceived: number;
	bytesSent: number;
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

type PendingCommand = {
	command: string;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
} & (
	| { multiline: false; resolve: (reply: string) => void }
	| { multiline: true; lines: string[]; resolve: (lines: string[]) => void }
);

// Ids and byte counts, which openvpn prints as unsigned decimal integers
const unsignedInt = z.string().regex(/^\d+$/).transform(Number).pipe(z.int());
const unsignedIntValidator = z.compile(unsignedInt);

const statusClient = z.compile(
	z
		.tuple([
			z.literal('CLIENT_LIST'),
			z.string(), // Common Name
			z.string(), // Real Address
			z.union([z.literal(''), z.ipv4()]), // Virtual Address
			z.string(), // Virtual IPv6 Address
			unsignedInt, // Bytes Received
			unsignedInt, // Bytes Sent
			z.string(), // Connected Since
			z.string(), // Connected Since (time_t)
			z.string(), // Username
			unsignedInt, // Client ID
			z.string(), // Peer ID
			z.string(), // Data Channel Cipher
		])
		.transform((fields): VpnStatusClient => ({
			clientId: fields[10],
			commonName: fields[1],
			virtualAddress: fields[3],
			bytesReceived: fields[5],
			bytesSent: fields[6],
			username: fields[9],
		})),
);

// {clientId},{address},{primary}
const clientAddress = z.compile(
	z.tuple([unsignedInt, z.string().min(1), z.enum(['0', '1'])]),
);

// {clientId},{bytesRx},{bytesTx}
const clientBytecount = z.compile(
	z.tuple([unsignedInt, unsignedInt, unsignedInt]),
);

const parseStatus = (lines: string[]) => {
	const clients: VpnStatusClient[] = [];
	for (const line of lines) {
		const fields = line.split('\t');
		if (fields[0] !== 'CLIENT_LIST') {
			continue;
		}
		const client = statusClient.safeParse(fields);
		if (!client.success) {
			throw new Error(`unexpected status line: ${line}`);
		}
		clients.push(client.data);
	}
	return clients;
};

/** Hides passwords from the management output that is logged in verbose mode */
const redact = (line: string) =>
	line.startsWith('>CLIENT:ENV,password=')
		? '>CLIENT:ENV,password=[redacted]'
		: line;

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
		event: 'client:connect' | 'client:reauth',
		callback?: (clientId: number, keyId: number, env: ClientEnv) => void,
	): this;
	on(
		event: 'client:address',
		callback?: (clientId: number, address: string, primary: boolean) => void,
	): this;
	on(
		event: 'client:established' | 'client:disconnect',
		callback?: (clientId: number, env: ClientEnv) => void,
	): this;
	on(
		event: 'client:bytecount',
		callback?: (clientId: number, data: VpnClientBytecountData) => void,
	): this;
}

export class VpnManager extends EventEmitter implements VpnManagerEvents {
	private process?: ChildProcess;
	private socket?: net.Socket;
	/** Commands awaiting their `SUCCESS:`/`ERROR:` reply, which openvpn sends in order */
	private readonly pendingCommands: PendingCommand[] = [];
	private buf = '';
	/** The `>CLIENT:` notification whose ENV lines are being received */
	private clientNotification?: {
		event: string;
		args: string[];
		env: ClientEnv;
	};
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

	private warn(message: string) {
		this.emit('log', VpnLogLevels.W, message);
	}

	/** Handles a line of a real-time notification, which starts with `>` */
	private handleNotification(line: string) {
		if (line.startsWith('>LOG:')) {
			// >LOG:{timestamp},{level},{message}
			const logData = line.slice(5);
			const [, level, ...message] = logData.split(',');
			this.emit(
				'log',
				VpnLogLevels[(level as keyof typeof VpnLogLevels) || 'n'],
				message.join(','),
			);
		} else if (line.startsWith('>CLIENT:ENV,')) {
			// >CLIENT:ENV,{key}={value} until >CLIENT:ENV,END
			const entry = line.slice('>CLIENT:ENV,'.length);
			const notification = this.clientNotification;
			if (notification == null) {
				this.warn(`ignoring an ENV line outside a client notification`);
				return;
			}
			if (entry === 'END') {
				this.clientNotification = undefined;
				this.emitClientNotification(notification);
				return;
			}
			const separator = entry.indexOf('=');
			if (separator === -1) {
				notification.env.add(entry, '');
			} else {
				notification.env.add(
					entry.slice(0, separator),
					entry.slice(separator + 1),
				);
			}
		} else if (line.startsWith('>CLIENT:')) {
			// >CLIENT:{event},{clientId},{...args}
			const [event, ...args] = line.slice('>CLIENT:'.length).split(',');
			if (this.clientNotification != null) {
				this.warn(
					`dropping an unfinished >CLIENT:${this.clientNotification.event} notification`,
				);
				this.clientNotification = undefined;
			}
			if (event === 'ADDRESS') {
				// >CLIENT:ADDRESS,{clientId},{address},{primary}, which has no ENV lines
				const address = clientAddress.safeParse(args);
				if (!address.success) {
					this.warn(`ignoring an invalid notification: ${line}`);
					return;
				}
				const [clientId, ip, primary] = address.data;
				this.emit('client:address', clientId, ip, primary === '1');
				return;
			}
			this.clientNotification = { event, args, env: new ClientEnv() };
		} else if (line.startsWith('>BYTECOUNT_CLI:')) {
			// >BYTECOUNT_CLI:{clientId},{bytesRx},{bytesTx}
			const bytecount = clientBytecount.safeParse(
				line.slice('>BYTECOUNT_CLI:'.length).split(','),
			);
			if (!bytecount.success) {
				this.warn(`ignoring an invalid notification: ${line}`);
				return;
			}
			const [clientId, bytesReceived, bytesSent] = bytecount.data;
			this.emit('client:bytecount', clientId, {
				bytes_received: bytesReceived,
				bytes_sent: bytesSent,
			});
		}
	}

	private emitClientNotification({
		event,
		args,
		env,
	}: {
		event: string;
		args: string[];
		env: ClientEnv;
	}) {
		const parsedClientId = unsignedIntValidator.safeParse(args[0]);
		if (!parsedClientId.success) {
			this.warn(
				`ignoring >CLIENT:${event} with an invalid client id: ${args[0]}`,
			);
			return;
		}
		const clientId = parsedClientId.data;
		switch (event) {
			case 'CONNECT':
			case 'REAUTH': {
				// >CLIENT:{CONNECT|REAUTH},{clientId},{keyId}
				const keyId = unsignedIntValidator.safeParse(args[1]);
				if (!keyId.success) {
					this.warn(
						`ignoring >CLIENT:${event} with an invalid key id: client_id=${clientId} key_id=${args[1]}`,
					);
					return;
				}
				this.emit(
					event === 'CONNECT' ? 'client:connect' : 'client:reauth',
					clientId,
					keyId.data,
					env,
				);
				break;
			}
			case 'ESTABLISHED':
				this.emit('client:established', clientId, env);
				break;
			case 'DISCONNECT':
				this.emit('client:disconnect', clientId, env);
				break;
			default:
			// Notifications that aren't used, such as CR_RESPONSE
		}
	}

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
			this.clientNotification = undefined;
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
		for (const line of lines) {
			this.emit('manager:data', redact(line));
			if (line.startsWith('>')) {
				// Real-time notifications can arrive at any time, except within a multi-line reply
				this.handleNotification(line);
				continue;
			}
			const pending = this.pendingCommands[0];
			if (pending?.multiline === true) {
				if (line === 'END') {
					this.pendingCommands.shift();
					timers.clearTimeout(pending.timer);
					pending.resolve(pending.lines);
				} else {
					pending.lines.push(line);
				}
			} else if (line.startsWith('SUCCESS:') || line.startsWith('ERROR:')) {
				this.pendingCommands.shift();
				if (pending != null) {
					timers.clearTimeout(pending.timer);
					if (line.startsWith('SUCCESS:')) {
						pending.resolve(line);
					} else {
						pending.reject(new Error(`'${pending.command}' failed: ${line}`));
					}
				}
			}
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
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		this.send(command, timeout, reject, (timer) => ({
			command,
			multiline: false,
			resolve,
			reject,
			timer,
		}));
		return promise;
	}

	/**
	 * Sends a management command whose reply is the lines up to `END`, such as `status`, and
	 * resolves with what `handle` returns for those lines. `handle` runs as soon as `END` is
	 * read, before any notification that follows it is handled.
	 */
	private execMultiline<T>(
		command: string,
		handle: (lines: string[]) => T,
		timeout = COMMAND_TIMEOUT,
	): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		this.send(command, timeout, reject, (timer) => ({
			command,
			multiline: true,
			lines: [],
			resolve: (lines) => {
				try {
					resolve(handle(lines));
				} catch (err) {
					reject(err);
				}
			},
			reject,
			timer,
		}));
		return promise;
	}

	private send(
		command: string,
		timeout: number,
		reject: (err: Error) => void,
		createPending: (timer: NodeJS.Timeout) => PendingCommand,
	) {
		// openvpn ignores empty lines and comments without replying
		if (/[\r\n]|^\s*(?:[#;]|$)/.test(command)) {
			reject(
				new Error(
					'management commands must be a single line that is not empty or a comment',
				),
			);
			return;
		}
		const socket = this.socket;
		if (socket?.writable !== true) {
			reject(new Error('not connected to the management interface'));
			return;
		}
		// A command that times out keeps its place in the queue so that its late reply isn't
		// matched to the next command; settling the promise again is a no-op
		const timer = timers.setTimeout(() => {
			reject(new TimeoutError(`no reply to '${command}' within ${timeout}ms`));
		}, timeout);
		this.pendingCommands.push(createPending(timer));
		socket.write(`${command}\n`);
	}

	/**
	 * Lists openvpn's clients, including those still waiting to be authorised. `onClients` is
	 * called with them as soon as the reply has been read, so that the notifications that follow it
	 * are handled after it, in the order openvpn sent them
	 */
	public async status(
		onClients?: (clients: VpnStatusClient[]) => void,
	): Promise<VpnStatusClient[]> {
		return await this.execMultiline('status 3', (lines) => {
			const clients = parseStatus(lines);
			onClients?.(clients);
			return clients;
		});
	}

	/** Disconnects a client by its id */
	public async killClientId(clientId: number) {
		await this.exec(`client-kill ${clientId}`);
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
