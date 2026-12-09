"""Standalone SNMP notification receiver; persists normalized events to OpenSearch."""
import asyncio
import base64
from collections import defaultdict
import datetime as dt
import hashlib
import json
import logging
import os
import signal
import ssl
import time
import urllib.error
import urllib.request
from pathlib import Path
from dotenv import load_dotenv

from pysnmp.entity import config
from pysnmp.entity.engine import SnmpEngine
from pysnmp.entity.rfc3413 import ntfrcv
from pysnmp.carrier.asyncio.dgram import udp
from pysnmp.proto import rfc1902
from pysnmp.proto.api import v2c

LOG = logging.getLogger("snmp_nms.traps")
ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / "backend" / ".env", override=False)
load_dotenv(ROOT / "collector" / ".env", override=False)
INDEX = os.getenv("SNMP_TRAP_INDEX", "nms-trap-events")
MIB_INDEX = os.getenv("SNMP_MIB_INDEX", "nms-mib-registry")
HOST = os.getenv("TRAP_LISTEN_ADDRESS", "0.0.0.0")
PORT = int(os.getenv("TRAP_LISTEN_PORT", "1162"))


def _text(value):
    return str(value.decode(errors="replace") if isinstance(value, bytes) else value)


def _oid(value):
    return ".".join(str(int(part)) for part in value)


async def run():
    base_url = os.getenv("OPENSEARCH_URL", "http://127.0.0.1:9200").rstrip("/")
    headers = {"Content-Type": "application/json"}
    if os.getenv("OPENSEARCH_USERNAME") and os.getenv("OPENSEARCH_PASSWORD"):
        token = base64.b64encode(f"{os.environ['OPENSEARCH_USERNAME']}:{os.environ['OPENSEARCH_PASSWORD']}".encode()).decode()
        headers["Authorization"] = f"Basic {token}"
    ssl_context = ssl.create_default_context(cafile=os.getenv("OPENSEARCH_CA_CERT") or None) if base_url.startswith("https://") else None
    def os_request(method, endpoint, document=None):
        request = urllib.request.Request(base_url + endpoint, data=None if document is None else json.dumps(document).encode(), headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=10, context=ssl_context) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            if error.code == 404: return {"_missing": True}
            raise RuntimeError(f"OpenSearch HTTP {error.code}") from None
    if "status" not in os_request("GET", "/_cluster/health"):
        raise RuntimeError("OpenSearch is unavailable")
    existing = os_request("HEAD", f"/{INDEX}")
    if existing.get("_missing"):
        os_request("PUT", f"/{INDEX}", {"mappings": {"properties": {
            "event_id": {"type": "keyword"}, "source_ip": {"type": "ip"}, "device_id": {"type": "keyword"},
            "device_name": {"type": "keyword"}, "trap_name": {"type": "keyword"}, "trap_mib": {"type": "keyword"},
            "snmp_version": {"type": "keyword"}, "trap_oid": {"type": "keyword"}, "enterprise_oid": {"type": "keyword"},
            "generic_trap": {"type": "integer"}, "specific_trap": {"type": "integer"}, "received_at": {"type": "date"},
            "event_time": {"type": "date"}, "varbinds": {"type": "nested", "properties": {
                "oid": {"type": "keyword"}, "value": {"type": "keyword", "ignore_above": 4096}, "type": {"type": "keyword"}}},
            "parsing_status": {"type": "keyword"}, "raw_event": {"type": "object", "enabled": False}
        }}})

    loop = asyncio.get_running_loop()
    engine = SnmpEngine()
    versions_by_source = {}
    rate_windows = defaultdict(lambda: [0, time.monotonic()])
    def observe_message(snmp_engine, execution_point, variables, context):
        address = variables.get("transportAddress")
        model = variables.get("messageProcessingModel")
        if address and model is not None:
            versions_by_source[str(address[0])] = {0: "v1", 1: "v2c", 3: "v3"}.get(int(model), "unknown")
    engine.observer.register_observer(observe_message, "rfc3412.receiveMessage:request")
    transport = udp.UdpTransport().open_server_mode((HOST, PORT))
    config.add_transport(engine, udp.DOMAIN_NAME, transport)
    # Community secrets stay in the local SNMP engine configuration, never in event documents/logs.
    community = os.getenv("TRAP_V2C_COMMUNITY", "")
    if community:
        config.add_v1_system(engine, "local-v2c-trap", community)
    user = os.getenv("TRAP_V3_USERNAME", "")
    if user:
        level = os.getenv("TRAP_V3_SECURITY_LEVEL", "authPriv")
        auth_map = {"SHA": "USM_AUTH_HMAC96_SHA", "SHA224": "USM_AUTH_HMAC128_SHA224", "SHA256": "USM_AUTH_HMAC192_SHA256", "SHA384": "USM_AUTH_HMAC256_SHA384", "SHA512": "USM_AUTH_HMAC384_SHA512", "MD5": "USM_AUTH_HMAC96_MD5"}
        priv_map = {"AES": "USM_PRIV_CFB128_AES", "AES192": "USM_PRIV_CFB192_AES", "AES256": "USM_PRIV_CFB256_AES", "DES": "USM_PRIV_CBC56_DES"}
        auth_name = os.getenv("TRAP_V3_AUTH_PROTOCOL", "SHA").upper()
        priv_name = os.getenv("TRAP_V3_PRIV_PROTOCOL", "AES").upper()
        if level != "noAuthNoPriv" and auth_name not in auth_map: raise RuntimeError(f"Unsupported trap auth protocol: {auth_name}")
        if level == "authPriv" and priv_name not in priv_map: raise RuntimeError(f"Unsupported trap privacy protocol: {priv_name}")
        auth_proto = getattr(config, auth_map.get(auth_name, "USM_AUTH_NONE"))
        priv_proto = getattr(config, priv_map.get(priv_name, "USM_PRIV_NONE"))
        engine_id_text = os.getenv("TRAP_V3_ENGINE_ID", "").replace(":", "").replace(" ", "")
        try: engine_id = bytes.fromhex(engine_id_text) if engine_id_text else None
        except ValueError as exc: raise RuntimeError("TRAP_V3_ENGINE_ID must be hexadecimal bytes") from exc
        if engine_id is not None and not 5 <= len(engine_id) <= 32: raise RuntimeError("TRAP_V3_ENGINE_ID must encode 5 to 32 bytes")
        config.add_v3_user(engine, user,
            authProtocol=auth_proto if level != "noAuthNoPriv" else config.usmNoAuthProtocol,
            authKey=os.getenv("TRAP_V3_AUTH_PASSWORD") or None,
            privProtocol=priv_proto if level == "authPriv" else config.usmNoPrivProtocol,
            privKey=os.getenv("TRAP_V3_PRIV_PASSWORD") or None,
            securityEngineId=engine_id)

    def receive(snmp_engine, state_reference, context_engine_id, context_name, var_binds, cb_ctx):
        try:
            transport_info = snmp_engine.message_dispatcher.get_transport_info(state_reference)
            source_ip = str(transport_info[1][0])
            count, started = rate_windows[source_ip]
            now_mono = time.monotonic()
            if now_mono - started >= 1:
                rate_windows[source_ip] = [1, now_mono]
            elif count >= int(os.getenv("TRAP_MAX_PER_SOURCE_PER_SECOND", "100")):
                LOG.warning("notification rate limit exceeded source=%s", source_ip)
                return
            else:
                rate_windows[source_ip][0] += 1
            decoded = []
            trap_oid = enterprise = None
            generic = specific = None
            for name, value in var_binds:
                if len(decoded) >= 256: break
                oid = _oid(name)
                if oid == "1.3.6.1.6.3.1.1.4.1.0": trap_oid = _oid(value)
                if oid == "1.3.6.1.6.3.1.1.4.3.0": enterprise = _oid(value)
                # SNMPv1-to-v2 conversion includes the original community as a varbind.
                # Never persist or log it.
                if oid == "1.3.6.1.6.3.18.1.4.0": continue
                decoded.append({"oid": oid, "value": _text(value)[:4096], "type": value.__class__.__name__})
            if trap_oid and trap_oid.startswith("1.3.6.1.6.3.1.1.5."):
                suffix = trap_oid.rsplit(".", 1)[-1]
                if suffix.isdigit(): generic, specific = int(suffix), 0
            elif enterprise and trap_oid and trap_oid.startswith(enterprise + ".0."):
                generic, specific = 6, int(trap_oid.rsplit(".", 1)[-1])
            # Keep the original PDU varbind representation, without security/community fields.
            payload = {"source_ip": source_ip, "received_at": dt.datetime.now(dt.timezone.utc).isoformat(),
                       "snmp_version": versions_by_source.get(source_ip, "unknown"), "trap_oid": trap_oid, "enterprise_oid": enterprise,
                       "generic_trap": generic, "specific_trap": specific, "varbinds": decoded,
                       "parsing_status": "parsed", "raw_event": {"context_engine_id": _text(context_engine_id),
                       "context_name": _text(context_name)}}
            fingerprint = hashlib.sha256(json.dumps([source_ip, trap_oid, decoded], sort_keys=True).encode()).hexdigest()
            payload["event_id"] = fingerprint
            def persist():
                try:
                    device = os_request("POST", f"/{os.getenv('SNMP_INVENTORY_INDEX', 'nms-device-inventory')}/_search", {"size": 1, "query": {"term": {"host": source_ip}}})
                    hits = device.get("hits", {}).get("hits", [])
                    device_source = hits[0].get("_source", {}) if hits else {}
                    if hits:
                        payload["device_id"] = hits[0]["_id"]
                        payload["device_name"] = device_source.get("sys_name") or device_source.get("name")
                    requested_oids = [item["oid"] for item in payload["varbinds"]]
                    if payload.get("trap_oid"): requested_oids.append(payload["trap_oid"])
                    try:
                        modules = os_request("POST", f"/{MIB_INDEX}/_search", {"size": 100, "query": {"bool": {"filter": [
                            {"term": {"lifecycle_state": "active"}}, {"terms": {"oid_lookup": requested_oids}}
                        ]}}, "sort": [{"uploaded_at": "desc"}]})
                        resolved = {}
                        for hit in modules.get("hits", {}).get("hits", []):
                            mib = hit.get("_source", {})
                            object_id = str(device_source.get("sys_object_id") or "").replace("iso.", "1.").replace("enterprises.", "1.3.6.1.4.1.")
                            prefix = str(mib.get("sys_object_id_prefix") or "")
                            model_ok = not mib.get("model") or str(mib.get("model")).lower() == str(device_source.get("model") or "").lower()
                            vendor_ok = not mib.get("vendor") or str(mib.get("vendor")).lower() == str(device_source.get("vendor_name") or "").lower()
                            oid_ok = not prefix or object_id == prefix or object_id.startswith(prefix + ".")
                            firmware_ok = True
                            try:
                                if mib.get("firmware_regex"): firmware_ok = bool(__import__("re").search(mib["firmware_regex"], str(device_source.get("firmware") or device_source.get("sys_descr") or ""), __import__("re").I))
                            except Exception: firmware_ok = False
                            if not (model_ok and vendor_ok and oid_ok and firmware_ok): continue
                            for definition in mib.get("oid_definitions", []):
                                if definition.get("oid"): resolved.setdefault(definition["oid"], (definition.get("name"), mib.get("module_name")))
                        for item in payload["varbinds"]:
                            if item["oid"] in resolved: item["name"], item["mib_module"] = resolved[item["oid"]]
                        if payload.get("trap_oid") in resolved:
                            payload["trap_name"], payload["trap_mib"] = resolved[payload["trap_oid"]]
                    except Exception as exc:
                        LOG.debug("MIB OID resolution unavailable error=%s", type(exc).__name__)
                    os_request("PUT", f"/{INDEX}/_doc/{fingerprint}-{int(time.time() // 60)}", payload)
                    LOG.info("trap event stored source=%s oid=%s device=%s", source_ip, trap_oid or "unresolved", payload.get("device_id", "unknown"))
                except Exception as exc:
                    LOG.error("trap event persistence failed source=%s error=%s", source_ip, type(exc).__name__)
            loop.run_in_executor(None, persist)
        except Exception as exc:
            LOG.warning("malformed notification discarded error=%s", type(exc).__name__)

    ntfrcv.NotificationReceiver(engine, receive)
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    engine.transport_dispatcher.job_started(1)
    LOG.info("trap receiver listening address=%s port=%d index=%s", HOST, PORT, INDEX)
    async def retention_loop():
        days = int(os.getenv("TRAP_RETENTION_DAYS", "90"))
        while days > 0:
            cutoff = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).isoformat()
            try:
                await asyncio.to_thread(os_request, "POST", f"/{INDEX}/_delete_by_query?conflicts=proceed&refresh=false",
                    {"query": {"range": {"received_at": {"lt": cutoff}}}})
            except Exception as exc:
                LOG.warning("trap retention failed error=%s", type(exc).__name__)
            await asyncio.sleep(3600)
    retention = asyncio.create_task(retention_loop())
    try:
        await stop.wait()
    finally:
        retention.cancel()
        await asyncio.gather(retention, return_exceptions=True)
        engine.transport_dispatcher.job_finished(1)
        engine.close_dispatcher()
        LOG.info("trap receiver stopped")


if __name__ == "__main__":
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        asyncio.run(run())
    except Exception as exc:
        LOG.error("trap receiver startup failed: %s", exc)
        raise SystemExit(1)
