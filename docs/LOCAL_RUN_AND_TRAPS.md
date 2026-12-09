# Local SNMP-NMS runbook

## Start the laptop application

The local controller uses the already configured OpenSearch instance; it never launches another cluster.

1. Copy `.env.example` to `.env` and set OpenSearch credentials if required. Keep `.env` private and untracked.
2. Install frontend and backend packages with `npm ci` in `frontend/` and `backend/` if their `node_modules/` folders are absent.
3. Create `collector/.venv` and install `collector/requirements.txt` if it is absent.
4. Build native Net-SNMP with `./collector/build_netsnmp_worker.sh` when using `SNMP_ENGINE=netsnmp` or `auto`.
5. Run `./nms.sh doctor`, then `./nms.sh start`.

Commands: `./nms.sh stop`, `./nms.sh restart`, `./nms.sh status`, `./nms.sh logs [api|frontend|collector|traps]`. Runtime PID files are in ignored `.runtime/`; per-service logs are in ignored `logs/`. Stop sends SIGTERM to launcher-managed process groups and allows up to 15 seconds for shutdown. A process that was already started from another terminal is reported as externally managed and is left alone; stop it in that terminal before handing it over to `nms.sh`. Do not run two copies of the script from different checkouts against the same API ports.

OpenSearch must be reachable at `OPENSEARCH_URL`. If it is unavailable, readiness checks fail and the application does not report ready. `auto` selects the native helper only if its executable exists; otherwise it logs that PySNMP was selected. `netsnmp` fails explicitly if the helper is not executable.

## SNMP notifications on a laptop

The receiver is a separate PySNMP service and writes normalized events to `nms-trap-events`. It handles v1/v2c notifications and v2c informs (the PySNMP dispatcher acknowledges informs), plus configured SNMPv3 USM users. Configure `TRAP_V2C_COMMUNITY` to match the device's trap community. This is separate from the read-only polling credential. SNMPv3 users/protocols must match the device; the initial config supports one configured user and auth choices SHA/SHA-2/MD5 with AES/DES privacy where this installed PySNMP build exposes the protocol. For v3 traps, obtain the sending device's authoritative engine ID and set `TRAP_V3_ENGINE_ID` as hexadecimal; informs may instead use the receiver engine ID depending on device behavior. Secrets belong only in ignored environment files. Notifications are rate limited per source and varbind payload sizes are capped.

The local default is UDP `1162` so the app can run without root. The device screen in the supplied screenshot does not expose a destination port and likely sends to standard UDP 162. To receive that traffic without running NMS as root, configure a local OS-level redirect after review by the laptop administrator, or change to a port the device supports. Example nftables rule (manual, not run by `nms.sh`):

```sh
sudo nft add table ip snmp_nms
sudo nft 'add chain ip snmp_nms prerouting { type nat hook prerouting priority dstnat; }'
sudo nft add rule ip snmp_nms prerouting udp dport 162 redirect to :1162
```

Allow inbound UDP on the chosen port in the local firewall and on the laptop's Wi-Fi network. Verify the route/device can reach the laptop address. Do not put a laptop IP in tracked config; set `TRAP_LISTEN_ADDRESS` to a local interface address or `0.0.0.0`.

To generate a disposable local v2c test notification when Net-SNMP tools are installed:

```sh
snmptrap -v 2c -c "$TRAP_V2C_COMMUNITY" 127.0.0.1:1162 '' 1.3.6.1.6.3.1.1.5.3 1.3.6.1.2.1.1.5.0 s local-test
```

Check `logs/traps.log`, `GET /api/traps`, and the Trap Events page. A received local test packet proves the local receiver path only; it does not prove that a physical device delivered a notification. SNMPv3 trap reception also requires the device and receiver engine IDs/security configuration to agree. Notifications are not assigned severity unless a trusted profile maps them.

## MIB upload and verification

Add a device, optionally select one or more `.mib`/`.txt` modules, then submit. The existing admin-only `PUT /api/mibs/:filename` endpoint validates size, ASN.1 envelope, parser/dependencies, filename/module consistency, and stores the source, SHA-256, extracted OBJECT-TYPE rows and metadata in OpenSearch. Uploads without the complete vendor + exact model + sysObjectID prefix + tested firmware expression stay `unverified`/pending and are not enabled for polling. With metadata, compatibility still needs real device testing and the separate lifecycle approvals. Original source remains in the OpenSearch record with indexing disabled; no uploaded MIB is executed.

For CLI/API manual upload, send the file bytes as `text/plain` to `PUT /api/mibs/<module-name>.mib`, with the same compatibility query fields only if they are known and defensible. Multiple related modules can be uploaded individually; previously uploaded dependencies are used during parser validation. Do not infer support solely from the MIB file.

## Architecture in manager language

Polling asks each managed device for its current state at a configured interval. A durable OpenSearch queue tracks due work, leases and retries; a worker calls the selected SNMP engine, normalizes successful observations and stores current inventory/metrics plus a bounded snapshot in `nms-snmp-observations`. The latest device detail page includes OID, decoded value, and source MIB/profile where known. Unknown extension trees are not walked continuously. One device timeout is isolated to that job. PySNMP remains selectable; the native Net-SNMP helper is a compiled C process with JSON-lines IPC and was validated separately against the lab agent in this phase.

Traps travel in the opposite direction: a device sends a UDP notification to the laptop, the independent receiver decodes it, tries to match its source IP to inventory, and persists the event for the Trap Events page. This is not polling, and UDP delivery depends on network/firewall reachability. Both streams remain separate so notification bursts do not block polling.

Frontend pages call the Express REST API. OpenSearch currently stores device configuration/inventory, metrics, MIB registry, queue jobs and trap events. No Nimbus code or service is required. The current prototype is local-use oriented; it has not established 10,000-device capacity or production readiness.

## Current limitations

- This machine's verified physical SNMP target is the lab switch at `172.16.0.80`, using v2c. Physical v1 and v3 levels were not available for validation.
- The test screenshot configures traps, not informs. Inform acknowledgement and v3 USM receipt need explicit lab-device tests.
- Standard port 162 needs a manually approved local redirect or a receiver with bind privilege. The one-command script never runs sudo.
- SNMPv3 receiver currently supports one configured username and configured security level/protocol set; discovery of arbitrary USM users is not automatic.
- The Add Device form reports vendor/model/firmware supplied by the user; authoritative device discovery still comes from successful SNMP identity polling.
- Broad MIB walking is intentionally not performed on every poll. Inventory OIDs and approved profile mappings are the safe continuous collection path; a controlled discovery workflow remains limited.
- No 10,000-device load test, trap flood test, or multiregion deployment has been performed.
