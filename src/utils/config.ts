/*
	Copyright (C) 2020 Balena Ltd.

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

import {
	boolVar,
	checkInt,
	intVar,
	MINUTES,
	optionalVar,
	requiredVar,
	SECONDS,
	trustProxyVar,
} from '@balena/env-parsing';
import os from 'os';

const getIPv4InterfaceInfo = (iface?: string): os.NetworkInterfaceInfo[] => {
	return Object.entries(os.networkInterfaces())
		.filter(([nic]) => nic === iface)
		.flatMap(([, ips]) => ips ?? [])
		.filter((ip) => !ip.internal && ip.family === 'IPv4');
};

export const TRUST_PROXY = trustProxyVar('TRUST_PROXY', false);

export const VPN_API_PORT = intVar('VPN_API_PORT', 30000);

// haproxy's admin socket, with the same default as config/confd/templates/haproxy.cfg.tmpl
export const VPN_HAPROXY_SOCKET = optionalVar(
	'VPN_HAPROXY_SOCKET',
	'/run/haproxy.sock',
);

export const VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS = intVar(
	'VPN_STATUS_FILE_WRITE_INTERVAL_SECONDS',
	10,
);

// Bandwidth throttling configuration with validation
export const VPN_DOWNRATE = optionalVar('VPN_DOWNRATE');
export const VPN_UPRATE = optionalVar('VPN_UPRATE');

// Validate rate format if specified
if (VPN_DOWNRATE && !/^\d+(kbit|mbit|gbit)$/.test(VPN_DOWNRATE)) {
	throw new Error('VPN_DOWNRATE must be in format: <number>(kbit|mbit|gbit)');
}
if (VPN_UPRATE && !/^\d+(kbit|mbit|gbit)$/.test(VPN_UPRATE)) {
	throw new Error('VPN_UPRATE must be in format: <number>(kbit|mbit|gbit)');
}
if ((VPN_DOWNRATE != null) !== (VPN_UPRATE != null)) {
	throw new Error(
		'You must either specify both or neither of VPN_UPRATE and VPN_DOWNRATE, specifying just one is not supported',
	);
}

// Learn-address script configuration
export const LEARN_ADDRESS_DEBUG = boolVar('LEARN_ADDRESS_DEBUG', false);
export const LEARN_ADDRESS_STATE_DIR = optionalVar(
	'LEARN_ADDRESS_STATE_DIR',
	'/var/lib/openvpn/tc-state',
);

export const LEARN_ADDRESS_LOG_DIR = optionalVar(
	'LEARN_ADDRESS_LOG_DIR',
	'/var/log/openvpn',
);

// milliseconds, how long after SIGTERM the process may take to drain before it is killed. The old
// DEFAULT_SIGTERM_TIMEOUT (seconds) is still read when SIGTERM_TIMEOUT_MS is not set.
export const SIGTERM_TIMEOUT_MS =
	intVar('SIGTERM_TIMEOUT_MS', undefined) ??
	intVar('DEFAULT_SIGTERM_TIMEOUT', 120) * SECONDS;
// Below this there is no time to drain, flush (up to 2 seconds) and exit before the kill
if (SIGTERM_TIMEOUT_MS < 5 * SECONDS) {
	throw new Error('SIGTERM_TIMEOUT_MS must be at least 5000');
}
// milliseconds, how much of SIGTERM_TIMEOUT_MS is left for draining. The rest is for logging, flushing
// and exiting, so that the process exits by itself before s6 or the kubelet kill it.
export const SIGTERM_DRAIN_TIMEOUT_MS =
	SIGTERM_TIMEOUT_MS - Math.min(5 * SECONDS, SIGTERM_TIMEOUT_MS / 2);
// We convert the drain rate per minute to the equivalent max delay for ease of use elsewhere
export const MAXIMUM_DRAIN_DELAY = Math.round(
	(1 * MINUTES) / intVar('MINIMUM_DRAIN_RATE_PER_MINUTE', 500),
);

// entry.sh resolves the instance count for every service
export const VPN_INSTANCE_COUNT = intVar('VPN_INSTANCE_COUNT');
if (VPN_INSTANCE_COUNT < 1) {
	throw new Error('VPN_INSTANCE_COUNT must be a positive integer');
}
const VPN_OPENVPN_PROTO = optionalVar('VPN_OPENVPN_PROTO');
if (VPN_OPENVPN_PROTO) {
	if (/^udp[4-6]?$/.test(VPN_OPENVPN_PROTO)) {
		if (VPN_INSTANCE_COUNT > 1) {
			throw new Error(
				`Can not set VPN_INSTANCE_COUNT to ${VPN_INSTANCE_COUNT} if VPN_OPENVPN_PROTO is ${VPN_OPENVPN_PROTO}.`,
			);
		}
	}
}

export const VPN_VERBOSE_LOGS = boolVar('DEFAULT_VERBOSE_LOGS');

export const VPN_SERVICE_ADDRESS = getIPv4InterfaceInfo(
	optionalVar('VPN_SERVICE_REGISTER_INTERFACE'),
)?.[0]?.address;

export const VPN_GATEWAY = optionalVar('VPN_GATEWAY');
// VPN_BASE_SUBNET is divided into contiguous subnets of size VPN_INSTANCE_SUBNET_BITMASK
const VPN_BASE_SUBNET = optionalVar('VPN_BASE_SUBNET', '100.64.0.0/10');
export const [VPN_BASE_IP, netMask] = VPN_BASE_SUBNET.split('/');
export const maybeVpnBaseMask = checkInt(netMask);
if (maybeVpnBaseMask == null) {
	throw new Error('Invalid VPN_BASE_SUBNET');
}
export const VPN_BASE_MASK = maybeVpnBaseMask;

export const VPN_INSTANCE_SUBNET_BITMASK = Math.max(
	// Clamp the largest subnet as /16 because that's as high as openvpn accepts
	16,
	intVar(
		'VPN_INSTANCE_SUBNET_BITMASK',
		// Default to assigning as much of the subnet per openvpn process as possible
		VPN_BASE_MASK + Math.ceil(Math.log2(VPN_INSTANCE_COUNT)),
	),
);
// VPN_INSTANCE_ID (1-indexed) is added to the base port
export const VPN_BASE_PORT = intVar('VPN_BASE_PORT', 10000);

// seconds, 0 disables bytecount reporting
export const VPN_BYTECOUNT_INTERVAL = intVar('VPN_BYTECOUNT_INTERVAL', 60);

const apiHostForInternalUse = requiredVar([
	'BALENA_API_INTERNAL_HOST',
	'BALENA_API_HOST',
]);
// If we're using a dedicated internal host then we use http, if it's a shared external one it needs to be https
export const BALENA_API_INTERNAL_HOST =
	apiHostForInternalUse === optionalVar('BALENA_API_INTERNAL_HOST')
		? `http://${apiHostForInternalUse}`
		: `https://${apiHostForInternalUse}`;

export const VPN_SERVICE_API_KEY = Buffer.from(
	requiredVar('VPN_SERVICE_API_KEY'),
);
export const VPN_CONNECT_PROXY_PORT = intVar('VPN_CONNECT_PROXY_PORT', 3128);
export const VPN_FORWARD_PROXY_PORT = intVar('VPN_FORWARD_PROXY_PORT', 3128);
// milliseconds, how long to wait for another vpn instance to accept a forwarded tunnel request
export const VPN_FORWARD_PROXY_TIMEOUT = intVar(
	'VPN_FORWARD_PROXY_TIMEOUT',
	30 * SECONDS,
);
// milliseconds, how long to wait for a device on this instance to accept a proxy tunnel connection
export const VPN_PROXY_CONNECT_TIMEOUT = intVar(
	'VPN_PROXY_CONNECT_TIMEOUT',
	30 * SECONDS,
);
// milliseconds, TCP keepalive delay for both sides of a proxy tunnel so that peers which disappear
// without closing the connection are detected
export const VPN_PROXY_KEEPALIVE_DELAY = intVar(
	'VPN_PROXY_KEEPALIVE_DELAY',
	1 * MINUTES,
);
// milliseconds, close proxy tunnels that have had no traffic in either direction for this long, 0 disables
export const VPN_PROXY_IDLE_TIMEOUT = intVar('VPN_PROXY_IDLE_TIMEOUT', 0);

export const VPN_AUTH_CACHE_TIMEOUT = intVar(
	'VPN_AUTH_CACHE_TIMEOUT',
	1 * MINUTES,
);

// As of writing this, using a chunk of 8000 62-char UUIDs results a content-length
// that is bellow the 512KiB threshold that would trigger a 413 http error.
export const API_DEVICE_STATE_POST_BATCH_SIZE = intVar(
	'API_DEVICE_STATE_POST_BATCH_SIZE',
	8000,
);

// Values above the client's push request timeout (60s by default) make clients give up waiting
// and back off rather than receive the auth failure, see the README
export const DELAY_ON_AUTH_FAIL = intVar('DELAY_ON_AUTH_FAIL', 10 * SECONDS);
