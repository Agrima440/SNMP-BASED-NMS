# SNMP-NMS Architecture Review

**Purpose:** Management review and approval before implementation begins  
**Status:** Proposed architecture; decisions below are not yet approved  
**Scope:** Standalone SNMP-NMS. No Nimbus code or runtime dependency is proposed.

## 1. Business objective

SNMP-NMS is intended to become a standalone, multi-vendor monitoring product. It will onboard third-party routers, switches and other SNMP-capable devices, collect their supported health and interface data, and present inventory, history and alarms through a common dashboard.

The first product scope is **monitoring-first**. A future, separately approved Northbound REST API can provide normalized device, interface, metric and event data to Nimbus or other OSS/BSS systems. This keeps SNMP-NMS independently deployable while supporting the longer-term goal of showing non-Systrome devices in a broader network-management view.

The product can expand over time from SNMP polling and traps to capability-based RMON, NETCONF/YANG and streaming telemetry. These are roadmap items; device support and business scope must be established before enabling them.

## 2. Proposed high-level architecture

```mermaid
flowchart LR
  subgraph Southbound[Device-facing southbound]
    Devices[Network devices and SNMP agents]
    Poller[Scheduler and poller workers]
    NetSNMP[Net-SNMP native polling engine]
    Trap[Separate Net-SNMP snmptrapd receiver]
    Devices <-->|GET / GETNEXT / GETBULK| NetSNMP
    Poller --> NetSNMP
    Devices -->|Traps / informs, typically UDP 162| Trap
  end

  Poller --> Queue[Durable work queue and assignment]
  Trap --> Events[Event normalization and processing]
  NetSNMP --> Normalize[Metric normalization and validation]
  Normalize --> Search[(OpenSearch: inventory, metrics, event search)]
  Events --> Search
  Events --> State[(PostgreSQL: event state and acknowledgements)]
  Control[(PostgreSQL: configuration and control state)] --> Poller
  Mibs[MIB registry and approved vendor profiles] --> Control
  UI[React dashboard] <-->|Northbound REST API| API[Node / Express API]
  API --> Control
  API --> Search
  API --> Mibs
  API -->|Future normalized integration| Nimbus[Optional external consumer]
```

This diagram is a proposal, not a statement that these components already exist. The existing project currently has a React UI, a Node/Express API, OpenSearch, and a Python collector using PySNMP. It does not yet use Net-SNMP as its polling engine, and a trap receiver/event pipeline was not found in the audit.

| Component | Purpose |
|---|---|
| **Device SNMP agents** | Expose supported standard and vendor-specific objects. Polling is initiated by the manager; devices send traps/informs separately when configured and supported. |
| **Net-SNMP polling engine** | Proposed actual SNMP communication engine for v2c/v3 reads and walks. The native integration approach needs a proof of concept. |
| **Scheduler and pollers** | Decide when a device/item is due, assign work, enforce configured limits, collect values and report worker health. Concurrency policy is still open. |
| **Trap receiver** | Separate `snmptrapd` listener for incoming traps/informs, with its own intake and event-processing path. |
| **MIB registry and vendor profiles** | Store MIB source/metadata and approved, explicit OID-to-monitoring-item mappings with compatibility and approval evidence. |
| **Processing layer** | Validate response types, units and values; mark unsupported/stale/error states; normalize metrics and events without inventing values. |
| **PostgreSQL (proposed)** | Transactional source of truth for device/configuration, users, groups, templates, schedules, leases, approvals, event state and acknowledgements. |
| **OpenSearch (proposed)** | Searchable inventory and high-volume metric/history/event data, with explicit mappings and retention/rollover policy. Its continued use versus PostgreSQL-only storage needs approval and cost/performance evaluation. |
| **React dashboard and REST API** | Operator UI and versioned Northbound contract for inventory, interfaces, history, health and events. |

## 3. Polling flow

1. An operator onboards a device and selects its SNMP version and protected credential reference. The device is assigned a generic or approved compatible template/profile.
2. The scheduler determines due monitoring items from configured intervals. It staggers work and applies approved device/subnet limits.
3. A poller claims an assigned job and asks the Net-SNMP engine to issue GET, GETNEXT or GETBULK requests to the device agent, normally on UDP/161.
4. The engine returns values or a specific timeout, authorization, unsupported-object or protocol error.
5. Processing validates data type, units, ranges, counter behavior and profile applicability. Unsupported objects remain unsupported/not reported; they are not converted to zero.
6. Normalized latest state and timestamped measurements are written to their selected stores. The scheduler records completion or schedules an eligible retry.
7. The dashboard shows value provenance, last attempt, last successful poll and stale/unsupported state.

Polling is a manager-initiated request/response flow. It is different from a device-originated trap.

## 4. Trap and event flow

1. A configured device sends a trap, or an inform where supported, to a designated receiver. The receiver listens on a configured interface/port, commonly UDP/162.
2. The separate Net-SNMP `snmptrapd` process validates configured access and passes the notification to a bounded, durable intake path.
3. Event processing maps notification OIDs and varbinds to normalized event fields, identifies the device where possible, and records parsing or identity uncertainty.
4. Deduplication/correlation groups repeated notifications; configurable flapping rules can suppress repeated notifications while preserving occurrence counts and history.
5. Acknowledgements, maintenance suppression, recovery events and notification policies update the event lifecycle. Only relevant normalized events are sent Northbound.

Trap delivery and processing latency depend on device behavior, network, receiver capacity and downstream processing. The design makes no universal sub-second delivery promise; the complete path must be measured.

## 5. Net-SNMP proposal and proof-of-concept checks

Net-SNMP is proposed because management requires it as the actual SNMP engine, and its project provides both a library/API for SNMP applications and a separate trap receiver. The current audited collector instead imports PySNMP. On the inspected development machine, Net-SNMP command-line tools and a runtime library were present, but development headers/pkg-config and `snmptrapd` were not found. Deployment dependencies therefore need to be specified and verified.

Two native integration options should be compared before selection:

| Option | Review points |
|---|---|
| **C helper/worker linked to `libnetsnmp`** | Process isolation, bounded request handling, safe local IPC, lifecycle and packaging. |
| **Direct Python native binding** | C memory ownership, blocking calls, thread/process safety, build portability and crash isolation. |

Per-request CLI subprocesses are suitable for diagnostics and an early connectivity check, but should not be selected as the production polling engine without evidence on secret handling and fleet-scale process overhead.

The proof of concept should compare both native approaches for SNMPv2c and required SNMPv3 security levels; GET, GETNEXT, GETBULK and WALK; timeout/retry and error behavior; malformed/unsupported values; large table walks; memory/lifecycle safety; concurrency isolation; credential redaction; build/deploy effort; and representative latency/throughput. Local simulation is useful but does not establish real-device compatibility. PySNMP should remain only as a migration comparison path until equivalent normalized results have been verified; it is not the proposed final primary engine.

## 6. MIB upload and device compatibility

An uploaded MIB is a schema/reference input, **not an instruction to poll every OID in that file**. The proposed flow is:

1. An authorized operator uploads the vendor-provided module and records its source/version/checksum.
2. The parser checks ASN.1 syntax, module identity, imports/dependencies, OBJECT IDENTIFIER/OBJECT-TYPE definitions, syntax, access, status, units, description and table/index metadata.
3. The registry extracts the enterprise subtree and candidate object descriptions. Enterprise ID helps identify an organization’s OID namespace; it does not by itself prove an exact product or firmware match.
4. A device identity record is assembled from configured vendor/model plus reported `sysObjectID`, model and firmware objects/description where reliable. The supplied validation spreadsheet shows `sysObjectID` values that did not identify the vendor on its two tested devices, so it cannot be the only matching signal.
5. A reviewer binds selected objects to named monitoring items, validates actual response type/unit/index and expected device behavior on a matching model/firmware, and records evidence.
6. Independent review/approval activates a versioned profile only for matching devices. Rollback disables that profile version without deleting its audit history.

The supplied TechRoutes MIB declares enterprise ID **37831** and TR-2105CAT identity `.1.3.6.1.4.1.37831.2.1`. Its descriptions say the `.1.3.6.1.4.1.37831.1.3.3` value is a scaled one-minute load average, not CPU percent; temperature is not applicable on that model; and several reboot/QoS/SLA objects are stubs. Those objects must not appear as real metrics. The supplied spreadsheet tested a switch and a Linux-based LTE gateway, not a demonstrated matching TechRoutes TR-2105CAT; it therefore does not validate this MIB against that product.

## 7. Regional pollers and trap receivers

The proposed future regional design places a poller close to a device group/region. It collects locally, buffers within a defined limit during central connectivity loss, and forwards normalized measurements. A regional trap receiver separately accepts local notifications and forwards relevant normalized events. Poller assignment and receiver routing are distinct responsibilities; a polling proxy is not a trap server.

The first release could be central-only or include one pilot region. That rollout choice needs approval. Regional operation adds deployment, certificate/identity, queue durability, buffer encryption, replay, upgrade and health-management requirements. It should not be implied by merely running multiple collector processes.

## 8. Future protocol roadmap

| Capability | Possible role | Enablement condition |
|---|---|---|
| **RMON** | SNMP-based remote traffic/history/alarm groups on capable devices. | Detect supported groups and validate device/resource impact; not all agents implement them. |
| **NETCONF** | Structured device configuration and state operations. | Separate adapter and security model; provisioning remains out of initial scope unless approved. |
| **YANG** | Models/schema describing configuration, state and operations used with management protocols. | Load the correct vendor/standard model and validate its version/capabilities per device. |
| **Streaming telemetry** | Push-oriented high-frequency measurements where agents/exporters support it. | Separate ingest protocol, authentication, buffering and data-rate capacity plan. |

These are capability-based future integrations, not assumptions about every SNMP device. Initial product priority is monitoring via SNMP and traps.

## 9. Growth to 10,000–20,000 devices and beyond

The architecture is intended to grow through measured horizontal poller assignment and regional deployment, bounded queues, durable leases, rate limits, batch metric writes, explicit OpenSearch retention/rollover, and observable backlog/worker health. Device groups and templates let operators scale configuration without hand-defining every OID on every device.

The current project does not establish a tested capacity for 10,000 or 20,000 devices. Capacity depends on polling intervals, number of OIDs and table rows, device response time, timeout/retry rates, network locality, storage payload and retention. Before any capacity commitment, benchmark representative devices and templates, calculate target polls/second, measure end-to-end data freshness, and test failure/backlog recovery. Concurrency must be approved before its production implementation is finalized.

## 10. Data and API boundaries

The proposed PostgreSQL schema covers devices, credentials references, organizations/groups, vendor/model/firmware catalog, MIB/profile versions and approvals, templates/items, polling policies, poller assignment/leases, triggers, events/acknowledgements, maintenance and notification delivery state.

OpenSearch is proposed for latest searchable inventory, timestamped metric samples/trends and event search. Time-series indexes need explicit mappings and a tested rollover/retention policy. A PostgreSQL-only telemetry option remains a cost/performance alternative; no migration should happen before benchmark and record-count/checksum reconciliation.

The versioned Northbound REST API should expose normalized devices, interfaces, metrics, capabilities, health and events with pagination and scoped service authentication. Metrics include collection time, unit, source/profile version and quality state. External consumers should not receive device credentials or UI session tokens. This API makes future Nimbus integration possible without importing Nimbus into this project.

## 11. Proposed delivery stages

| Stage | Deliverable and exit evidence |
|---|---|
| **Architecture approval** | Approve storage trade-off, native integration PoC, first-release deployment footprint and monitoring/provisioning boundary. Keep polling concurrency explicitly open. |
| **Net-SNMP PoC and migration** | Compare helper vs binding; validate required v2c/v3 operations, error handling, credential safety and real-device behavior; preserve current normalized metrics during cutover. |
| **Scheduling and regional foundations** | After concurrency approval: durable due work, leases, duplicate prevention, limits, retries, poller health and pilot regional recovery. |
| **MIB/templates/items** | Versioned parser registry, device compatibility evidence, explicit approved items, template assignment and unsupported/stub handling. |
| **Traps and events** | Separate receiver, normalized durable events, dedupe/flapping, acknowledgements, recovery and notification policy. |
| **History/UI/Northbound** | Trends, triggers, groups/templates/items, event and maintenance screens, queue/poller health, documented API contract. |
| **Release validation** | Real-device matrix, load/failure/security tests, deployment and restore/rollback evidence. |

## 12. Decisions Requiring Management Approval

1. **Net-SNMP integration:** approve a proof-of-concept comparison between a C helper linked to `libnetsnmp` and a direct native Python binding before choosing the production approach.
2. **Database:** approve evaluating PostgreSQL-only versus PostgreSQL + OpenSearch, including operating cost and representative telemetry benchmarks.
3. **Polling policy:** decide strict sequential versus bounded-worker polling only after reviewing device-impact and throughput test evidence. No concurrency model is approved here.
4. **Deployment footprint:** choose central-only for first release or a regional poller/trap-receiver pilot.
5. **Initial scope:** confirm monitoring-only first release versus any SNMP SET/NETCONF/YANG provisioning work. Proposal is monitoring-first.

## Open technical questions for management

- What initial device count, growth target, polling freshness, and supported poll intervals should sizing use?
- Which vendors/models/firmware belong in the first supported-device matrix, and which physical lab devices/credentials can be used for validation?
- Which SNMPv3 authentication/privacy algorithms are mandatory for customer devices?
- What are the allowed per-device and per-subnet request rates, and who approves the sequential/bounded policy after benchmark results?
- Is PostgreSQL + OpenSearch operating cost acceptable, or should PostgreSQL-only telemetry be the first benchmark target?
- Should the first install be central-only, or must a regional proxy be included in the first customer pilot?
- Which trap/inform OIDs and event types are required first (link state, reboot, dying gasp, environmental alarms)?
- Which notification channels, escalation/acknowledgement rules, and flapping windows are required?
- Is initial release strictly monitoring-only? Are SNMP SET or NETCONF provisioning explicitly out of scope?
- What normalized Northbound fields/authentication contract does the future Nimbus integration need, and who owns its review?
- What retention duration, trend resolution, backup/restore objective, and deployment-cost ceiling should drive storage design?
- Who supplies and approves vendor MIB files, exact model/firmware compatibility evidence, and profile rollback authorization?
