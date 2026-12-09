# Collector and service file map

| File | Responsibility and caller | Requirement |
| --- | --- | --- |
| `collector/collector.py` | Poll scheduler/worker entry point. Loads device targets, selects engine, polls devices, normalizes identity/interfaces/sensors/metrics, stores inventory/history/raw OID snapshots, and coordinates queue leases/retries. | Runtime, required |
| `collector/poll_queue.py` | OpenSearch-backed durable job creation, claiming, lease recovery/renewal, retry state, completion, and secret-free job payload helpers. Called by `collector.py`. | Runtime, required |
| `collector/netsnmp_engine.py` | Python JSON Lines IPC client; keeps a long-lived helper per polling thread and restarts a failed helper on the next request. Used only for native engine selection. | Runtime when native engine selected |
| `collector/netsnmp_worker.c` | Native Net-SNMP operation worker: GET/GETNEXT/GETBULK/WALK, v1/v2c/v3 USM, timeouts/retries and typed response serialization. | Build source; binary is generated and ignored |
| `collector/build_netsnmp_worker.sh` | Checks compiler, Net-SNMP and json-c development files, then compiles the helper. | Build time |
| `collector/trap_receiver.py` | Separate UDP notification service. Decodes traps/informs, strips SNMPv1 community varbinds, resolves compatible active MIB OIDs, deduplicates/rate-limits, and stores events in OpenSearch. | Runtime when trap events are needed |
| `collector/mib_validator.py` | Compiles uploaded ASN.1 modules with PySMI, checks imports/dependencies, and emits parsed numeric OID/type/access/revision definitions. Invoked by the Express MIB API over stdin/stdout. | Runtime for MIB upload; testable standalone |
| `collector/requirements.txt` | Python package lock ranges for PySNMP, dotenv, cryptography and PySMI. OpenSearch REST access uses Python standard library. | Installation |
| `collector/devices.example.json` | Non-secret example of the legacy device target document shape used for initial migration/reference. Live targets are read from OpenSearch. | Documentation/migration reference |
| `collector/vendor_profiles.example.json` | Example profile structure. Approved runtime profiles are read from the OpenSearch vendor profile index. | Documentation/migration reference |
| `collector/devices.json` | Present local ignored migration/configuration file. It is not the runtime inventory source once devices are registered in OpenSearch. Do not commit it; migrate required device records through the authenticated API, then archive/delete it only after confirming the migration. | Local legacy state; not required for normal runtime |
| `collector/credentials.json` | Present local ignored credential state. It is not the queue payload or public API credential source. Keep it private; do not commit or delete until any legacy credentials have been migrated to the encrypted credential store and tested. | Local legacy secret; migration-only |
| `collector/tests/snmp_simulator.py` | Local simulated SNMP agent fixture used by simulator tests. | Test only |
| `collector/tests/test_collector.py` | Credential safety, identity/profile matching and SNMP auth-builder tests. | Test only |
| `collector/tests/test_netsnmp_engine.py` | IPC persistence/restart/error handling and OID rendering regression tests. | Test only |
| `collector/tests/test_poll_pipeline.py` | Scheduler-to-worker job orchestration, stale claim, retry and secret-free payload tests. | Test only |
| `collector/tests/test_poll_queue.py` | Queue claim races, lease renewal/recovery, retries and duplicate scheduling unit tests. | Test only |
| `collector/tests/test_snmp_simulator.py` | Real UDP loopback simulator coverage for operations, v1/v2c/v3, helper restart and concurrent helper IPC. | Test only |
| `deploy/snmp-nms-api.service` | Future systemd unit for Express backend. Uses `/opt/snmp-nms` deployment paths; it is not installed by local startup. | Future deployment |
| `deploy/snmp-nms-collector.service` | Future systemd unit for polling scheduler/worker. | Future deployment |
| `deploy/snmp-nms-traps.service` | Future separate systemd unit for notification receiver. | Future deployment |
| `deploy/Caddyfile` | Future reverse proxy example. Public DNS/certificates/server provisioning are outside the local phase and this file is not needed by `nms.sh`. | Future deployment/reference |
| `backend/src/server.js` / `backend/src/app.js` | Starts Express and mounts HTTP middleware, authentication, device/MIB/trap/observation endpoints, validation and error handling. Routes call service/repository functions; the UI never talks directly to OpenSearch. | Runtime API |
| `backend/src/config/database.js` / `backend/src/config/env.js` | Loads service configuration and provides OpenSearch index names/client configuration. | Runtime API |
| `backend/src/routes/*Routes.js` / `backend/src/controllers/*Controller.js` | Define HTTP route grouping and translate validated requests into service calls. Device/MIB/trap endpoints are currently mounted through `app.js`; organization/account routes remain separate modules. | Runtime API |
| `backend/src/services/*Service.js` | Apply device/account/organization business rules before repository access; `deviceService.js` now persists target polling and identity settings without returning secrets. | Runtime API |
| `backend/src/repositories/*Repository.js` / `backend/src/models/*Schema.js` | Encapsulate OpenSearch reads/writes and schemas for their respective domain. | Runtime API |
| `frontend/src/features/provisioning/DeviceForm.jsx` | Add Device workflow for target, SNMP settings and optional MIB uploads. | Runtime UI |
| `frontend/src/features/mibs/MibRegistry.jsx` / `frontend/src/features/traps/TrapEvents.jsx` | Authenticated MIB registry/validation display and searchable trap event details. | Runtime UI |
| `nms.sh` | Root local process launcher. Checks OpenSearch, tracks its own process groups, detects an already running checkout process, writes separate logs, and exposes start/stop/restart/status/logs/doctor. It never starts OpenSearch or elevates privileges. | Local runtime entry point |
| `.env.example` | Documented local environment contract with blank secret values. Copy to ignored `.env`. | Configuration reference |
| `docs/LOCAL_RUN_AND_TRAPS.md` | Setup, polling/trap flow, local port 162 guidance, MIB use, limitations and manager-friendly explanation. | Documentation |

`collector/devices.json` and `collector/credentials.json` are intentionally ignored local state files when present. They are not examples or committed source. Credentials are never copied into queue payloads or uploaded MIB/trap records.
