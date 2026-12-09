"""Local test-only SNMP agent used by the collector security-level tests."""
import sys

from pysnmp.carrier.asyncio.dgram import udp
from pysnmp.entity import config, engine
from pysnmp.entity.rfc3413 import cmdrsp, context

PORT = int(sys.argv[1])
snmp_engine = engine.SnmpEngine()
config.add_transport(snmp_engine, udp.DOMAIN_NAME, udp.UdpTransport().open_server_mode(('127.0.0.1', PORT)))
config.add_v1_system(snmp_engine, 'nms-test-community', 'test-read-only')
config.add_vacm_user(snmp_engine, 1, 'nms-test-community', 'noAuthNoPriv', (1, 3, 6, 1, 2, 1), (1, 3, 6, 1, 2, 1))
config.add_vacm_user(snmp_engine, 2, 'nms-test-community', 'noAuthNoPriv', (1, 3, 6, 1, 2, 1), (1, 3, 6, 1, 2, 1))

users = [
    ('test-noauth', None, None, 'noAuthNoPriv'),
    ('test-auth', config.USM_AUTH_HMAC96_SHA, 'auth-passphrase', 'authNoPriv'),
    ('test-priv', config.USM_AUTH_HMAC192_SHA256, 'auth-passphrase', 'authPriv'),
]
for username, auth_protocol, auth_key, level in users:
    if auth_protocol is None:
        config.add_v3_user(snmp_engine, username)
    elif level == 'authPriv':
        config.add_v3_user(snmp_engine, username, auth_protocol, auth_key, config.USM_PRIV_CFB128_AES, 'priv-passphrase')
    else:
        config.add_v3_user(snmp_engine, username, auth_protocol, auth_key)
    config.add_vacm_user(snmp_engine, 3, username, level, (1, 3, 6, 1, 2, 1), (1, 3, 6, 1, 2, 1))

snmp_context = context.SnmpContext(snmp_engine)
cmdrsp.GetCommandResponder(snmp_engine, snmp_context)
cmdrsp.NextCommandResponder(snmp_engine, snmp_context)
cmdrsp.BulkCommandResponder(snmp_engine, snmp_context)
snmp_engine.transport_dispatcher.job_started(1)
snmp_engine.open_dispatcher()
