import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from pysnmp.hlapi.v3arch.asyncio import UsmUserData

import collector


class SecurityAndProfileTests(unittest.TestCase):
    def test_snmpv1_v2c_auth_builders(self):
        self.assertEqual(collector.build_snmp_auth('1', 'ro').message_processing_model, 0)
        self.assertEqual(collector.build_snmp_auth('2c', {'community': 'ro'}).message_processing_model, 1)

    def test_snmpv3_all_security_levels(self):
        cases = [
            {'username': 'u', 'security_level': 'noAuthNoPriv'},
            {'username': 'u', 'security_level': 'authNoPriv', 'auth_protocol': 'SHA', 'auth_password': 'auth-passphrase'},
            {'username': 'u', 'security_level': 'authPriv', 'auth_protocol': 'SHA256', 'auth_password': 'auth-passphrase', 'priv_protocol': 'AES', 'privacy_password': 'priv-passphrase'},
        ]
        for credential in cases:
            with self.subTest(level=credential['security_level']):
                self.assertIsInstance(collector.build_snmp_auth('3', credential), UsmUserData)

    def test_bad_snmpv3_profile_fails_closed(self):
        with self.assertRaises(RuntimeError):
            collector.build_snmp_auth('3', {'username': 'u', 'security_level': 'authPriv', 'auth_password': 'auth-passphrase'})
        with self.assertRaises(RuntimeError):
            collector.build_snmp_auth('3', {'username': 'u', 'security_level': 'authNoPriv', 'auth_protocol': 'MD5', 'auth_password': 'auth-passphrase'})

    def test_encrypted_credentials_roundtrip(self):
        key = b'0123456789abcdef0123456789abcdef'
        nonce = b'123456789012'
        plaintext = json.dumps({'device-1': {'username': 'operator', 'security_level': 'noAuthNoPriv'}}).encode()
        cipher = AESGCM(key).encrypt(nonce, plaintext, None)
        envelope = {'_encrypted': 'aes-256-gcm-v1', 'nonce': base64.b64encode(nonce).decode(),
                    'tag': base64.b64encode(cipher[-16:]).decode(), 'data': base64.b64encode(cipher[:-16]).decode()}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'credentials.json'
            path.write_text(json.dumps(envelope))
            with patch.object(collector, 'CREDENTIALS_FILE', path), patch.dict('os.environ', {'NMS_CREDENTIAL_ENCRYPTION_KEY': base64.b64encode(key).decode()}):
                collector._CREDENTIAL_MTIME = None
                self.assertEqual(collector.load_credentials()['device-1']['username'], 'operator')

    def test_profile_match_requires_vendor_model_oid_and_firmware(self):
        profile = {'id': 'fixture', 'name': 'Fixture', 'match': {
            'vendor': 'TechRoutes Network Pvt. Ltd.', 'model': 'TR-2105CAT',
            'sys_object_id_prefix': '1.3.6.1.4.1.37831.2.1',
            'model_regex': '^TR-2105CAT$', 'firmware_regex': 'Firmware 1\\.2\\.3'},
            'metrics': [{'key': 'fixture_metric', 'oid': '1.3.6.1.4.1.37831.1.3.1', 'status': 'verified'}]}
        self.assertIsNotNone(collector.match_vendor_profile([profile], 37831, '1.3.6.1.4.1.37831.2.1', 'TR-2105CAT', 'TechRoutes Firmware 1.2.3'))
        self.assertIsNone(collector.match_vendor_profile([profile], 37831, '1.3.6.1.4.1.37831.2.1', 'TR-2105CAT', 'TechRoutes Firmware 1.2.4'))
        self.assertIsNone(collector.match_vendor_profile([profile], 37831, '1.3.6.1.4.1.37831.2.2', 'TR-2105CAT', 'TechRoutes Firmware 1.2.3'))
        systrome = {'id': 'systrome-fixture', 'name': 'Systrome fixture', 'match': {
            'vendor': 'Systrome Networks', 'model': 'SE228C', 'enterprise_number': 47700,
            'sys_object_id_prefix': '1.3.6.1.4.1.47700.1.266', 'model_regex': '^SE228C$',
            'firmware_regex': 'SE228C Series'}, 'metrics': []}
        self.assertIsNotNone(collector.match_vendor_profile([systrome], 47700, '1.3.6.1.4.1.47700.1.266.7', 'SE228C', 'Systrome SE228C Series'))

    def test_profile_loader_reads_active_registry_and_caches_failures(self):
        profile = {'id': 'db-fixture', 'name': 'DB fixture', 'match': {
            'vendor': 'TechRoutes Network Pvt. Ltd.', 'model': 'TR-2105CAT',
            'sys_object_id_prefix': '1.3.6.1.4.1.37831.2.1', 'model_regex': '^TR-2105CAT$',
            'firmware_regex': '^1\\.2\\.3$'}, 'metrics': [
                {'key': 'fixture_metric', 'oid': '1.3.6.1.4.1.37831.1.3.1', 'status': 'verified'}]}
        response = {'hits': {'hits': [{'_source': {'lifecycle_state': 'active', 'profile': profile}}]}}
        collector._VENDOR_PROFILE_CACHE_AT = 0
        with patch.object(collector, 'os_request', return_value=response) as request:
            self.assertEqual([item['id'] for item in collector.load_vendor_profiles()], ['db-fixture'])
            self.assertEqual([item['id'] for item in collector.load_vendor_profiles()], ['db-fixture'])
            request.assert_called_once()

    def test_target_loader_reads_device_records_from_opensearch(self):
        response = {'hits': {'hits': [{'_id': 'device-1', '_source': {
            'record_type': 'device', 'name': 'lab-switch', 'host': '192.0.2.10', 'credential_id': 'device-1'}}]}}
        with patch.object(collector, 'os_request', return_value=response) as request:
            targets = collector.load_device_targets()
        self.assertEqual(targets, [{'record_type': 'device', 'name': 'lab-switch', 'host': '192.0.2.10', 'credential_id': 'device-1', 'id': 'device-1'}])
        self.assertEqual(request.call_args.args[:2], ('POST', '/nms-device-targets/_search'))
        self.assertEqual(request.call_args.args[2]['query'], {'term': {'record_type': 'device'}})


if __name__ == '__main__':
    unittest.main()
