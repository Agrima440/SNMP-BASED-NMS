"""SNMP manager poller. The collector asks devices; device agents return values."""
import asyncio
import base64
import binascii
import ipaddress
import json
import logging
import math
import os
import random
import re
import signal
import ssl
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from dotenv import dotenv_values, load_dotenv
import poll_queue
from poll_queue import JOB_INDEX, JOB_MAPPING
from netsnmp_engine import NetSnmpError, NetSnmpWorker
from pysnmp.hlapi.v3arch.asyncio import (
    CommunityData, UsmUserData, ContextData, ObjectIdentity, ObjectType, SnmpEngine,
    USM_AUTH_HMAC96_SHA, USM_AUTH_HMAC128_SHA224, USM_AUTH_HMAC192_SHA256,
    USM_AUTH_HMAC256_SHA384, USM_AUTH_HMAC384_SHA512,
    USM_PRIV_CFB128_AES, USM_PRIV_CFB192_AES, USM_PRIV_CFB256_AES,
    UdpTransportTarget, bulk_walk_cmd, get_cmd, walk_cmd,
)

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / '.env')
COLLECTOR_ENV = dotenv_values(ROOT / '.env')
logging.basicConfig(level=os.getenv('LOG_LEVEL', 'INFO'), format='%(asctime)s %(levelname)s %(message)s')
LOG = logging.getLogger('snmp-nms-collector')
def collector_path(env_name, default_name):
    configured = Path(os.getenv(env_name, default_name))
    return configured if configured.is_absolute() else ROOT / configured

TARGET_INDEX = os.getenv('SNMP_DEVICE_TARGET_INDEX', 'nms-device-targets')
CREDENTIALS_FILE = collector_path('SNMP_CREDENTIALS_FILE', 'credentials.json')
OS_URL = os.getenv('OPENSEARCH_URL', 'http://127.0.0.1:9200').rstrip('/')
INVENTORY = os.getenv('SNMP_INVENTORY_INDEX', 'nms-device-inventory')
SAMPLES = os.getenv('SNMP_METRICS_INDEX', 'nms-poll-metrics')
RAW_OBSERVATIONS = os.getenv('SNMP_RAW_OBSERVATIONS_INDEX', 'nms-snmp-observations')
PROFILE_INDEX = os.getenv('SNMP_PROFILE_INDEX', 'nms-vendor-profiles')
_VENDOR_PROFILE_CACHE = []
_VENDOR_PROFILE_CACHE_AT = 0.0
_CREDENTIAL_CACHE = {}
_CREDENTIAL_MTIME = None
_CREDENTIAL_LOCK = threading.Lock()
_NATIVE_WORKERS = threading.local()
_NATIVE_CLIENTS = set()
_NATIVE_CLIENTS_LOCK = threading.Lock()
_ENGINE_SELECTION_CACHE = {}
_WORKER_ID = f"collector-{os.getpid()}-{threading.get_ident()}"
SYSTEM_OIDS = {
    'sysDescr': '1.3.6.1.2.1.1.1.0', 'sysObjectID': '1.3.6.1.2.1.1.2.0',
    'sysUpTime': '1.3.6.1.2.1.1.3.0', 'sysContact': '1.3.6.1.2.1.1.4.0',
    'sysName': '1.3.6.1.2.1.1.5.0', 'sysLocation': '1.3.6.1.2.1.1.6.0',
}

def load_credentials():
    """Cache the secret file by mtime so large fleets do not reread it per target."""
    global _CREDENTIAL_CACHE, _CREDENTIAL_MTIME
    with _CREDENTIAL_LOCK:
        try:
            mtime = CREDENTIALS_FILE.stat().st_mtime_ns if CREDENTIALS_FILE.exists() else None
            if mtime == _CREDENTIAL_MTIME:
                return _CREDENTIAL_CACHE
            values = json.loads(CREDENTIALS_FILE.read_text()) if CREDENTIALS_FILE.exists() else {}
            if isinstance(values, dict) and values.get('_encrypted') == 'aes-256-gcm-v1':
                encoded_key = os.getenv('NMS_CREDENTIAL_ENCRYPTION_KEY') or COLLECTOR_ENV.get('NMS_CREDENTIAL_ENCRYPTION_KEY')
                if not encoded_key:
                    raise ValueError('NMS_CREDENTIAL_ENCRYPTION_KEY is required to decrypt credentials')
                from cryptography.hazmat.primitives.ciphers.aead import AESGCM
                key = base64.b64decode(encoded_key, validate=True)
                if len(key) != 32:
                    raise ValueError('NMS_CREDENTIAL_ENCRYPTION_KEY must decode to 32 bytes')
                nonce = base64.b64decode(values['nonce'], validate=True)
                tag = base64.b64decode(values['tag'], validate=True)
                ciphertext = base64.b64decode(values['data'], validate=True)
                values = json.loads(AESGCM(key).decrypt(nonce, ciphertext + tag, None).decode('utf-8'))
            if not isinstance(values, dict):
                raise ValueError('credential file must be a JSON object')
            _CREDENTIAL_CACHE = {key: value for key, value in values.items()
                                 if isinstance(key, str) and (isinstance(value, str) or isinstance(value, dict))}
            _CREDENTIAL_MTIME = mtime
            return _CREDENTIAL_CACHE
        except (OSError, json.JSONDecodeError, ValueError, KeyError, binascii.Error) as error:
            LOG.error('Credential file could not be read; affected targets will be skipped: %s', error)
            try:
                _CREDENTIAL_MTIME = CREDENTIALS_FILE.stat().st_mtime_ns if CREDENTIALS_FILE.exists() else None
            except OSError:
                _CREDENTIAL_MTIME = None
            _CREDENTIAL_CACHE = {}
            return {}
IF_COLUMNS = {
    'ifDescr': '1.3.6.1.2.1.2.2.1.2', 'ifType': '1.3.6.1.2.1.2.2.1.3',
    'ifMtu': '1.3.6.1.2.1.2.2.1.4', 'ifSpeed': '1.3.6.1.2.1.2.2.1.5',
    'ifPhysAddress': '1.3.6.1.2.1.2.2.1.6', 'ifAdminStatus': '1.3.6.1.2.1.2.2.1.7',
    'ifOperStatus': '1.3.6.1.2.1.2.2.1.8', 'ifInOctets': '1.3.6.1.2.1.2.2.1.10',
    'ifInUcastPkts': '1.3.6.1.2.1.2.2.1.11', 'ifInNUcastPkts': '1.3.6.1.2.1.2.2.1.12',
    'ifInDiscards': '1.3.6.1.2.1.2.2.1.13', 'ifInErrors': '1.3.6.1.2.1.2.2.1.14',
    'ifOutOctets': '1.3.6.1.2.1.2.2.1.16',
    'ifOutUcastPkts': '1.3.6.1.2.1.2.2.1.17', 'ifOutNUcastPkts': '1.3.6.1.2.1.2.2.1.18',
    'ifOutDiscards': '1.3.6.1.2.1.2.2.1.19',
    'ifOutErrors': '1.3.6.1.2.1.2.2.1.20',
}
IFX_COLUMNS = {
    'ifName': '1.3.6.1.2.1.31.1.1.1.1',
    'ifHCInOctets': '1.3.6.1.2.1.31.1.1.1.6',
    'ifHCInUcastPkts': '1.3.6.1.2.1.31.1.1.1.7',
    'ifHCInMulticastPkts': '1.3.6.1.2.1.31.1.1.1.8',
    'ifHCInBroadcastPkts': '1.3.6.1.2.1.31.1.1.1.9',
    'ifHCOutOctets': '1.3.6.1.2.1.31.1.1.1.10',
    'ifHCOutUcastPkts': '1.3.6.1.2.1.31.1.1.1.11',
    'ifHCOutMulticastPkts': '1.3.6.1.2.1.31.1.1.1.12',
    'ifHCOutBroadcastPkts': '1.3.6.1.2.1.31.1.1.1.13',
    'ifHighSpeed': '1.3.6.1.2.1.31.1.1.1.15',
}
IF_COLUMN_ROOTS = (
    ('1.3.6.1.2.1.2.2.1', IF_COLUMNS),
    ('1.3.6.1.2.1.31.1.1.1', IFX_COLUMNS),
)
SENSOR_COLUMNS = {
    'type': '1.3.6.1.2.1.99.1.1.1.1', 'scale': '1.3.6.1.2.1.99.1.1.1.2',
    'precision': '1.3.6.1.2.1.99.1.1.1.3', 'value': '1.3.6.1.2.1.99.1.1.1.4',
    'status': '1.3.6.1.2.1.99.1.1.1.5', 'units': '1.3.6.1.2.1.99.1.1.1.6',
}
ENTITY_DESCR = '1.3.6.1.2.1.47.1.1.1.1.2'
ENTITY_SERIAL = '1.3.6.1.2.1.47.1.1.1.1.11'
HR_CPU_LOAD = '1.3.6.1.2.1.25.3.3.1.2'
HR_STORAGE = '1.3.6.1.2.1.25.2.3.1'
HR_STORAGE_RAM = '1.3.6.1.2.1.25.2.1.2'
# IP-MIB current dual-stack address table, plus a legacy IPv4 fallback.
IP_ADDRESS_IFINDEX = '1.3.6.1.2.1.4.34.1.3'
IPV4_ADDRESS_IFINDEX = '1.3.6.1.2.1.4.20.1.2'
# UCD-SNMP-MIB is an optional extension, not a universal network-device MIB.
UCD_CPU_IDLE = '1.3.6.1.4.1.2021.11.11.0'
UCD_MEMORY_TOTAL_KB = '1.3.6.1.4.1.2021.4.5.0'
UCD_MEMORY_AVAILABLE_KB = '1.3.6.1.4.1.2021.4.6.0'

UCD_LOAD_AVERAGE = {
    'load_1m': '1.3.6.1.4.1.2021.10.1.5.1',
    'load_5m': '1.3.6.1.4.1.2021.10.1.5.2',
    'load_15m': '1.3.6.1.4.1.2021.10.1.5.3',
}
SENSOR_TYPE = {3: 'voltsAC', 4: 'voltsDC', 5: 'amperes', 6: 'watts', 7: 'hertz', 8: 'celsius', 9: 'percentRH', 10: 'rpm', 11: 'cmm'}
TECHROUTES_MODEL_OID = '1.3.6.1.4.1.37831.1.1.2'
TECHROUTES_FIRMWARE_OID = '1.3.6.1.4.1.37831.1.1.4'

def utc_now():
    return datetime.now(timezone.utc).isoformat()

def valid_numeric_oid(value):
    if not isinstance(value, str) or not re.fullmatch(r'\.?\d+(?:\.\d+){1,127}', value.strip()):
        return False
    try:
        arcs = [int(part) for part in value.strip('.').split('.')]
        return (arcs[0] <= 2 and all(0 <= arc <= 4294967295 for arc in arcs)
                and (arcs[0] == 2 or arcs[1] <= 39))
    except ValueError:
        return False

def load_vendor_profiles():
    """Load only active database profiles and refresh periodically without blocking polling."""
    global _VENDOR_PROFILE_CACHE, _VENDOR_PROFILE_CACHE_AT
    try:
        if time.monotonic() - _VENDOR_PROFILE_CACHE_AT < float(os.getenv('SNMP_PROFILE_REFRESH_SECONDS', '20')):
            return _VENDOR_PROFILE_CACHE
        response = os_request('POST', f'/{PROFILE_INDEX}/_search', {
            'size': 500, '_source': ['profile', 'lifecycle_state'],
            'query': {'term': {'lifecycle_state': 'active'}}
        })
        document = {'profiles': [hit.get('_source', {}).get('profile', {})
                                 for hit in response.get('hits', {}).get('hits', [])]}
        _VENDOR_PROFILE_CACHE_AT = time.monotonic()
    except Exception as error:
        LOG.warning('Active vendor-profile registry unavailable; using cached profiles (%s)', error)
        _VENDOR_PROFILE_CACHE_AT = time.monotonic() - max(0, float(os.getenv('SNMP_PROFILE_REFRESH_SECONDS', '20')) - 3)
        return _VENDOR_PROFILE_CACHE
    if not isinstance(document, dict) or not isinstance(document.get('profiles'), list):
        LOG.error('Vendor profile file must contain a profiles array; standard polling continues')
        _VENDOR_PROFILE_CACHE = []
        return []
    valid = []
    seen_profile_ids = set()
    for profile in document['profiles']:
        try:
            if not isinstance(profile, dict) or not isinstance(profile.get('id'), str) or not re.fullmatch(r'[a-zA-Z0-9_.-]{1,80}', profile['id']):
                raise ValueError('invalid profile id')
            if profile['id'] in seen_profile_ids:
                raise ValueError(f'duplicate profile id {profile["id"]}')
            if not isinstance(profile.get('name'), str) or not profile['name'].strip():
                raise ValueError(f'profile {profile["id"]} needs a display name')
            seen_profile_ids.add(profile['id'])
            selector = profile.get('match')
            if (not isinstance(selector, dict) or not isinstance(selector.get('vendor'), str) or not selector['vendor'].strip()
                    or not isinstance(selector.get('model'), str) or not selector['model'].strip()
                    or not selector.get('sys_object_id_prefix') or not selector.get('model_regex')
                    or not selector.get('firmware_regex')):
                raise ValueError('active profiles require vendor, exact model, sysObjectID prefix, model regex and firmware regex')
            if selector.get('enterprise_number') is not None and (not isinstance(selector['enterprise_number'], int) or selector['enterprise_number'] <= 0):
                raise ValueError('enterprise_number must be a positive integer')
            if selector.get('sys_object_id_prefix') and not valid_numeric_oid(selector['sys_object_id_prefix']):
                raise ValueError('sys_object_id_prefix must be a numeric OID prefix')
            for regex_key in ('model_regex', 'firmware_regex', 'sys_descr_regex'):
                if selector.get(regex_key):
                    if not isinstance(selector[regex_key], str) or len(selector[regex_key]) > 256:
                        raise ValueError(f'{regex_key} must be a string of at most 256 characters')
                    re.compile(selector[regex_key], re.IGNORECASE)
            metrics = profile.get('metrics')
            if not isinstance(metrics, list) or not metrics:
                raise ValueError('metrics must be a non-empty array')
            metric_keys = set()
            clean_metrics = []
            for metric in metrics:
                if not isinstance(metric, dict):
                    LOG.warning('Skipping malformed metric in profile %s', profile['id'])
                    continue
                key = str(metric.get('key', ''))
                if not re.fullmatch(r'[a-z][a-z0-9_]{0,63}', key) or key in metric_keys:
                    LOG.warning('Skipping invalid/duplicate key in profile %s', profile['id'])
                    continue
                if metric.get('status') != 'verified':
                    LOG.info('Skipping unverified OID candidate %s in profile %s', key, profile['id'])
                    continue
                if not valid_numeric_oid(metric.get('oid')):
                    LOG.warning('Skipping invalid numeric OID for %s in profile %s', key, profile['id'])
                    continue
                operation = metric.get('operation', 'get')
                value_type = metric.get('value_type', 'number')
                role = metric.get('role', 'custom')
                if not isinstance(metric.get('label', key), str) or len(metric.get('label', key)) > 100:
                    LOG.warning('Skipping invalid display label for %s in profile %s', key, profile['id'])
                    continue
                if not isinstance(metric.get('unit', ''), str) or len(metric.get('unit', '')) > 24:
                    LOG.warning('Skipping invalid unit for %s in profile %s', key, profile['id'])
                    continue
                if operation not in {'get', 'walk'} or value_type not in {'number', 'text', 'enum'} or role not in {'custom', 'cpu_percent', 'memory_percent'}:
                    LOG.warning('Skipping unsupported metric definition %s in profile %s', key, profile['id'])
                    continue
                if value_type == 'enum' and (not isinstance(metric.get('value_map'), dict)
                        or any(not isinstance(label, str) for label in metric['value_map'].values())):
                    LOG.warning('Skipping enum metric without a valid value_map: %s in profile %s', key, profile['id'])
                    continue
                multiplier = metric.get('multiplier', 1)
                offset = metric.get('offset', 0)
                if (not isinstance(multiplier, (int, float)) or not isinstance(offset, (int, float))
                        or not math.isfinite(multiplier) or not math.isfinite(offset)):
                    LOG.warning('Skipping non-numeric conversion for %s in profile %s', key, profile['id'])
                    continue
                try:
                    max_rows = max(1, min(200, int(metric.get('max_rows', 50))))
                except (TypeError, ValueError):
                    LOG.warning('Invalid row limit for %s in profile %s; using 50', key, profile['id'])
                    max_rows = 50
                clean_metrics.append({**metric, 'key': key, 'operation': operation, 'value_type': value_type,
                                      'role': role, 'multiplier': multiplier, 'offset': offset,
                                      'max_rows': max_rows})
                metric_keys.add(key)
            if clean_metrics:
                valid.append({**profile, 'match': selector, 'metrics': clean_metrics})
        except (ValueError, TypeError, re.error) as error:
            LOG.warning('Ignoring invalid vendor profile: %s', error)
    valid.sort(key=lambda item: (bool(item['match'].get('sys_object_id_prefix')),
                                 bool(item['match'].get('model_regex')),
                                 bool(item['match'].get('sys_descr_regex')),
                                 item['match'].get('enterprise_number') is not None), reverse=True)
    _VENDOR_PROFILE_CACHE = valid
    return valid

def match_vendor_profile(profiles, enterprise_id, sys_object_id, model, sys_descr, firmware=None):
    object_id = str(sys_object_id or '').strip().lower()
    if object_id.startswith('iso.'):
        object_id = '1.' + object_id[4:]
    elif 'enterprises.' in object_id:
        enterprise_suffix = object_id.split('enterprises.', 1)[1]
        if re.fullmatch(r'\d+(?:\.\d+)*', enterprise_suffix):
            object_id = '1.3.6.1.4.1.' + enterprise_suffix
    for profile in profiles:
        selector = profile['match']
        if str(selector.get('vendor', '')).strip().casefold() != str(enterprise_vendor(enterprise_id) or '').casefold():
            continue
        if str(selector.get('model', '')).strip().casefold() != str(model or '').strip().casefold():
            continue
        if selector.get('enterprise_number') is not None and selector['enterprise_number'] != enterprise_id:
            continue
        if selector.get('sys_object_id_prefix'):
            prefix = selector['sys_object_id_prefix'].lower().rstrip('.')
            if object_id != prefix and not object_id.startswith(prefix + '.'):
                continue
        if selector.get('model_regex') and not re.search(selector['model_regex'], str(model or ''), re.IGNORECASE):
            continue
        if selector.get('firmware_regex') and not re.search(selector['firmware_regex'], str(firmware or sys_descr or ''), re.IGNORECASE):
            continue
        if selector.get('sys_descr_regex') and not re.search(selector['sys_descr_regex'], str(sys_descr or ''), re.IGNORECASE):
            continue
        return profile
    return None

def render_walk_value(value):
    if value.__class__.__name__ in {'ObjectIdentifier', 'ObjectName'}:
        try:
            return '.'.join(map(str, value.asTuple()))
        except Exception:
            pass
    return value.prettyPrint()

def os_request(method, path, document=None, timeout=10):
    body = None if document is None else json.dumps(document).encode()
    request = Request(OS_URL + path, data=body, method=method, headers={'Content-Type': 'application/json'})
    user, password = os.getenv('OPENSEARCH_USERNAME'), os.getenv('OPENSEARCH_PASSWORD')
    if user and password:
        auth = base64.b64encode(f'{user}:{password}'.encode()).decode()
        request.add_header('Authorization', f'Basic {auth}')
    try:
        ca_file = os.getenv('OPENSEARCH_CA_CERT') or COLLECTOR_ENV.get('OPENSEARCH_CA_CERT')
        tls_context = ssl.create_default_context(cafile=ca_file) if OS_URL.startswith('https://') else None
        with urlopen(request, timeout=timeout, context=tls_context) as response:
            return json.loads(response.read() or b'{}')
    except HTTPError as error:
        raise RuntimeError(f'OpenSearch HTTP {error.code}: {error.read().decode(errors="replace")[:350]}') from error

def load_device_targets():
    response = os_request('POST', f'/{TARGET_INDEX}/_search', {
        'size': 10000, '_source': {'excludes': ['record_type']},
        'query': {'term': {'record_type': 'device'}}, 'sort': [{'id': 'asc'}],
    })
    return [hit.get('_source', {}) | {'id': hit.get('_id')} for hit in response.get('hits', {}).get('hits', [])]

INTERFACE_MAPPING = {'type': 'nested', 'properties': {
    'ifIndex': {'type': 'integer'}, 'interface_key': {'type': 'keyword'},
    'ifName': {'type': 'keyword'}, 'ifDescr': {'type': 'keyword'},
    'ifType': {'type': 'integer'}, 'ifMtu': {'type': 'integer'},
    'ifSpeed': {'type': 'long'}, 'ifHighSpeed': {'type': 'long'},
    'speed_bps': {'type': 'long'}, 'ifPhysAddress': {'type': 'keyword'},
    'ifAdminStatus': {'type': 'integer'}, 'ifOperStatus': {'type': 'integer'},
    'status': {'type': 'keyword'}, 'ifInOctets': {'type': 'long'}, 'ifOutOctets': {'type': 'long'},
    'ifHCInOctets': {'type': 'long'}, 'ifHCOutOctets': {'type': 'long'},
    'in_packets': {'type': 'long'}, 'out_packets': {'type': 'long'},
    'ip_addresses': {'type': 'ip'},
    'in_octets': {'type': 'long'}, 'out_octets': {'type': 'long'},
    'counter_width': {'type': 'short'}, 'in_bps': {'type': 'double'}, 'out_bps': {'type': 'double'},
    'ifInErrors': {'type': 'long'}, 'ifOutErrors': {'type': 'long'},
    'ifInDiscards': {'type': 'long'}, 'ifOutDiscards': {'type': 'long'},
}}
VENDOR_METRIC_MAPPING = {'type': 'nested', 'properties': {
    'metric_key': {'type': 'keyword'}, 'label': {'type': 'keyword'}, 'value': {'type': 'double'},
    'text_value': {'type': 'keyword'}, 'unit': {'type': 'keyword'}, 'role': {'type': 'keyword'},
    'profile_id': {'type': 'keyword'}, 'source_oid': {'type': 'keyword'},
}}

def ensure_indices():
    definitions = {
        JOB_INDEX: JOB_MAPPING,
        INVENTORY: {'mappings': {'properties': {
            'device_id': {'type': 'keyword'}, 'host': {'type': 'ip'}, 'name': {'type': 'keyword'},
            'role': {'type': 'keyword'}, 'status': {'type': 'keyword'}, 'last_seen': {'type': 'date'},
            'down_since': {'type': 'date'},
            'last_attempt': {'type': 'date'}, 'interfaces': INTERFACE_MAPPING, 'sensors': {'type': 'nested'},
            'vendor_profile_id': {'type': 'keyword'}, 'vendor_profile_name': {'type': 'keyword'},
            'vendor_metrics': VENDOR_METRIC_MAPPING,
            'consecutive_failures': {'type': 'integer'},
            'organization_id': {'type': 'keyword'}, 'branch_id': {'type': 'keyword'},
            'organization': {'type': 'keyword'}, 'branch': {'type': 'keyword'},
            'region': {'type': 'keyword'}, 'zone': {'type': 'keyword'}, 'tags': {'type': 'keyword'},
            'latitude': {'type': 'float'}, 'longitude': {'type': 'float'},
            'site_address': {'type': 'text'}, 'enterprise_number': {'type': 'integer'},
            'vendor_name': {'type': 'keyword'},
            'serial_number': {'type': 'keyword'}, 'cpu_percent': {'type': 'float'}, 'memory_percent': {'type': 'float'},
            'cpu_source': {'type': 'keyword'}, 'memory_source': {'type': 'keyword'},
            'cpu_user_percent': {'type': 'float'}, 'cpu_system_percent': {'type': 'float'},
            'cpu_idle_percent': {'type': 'float'}, 'load_1m': {'type': 'float'},
            'load_5m': {'type': 'float'}, 'load_15m': {'type': 'float'},
        }}},
        SAMPLES: {'mappings': {'properties': {
            'device_id': {'type': 'keyword'}, 'host': {'type': 'ip'}, 'collected_at': {'type': 'date'},
            'uptime_ticks': {'type': 'long'}, 'interfaces': INTERFACE_MAPPING, 'sensors': {'type': 'nested'},
            'vendor_profile_id': {'type': 'keyword'}, 'vendor_profile_name': {'type': 'keyword'},
            'vendor_metrics': VENDOR_METRIC_MAPPING,
            'cpu_percent': {'type': 'float'}, 'memory_percent': {'type': 'float'},
            'cpu_source': {'type': 'keyword'}, 'memory_source': {'type': 'keyword'},
            'cpu_user_percent': {'type': 'float'}, 'cpu_system_percent': {'type': 'float'},
            'cpu_idle_percent': {'type': 'float'}, 'load_1m': {'type': 'float'},
            'load_5m': {'type': 'float'}, 'load_15m': {'type': 'float'},
        }}},
        RAW_OBSERVATIONS: {'mappings': {'properties': {
            'device_id': {'type': 'keyword'}, 'host': {'type': 'ip'}, 'collected_at': {'type': 'date'},
            'profile_id': {'type': 'keyword'}, 'observations': {'type': 'object', 'enabled': False},
        }}},
    }
    def exists(name):
        try:
            os_request('GET', f'/{name}/_mapping')
            return True
        except RuntimeError as error:
            if 'HTTP 404' in str(error):
                return False
            raise

    legacy = {}
    if INVENTORY == 'nms-device-inventory' and exists('snmp-inventory-v2'):
        legacy[INVENTORY] = 'snmp-inventory-v2'
    if SAMPLES == 'nms-poll-metrics' and exists('snmp-metrics-v2'):
        legacy[SAMPLES] = 'snmp-metrics-v2'

    for name, definition in definitions.items():
        if exists(name):
            os_request('PUT', f'/{name}/_mapping', definition['mappings'])
        else:
            os_request('PUT', f'/{name}', definition)

    # Preserve the existing v2 data: copy to the unversioned indexes, verify
    # that every source document was processed, then remove the old indexes.
    for destination, source in legacy.items():
        source_count = os_request('GET', f'/{source}/_count').get('count', 0)
        result = os_request('POST', '/_reindex?wait_for_completion=true&refresh=true',
                            {'source': {'index': source}, 'dest': {'index': destination}}, timeout=120)
        processed_count = sum(result.get(key, 0) for key in ('created', 'updated', 'noops'))
        if result.get('timed_out') or result.get('failures') or result.get('total') != source_count or processed_count != source_count:
            raise RuntimeError(f'Index migration from {source} to {destination} did not verify; old index was retained.')
        os_request('DELETE', f'/{source}')
        LOG.info('Migrated %d documents from %s to %s', processed_count, source, destination)

async def get_value(engine, auth, target, oid):
    if isinstance(engine, NetSnmpSession):
        rows = engine.request(auth, target, 'get', oid, max_rows=1)
        if not rows:
            raise RuntimeError('SNMP GET returned no values')
        rendered = rows[0]['value']
        if rendered.startswith(('No Such Object', 'No Such Instance', 'No Such Name')):
            raise RuntimeError('unsupported_oid: requested object is not available')
        return re.sub(r'^[A-Z][A-Z0-9 ]*:\s*', '', rendered)
    context_name = target.get('context_name', '') if isinstance(target, dict) else ''
    transport = target.get('transport', target) if isinstance(target, dict) else target
    error, status, index, binds = await get_cmd(engine, auth, transport, ContextData(contextName=context_name), ObjectType(ObjectIdentity(oid)))
    if error:
        raise RuntimeError(str(error))
    if status:
        raise RuntimeError(f'{status.prettyPrint()} on varbind {index}')
    value = binds[0][1]
    rendered = value.prettyPrint()
    if value.__class__.__name__ in {'NoSuchObject', 'NoSuchInstance', 'EndOfMibView'} or rendered.startswith(('No Such Object', 'No Such Instance')):
        raise RuntimeError(rendered)
    return rendered

async def walk(engine, auth, target, root_oid, max_rows=10000):
    if isinstance(engine, NetSnmpSession):
        rows = engine.request(auth, target, 'walk', root_oid, max_rows=max_rows)
        root_parts = tuple(int(part) for part in root_oid.strip('.').split('.'))
        result = []
        for row in rows:
            oid_parts = tuple(int(part) for part in normalize_oid_text(row['oid']).strip('.').split('.'))
            if oid_parts[:len(root_parts)] != root_parts or len(oid_parts) <= len(root_parts):
                continue
            suffix = '.'.join(map(str, oid_parts[len(root_parts):]))
            value = re.sub(r'^[A-Z][A-Z0-9 ]*:\s*', '', row.get('value', ''))
            result.append((suffix, value))
        return result
    root_parts = tuple(int(part) for part in root_oid.strip('.').split('.'))
    rows = []
    row_limit = max(1, min(50000, int(max_rows)))
    start = ObjectType(ObjectIdentity('.'.join(map(str, root_parts))))
    context_name = target.get('context_name', '') if isinstance(target, dict) else ''
    transport = target.get('transport', target) if isinstance(target, dict) else target
    message_model = getattr(auth, 'message_processing_model', getattr(auth, 'mpModel', 1))
    if message_model == 0:
        response_stream = walk_cmd(engine, auth, transport, ContextData(contextName=context_name), start, lexicographicalMode=False)
    else:
        response_stream = bulk_walk_cmd(engine, auth, transport, ContextData(contextName=context_name), 0, 25, start, lexicographicalMode=False)
    async for error, status, index, binds in response_stream:
        if error:
            raise RuntimeError(str(error))
        if status:
            raise RuntimeError(f'{status.prettyPrint()} on varbind {index}')
        if not binds:
            break
        left_subtree = False
        for returned_oid, value in binds:
            if value.__class__.__name__ == 'EndOfMibView' or value.prettyPrint().startswith(('No Such Object', 'No Such Instance')):
                left_subtree = True
                break
            oid_parts = tuple(int(part) for part in returned_oid.asTuple())
            if oid_parts[:len(root_parts)] != root_parts or len(oid_parts) <= len(root_parts):
                left_subtree = True
                break
            suffix = '.'.join(map(str, oid_parts[len(root_parts):]))
            rows.append((suffix, render_walk_value(value)))
            if len(rows) >= row_limit:
                LOG.warning('SNMP walk of %s reached its %d-row safety limit', root_oid, row_limit)
                return rows
        if left_subtree:
            break
    return rows

async def read_interface_columns(engine, auth, target):
    """Walk each interface table once, then split returned column/index suffixes."""
    columns = {}
    for root_oid, definitions in IF_COLUMN_ROOTS:
        root_parts = tuple(int(part) for part in root_oid.split('.'))
        names_by_column = {}
        for name, oid in definitions.items():
            parts = tuple(int(part) for part in oid.split('.'))
            if parts[:len(root_parts)] == root_parts and len(parts) > len(root_parts):
                names_by_column[parts[len(root_parts)]] = name
        try:
            rows = await walk(engine, auth, target, root_oid, max_rows=50000)
            for suffix, value in rows:
                column_text, separator, index = suffix.partition('.')
                if not separator or not index:
                    continue
                column = names_by_column.get(int(column_text))
                if column:
                    columns.setdefault(column, []).append((index, value))
        except Exception as error:
            LOG.debug('Interface table %s unavailable: %s', root_oid, error)
    return columns

def ticks(value):
    match = re.search(r'\((\d+)\)', value)
    if match:
        return int(match.group(1))
    match = re.fullmatch(r'\d+', value.strip())
    return int(match.group()) if match else None

def enum_value(value):
    match = re.search(r'\((\d+)\)', value)
    if match:
        return int(match.group(1))
    names = {'other': 1, 'unknown': 2, 'voltsAC': 3, 'voltsDC': 4, 'amperes': 5,
             'watts': 6, 'hertz': 7, 'celsius': 8, 'percentRH': 9, 'rpm': 10,
             'cmm': 11, 'yocto': 1, 'zepto': 2, 'atto': 3, 'femto': 4,
             'pico': 5, 'nano': 6, 'micro': 7, 'milli': 8, 'units': 9,
             'kilo': 10, 'mega': 11, 'giga': 12, 'tera': 13, 'exa': 14,
             'peta': 15, 'zetta': 16, 'yotta': 17}
    for name, number in names.items():
        if value.strip().lower() == name.lower():
            return number
    match = re.search(r'-?\d+', value)
    return int(match.group()) if match else None

def parse_numeric(value):
    match = re.search(r'-?\d+(?:\.\d+)?', value)
    if not match:
        return value
    number = float(match.group())
    return int(number) if number.is_integer() else number

def enterprise_number(sys_object_id):
    """Return the IANA Private Enterprise Number from sysObjectID when present."""
    value = str(sys_object_id or '')
    if value.lower().startswith('iso.'):
        value = '1.' + value[4:]
    match = re.search(r'(?:1\.3\.6\.1\.4\.1\.|enterprises\.)(\d+)', value, re.IGNORECASE)
    number = int(match.group(1)) if match else None
    return number if number not in (None, 0, 4294967295) else None

def normalize_oid_text(value):
    """Convert Net-SNMP's leading ASN.1 names to numeric OID arcs."""
    text = str(value or '').strip().lstrip('.')
    for name, numeric in (('joint-iso-ccitt.', '2.'), ('enterprises.', '1.3.6.1.4.1.'), ('iso.', '1.'), ('ccitt.', '0.')):
        if text.lower().startswith(name):
            text = numeric + text[len(name):]
            break
    return text

def detect_model(sys_descr):
    """Extract an explicit model token when the agent includes one in sysDescr."""
    description = str(sys_descr or '')
    match = re.search(r'\b([A-Z]{1,8}\d{2,6}[A-Z0-9-]*)\s+Series\b', description, re.IGNORECASE)
    if match:
        return match.group(1).upper()
    match = re.search(r'\b(?:device\s+model|product\s+model|model)\s*[:=#-]\s*([A-Za-z0-9][A-Za-z0-9._/-]{1,40})', description, re.IGNORECASE)
    return match.group(1).strip('.,;') if match else None

def enterprise_vendor(number):
    # The IANA PEN identifies the assigning entity, which may be an agent or
    # platform vendor. It is not the customer organization that owns the site.
    return {37831: 'TechRoutes Network Pvt. Ltd.', 47700: 'Systrome Networks', 8072: 'Net-SNMP'}.get(number)

async def collect_vendor_metrics(engine, auth, target, profile):
    """Collect validated profile OIDs independently; one unsupported object cannot fail a poll."""
    if not profile:
        return []
    collected = []
    for definition in profile['metrics']:
        try:
            if definition['operation'] == 'walk':
                rows = await walk(engine, auth, target, definition['oid'], max_rows=definition['max_rows'])
                candidates = [(suffix, raw) for suffix, raw in rows]
            else:
                candidates = [('', await get_value(engine, auth, target, definition['oid']))]
            for suffix, raw in candidates:
                if definition['value_type'] == 'number':
                    value = parse_numeric(raw)
                    if not isinstance(value, (int, float)):
                        continue
                    value = round(value * definition['multiplier'] + definition['offset'], 4)
                    if not (float('-inf') < value < float('inf')):
                        continue
                    if definition['role'] in {'cpu_percent', 'memory_percent'} and not 0 <= value <= 100:
                        continue
                    suffix_key = re.sub(r'[^0-9]+', '_', suffix).strip('_')
                    collected.append({'metric_key': definition['key'] + (f'_{suffix_key}' if suffix_key else ''),
                                      'label': definition.get('label', definition['key']) + (f' · {suffix}' if suffix else ''),
                                      'value': value, 'text_value': None, 'unit': definition.get('unit', ''),
                                      'role': definition['role'], 'profile_id': profile['id'], 'source_oid': definition['oid'] + ('.' + suffix if suffix else '')})
                elif definition['value_type'] == 'enum':
                    parsed = parse_numeric(raw)
                    if not isinstance(parsed, (int, float)):
                        continue
                    text_value = definition['value_map'].get(str(int(parsed)) if float(parsed).is_integer() else str(parsed))
                    if text_value is None:
                        continue
                    suffix_key = re.sub(r'[^0-9]+', '_', suffix).strip('_')
                    collected.append({'metric_key': definition['key'] + (f'_{suffix_key}' if suffix_key else ''),
                                      'label': definition.get('label', definition['key']) + (f' · {suffix}' if suffix else ''),
                                      'value': None, 'text_value': text_value, 'unit': definition.get('unit', ''),
                                      'role': definition['role'], 'profile_id': profile['id'], 'source_oid': definition['oid'] + ('.' + suffix if suffix else '')})
                else:
                    suffix_key = re.sub(r'[^0-9]+', '_', suffix).strip('_')
                    collected.append({'metric_key': definition['key'] + (f'_{suffix_key}' if suffix_key else ''),
                                      'label': definition.get('label', definition['key']) + (f' · {suffix}' if suffix else ''),
                                      'value': None, 'text_value': str(raw).strip().strip('"'),
                                      'unit': definition.get('unit', ''), 'role': definition['role'],
                                      'profile_id': profile['id'], 'source_oid': definition['oid'] + ('.' + suffix if suffix else '')})
        except Exception as error:
            LOG.debug('Verified vendor metric %s unavailable for %s: %s', definition['key'], profile['id'], error)
    return collected

async def read_standard_resources(engine, auth, target, sys_object_id=None, sys_descr='', vendor_metrics=None):
    """Read standard metrics first and use verified profile metrics only as fallbacks."""
    result = {'serial_number': None, 'cpu_percent': None, 'memory_percent': None,
              'memory_total_bytes': None, 'memory_used_bytes': None,
              'cpu_source': None, 'memory_source': None,
              'cpu_user_percent': None, 'cpu_system_percent': None, 'cpu_idle_percent': None,
              'load_1m': None, 'load_5m': None, 'load_15m': None}
    try:
        serials = await walk(engine, auth, target, ENTITY_SERIAL)
        result['serial_number'] = next((value.strip('"') for _, value in serials if value.strip('"')), None)
    except Exception as error:
        LOG.debug('ENTITY-MIB serial number unavailable: %s', error)
    try:
        loads = [parse_numeric(value) for _, value in await walk(engine, auth, target, HR_CPU_LOAD)]
        loads = [float(value) for value in loads if isinstance(value, (int, float)) and 0 <= value <= 100]
        if loads:
            result['cpu_percent'] = round(sum(loads) / len(loads), 2)
    except Exception as error:
        LOG.debug('HOST-RESOURCES-MIB CPU unavailable: %s', error)
    if result['cpu_percent'] is not None:
        result['cpu_source'] = 'HOST-RESOURCES-MIB'
    else:
        profiled_cpu = next((metric for metric in (vendor_metrics or [])
                             if metric.get('role') == 'cpu_percent' and metric.get('value') is not None), None)
        if profiled_cpu:
            result['cpu_percent'] = profiled_cpu['value']
            result['cpu_source'] = f"verified vendor profile: {profiled_cpu['profile_id']}"
    if result['cpu_percent'] is None:
        try:
            # UCD ssCpuIdle is a percentage over the preceding minute.
            # Its complement gives total non-idle utilization.
            idle = parse_numeric(await get_value(engine, auth, target, UCD_CPU_IDLE))
            if isinstance(idle, (int, float)) and 0 <= idle <= 100:
                result['cpu_percent'] = round(100 - idle, 2)
                result['cpu_source'] = 'UCD-SNMP-MIB'
                result['cpu_idle_percent'] = float(idle)
                for key, oid in (('cpu_user_percent', '1.3.6.1.4.1.2021.11.9.0'),
                                 ('cpu_system_percent', '1.3.6.1.4.1.2021.11.10.0')):
                    try:
                        value = parse_numeric(await get_value(engine, auth, target, oid))
                        if isinstance(value, (int, float)) and 0 <= value <= 100:
                            result[key] = float(value)
                    except Exception as error:
                        LOG.debug('UCD-SNMP-MIB %s unavailable: %s', key, error)
                LOG.info('Using UCD-SNMP-MIB CPU fallback (idle=%s%%)', idle)
        except Exception as error:
            LOG.debug('UCD-SNMP-MIB CPU unavailable: %s', error)
    try:
        rows = {}
        for suffix, value in await walk(engine, auth, target, HR_STORAGE):
            column, _, index = suffix.partition('.')
            if index:
                rows.setdefault(index, {})[column] = value
        for row in rows.values():
            storage_type = row.get('2', '').strip('"')
            normalized_type = storage_type.removeprefix('iso.')
            if normalized_type != HR_STORAGE_RAM and not normalized_type.endswith('.25.2.1.2') and not storage_type.endswith('::hrStorageRam'):
                continue
            units, size, used = (parse_numeric(row.get(key, '')) for key in ('4', '5', '6'))
            if all(isinstance(value, (int, float)) and value >= 0 for value in (units, size, used)) and size:
                total, consumed = int(units * size), int(units * used)
                result.update(memory_total_bytes=total, memory_used_bytes=consumed,
                              memory_percent=round(consumed * 100 / total, 2) if total else None)
                break
    except Exception as error:
        LOG.debug('HOST-RESOURCES-MIB memory unavailable: %s', error)
    if result['memory_percent'] is not None:
        result['memory_source'] = 'HOST-RESOURCES-MIB'
    else:
        profiled_memory = next((metric for metric in (vendor_metrics or [])
                                if metric.get('role') == 'memory_percent' and metric.get('value') is not None), None)
        if profiled_memory:
            result['memory_percent'] = profiled_memory['value']
            result['memory_source'] = f"verified vendor profile: {profiled_memory['profile_id']}"
        if result['memory_percent'] is None:
            try:
                total_kb = parse_numeric(await get_value(engine, auth, target, UCD_MEMORY_TOTAL_KB))
                available_kb = parse_numeric(await get_value(engine, auth, target, UCD_MEMORY_AVAILABLE_KB))
                if (isinstance(total_kb, (int, float)) and isinstance(available_kb, (int, float))
                        and total_kb > 0 and 0 <= available_kb <= total_kb):
                    total_bytes = int(total_kb * 1024)
                    used_bytes = int((total_kb - available_kb) * 1024)
                    result.update(memory_total_bytes=total_bytes, memory_used_bytes=used_bytes,
                                  memory_percent=round(used_bytes * 100 / total_bytes, 2),
                                  memory_source='UCD-SNMP-MIB')
            except Exception as error:
                LOG.debug('UCD-SNMP-MIB memory unavailable: %s', error)
    for key, oid in UCD_LOAD_AVERAGE.items():
        try:
            value = parse_numeric(await get_value(engine, auth, target, oid))
            if isinstance(value, (int, float)) and value >= 0:
                result[key] = round(value / 100, 2)
        except Exception as error:
            LOG.debug('UCD-SNMP-MIB %s unavailable: %s', key, error)
    return result

NUMERIC_IF_FIELDS = {
    'ifType', 'ifMtu', 'ifSpeed', 'ifAdminStatus', 'ifOperStatus', 'ifInOctets',
    'ifOutOctets', 'ifInDiscards', 'ifInErrors', 'ifOutDiscards', 'ifOutErrors',
    'ifInUcastPkts', 'ifInNUcastPkts', 'ifOutUcastPkts', 'ifOutNUcastPkts',
    'ifHCInOctets', 'ifHCOutOctets', 'ifHCInUcastPkts', 'ifHCInMulticastPkts',
    'ifHCInBroadcastPkts', 'ifHCOutUcastPkts', 'ifHCOutMulticastPkts', 'ifHCOutBroadcastPkts', 'ifHighSpeed',
}

def interface_value(column, value):
    value = value.strip().strip('"')
    if column == 'ifPhysAddress':
        return value.replace(' ', ':').upper() if value else None
    if column in NUMERIC_IF_FIELDS:
        parsed = parse_numeric(value)
        return parsed if isinstance(parsed, (int, float)) else None
    return value

def ip_from_address_index(suffix):
    """Decode the InetAddress index in IP-MIB ipAddressIfIndex rows."""
    try:
        parts = [int(part) for part in suffix.split('.')]
        address_type, length, octets = parts[0], parts[1], parts[2:]
        if len(octets) != length or any(part < 0 or part > 255 for part in octets):
            return None
        if address_type in (1, 3) and length in (4, 8):
            return str(ipaddress.ip_address(bytes(octets[:4])))
        if address_type in (2, 4) and length in (16, 20):
            return str(ipaddress.ip_address(bytes(octets[:16])))
    except (ValueError, IndexError):
        return None
    return None

def merge_interfaces(columns, addresses_by_ifindex=None):
    """Join IF-MIB/ifXTable columns and collapse transient duplicate PPP names."""
    indexed = {}
    for column, rows in columns.items():
        for suffix, value in rows:
            try:
                index = int(suffix.split('.')[-1])
            except ValueError:
                continue
            indexed.setdefault(index, {'ifIndex': index})[column] = interface_value(column, value)

    by_name = {}
    addresses_by_ifindex = addresses_by_ifindex or {}
    for row in indexed.values():
        name = str(row.get('ifName') or row.get('ifDescr') or '').strip()
        # Ignore orphan rows returned by a partial/unstable agent table. They
        # have no customer-meaningful interface identity.
        if not name:
            continue
        # Keep administratively-down PPP interfaces visible too (for example,
        # a configured LTE WAN link). Duplicate PPP rows are collapsed below.
        row['ifName'] = name
        row['interface_key'] = name.casefold()
        row['ip_addresses'] = sorted(set(addresses_by_ifindex.get(row['ifIndex'], [])))
        row['status'] = {1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown'}.get(int(row.get('ifOperStatus') or 0), 'unknown')
        high_speed = int(row.get('ifHighSpeed') or 0)
        speed = int(row.get('ifSpeed') or 0)
        row['speed_bps'] = high_speed * 1_000_000 if high_speed else (speed or None)
        row['in_octets'] = row.get('ifHCInOctets') if row.get('ifHCInOctets') is not None else row.get('ifInOctets')
        row['out_octets'] = row.get('ifHCOutOctets') if row.get('ifHCOutOctets') is not None else row.get('ifOutOctets')
        in_hc_packets = [row.get(key) for key in ('ifHCInUcastPkts', 'ifHCInMulticastPkts', 'ifHCInBroadcastPkts') if row.get(key) is not None]
        out_hc_packets = [row.get(key) for key in ('ifHCOutUcastPkts', 'ifHCOutMulticastPkts', 'ifHCOutBroadcastPkts') if row.get(key) is not None]
        in_legacy_packets = [row.get(key) for key in ('ifInUcastPkts', 'ifInNUcastPkts') if row.get(key) is not None]
        out_legacy_packets = [row.get(key) for key in ('ifOutUcastPkts', 'ifOutNUcastPkts') if row.get(key) is not None]
        row['in_packets'] = sum(in_hc_packets) if in_hc_packets else (sum(in_legacy_packets) if in_legacy_packets else None)
        row['out_packets'] = sum(out_hc_packets) if out_hc_packets else (sum(out_legacy_packets) if out_legacy_packets else None)
        row['counter_width'] = 64 if row.get('ifHCInOctets') is not None or row.get('ifHCOutOctets') is not None else 32
        prior = by_name.get(row['interface_key'])
        rank = (int(row.get('ifOperStatus') == 1), int(row.get('ifLastChange') or 0), row['ifIndex'])
        if prior is None or rank > prior[0]:
            if prior is not None:
                row['ip_addresses'] = sorted(set(row['ip_addresses'] + prior[1].get('ip_addresses', [])))
            by_name[row['interface_key']] = (rank, row)
        elif prior is not None:
            prior[1]['ip_addresses'] = sorted(set(prior[1].get('ip_addresses', []) + row['ip_addresses']))
    return [value for _, value in sorted(by_name.values(), key=lambda item: item[1]['ifName'].casefold())]

def add_interface_rates(interfaces, previous_sample, current_time):
    if not previous_sample:
        return
    try:
        previous_time = datetime.fromisoformat(previous_sample['collected_at'].replace('Z', '+00:00'))
        current_dt = datetime.fromisoformat(current_time.replace('Z', '+00:00'))
        interval = (current_dt - previous_time).total_seconds()
    except (KeyError, ValueError, TypeError):
        return
    if interval <= 0:
        return
    previous = {(item.get('interface_key') or str(item.get('ifName') or item.get('ifDescr') or '').casefold()): item
                for item in previous_sample.get('interfaces', [])}
    for item in interfaces:
        old = previous.get(item['interface_key'])
        if not old:
            continue
        width = 64 if item.get('counter_width') == 64 and old.get('counter_width') == 64 else 32
        modulus = 1 << width
        for current_key, previous_key, rate_key in (
            ('in_octets', 'in_octets', 'in_bps'), ('out_octets', 'out_octets', 'out_bps')
        ):
            current, before = item.get(current_key), old.get(previous_key)
            if not isinstance(current, (int, float)) or not isinstance(before, (int, float)):
                continue
            delta = current - before
            if delta < 0:
                if width == 32 and before > modulus * 0.75 and current < modulus * 0.25:
                    delta = modulus - before + current
                else:
                    continue  # Counter reset/reinitialization: wait for next sample.
            item[rate_key] = round(delta * 8 / interval, 2)

def previous_sample(device_id):
    try:
        result = os_request('POST', f'/{SAMPLES}/_search', {
            'size': 1, 'query': {'term': {'device_id': device_id}},
            'sort': [{'collected_at': {'order': 'desc'}}],
        })
        hits = result.get('hits', {}).get('hits', [])
        return hits[0].get('_source') if hits else None
    except Exception as error:
        LOG.debug('Previous sample unavailable for %s: %s', device_id, error)
        return None

def poll_interval_seconds(device):
    try:
        default = int(os.getenv('POLL_INTERVAL_SECONDS', '60'))
    except ValueError:
        default = 60
    try:
        configured = int(device.get('poll_seconds', default))
    except (TypeError, ValueError):
        configured = default
    return max(5, configured)

def queue_safe_device(device):
    """Keep credential material out of durable queue documents."""
    secret_keys = {'community', 'snmp_community', 'password', 'auth_password',
                   'privacy_password', 'secret', 'snmp_password', 'credentials',
                   'snmp_credentials', 'auth_key', 'privacy_key'}
    def clean(value):
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items()
                    if key.lower() not in secret_keys
                    and not key.lower().endswith(('_password', '_secret', '_auth_key', '_privacy_key'))}
        if isinstance(value, list):
            return [clean(item) for item in value]
        return value
    return clean(device)

def cleanup_metric_history():
    try:
        retention_days = int(os.getenv('METRIC_RETENTION_DAYS', '30'))
    except ValueError:
        retention_days = 30
    if retention_days <= 0:
        LOG.info('Metric retention is disabled')
        return
    cutoff = datetime.now(timezone.utc).timestamp() - retention_days * 86400
    cutoff_iso = datetime.fromtimestamp(cutoff, timezone.utc).isoformat()
    result = os_request('POST', f'/{SAMPLES}/_delete_by_query?conflicts=proceed&refresh=false', {
        'query': {'range': {'collected_at': {'lt': cutoff_iso}}},
    }, timeout=120)
    raw_result = os_request('POST', f'/{RAW_OBSERVATIONS}/_delete_by_query?conflicts=proceed&refresh=false', {
        'query': {'range': {'collected_at': {'lt': cutoff_iso}}},
    }, timeout=120)
    LOG.info('Metric/raw-observation retention removed %s/%s documents older than %d days', result.get('deleted', 0), raw_result.get('deleted', 0), retention_days)

async def read_sensors(engine, auth, target):
    # Some SNMP agents do not implement ENTITY-SENSOR-MIB; missing subtree is normal.
    columns = {}
    for name, oid in SENSOR_COLUMNS.items():
        try:
            columns[name] = await walk(engine, auth, target, oid)
        except Exception as error:
            LOG.debug('ENTITY-SENSOR-MIB %s not available: %s', name, error)
            return []
    try:
        descriptions = await walk(engine, auth, target, ENTITY_DESCR)
    except Exception:
        descriptions = []
    description_by_index = {suffix.split('.')[-1]: value for suffix, value in descriptions}
    table = {}
    for column, rows in columns.items():
        for suffix, value in rows:
            index = suffix.split('.')[-1]
            table.setdefault(index, {'index': int(index)})[column] = value
    sensors = []
    for index, sensor in table.items():
        kind, scale, precision = enum_value(sensor.get('type', '')), enum_value(sensor.get('scale', '')), enum_value(sensor.get('precision', ''))
        raw = enum_value(sensor.get('value', ''))
        normalized = None
        if raw is not None and abs(raw) < 1_000_000_000 and scale is not None and precision is not None and kind in (3, 4, 5, 6, 7, 8, 11):
            normalized = raw * (10 ** (3 * (scale - 9) - precision))
        sensor.update({'name': description_by_index.get(index, f'Sensor {index}'),
                       'type_code': kind, 'type_name': SENSOR_TYPE.get(kind, sensor.get('type', 'unknown')),
                       'value_raw': raw, 'value_normalized': normalized})
        sensors.append(sensor)
    return sensors

def build_snmp_auth(version, credential, device_id='target'):
    """Build PySNMP v1/v2c community or v3 USM credentials with strict level checks."""
    if isinstance(credential, str):
        credential = {'community': credential}
    if not isinstance(credential, dict):
        credential = {}
    if version == '3':
        username = credential.get('username', '')
        security_level = credential.get('security_level', 'authPriv')
        auth_protocols = {'SHA': USM_AUTH_HMAC96_SHA, 'SHA224': USM_AUTH_HMAC128_SHA224,
                          'SHA256': USM_AUTH_HMAC192_SHA256, 'SHA384': USM_AUTH_HMAC256_SHA384,
                          'SHA512': USM_AUTH_HMAC384_SHA512}
        privacy_protocols = {'AES': USM_PRIV_CFB128_AES, 'AES192': USM_PRIV_CFB192_AES,
                              'AES256': USM_PRIV_CFB256_AES}
        auth_name = credential.get('auth_protocol', 'SHA')
        privacy_name = credential.get('priv_protocol', 'AES')
        if not username:
            raise RuntimeError(f'SNMPv3 username is missing for target {device_id}')
        if security_level == 'noAuthNoPriv':
            return UsmUserData(username)
        if security_level == 'authNoPriv' and auth_name in auth_protocols and credential.get('auth_password'):
            return UsmUserData(username, credential['auth_password'], authProtocol=auth_protocols[auth_name])
        if (security_level == 'authPriv' and auth_name in auth_protocols and privacy_name in privacy_protocols
                and credential.get('auth_password') and credential.get('privacy_password')):
            return UsmUserData(username, credential['auth_password'], credential['privacy_password'],
                               authProtocol=auth_protocols[auth_name], privProtocol=privacy_protocols[privacy_name])
        raise RuntimeError(f'Invalid SNMPv3 security credentials for target {device_id}')
    community = credential.get('community', '')
    if not community:
        raise RuntimeError(f'No SNMP read-only credential is configured for target {device_id}')
    if version not in {'1', '2c'}:
        raise RuntimeError(f'Unsupported SNMP version {version} for target {device_id}')
    return CommunityData(community, mpModel=0 if version == '1' else 1)


class NetSnmpSession:
    """Native engine facade; one persistent C helper is kept per polling thread."""
    def request(self, credentials, target, operation, oid, max_rows=10000):
        worker = getattr(_NATIVE_WORKERS, 'client', None)
        if worker is None:
            worker = NetSnmpWorker()
            _NATIVE_WORKERS.client = worker
            with _NATIVE_CLIENTS_LOCK:
                _NATIVE_CLIENTS.add(worker)
        return worker.request(host=target['host'], port=target['port'], version=target['version'],
            credentials=credentials, operation=operation, oid=oid, timeout=target['timeout'],
            retries=target['retries'], max_rows=max_rows, context_name=target.get('context_name', ''))


def selected_engine():
    configured = os.getenv('SNMP_ENGINE', 'pysnmp').strip().lower()
    if configured not in {'pysnmp', 'netsnmp', 'auto'}:
        raise RuntimeError('SNMP_ENGINE must be pysnmp, netsnmp, or auto')
    binary = os.getenv('NETSNMP_WORKER') or str(ROOT / 'netsnmp-worker')
    cache_key = (configured, binary)
    if cache_key in _ENGINE_SELECTION_CACHE:
        return _ENGINE_SELECTION_CACHE[cache_key]
    if configured == 'auto':
        if os.path.isfile(binary) and os.access(binary, os.X_OK):
            LOG.info('SNMP engine selected: Net-SNMP native helper')
            _ENGINE_SELECTION_CACHE[cache_key] = 'netsnmp'
            return 'netsnmp'
        LOG.warning('Net-SNMP helper unavailable; explicitly falling back to PySNMP')
        _ENGINE_SELECTION_CACHE[cache_key] = 'pysnmp'
        return 'pysnmp'
    if configured == 'netsnmp':
        if not (os.path.isfile(binary) and os.access(binary, os.X_OK)):
            raise RuntimeError('SNMP_ENGINE=netsnmp requested, but NETSNMP_WORKER is unavailable or not executable')
    LOG.info('SNMP engine selected: %s', configured)
    _ENGINE_SELECTION_CACHE[cache_key] = configured
    return configured

async def poll(device):
    device_id = device['id']
    credential_id = device.get('credential_id')
    credential = ''
    if credential_id:
        credential = load_credentials().get(credential_id, '')
    version = device.get('version', '2c')
    secret_name = device.get('community_env', '')
    if version in {'1', '2c'} and not credential and secret_name:
        credential = os.getenv(secret_name) or COLLECTOR_ENV.get(secret_name, '')
    engine_name = selected_engine()
    target_config = {'host': device['host'], 'port': int(device.get('port', 161)), 'version': version,
                     'timeout': float(device.get('timeout', os.getenv('SNMP_TIMEOUT', '2'))),
                     'retries': int(device.get('retries', os.getenv('SNMP_RETRIES', '1'))),
                     'context_name': device.get('context_name', '')}
    if engine_name == 'netsnmp':
        engine = NetSnmpSession()
        auth = credential
        target = target_config
    else:
        auth = build_snmp_auth(version, credential, device_id)
        target = {**target_config, 'transport': await UdpTransportTarget.create(
            (device['host'], target_config['port']), timeout=target_config['timeout'], retries=target_config['retries'])}
        engine = SnmpEngine()
    try:
        system = {}
        raw_observations = []
        for name, oid in SYSTEM_OIDS.items():
            try:
                system[name] = await get_value(engine, auth, target, oid)
            except Exception as error:
                system[name] = None
                LOG.debug('Optional system object %s unavailable on %s: %s', name, device_id, error)
            if system[name] is not None:
                raw_observations.append({'name': name, 'oid': oid, 'value': str(system[name]), 'data_type': 'library-rendered', 'source_mib': 'SNMPv2-MIB'})
        if not any(system.get(name) for name in ('sysDescr', 'sysObjectID', 'sysUpTime', 'sysName')):
            raise RuntimeError('SNMP agent responded with no usable system identity objects')
        description = system.get('sysDescr', '')
        enterprise_id = enterprise_number(system.get('sysObjectID'))
        vendor_model = None
        firmware = None
        if enterprise_id == 37831:
            try: vendor_model = str(await get_value(engine, auth, target, TECHROUTES_MODEL_OID)).strip().strip('"')
            except Exception as error: LOG.debug('TechRoutes model object unavailable: %s', error)
            try: firmware = str(await get_value(engine, auth, target, TECHROUTES_FIRMWARE_OID)).strip().strip('"')
            except Exception as error: LOG.debug('TechRoutes firmware object unavailable: %s', error)
            if vendor_model is not None: raw_observations.append({'name': 'trDeviceModel', 'oid': TECHROUTES_MODEL_OID, 'value': vendor_model, 'data_type': 'library-rendered', 'source_mib': 'TECHROUTES-MIB'})
            if firmware is not None: raw_observations.append({'name': 'trFirmwareVersion', 'oid': TECHROUTES_FIRMWARE_OID, 'value': firmware, 'data_type': 'library-rendered', 'source_mib': 'TECHROUTES-MIB'})
        interface_columns = await read_interface_columns(engine, auth, target)
        for _root, definitions in IF_COLUMN_ROOTS:
            for field, column_oid in definitions.items():
                for row_index, raw_value in interface_columns.get(field, []):
                    raw_observations.append({'name': field, 'oid': f'{column_oid}.{row_index}', 'value': str(raw_value), 'data_type': 'library-rendered', 'source_mib': 'IF-MIB'})
        addresses_by_ifindex = {}
        try:
            for suffix, value in await walk(engine, auth, target, IP_ADDRESS_IFINDEX):
                parsed_index = parse_numeric(value)
                address = ip_from_address_index(suffix)
                if address and isinstance(parsed_index, (int, float)):
                    addresses_by_ifindex.setdefault(int(parsed_index), []).append(address)
        except Exception as error:
            LOG.debug('IP-MIB interface addresses unavailable: %s', error)
        if not addresses_by_ifindex:
            try:
                # Older agents expose IPv4 addresses as the row index itself.
                for suffix, value in await walk(engine, auth, target, IPV4_ADDRESS_IFINDEX):
                    octets = suffix.split('.')
                    parsed_index = parse_numeric(value)
                    if len(octets) == 4 and all(part.isdigit() and 0 <= int(part) <= 255 for part in octets) and isinstance(parsed_index, (int, float)):
                        addresses_by_ifindex.setdefault(int(parsed_index), []).append('.'.join(octets))
            except Exception as error:
                LOG.debug('Legacy IP-MIB IPv4 addresses unavailable: %s', error)
        interfaces = merge_interfaces(interface_columns, addresses_by_ifindex)
        sensors = await read_sensors(engine, auth, target)
        for sensor in sensors:
            sensor_index = sensor.get('index')
            for field, column_oid in SENSOR_COLUMNS.items():
                if sensor.get(field) is not None:
                    raw_observations.append({'name': field, 'oid': f'{column_oid}.{sensor_index}', 'value': str(sensor[field]), 'data_type': 'library-rendered', 'source_mib': 'ENTITY-SENSOR-MIB'})
        configured_model = device.get('model')
        reported_model = configured_model if configured_model and str(configured_model).strip().lower() != 'unknown' else (vendor_model or detect_model(description))
        profile = match_vendor_profile(await asyncio.to_thread(load_vendor_profiles), enterprise_id, system.get('sysObjectID'), reported_model, description, firmware)
        vendor_metrics = await collect_vendor_metrics(engine, auth, target, profile)
        for metric in vendor_metrics:
            raw_value = metric.get('text_value') if metric.get('text_value') is not None else metric.get('value')
            raw_observations.append({'name': metric.get('metric_key'), 'oid': metric.get('source_oid'), 'value': str(raw_value), 'data_type': 'profile-normalized', 'source_mib': profile.get('mib_name') if profile else None, 'profile_id': profile.get('id') if profile else None})
        resources = await read_standard_resources(
            engine, auth, target, system.get('sysObjectID'), description, vendor_metrics)
        timestamp = utc_now()
        add_interface_rates(interfaces, previous_sample(device_id), timestamp)
        info = {
            'device_id': device_id, 'name': device.get('name') or system.get('sysName') or device['host'],
            'host': device['host'], 'role': device.get('role', 'network-device'),
            'organization_id': device.get('organization_id', ''), 'branch_id': device.get('branch_id', ''),
            'organization': device.get('organization', ''), 'branch': device.get('branch', ''),
            'region': device.get('region', ''), 'zone': device.get('zone', ''),
            'latitude': device.get('latitude'), 'longitude': device.get('longitude'),
            'site_address': device.get('site_address', ''),
            'enterprise_number': enterprise_id, 'vendor_name': enterprise_vendor(enterprise_id),
            'vendor_profile_id': profile.get('id') if profile else None,
            'vendor_profile_name': profile.get('name') if profile else None,
            'vendor_metrics': vendor_metrics,
            'tags': device.get('tags', []), 'serial_number': resources['serial_number'],
            'cpu_percent': resources['cpu_percent'], 'memory_percent': resources['memory_percent'],
            'cpu_source': resources['cpu_source'], 'memory_source': resources['memory_source'],
            'cpu_user_percent': resources['cpu_user_percent'], 'cpu_system_percent': resources['cpu_system_percent'],
            'cpu_idle_percent': resources['cpu_idle_percent'], 'load_1m': resources['load_1m'],
            'load_5m': resources['load_5m'], 'load_15m': resources['load_15m'],
            'memory_total_bytes': resources['memory_total_bytes'], 'memory_used_bytes': resources['memory_used_bytes'],
            'model': reported_model or 'Unknown',
            'firmware': firmware,
            'sys_descr': description, 'sys_object_id': system.get('sysObjectID'),
            'sys_name': system.get('sysName'), 'sys_contact': system.get('sysContact'),
            'sys_location': system.get('sysLocation'), 'uptime': system.get('sysUpTime'),
            'uptime_ticks': ticks(system.get('sysUpTime', '')), 'interfaces': interfaces, 'sensors': sensors,
            'status': 'online', 'last_seen': timestamp, 'last_attempt': timestamp, 'down_since': None,
            'consecutive_failures': 0,
            'snmp_version': device.get('version', '2c'),
        }
        sample = {'device_id': device_id, 'host': device['host'], 'collected_at': timestamp,
                  'uptime': system.get('sysUpTime'), 'uptime_ticks': info['uptime_ticks'], 'interfaces': interfaces,
                  'sensors': sensors, 'cpu_percent': resources['cpu_percent'],
                  'vendor_profile_id': profile.get('id') if profile else None,
                  'vendor_profile_name': profile.get('name') if profile else None,
                  'vendor_metrics': vendor_metrics,
                  'memory_percent': resources['memory_percent'], 'memory_total_bytes': resources['memory_total_bytes'],
                  'memory_used_bytes': resources['memory_used_bytes'], 'cpu_source': resources['cpu_source'],
                  'memory_source': resources['memory_source'],
                  'cpu_user_percent': resources['cpu_user_percent'],
                  'cpu_system_percent': resources['cpu_system_percent'],
                  'cpu_idle_percent': resources['cpu_idle_percent'],
                  'load_1m': resources['load_1m'], 'load_5m': resources['load_5m'],
                  'load_15m': resources['load_15m']}
        os_request('PUT', f'/{INVENTORY}/_doc/{device_id}?refresh=true', info)
        os_request('PUT', f'/{SAMPLES}/_doc/{device_id}-{int(time.time())}', sample)
        raw_document = {'device_id': device_id, 'host': device['host'], 'collected_at': timestamp,
                        'profile_id': profile.get('id') if profile else None,
                        'observations': raw_observations}
        os_request('PUT', f'/{RAW_OBSERVATIONS}/_doc/{device_id}-{int(time.time())}', raw_document)
        LOG.info('SNMP response from %s (%s): interfaces=%d, cpu=%s%%, memory=%s%%',
                 device_id, device['host'], len(interfaces),
                 resources['cpu_percent'] if resources['cpu_percent'] is not None else 'not reported',
                 resources['memory_percent'] if resources['memory_percent'] is not None else 'not reported')
        return True
    finally:
        if isinstance(engine, SnmpEngine):
            engine.close_dispatcher()

async def poll_with_failure_state(device):
    try:
        await poll(device)
        return True
    except Exception as error:
        LOG.warning('No usable SNMP response from %s (%s): %s', device.get('id'), device.get('host'), error)
        previous = None
        try:
            result = os_request('GET', f'/{INVENTORY}/_doc/{device["id"]}')
            previous = result.get('_source') if result.get('found') else None
        except Exception as read_error:
            LOG.debug('Could not read previous state for %s: %s', device.get('id'), read_error)
        attempted_at = utc_now()
        last_seen = previous.get('last_seen') if previous else None
        if isinstance(last_seen, str) and last_seen:
            try:
                age_seconds = (datetime.fromisoformat(attempted_at.replace('Z', '+00:00')) -
                               datetime.fromisoformat(last_seen.replace('Z', '+00:00'))).total_seconds()
            except (ValueError, TypeError):
                age_seconds = float('inf')
        else:
            age_seconds = float('inf')
        offline_after = max(180, poll_interval_seconds(device) * 3)
        was_down = previous and previous.get('status') in {'delayed', 'unreachable'}
        down_since = (previous or {}).get('down_since')
        if was_down and not down_since:
            down_since = last_seen or attempted_at
        elif not was_down:
            down_since = attempted_at
        status = 'delayed' if age_seconds <= offline_after else 'unreachable'
        failure = {'doc': {'device_id': device.get('id'), 'name': device.get('name'),
                           'host': device.get('host'), 'role': device.get('role'),
                           'organization_id': device.get('organization_id', ''), 'branch_id': device.get('branch_id', ''),
                           'organization': device.get('organization', ''), 'branch': device.get('branch', ''),
                           'region': device.get('region', ''), 'zone': device.get('zone', ''),
                           'latitude': device.get('latitude'), 'longitude': device.get('longitude'),
                           'site_address': device.get('site_address', ''), 'tags': device.get('tags', []),
                           'snmp_version': device.get('version', '2c'), 'status': status,
                           'consecutive_failures': int((previous or {}).get('consecutive_failures', 0)) + 1,
                           'last_error': str(error)[:350], 'last_attempt': attempted_at, 'down_since': down_since},
                   'doc_as_upsert': True}
        try:
            os_request('POST', f'/{INVENTORY}/_update/{device["id"]}?refresh=true', failure)
        except Exception as store_error:
            LOG.error('Could not save failed poll state: %s', store_error)
        return False

async def process_claimed_poll_job(job_id, worker_id, job, index=JOB_INDEX,
                                   thread_call=None, poll_runner=None):
    """Run a claimed device poll and persist its terminal/retry state."""
    thread_call = thread_call or asyncio.to_thread
    if not job:
        return False
    device_id = job.get('device_id')
    device = (job.get('payload') or {}).get('device') or {}
    if not device_id or device.get('id') != device_id:
        poll_queue.finish(os_request, job_id, worker_id, 'invalid_device_payload', None, index)
        raise RuntimeError('Polling job payload is missing its registered device target')
    if poll_runner:
        success = await poll_runner(device)
    else:
        success = await thread_call(lambda: asyncio.run(poll_with_failure_state(device)))
    attempts = int(job.get('attempts', 1))
    if success:
        stored = await thread_call(poll_queue.finish, os_request, job_id, worker_id, None, None, index)
        if not stored:
            LOG.warning('Poll result was stored but lease ownership was lost job=%s device=%s', job_id, device_id)
        LOG.info('Poll job completed job=%s device=%s attempt=%d', job_id, device_id, attempts)
    else:
        retry_at = None
        if attempts < int(job.get('max_attempts', 3)):
            delay = min(300, 5 * (2 ** max(0, attempts - 1)))
            retry_at = datetime.fromtimestamp(time.time() + delay, timezone.utc).isoformat()
        stored = await thread_call(poll_queue.finish, os_request, job_id, worker_id,
                                   'device_poll_failed', retry_at, index)
        if not stored:
            LOG.warning('Failed poll state was not stored because lease ownership was lost job=%s', job_id)
        LOG.warning('Poll job failed job=%s device=%s attempt=%d retry_at=%s',
                    job_id, device_id, attempts, retry_at)
    return success

async def execute_poll_job(job_id, worker_id, lease_seconds, index=JOB_INDEX,
                           thread_call=None, poll_runner=None):
    """Testable claim-to-completion path; production renews leases after claiming."""
    thread_call = thread_call or asyncio.to_thread
    job = await thread_call(poll_queue.claim, os_request, job_id, worker_id, lease_seconds, index)
    return await process_claimed_poll_job(job_id, worker_id, job, index, thread_call, poll_runner)

async def main():
    selected_engine()
    if os.getenv('NODE_ENV') == 'production':
        if not OS_URL.startswith('https://') or not os.getenv('OPENSEARCH_USERNAME') or not os.getenv('OPENSEARCH_PASSWORD'):
            raise RuntimeError('Production collector requires authenticated HTTPS OpenSearch.')
        key = os.getenv('NMS_CREDENTIAL_ENCRYPTION_KEY') or COLLECTOR_ENV.get('NMS_CREDENTIAL_ENCRYPTION_KEY')
        if not key:
            raise RuntimeError('Production collector requires NMS_CREDENTIAL_ENCRYPTION_KEY.')
    try:
        max_concurrency = max(1, min(256, int(os.getenv('SNMP_MAX_CONCURRENCY', '32'))))
    except ValueError:
        max_concurrency = 32
    loop = asyncio.get_running_loop()
    shutdown_requested = asyncio.Event()
    for shutdown_signal in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(shutdown_signal, shutdown_requested.set)
        except NotImplementedError:
            pass
    from concurrent.futures import ThreadPoolExecutor
    executor = ThreadPoolExecutor(max_workers=max_concurrency, thread_name_prefix='snmp-poll')
    loop.set_default_executor(executor)
    while not shutdown_requested.is_set():
        try:
            await asyncio.to_thread(ensure_indices)
            break
        except Exception as error:
            LOG.error('OpenSearch is unavailable at %s (%s); retrying in 10 seconds', OS_URL, error)
            await asyncio.sleep(10)
    if shutdown_requested.is_set():
        executor.shutdown(wait=False, cancel_futures=True)
        return
    poll_queue.ensure_queue_index(os_request, JOB_INDEX)
    queue = asyncio.Queue(maxsize=max_concurrency * 4)
    queued_ids = set()
    scheduled_buckets = {}
    worker_id = f"{os.getenv('POLLER_ID', 'collector')}-{os.getpid()}"
    lease_seconds = max(30, int(os.getenv('POLL_JOB_LEASE_SECONDS', '120')))
    stop = asyncio.Event()
    last_retention = 0

    async def worker():
        while not stop.is_set():
            try:
                job_id = await asyncio.wait_for(queue.get(), timeout=1)
            except asyncio.TimeoutError:
                continue
            device_id = None
            lease_renewal = None
            try:
                job = await asyncio.to_thread(poll_queue.claim, os_request, job_id,
                                              worker_id, lease_seconds, JOB_INDEX)
                if not job:
                    continue
                device_id = job.get('device_id')
                # The lease-renewal task spans claim through completion. Device
                # polling and durable state transitions live in one testable path.
                async def renew_lease():
                    while not stop.is_set():
                        await asyncio.sleep(max(5, lease_seconds // 3))
                        renewed = await asyncio.to_thread(poll_queue.renew, os_request, job_id, worker_id, lease_seconds, JOB_INDEX)
                        if not renewed:
                            LOG.warning('Poll job lease lost job=%s worker=%s', job_id, worker_id)
                            return
                lease_renewal = asyncio.create_task(renew_lease())
                await process_claimed_poll_job(job_id, worker_id, job, JOB_INDEX)
            except Exception:
                LOG.exception('Poll worker failure job=%s device=%s', job_id, device_id)
                try:
                    await asyncio.to_thread(poll_queue.finish, os_request, job_id, worker_id,
                        'worker_exception', None, JOB_INDEX)
                except Exception:
                    LOG.exception('Could not persist failed job state job=%s', job_id)
            finally:
                if lease_renewal:
                    lease_renewal.cancel()
                    await asyncio.gather(lease_renewal, return_exceptions=True)
                queued_ids.discard(job_id)
                queue.task_done()

    workers = [asyncio.create_task(worker()) for _ in range(max_concurrency)]
    try:
        while not shutdown_requested.is_set():
            try:
                devices = await asyncio.to_thread(load_device_targets)
                if not isinstance(devices, list):
                    raise ValueError('Device target index returned an invalid record list')
            except Exception:
                LOG.exception('Could not read device targets from OpenSearch index %s', TARGET_INDEX)
                devices = []
            now_epoch = time.time()
            for device in devices:
                device_id = device.get('id')
                if not device_id:
                    continue
                interval = poll_interval_seconds(device)
                slot = int(now_epoch // interval)
                jitter_seed = sum(device_id.encode('utf-8')) % max(1, min(10, interval // 10 or 1))
                due_epoch = slot * interval + jitter_seed
                if now_epoch < due_epoch:
                    continue
                schedule_key = (interval, slot)
                if scheduled_buckets.get(device_id) == schedule_key:
                    continue
                try:
                    await asyncio.to_thread(poll_queue.schedule_device_poll, os_request, device_id,
                        datetime.fromtimestamp(due_epoch, timezone.utc).isoformat(),
                        {'device': queue_safe_device(device)}, interval, JOB_INDEX)
                    scheduled_buckets[device_id] = schedule_key
                except Exception:
                    LOG.exception('Could not enqueue due poll device=%s', device_id)
            try:
                due_jobs = await asyncio.to_thread(poll_queue.list_claimable, os_request, max_concurrency * 4, JOB_INDEX)
                for job in due_jobs:
                    job_id = job.get('id')
                    if job_id and job_id not in queued_ids and not queue.full():
                        queued_ids.add(job_id)
                        await queue.put(job_id)
            except Exception:
                LOG.exception('Could not load due durable poll jobs')
            if time.monotonic() - last_retention >= 3600:
                try:
                    await asyncio.to_thread(cleanup_metric_history)
                except Exception as error:
                    LOG.error('Metric history retention failed: %s', error)
                last_retention = time.monotonic()
            await asyncio.sleep(2)
    finally:
        # Stop scheduling first, then let already-enqueued jobs reach a durable
        # result before stopping workers and their persistent native helpers.
        await queue.join()
        stop.set()
        await asyncio.gather(*workers, return_exceptions=True)
        with _NATIVE_CLIENTS_LOCK:
            worker_clients = list(_NATIVE_CLIENTS)
            _NATIVE_CLIENTS.clear()
        for worker_client in worker_clients:
            worker_client.close()
        executor.shutdown(wait=False, cancel_futures=True)

if __name__ == '__main__':
    asyncio.run(main())
