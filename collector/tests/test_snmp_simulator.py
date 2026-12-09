import asyncio
import socket
import subprocess
import sys
import time
import unittest
from pathlib import Path

from pysnmp.hlapi.v3arch.asyncio import (ContextData, ObjectIdentity, ObjectType, SnmpEngine,
    UdpTransportTarget, bulk_walk_cmd, get_cmd, walk_cmd)

import collector
from netsnmp_engine import NetSnmpError, NetSnmpWorker


class SnmpWireSecurityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            cls.port = sock.getsockname()[1]
        simulator = Path(__file__).with_name('snmp_simulator.py')
        cls.process = subprocess.Popen([sys.executable, str(simulator), str(cls.port)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        time.sleep(0.5)
        if cls.process.poll() is not None:
            raise RuntimeError(f'SNMP test agent failed to start: {cls.process.stderr.read().decode()}')

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        try: cls.process.wait(timeout=3)
        except subprocess.TimeoutExpired: cls.process.kill()

    def test_v1_v2c_and_all_v3_levels_have_wire_responses(self):
        cases = [
            ('1', 'test-read-only'), ('2c', 'test-read-only'),
            ('3', {'username': 'test-noauth', 'security_level': 'noAuthNoPriv'}),
            ('3', {'username': 'test-auth', 'security_level': 'authNoPriv', 'auth_protocol': 'SHA', 'auth_password': 'auth-passphrase'}),
            ('3', {'username': 'test-priv', 'security_level': 'authPriv', 'auth_protocol': 'SHA256', 'auth_password': 'auth-passphrase', 'priv_protocol': 'AES', 'privacy_password': 'priv-passphrase'}),
        ]
        async def request(version, credentials):
            engine = SnmpEngine()
            target = await UdpTransportTarget.create(('127.0.0.1', self.port), timeout=1, retries=0)
            auth = collector.build_snmp_auth(version, credentials, 'simulator')
            indication, status, _index, _bindings = await get_cmd(engine, auth, target, ContextData(), ObjectType(ObjectIdentity('1.3.6.1.2.1.1.1.0')))
            engine.close_dispatcher()
            self.assertIsNone(indication, f'SNMPv{version} transport/security failure: {indication}')
            self.assertEqual(int(status), 0)
        for version, credentials in cases:
            with self.subTest(version=version, level=credentials.get('security_level') if isinstance(credentials, dict) else 'community'):
                asyncio.run(request(version, credentials))

    def test_simulator_handles_concurrent_request_burst(self):
        async def burst():
            async def one_request():
                engine = SnmpEngine()
                target = await UdpTransportTarget.create(('127.0.0.1', self.port), timeout=2, retries=0)
                indication, status, _index, _bindings = await get_cmd(
                    engine, collector.build_snmp_auth('2c', 'test-read-only'), target,
                    ContextData(), ObjectType(ObjectIdentity('1.3.6.1.2.1.1.1.0')))
                engine.close_dispatcher()
                return indication, int(status)
            results = await asyncio.gather(*(one_request() for _ in range(80)))
            self.assertTrue(all(indication is None and status == 0 for indication, status in results))
        asyncio.run(burst())

    def test_getnext_getbulk_and_walk_operations(self):
        async def run():
            auth = collector.build_snmp_auth('2c', 'test-read-only')
            target = await UdpTransportTarget.create(('127.0.0.1', self.port), timeout=1, retries=0)
            engine = SnmpEngine()
            root = ObjectType(ObjectIdentity('1.3.6.1.2.1.1'))
            next_reply = await anext(walk_cmd(engine, auth, target, ContextData(), root, lexicographicalMode=False))
            self.assertIsNone(next_reply[0])
            self.assertTrue(next_reply[3])
            bulk_reply = await anext(bulk_walk_cmd(engine, auth, target, ContextData(), 0, 5, root, lexicographicalMode=False))
            self.assertIsNone(bulk_reply[0])
            self.assertTrue(bulk_reply[3])
            rows = await collector.walk(engine, auth, target, '1.3.6.1.2.1.1', max_rows=20)
            engine.close_dispatcher()
            self.assertTrue(rows)
            self.assertTrue(all(isinstance(row, tuple) and len(row) == 2 for row in rows))
        asyncio.run(run())

    def test_wrong_community_bad_v3_auth_and_timeout_fail_cleanly(self):
        async def request(version, credentials, port=None):
            engine = SnmpEngine()
            target = await UdpTransportTarget.create(('127.0.0.1', port or self.port), timeout=0.25, retries=0)
            auth = collector.build_snmp_auth(version, credentials, 'simulator')
            indication, status, _index, _bindings = await get_cmd(
                engine, auth, target, ContextData(), ObjectType(ObjectIdentity('1.3.6.1.2.1.1.1.0')))
            engine.close_dispatcher()
            return indication, int(status)

        wrong_community, _ = asyncio.run(request('2c', 'not-the-community'))
        wrong_auth, _ = asyncio.run(request('3', {
            'username': 'test-auth', 'security_level': 'authNoPriv',
            'auth_protocol': 'SHA', 'auth_password': 'incorrect-password'}))
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            unused_port = sock.getsockname()[1]
        timeout_error, _ = asyncio.run(request('2c', 'test-read-only', unused_port))
        self.assertIsNotNone(wrong_community)
        self.assertIsNotNone(wrong_auth)
        self.assertIsNotNone(timeout_error)

    def test_compiled_netsnmp_get_versions_operations_errors_and_restart(self):
        binary = Path(__file__).parents[1] / 'netsnmp-worker'
        self.assertTrue(binary.is_file() and binary.stat().st_mode & 0o111)
        worker = NetSnmpWorker(str(binary))
        base = dict(host='127.0.0.1', port=self.port, oid='1.3.6.1.2.1.1.1.0', timeout=0.5, retries=0)
        credentials = [
            ('1', {'community': 'test-read-only'}),
            ('2c', {'community': 'test-read-only'}),
            ('3', {'username': 'test-noauth', 'security_level': 'noAuthNoPriv'}),
            ('3', {'username': 'test-auth', 'security_level': 'authNoPriv', 'auth_protocol': 'SHA', 'auth_password': 'auth-passphrase'}),
            ('3', {'username': 'test-priv', 'security_level': 'authPriv', 'auth_protocol': 'SHA256', 'auth_password': 'auth-passphrase', 'priv_protocol': 'AES', 'privacy_password': 'priv-passphrase'}),
        ]
        try:
            for version, auth in credentials:
                with self.subTest(version=version, level=auth.get('security_level', 'community')):
                    rows = worker.request(**base, version=version, credentials=auth, operation='get')
                    self.assertEqual(len(rows), 1)
            v2 = {'community': 'test-read-only'}
            getnext = worker.request(**base, version='2c', credentials=v2, operation='getnext')
            bulk = worker.request(**{**base, 'oid': '1.3.6.1.2.1.1'}, version='2c', credentials=v2,
                                  operation='getbulk', max_repetitions=5, max_rows=10)
            walked = worker.request(**{**base, 'oid': '1.3.6.1.2.1.1'}, version='2c', credentials=v2,
                                    operation='walk', max_repetitions=5, max_rows=20)
            self.assertEqual(len(getnext), 1)
            self.assertGreater(len(bulk), 1)
            self.assertGreater(len(walked), 1)
            with self.assertRaises(NetSnmpError) as unsupported:
                worker.request(**{**base, 'oid': '1.3.6.1.2.1.1.999.0'}, version='2c',
                               credentials=v2, operation='get')
            self.assertEqual(unsupported.exception.code, 'unsupported_oid')
            with self.assertRaises(NetSnmpError):
                worker.request(**base, version='2c', credentials={'community': 'wrong'}, operation='get')
            with self.assertRaises((NetSnmpError, ValueError)):
                worker.request(**base, version='2c', credentials=v2, operation='invalid')
            worker.close()
            restarted = worker.request(**base, version='2c', credentials=v2, operation='get')
            self.assertEqual(len(restarted), 1)
        finally:
            worker.close()

    def test_compiled_netsnmp_workers_keep_parallel_ipc_isolated(self):
        from concurrent.futures import ThreadPoolExecutor
        binary = Path(__file__).parents[1] / 'netsnmp-worker'
        def one(index):
            client = NetSnmpWorker(str(binary))
            try:
                rows = client.request(host='127.0.0.1', port=self.port, version='2c',
                    credentials={'community': 'test-read-only'}, operation='get',
                    oid=f'1.3.6.1.2.1.1.{1 if index % 2 == 0 else 5}.0', timeout=0.5, retries=0)
                return len(rows) == 1
            finally:
                client.close()
        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertTrue(all(pool.map(one, range(16))))


if __name__ == '__main__':
    unittest.main()
