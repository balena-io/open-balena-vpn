# openBalena VPN

## Description

openBalena VPN augments an OpenVPN server with the following components/features:

* `open-balena-connect-proxy` is a http connect proxy that
  handles connections through the vpn to services on connected devices, used by
  external services such as `balena-proxy`
* `open-balena-vpn-api` which consists of an internal API for handling
  authentication and tracking device state, and spawns openvpn server instances
* haproxy used for balancing new connections between openvpn instances
* [libnss-openvpn](http://github.com/balena-io-modules/libnss-openvpn) is used to
  handle dns lookups of devices for connections via `open-balena-connect-proxy`

## Networking

Networking is configured by a number of environmental variables:

* `VPN_GATEWAY` (*optional*) dictates the server end of the p2p connection
* `VPN_BASE_SUBNET` in CIDR notation is the entire subnet used for all servers
* `VPN_INSTANCE_SUBNET_BITMASK` is the VLSM to split `VPN_BASE_SUBNET` into per-instance subnets
* `VPN_BASE_PORT` is the base port that openvpn instances listen on

Given a base subnet of `100.64.0.0/10` and a per-instance VLSM of `20` a server
the first instance subnet would be `100.64.0.0/20` and the second would be
`100.64.16.0/20`, and so forth up to `100.127.240.1/20` for the 1024th instance.

If `VPN_GATEWAY` is not defined then the first usable address of the
instance subnet will be used in its place. This address, and the second usable
address, are used to facilitate the virtual p2p connections by openvpn.

The rest of the subnet, the third usable address to the last usable address,
is used as a DHCP pool for devices.

Note that the dhcp pool size will also dictate the max clients per
process, with the max clients per server being
`max_clients_per_instance * VPN_INSTANCE_COUNT` and not the size of
the base subnet. A VLSM of `20` will allow for 4,094 clients per instance, and a
base subnet of size `/10` will allow for a total of 4,194,302 clients.

The base port is incremented by the process instance ID (1-indexed) to calculate
the port for that instance. Each instance's management interface is a unix socket,
`/run/openvpn-management/server-${id}.sock`, in a directory only root can access.

## DNS

OpenVPN writes connected client information to
`/var/run/openvpn/server-${id}.status` which are interrogated by libnss-openvpn
allowing for lookup of connected device VPN addresses via uuid.

## Client Authentication / State

openvpn runs with `--management-client-auth`, so it asks the management
interface to authorise each client. The credentials (the device uuid and its api
key) are checked with the balena api, which ultimately decides the fate of the
client, and the answer is sent back over the management interface. The same
notifications tell when clients connect and disconnect, which is reported to the
balena api as the device's VPN state.

Rejected clients have their auth failure response delayed by `DELAY_ON_AUTH_FAIL`
milliseconds (default `10000`) in order to slow down clients that retry
immediately. If this is set higher than the client's push request timeout (60s
with the default `hand-window`), eg `75000`, then clients will give up waiting
before receiving the auth failure. For balenaOS clients this keeps openvpn
running so that its exponential reconnect backoff (`--connect-retry`) applies,
rather than exiting on the auth failure and being restarted by systemd.

## Accessing Clients

Connections to devices can be established via `open-balena-connect-proxy` which
exposes a HTTP CONNECT Proxy server allowing for access to devices via a
hostname in the format `{deviceUUID}.balena:{port}`. The destination port
is limited based on the requesting user and device configuration. The
listening port is configured by the `VPN_CONNECT_PROXY_PORT` variable.

## Bandwidth Throttling

The VPN server supports per-client bandwidth throttling using Linux traffic control (tc). This feature allows administrators to limit the upload and download speeds for individual VPN clients.

### Configuration

Throttling is configured using environment variables:

* `VPN_DOWNRATE` - Download rate limit (server→client traffic), e.g., `10mbit`, `100kbit`
* `VPN_UPRATE` - Upload rate limit (client→server traffic), e.g., `5mbit`, `50kbit`

Both parameters must be specified to enable throttling. Rate formats supported:
- `<number>kbit` (kilobits per second)
- `<number>mbit` (megabits per second)
- `<number>gbit` (gigabits per second)

### Debug Configuration

For troubleshooting throttling issues:

* `LEARN_ADDRESS_DEBUG=1` - Enable detailed logging of tc operations
* `LEARN_ADDRESS_STATE_DIR` - Custom state directory (default: `/var/lib/openvpn/tc-state`)
* `LEARN_ADDRESS_LOG_DIR` - Custom log directory (default: `/var/log/openvpn`)

### Production Considerations

- Set `LEARN_ADDRESS_DEBUG=0` in production to minimize logging overhead
- Monitor state directory growth (`/var/lib/openvpn/tc-state`)
- Consider log rotation for debug logs when enabled