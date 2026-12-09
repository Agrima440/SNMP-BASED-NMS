# SNMP NMS — standalone first implementation

This folder is the new, separate project. `nimbus-app_Oct5/nimbus-app` is only a visual/code reference and is not modified by this project.

## What talks to what?

Devices do not connect to OpenSearch or push data to the NMS. The Python collector is the SNMP **manager**. It sends UDP requests to each configured device's SNMP **agent**, the agent responds, and the collector writes the returned data to OpenSearch. Express reads OpenSearch and React displays those records. SNMP traps, where devices can send notifications to a manager, are a separate future feature.

```mermaid
flowchart LR
  Operator[Operator onboards endpoint, credentials and site] --> API[Node / Express API]
  API --> Targets[(nms-device-targets)]
  API --> Orgs[(nms-organizations + nms-branches)]
  API --> Secret[collector/credentials.json]
  Targets --> Collector[Python collector / SNMP manager]
  Secret --> Collector
  Collector -->|GET + GETNEXT over UDP 161| Agent[Router / switch / AP agent]
  Agent -->|SNMP response values| Collector
  Collector -->|latest inventory + poll history| OS[(OpenSearch)]
  API -->|search| OS
  API --> UI[React + CSS NMS]
  Agent -->|sysObjectID| Collector
  API -->|resolve/cache PEN owner| IANA[IANA PEN registry]
```

Why these components:

- **Python + PySNMP** handles polling and OID table walks. It runs as a long-lived service, separate from HTTP request handling. Standard OIDs are the common baseline; verified vendor/model profiles add only explicitly mapped metrics.
- **OpenSearch** stores runtime device targets (`nms-device-targets`), organization/branch masters (`nms-organizations`, `nms-branches`), latest device inventory (`nms-device-inventory`), poll history (`nms-poll-metrics`), and active/pending profiles (`nms-vendor-profiles`). MIB uploads use `nms-mib-registry`, created when the first valid MIB is uploaded.
- **Express** is the only data API used by the browser. The browser does not connect to OpenSearch directly.
- **React** provides a Nimbus-inspired, fleet-wide Dashboard with hierarchy counts, up/down/awaiting status, device locations, outage duration, hierarchy-wise status and aggregate CPU/memory/load trends; it also provides Device List, Organization/Branch/Region/Zone/Model lists, Onboard Device, Network Map, Interfaces, Performance, and per-device detail views. Dashboard cards and hierarchy rows open the corresponding inventory views. Organization and site values are operator-assigned during onboarding; the PEN is a vendor/registry hint and never fills in a customer organization.
- The collector reads `sysDescr` and `sysObjectID` to report identity. It extracts a model only when the device explicitly includes a recognizable model token (for example `SE228C Series`); other agents may return only a product description or generic OID. The generic SNMP system group has no universal exact-model field, so unresolved models remain “Unknown” or appear as the reported description instead of being guessed.
- The map uses CARTO Voyager raster tiles when `VITE_CARTO_BASEMAP_API_KEY` is configured, and falls back to OpenStreetMap tiles locally otherwise. Both modes show attribution. Map pins use only installation coordinates assigned during onboarding; the browser's current location is never requested.
- The onboarding API saves target metadata in `nms-device-targets` and keeps credentials in a separate protected vault. The collector refreshes targets from OpenSearch, so new devices do not need a file edit or service restart. Existing `collector/devices.json` is imported once as a migration copy. Vendor PEN data never substitutes for customer organization or branch.
- Organization and branch master records are in OpenSearch. Onboarding first selects an organization, then loads only its branches. Existing organization/branch names from target configuration are imported and stable IDs are written back to target documents.

The local compose file is for development only: single-node OpenSearch, security plugin disabled, port bound to localhost. Never expose it to a LAN or production. Production mode requires API users, an encryption key for the local credential vault, and authenticated HTTPS OpenSearch; Caddy can terminate browser TLS and proxy to the loopback API. Managed secret delivery, HA/multi-worker scheduling, backups/restore drills and capacity testing still need deployment-specific work.

## Backend structure

The Node API follows the Nimbus-style domain layering: route → controller → service → repository, with database/environment setup in `config/` and OpenSearch field definitions in `models/`.

```text
backend/src/
  config/       env.js, database.js
  controllers/  device, organization and user controllers
  models/       organizationSchema.js
  repositories/ target, organization and user OpenSearch access
  routes/       device, organization and user routes
  services/     device, organization and account rules
  app.js        Express middleware and API composition
  server.js     process entrypoint

frontend/src/
  api/          organization API client
  features/     provisioning, organization and account screens
  components/   shared dashboard components

collector/
  collector.py  long-running SNMP poller
  mib_validator.py
  tests/
```

## Organization and branch management

The sidebar keeps read-only **Organization List** and **Branch List** inventory pages, and places **Org–Branch Management** under the admin-only **Management** group. That management page has organization/branch tables, per-row device/online counts, search, add/edit/delete actions and status. Branch forms store `region` and `zone` on the branch record; onboarding inherits those values when they are present. Admins load management data through `GET /api/organizations/management`. An organization cannot be deleted while branches or devices point to it; a branch cannot be deleted while devices use it. Rename operations update linked branch/device display names. `GET /api/organizations` lists active organizations for onboarding. `GET /api/organizations/{organizationId}/branches` returns only that organization's active branches, and the API checks that a selected branch belongs to the selected organization. In local development with no bootstrap accounts, auth is disabled, so example create calls need no token:

```sh
curl --fail-with-body -X POST http://127.0.0.1:5001/api/organizations \\
  -H 'Content-Type: application/json' --data '{"name":"Example Org"}'

# Put the returned organization id in the branch URL.
curl --fail-with-body -X POST 'http://127.0.0.1:5001/api/organizations/ORG_ID/branches' \\
  -H 'Content-Type: application/json' --data '{"name":"Gurgaon"}'
```

Production requests require an admin bearer token. The device target stores both the organization/branch IDs and their display names.

## Start it locally

Requirements: Docker Compose, Node.js 18+, Python 3.10+, and IP reachability from this machine to the target device on UDP/161.

### Docker Desktop cannot connect

Your terminal output shows the Docker CLI is using the `desktop-linux` context, but Docker Desktop's socket is absent. The `docker.service` error came from checking the system-wide Docker Engine service; Docker Desktop on Linux is started as a **user** service or from the desktop application. Start Docker Desktop from the application launcher, or run:

```sh
systemctl --user start docker-desktop
docker context show
docker info
```

Wait until `docker info` shows a **Server** section, then retry `docker compose up -d`. If `systemctl --user` says its unit is missing, install/start Docker Desktop using the [official Ubuntu instructions](https://docs.docker.com/desktop/setup/install/linux/ubuntu/). As an alternative, install Docker Engine from its [official Ubuntu guide](https://docs.docker.com/engine/install/ubuntu/); only then does `sudo systemctl start docker` apply. Choose one engine/context and use its matching Docker context.

The browser's prior HTTP 500 is a downstream symptom of this: Express was running, but its connection to `127.0.0.1:9200` was refused. The collector also needs OpenSearch to create its indexes before it starts polling. It now waits and retries while OpenSearch is offline; the API returns HTTP 503 with a clear OpenSearch message instead of a generic 500.

1. From `snmp-nms/`, start OpenSearch:

   ```sh
   docker compose up -d
   curl http://127.0.0.1:9200/_cluster/health?pretty
   ```

2. Start the API in another terminal:

   ```sh
   cd backend
   cp .env.example .env
   npm install
   npm run dev
   ```

   Check `http://localhost:5001/health`.

3. Configure and run the collector:

   ```sh
   cd collector
   cp devices.example.json devices.json
   cp .env.example .env
   python3 -m venv .venv
   . .venv/bin/activate
   pip install -r requirements.txt
   python collector.py
   ```

   On first API startup, existing `collector/devices.json` targets are imported once into OpenSearch index `nms-device-targets`; the original file is left as a migration copy. Add new devices from the UI: target metadata goes to OpenSearch, credentials go to ignored `collector/credentials.json` with owner-only permissions. v1/v2c use a community; v3 stores the USM username, security level, auth protocol/passphrase and privacy protocol/passphrase. Do not commit the credential file. The management IP must be unique per configured target. The collector refreshes targets from OpenSearch and credentials from the protected vault, so new devices do not need a service restart. Existing string-only credential records and `community_env` entries remain readable during migration.

4. Start React in another terminal:

   ```sh
   cd frontend
   npm install
   npm run dev
   ```

   Optional: copy `frontend/.env.example` to `frontend/.env.local`, set `VITE_CARTO_BASEMAP_API_KEY` to your CARTO Basemaps key, then restart Vite. This key is visible in browser requests; restrict it to localhost and the deployed NMS hostname in CARTO. Open `http://localhost:5173`. Click **Onboard Device**, enter the numeric IP and SNMP version. For v3, enter the USM username and choose a security level; authPriv is recommended. The collector supports SHA-1/SHA-256 authentication and AES-128 privacy. Set the same user/protocols/passphrases on the agent. Credentials are stored separately in `collector/credentials.json`; the collector reads changes on its next polling cycle.

### Collector service sequence

`collector.py` loads runtime settings from `collector/.env`, waits for OpenSearch, creates the inventory and history indexes if needed, then polls configured targets with bounded concurrency (`SNMP_MAX_CONCURRENCY`, default 32). Each target uses its `poll_seconds` interval, with jitter to spread load; new targets and edits are picked up automatically. For a reachable SNMP agent it reads the SNMPv2 system group, IF-MIB, IF-XTable and available IP-MIB interface addresses; the IF-MIB and IF-XTable columns are collected with one walk per table. It prefers 64-bit octet/packet counters, joins interface data by ifIndex, and deduplicates transient duplicate names. The interface screen shows cumulative received/sent bytes and packets, with the current bit-rate below them. Rates are derived from consecutive successful samples; counter resets are not treated as traffic spikes. It reads HOST-RESOURCES-MIB CPU/RAM when exposed, checks verified profile metrics for model-specific fallbacks, then probes UCD-SNMP-MIB CPU/memory/load objects as configured. ENTITY-MIB serial and ENTITY-SENSOR-MIB sensors remain optional. Unsupported optional objects do not mark an otherwise responding device offline. Vendor profile errors are isolated by profile/metric; malformed or missing vendor OIDs cannot stop standard polling. It writes latest inventory and timestamped samples. Unverified private enterprise OIDs are not polled. After a failed required request, the device is shown as delayed while its last success is within three polling intervals, then unreachable; successful polls reset the consecutive-failure counter. Metric history older than `METRIC_RETENTION_DAYS` (default 30) is deleted hourly; set it to `0` to disable cleanup. This delete-by-query mechanism is suitable for the current single-node prototype; production should use index rollover and lifecycle policies.

## OIDs and MIBs

OID means **Object Identifier**: a numeric address for one value in an SNMP agent's MIB tree. MIB means **Management Information Base**: a schema that assigns names, meaning, type, units and access rules to OIDs. SNMP carries the OID and its value; the MIB explains what that value means.

Example: `1.3.6.1.2.1.1.5.0` is standard `SNMPv2-MIB::sysName.0`.

| Part | Meaning |
|---|---|
| `1.3.6.1.2.1` | Standard internet management tree (`iso.org.dod.internet.mgmt.mib-2`) |
| next `.1` | `system` group |
| next `.5` | `sysName` object |
| final `.0` | The single scalar instance |

That final `.0` is significant. `sysName` is one scalar value per agent, and its instance OID is `.1.3.6.1.2.1.1.5.0`. For tables, the suffix is usually a row index: `ifDescr.1`, `ifDescr.2`, and so on. A table column root alone is not one value; walking that subtree returns the indexed rows.

OID numbers are hierarchical, like folders. A readable name such as `SNMPv2-MIB::sysName.0` is an alias supplied by a local MIB definition. Numeric OIDs still work when a manager lacks vendor MIB files; without MIBs the response is harder for humans to read, not inherently unavailable. Enterprise-specific trees commonly start at `1.3.6.1.4.1.<enterprise-number>`.

## Standard OIDs and vendor MIBs

Three cases:

1. **Standard MIB objects:** manager and device can use published standard OIDs, for example `sysDescr`, `sysName`, IF-MIB interface names and counters. The collector polls the system group, IF-MIB and IF-XTable. Support still depends on what the agent exposes.
2. **Walk the agent:** `snmpwalk` asks for successive objects under a subtree that the agent exposes and that the SNMP access view permits. It can reveal numeric OIDs and values, but it cannot tell you every value's business meaning or discover objects the agent does not expose.
3. **Vendor extensions:** the agent must implement and expose the object. A numeric OID can be polled without the vendor MIB, but a MIB or authoritative vendor guide is normally needed to establish the object's meaning, ASN.1 type, units, indexing and scaling. A walk discovers accessible numeric OIDs and current values; it cannot infer their semantics. MIB modules define those object descriptors and types, so treating an arbitrary enterprise OID as CPU or memory without validating it would be unsafe. [RFC 3418](https://www.rfc-editor.org/info/rfc3418/), [RFC 4181](https://www.rfc-editor.org/rfc/rfc4181.html)

### Vendor and model profile support

Vendor profiles now live in the OpenSearch `nms-vendor-profiles` index. On first API startup, the bundled `vendor_profiles.example.json` is imported as **pending**; it is no longer read by the collector. The API supports create/update/list and the approval lifecycle. Only **active** profiles are fetched by the collector, with a 20-second refresh and last-known-good cache on registry errors. Active profile identity requires exact vendor and model, numeric sysObjectID prefix, model regex and a firmware regex matched against `sysDescr`. The sample Systrome profile is deliberately a pending template: replace its firmware placeholder with the firmware pattern confirmed in the lab before it can be tested or activated.

To onboard another model, create a profile entry rather than changing collector code:

1. Get the exact vendor MIB for the device model and firmware, or an authoritative OID guide. Confirm the scalar/table index, access, data type, units, scale and model/firmware compatibility. For PEN 37831, the collector reads model and firmware from the identity objects defined in `TECHROUTES-MIB`.
2. Query the numeric OID directly with the device's SNMP version/community (`snmpget` for a scalar; narrow `snmpwalk` for a table). Repeat against device CLI/GUI or a trusted vendor tool at the same time. For table metrics, verify which row index represents the intended CPU, memory, sensor or port.
3. Register a profile through `POST /api/vendor-profiles` with specific identity selectors and validated metric entries. Record an exact supported firmware regex based on the device-reported description. The API validates OIDs/types and rejects wildcard firmware selectors.
4. Test it against a real inventory record, add evidence, approve it with a second admin, then activate it with a separate admin. The collector picks it up within 20 seconds. A missing OID or timeout only omits that optional metric for that poll; it does not mark the device offline or stop other metric collection.

The profile output uses a fixed nested OpenSearch mapping (`vendor_metrics[]` with key, label, numeric/text value, unit and profile ID) and appears in the device detail page using business labels. Metrics tagged with `role: cpu_percent` or `role: memory_percent` are fallback sources only: standard HOST-RESOURCES-MIB stays preferred, and UCD-SNMP-MIB is tried after a missing profile metric. Matching checks vendor, exact model, sysObjectID prefix and firmware regex; enterprise number alone is not sufficient.

### Temperature across device models

There is a standard **ENTITY-SENSOR-MIB** schema for physical sensors. Its table columns are standard: sensor type, scale, precision, measured value, status and displayed units. In this project, the standard sensor table is polled and shown when the agent implements/exposes it. A temperature row is identified by that device's sensor index; another device can use a different index, or expose no ENTITY-SENSOR-MIB table at all. Sensors can also live under vendor-specific OIDs.

Do not read just the numeric value and assume it is degrees Celsius. ENTITY-SENSOR-MIB requires interpreting value together with sensor type, scale and precision. For example, `value=253`, `type=celsius`, `scale=units`, `precision=1` means 25.3 °C. RFC 3433 defines that scale/precision calculation and temperature type. The collector converts this standard table when available; vendor-specific temperature decoding still needs that vendor's MIB/mapping.

## GET vs GETNEXT vs WALK

- **GET (`snmpget`)**: ask for one exact OID instance. It is the simplest connectivity/credential test.
- **GETNEXT (`snmpgetnext`)**: ask for the next lexicographically ordered OID after the given OID. It is one step, not “get the next numeric number.”
- **WALK (`snmpwalk`)**: tool repeats GETNEXT (or GETBULK in some cases) and feeds each returned OID into the next request until it exits the requested subtree. Use a narrow subtree to avoid huge output.
- **GETBULK**: SNMPv2c/v3 can return multiple next rows per request, efficient for tables. SNMPv1 does not support GETBULK.

## Verify device values before trusting the UI

Install Net-SNMP tools on Ubuntu/Debian if needed: `sudo apt install snmp`.

Use the **actual read-only community** from the agent configuration; don't assume `public`. For the manual check below, read the secret without echoing it or saving it in shell history:

```sh
read -rsp 'Read-only community: ' SNMP_COMMUNITY; echo; export SNMP_COMMUNITY
snmpget -v2c -c "$SNMP_COMMUNITY" -t 2 -r 1 172.16.0.14 1.3.6.1.2.1.1.1.0
snmpget -v2c -c "$SNMP_COMMUNITY" -t 2 -r 1 172.16.0.14 1.3.6.1.2.1.1.5.0
snmpwalk -v2c -c "$SNMP_COMMUNITY" -t 2 -r 1 172.16.0.14 1.3.6.1.2.1.1
snmpwalk -v2c -c "$SNMP_COMMUNITY" -t 2 -r 1 172.16.0.14 1.3.6.1.2.1.2.2.1.2
snmpwalk -v2c -c "$SNMP_COMMUNITY" -t 2 -r 1 172.16.0.14 1.3.6.1.2.1.99.1.1.1
```

Interpret those as:

- `sysDescr.0`: device/firmware description.
- `sysName.0`: hostname configured on the device.
- `system` walk: standard identity/system objects.
- `ifDescr` walk: interface rows and names.
- ENTITY-SENSOR-MIB walk: sensor rows if implemented and permitted; no results may simply mean unsupported or access restricted.

Then verify the pipeline end-to-end:

1. Save that same target/version/community in the UI/config; ensure collector is running and log says it received an SNMP response.
2. Compare `sysDescr`, `sysName`, interface names and sensor raw values to the direct `snmpget`/`snmpwalk` output. The UI should match the same device, OID/index and last-poll time.
3. Check OpenSearch documents:

   ```sh
   curl 'http://127.0.0.1:9200/nms-device-inventory/_search?pretty'
   curl 'http://127.0.0.1:9200/nms-poll-metrics/_search?pretty'
   ```

4. For temperature, compare the normalized °C value against the device's own web UI/CLI and confirm sensor index, status, scale, precision and units. Repeat a few polls; a plausible value and consistent trend provide a stronger check than one sample.

If `snmpget` times out but Telnet works, SNMP still is not verified: inspect agent enablement, community/version, permitted manager source IP/ACL, routing/firewall for UDP/161. On the manager, `sudo tcpdump -ni any 'host DEVICE_IP and udp port 161'` should show a request and a response.

If `sysUpTime.0` returns `Timeticks` but an optional MIB object returns **`No Such Object`**, the IP, community and SNMP request/response path are working. The agent answered but does not expose that object in its active MIB view. Check `sysDescr.0` and `sysObjectID.0` to identify the responding model. The dashboard still shows standard inventory; optional serial, CPU, memory or sensor values appear only when exposed by that agent.

```
snmpget -v2c -c "$SNMP_COMMUNITY" -t 3 -r 1 172.16.0.14 1.3.6.1.2.1.1.1.0
snmpget -v2c -c "$SNMP_COMMUNITY" -t 3 -r 1 172.16.0.14 1.3.6.1.2.1.1.2.0
snmpwalk -v2c -c "$SNMP_COMMUNITY" -t 3 -r 1 172.16.0.14 1.3.6.1.2.1.2
```

### Cross-vendor support boundary

Another vendor's device can be added if it is reachable and its SNMP agent permits the configured manager, protocol version and read-only credential. System and interface objects use standard MIBs where the agent implements them. For CPU/RAM, HOST-RESOURCES-MIB is tried first, then a verified model profile, then the available UCD-SNMP-MIB fallback. None is guaranteed on every vendor/model. Serial and hardware sensors are optional. Organization, branch and tags are NMS metadata, not universal SNMP values. Private switch and LTE OIDs in the workbook remain unverified and are not polled until their meaning is confirmed. The only bundled private metric is the narrowly matched SE228C memory scalar that was GUI-correlated in the supplied lab sample.

This implementation supports explicit IPv4 targets and SNMPv1/v2c/v3. v1/v2c communities are unencrypted on the wire; SNMPv3 authPriv uses SHA-1/SHA-256 and AES-128 when configured. The local simulator now exercises v1, v2c and all three v3 security levels. Real-device compatibility still needs to be confirmed per vendor/model/firmware. Traps, automatic subnet discovery, and alerting are later features.

## Scale and production architecture

### Net-SNMP native worker and durable queue foundation

The collector migration is incremental. `collector/netsnmp_worker.c` is a persistent JSON-lines helper using the Net-SNMP C session API, and `collector/netsnmp_engine.py` owns one helper process per Python polling thread rather than starting a process per OID. Set `SNMP_ENGINE=netsnmp` to require the helper, `pysnmp` to keep the validated legacy engine, or `auto` to select the helper only when executable and explicitly log fallback to PySNMP. Selection occurs at collector startup. The default remains `pysnmp` until native protocol parity has been validated. The request contract carries host/port, version, credentials, operation, timeout/retries and row limits; logs omit the request payload and secrets.

Build the native helper on a host with Net-SNMP and json-c development headers:

```sh
sudo apt install build-essential pkg-config libsnmp-dev libjson-c-dev
cd collector
./build_netsnmp_worker.sh
```

The inspected development environment has the `snmpget` runtime tool but lacks `net-snmp-config`, Net-SNMP development headers and json-c development metadata. The helper did not compile here, so native v2c/v3 protocol validation remains outstanding. The poll path has an engine selector, but the default remains PySNMP; selecting `netsnmp` fails closed unless the helper is present and executable.

The collector scheduler now writes due jobs to `nms-poll-jobs`, and worker tasks scan/claim them with atomic leases, renew leases during polling, persist completion, and retry device failures with bounded backoff. Each device has one stable in-flight job ID to prevent overlapping polls; expired leases can be reclaimed, and exhausted expired jobs become failed. The payload contains the configured device target but not its SNMP secret. This is an OpenSearch-backed durable queue, not yet tested against a production cluster or with multiple live collector instances; do not claim distributed reliability until those integration/failure tests pass.

The current single-host installation stores target, organization and branch configuration in OpenSearch; `collector/devices.json` is retained only as a one-time import copy. Credentials are kept in a restricted local vault and encrypted when the production key is configured; telemetry is stored in OpenSearch. The API has scrypt-hashed user records, four-hour HMAC bearer sessions, viewer/operator/admin RBAC, login throttling and structured audit events. OpenSearch still needs a separately provisioned secured cluster. Queue leases provide duplicate-claim coordination in code, but multi-collector behavior has not yet been exercised against a live OpenSearch cluster; distributed reliability is therefore unvalidated.

For a larger fleet, use a relational inventory/configuration database (such as PostgreSQL) as the source of truth for target identity, site metadata, credentials references, polling profile and lifecycle. Store credentials in a secrets manager. Run a scheduler that assigns each target a due time with jitter and places work on a durable queue. Horizontally scaled collector workers poll targets with bounded concurrency and per-device/subnet limits, then batch results into OpenSearch. Store latest device state in an inventory index and time-series poll data in a metrics index with explicit mappings, aliases, retention/rollover policies and downsampled longer-term history. Keep metric names, units, timestamps, device identity and collection status normalized; do not dynamically create one OpenSearch field per vendor OID, which risks mapping explosion. The API should paginate/filter inventory, and the UI should request only the current page and selected time range.

### Current readiness and remaining production work

Implemented now: collector polling concurrency is bounded by a configurable worker pool, per-target poll intervals are honored, small scheduling jitter avoids synchronized polling bursts, target edits continue to reload, history has configurable age-based cleanup, and verified vendor/model profiles can be reloaded without restarting the collector. This resolves the earlier sequential-polling and single-global-interval limitations for a single collector process and provides a data-driven way to add validated OIDs without changing poll code.

Still required for a real production rollout: test profile values against physical devices and supported firmware; replace the local encrypted credential vault with a managed secrets manager; deploy an authenticated OpenSearch cluster with rollover/retention; provision backups and restore drills; and perform representative fleet load/capacity tests. Target, organization and branch configuration now live in OpenSearch; `collector/devices.json` is only a one-time import copy. API auth/RBAC, API/OpenSearch TLS configuration, credential encryption, audit logging, staged profile approval and service restart policies are implemented, but must be configured with deployment secrets and certificates.

### MIB registry and model validation

MIB modules are stored in OpenSearch index `nms-mib-registry`. Upload requires an authenticated admin and `curl`; files are capped at 2 MiB and checked for text encoding, ASN.1 module/filename match and numeric OID prefix. PySMI parses the module and resolves imports from built-in SMI definitions and already registered MIBs; compilation has a 20-second timeout. The registry keeps source hash, parsed OBJECT-TYPE summaries and dependency names. Compatibility metadata requires vendor, exact model, sysObjectID prefix and a firmware regex. The initial state is **pending**. To reach **tested**, a different admin must cite evidence and select a real inventory device whose reported PEN owner/vendor, exact model, sysObjectID and `sysDescr` firmware match. Approval needs a change reference from someone other than the tester; activation needs evidence from someone other than the approver. This is an auditable operator workflow; the evidence remains human attestation. Uploading/activating a MIB never makes the collector poll it.

Example upload (the MIB filename stem must equal its declared module name):

```sh
curl --fail-with-body -X PUT \
  'http://127.0.0.1:5001/api/mibs/TECHROUTES-MIB?vendor=TechRoutes%20Network%20Pvt.%20Ltd.&model=TR-2105CAT&sys_object_id_prefix=1.3.6.1.4.1.37831.2.1&firmware_regex=%5E1%5C.2%5C.3%24' \
  -H "Authorization: Bearer $NMS_TOKEN" \
  -H 'Content-Type: application/octet-stream' \
  --data-binary @'/path/to/TECHROUTES-MIB.mib'
```

Look up only an exact vendor/model pair:

```sh
curl --fail-with-body --get 'http://127.0.0.1:5001/api/mibs' \
  -H "Authorization: Bearer $NMS_TOKEN" \
  --data-urlencode 'vendor=TechRoutes' --data-urlencode 'model=TR-2105CAT'
```

The supplied bundle is mostly standard IETF/IANA MIBs and is useful as a decoding/reference library: IF-MIB, IP/IP-FORWARD, TCP/UDP, BRIDGE, EtherLike, HOST-RESOURCES, BGP4, OSPF, RIPv2, RMON, and SNMP framework modules. Several NET-SNMP/UCD modules apply to agents implementing those extensions, and DISMAN/AGENTX/SMUX describe agent-side capabilities rather than universal device telemetry. `TECHROUTES-MIB.mib` is the most directly useful private module for the TechRoutes TR-2105CAT; it declares PEN 37831 and model-specific identity, interfaces and health objects. The `SYSTROME` profile is a separate model mapping. Standard MIB modules are not automatically device-compatible merely because they are included.

The PySMI check compiled 66 of the 72 supplied modules with the supplied dependency bundle. Six were not accepted: OSPF-MIB, OSPF-TRAP-MIB, RIPv2-MIB, SMUX-MIB and SOURCE-ROUTING-MIB depend on the absent RFC-1212 module; NET-SNMP-PASS-MIB fails compilation. Upload missing dependencies before dependent modules, and do not mark the rejected modules compatible until their source/dependencies are corrected.

### Profile registration and approval API

Profiles are JSON request payloads but are stored in OpenSearch; JSON is no longer the collector's runtime profile store. The example file is imported once as pending, preserving it as a migration seed. `POST /api/vendor-profiles` creates pending profiles; `GET /api/vendor-profiles?state=pending` lists them. The profile's `match` must include exact `vendor`, `model`, `sys_object_id_prefix`, `model_regex` and a firmware-specific `firmware_regex`. Metrics must have unique keys, numeric OIDs, supported operations/types, and `status: verified` before activation.

Move through the lifecycle with `POST /api/vendor-profiles/{id}/transition` and JSON such as `{"to_state":"tested","device_id":"DEVICE_UUID","evidence":"Compared OID and unit against device UI on firmware ..."}`. Approval uses `{"to_state":"approved","evidence":"...","change_ticket":"NET-123"}`. Activation uses `{"to_state":"active","evidence":"..."}`. Use separate admin identities for author/tester/approver/activator. `POST /api/vendor-profiles/{id}/deactivate` immediately removes an active profile from collection; collector refreshes within 20 seconds. `PUT /api/vendor-profiles/{id}` edits only pending profiles.

### systemd service files

There are intentionally **two NMS services**. `snmp-nms-api.service` runs Node/Express for HTTP, authentication, configuration and dashboard queries. `snmp-nms-collector.service` runs Python and continuously polls devices. systemd can restart and monitor them independently. The files in `deploy/` assume `/opt/snmp-nms` and the dedicated `snmpnms` OS user. Install Node/Python dependencies and give the API write access only to the collector credential-vault directory; the collector unit has read-only project access.

For the first production administrator, run `node backend/scripts/hash-password.js <username> admin` in a terminal. It prompts without echo (minimum 14 characters) and prints a scrypt record; put it in `NMS_AUTH_USERS` in `backend/.env`. On first startup it is copied into `nms-users`; later accounts and role changes are managed in the UI. Changing that environment map later does not overwrite database accounts. Set `NMS_AUTH_TOKEN_SECRET` to a random secret of at least 32 characters. Set the same base64 32-byte `NMS_CREDENTIAL_ENCRYPTION_KEY` in `backend/.env` and `collector/.env`. Keep both env files readable only by the service account/root.

Update `backend/.env` and `collector/.env` with the production OpenSearch `OPENSEARCH_URL=https://<opensearch-host>:9200`, `OPENSEARCH_USERNAME`, `OPENSEARCH_PASSWORD`, and (for a private CA) `OPENSEARCH_CA_CERT=/path/to/ca.crt`. Set `NODE_ENV=production` for the API and point `FRONTEND_ORIGIN` at the browser origin only when frontend/API are cross-origin. Keep `HOST=127.0.0.1` and `PORT=5001` behind Caddy. Set matching `SNMP_DEVICE_TARGET_INDEX` and `SNMP_PROFILE_INDEX` values in API/collector env; other index names can use their documented defaults. `SNMP_LEGACY_TARGETS_FILE` is only the one-time `devices.json` import source. Collector tuning fields include `SNMP_MAX_CONCURRENCY`, `SNMP_TIMEOUT`, `SNMP_RETRIES`, `POLL_INTERVAL_SECONDS`, and `METRIC_RETENTION_DAYS`.

The included `deploy/Caddyfile` assumes DNS for `nms.example.com`, serves the Vite build and terminates browser HTTPS while proxying API calls to loopback. Replace the example hostname, point DNS to the server, allow inbound ports 80/443, and install Caddy separately; Caddy obtains and renews the public TLS certificate automatically. No browser certificate files need to be copied into this project. The OpenSearch CA certificate is separate: provide it only when OpenSearch uses a private/untrusted CA. `NMS_TLS_CERT_FILE` and `NMS_TLS_KEY_FILE` are only needed if Node API TLS is enabled directly; with the included Caddy reverse proxy, keep them empty and use loopback HTTP between Caddy and the API. SNMP devices do not need web certificates for v3; SNMPv3 uses the configured USM authentication/privacy protocols and credentials. Build the frontend with `cd frontend && npm ci && npm run build`. Then install and start:

```sh
sudo install -m 0644 deploy/snmp-nms-api.service /etc/systemd/system/
sudo install -m 0644 deploy/snmp-nms-collector.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now snmp-nms-api snmp-nms-collector
sudo systemctl status snmp-nms-api snmp-nms-collector
sudo journalctl -u snmp-nms-api -u snmp-nms-collector -f
```

These units assume `/opt/snmp-nms`, populated production env files, an installed collector virtualenv, and a secured HTTPS OpenSearch cluster. Check `curl https://nms.example.com/health/ready` and the authenticated `/api/status`; inspect failures with `journalctl -u snmp-nms-api -u snmp-nms-collector`. The systemd templates restart failed processes, and API readiness checks OpenSearch plus target, organization/branch, profile and user registries. The sample compose configuration remains development-only and has its OpenSearch security plugin disabled. `backend/tests/` uses a mocked OpenSearch client for migration, organization rules and account security; `collector/tests/` contains the local SNMP agent simulator for v1/v2c/v3 behavior. These do not replace real vendor/model/firmware lab checks.

### API login and role access

`viewer` can read inventory and metrics; `operator` can onboard/edit devices and review registries; `admin` can delete devices, manage organizations/branches and user accounts, upload MIBs, and change profile/MIB lifecycle. The new login screen has a distinct NMS design. The **Account Management** page lets admins create users, change roles, reset passwords, disable or delete accounts. Passwords are scrypt hashed in `nms-users` and are never returned by the API; deleting/disabling the last active admin is blocked. API tokens last four hours and are stored in browser session storage. `/health` and `/api/auth/mode` are public; other `/api` routes require a bearer token when authentication is enabled. Login is throttled per source IP and successful/failed logins plus registry/device/account mutations emit structured audit lines to journald. In development, auth is optional until accounts exist; in production the API requires one active admin, a token secret, credential encryption key and authenticated HTTPS OpenSearch.

For the first production admin only, generate a scrypt record interactively and put it in `NMS_AUTH_USERS`. First API startup seeds it once into `nms-users`; after that, manage accounts from the UI. Changing the environment map later does not overwrite database accounts.

To sign in via API (use the UI for browser login):

```sh
curl --fail-with-body -X POST http://127.0.0.1:5001/api/auth/login \
  -H 'Content-Type: application/json' \
  --data '{"username":"admin","password":"<admin password>"}'
```

### Verification

Run the collector's unit and local-agent checks:

```sh
cd collector
.venv/bin/python -m unittest discover -s tests -v
```

The local PySNMP agent exercises v1, v2c, v3 `noAuthNoPriv`, `authNoPriv`, and `authPriv` over UDP and checks the auth builders/credential decryption/model matching. It is a protocol simulation; test each supported vendor/model/firmware with the real device before activation. The supplied MIB bundle compilation result is recorded above. Load testing against a representative fleet and an authenticated OpenSearch deployment still needs a deployment-sized environment.

At a one-minute cadence, 10,000 devices produce about 10,000 device poll documents per minute (14.4 million per day before interface detail and replicas). Capacity planning must measure payload size, polling latency, index throughput, retention and shard count with representative device/interface counts before choosing cluster sizing. The exact poll interval and retained history are product requirements, not assumptions.

## OID references

- RFC 3416 defines SNMP GET and GETNEXT protocol operations: [RFC Editor](https://www.rfc-editor.org/rfc/rfc3416).
- RFC 3433 defines ENTITY-SENSOR-MIB and explains that sensor values need type, scale and precision: [RFC Editor](https://www.rfc-editor.org/rfc/rfc3433).
- Net-SNMP explains GETNEXT-based walks and examples: [snmpwalk tutorial](https://www.net-snmp.org/wiki/index.php/TUT%3Asnmpwalk).
- PySNMP 7.1's asyncio API used by the collector: [official documentation](https://docs.lextudio.com/pysnmp/v7.1/docs/pysnmp-hlapi-tutorial).

## Local application and trap receiver

For one-command local startup, setup, trap forwarding, MIB upload and manager explanation, see [Local run and traps](docs/LOCAL_RUN_AND_TRAPS.md). The collector/service file-by-file responsibility map is [here](docs/COLLECTOR_FILE_MAP.md). From the project root, copy `.env.example` to `.env`, check `./nms.sh doctor`, then run `./nms.sh start`. Use `./nms.sh status`, `./nms.sh logs`, and `./nms.sh stop` to operate the app. The launcher relies on the configured OpenSearch service and does not spawn a second OpenSearch process.

The dedicated `collector/trap_receiver.py` receives notifications independently from the poller and stores them in `nms-trap-events`; `GET /api/traps` and the React Trap Events page expose received records. The local default port is unprivileged UDP 1162. Standard UDP/162 delivery requires a manually configured local redirect or port capability. The launcher never invokes sudo. Trap receiver implementation and UI have code now, but end-to-end receipt, SNMPv3 notifications and the device-to-laptop route must be confirmed with an actual incoming packet before claiming device trap delivery verified.

The existing MIB `PUT /api/mibs/:filename` registry is wired to optional MIB files on Add Device. The raw ASN.1 source and source checksum remain in OpenSearch, parsed object metadata is retained without dynamic mapping, and missing compatibility evidence remains unverified. An uploaded MIB alone does not activate its OIDs.
