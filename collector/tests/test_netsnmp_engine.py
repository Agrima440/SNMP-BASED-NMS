import json
import sys
import tempfile
import unittest
import asyncio
from unittest.mock import patch
from pathlib import Path

import collector
from netsnmp_engine import NetSnmpError, NetSnmpWorker


class PersistentWorkerTests(unittest.TestCase):
    def test_empty_worker_environment_uses_default_binary_path(self):
        with patch.dict("os.environ", {"NETSNMP_WORKER": ""}, clear=False):
            client = NetSnmpWorker()
        self.assertEqual(client.executable, str(Path(collector.__file__).with_name("netsnmp-worker")))

    def test_collector_get_and_walk_dispatch_through_native_engine_facade(self):
        engine = collector.NetSnmpSession()
        target = {"host": "192.0.2.4", "port": 161, "version": "2c", "timeout": 2, "retries": 1}
        engine.request = lambda auth, target, operation, oid, max_rows=10000: [
            {"oid": "1.3.6.1.2.1.1.1.0", "value": "STRING: simulator"}
        ]
        value = asyncio.run(collector.get_value(engine, "community", target, "1.3.6.1.2.1.1.1.0"))
        rows = asyncio.run(collector.walk(engine, "community", target, "1.3.6.1.2.1.1"))
        self.assertEqual(value, "simulator")
        self.assertEqual(rows, [("1.0", "simulator")])

    def test_netsnmp_iso_oid_prefix_is_normalized_before_walk_indexing(self):
        engine = collector.NetSnmpSession()
        target = {"host": "192.0.2.4", "port": 161, "version": "2c", "timeout": 2, "retries": 1}
        engine.request = lambda auth, target, operation, oid, max_rows=10000: [
            {"oid": "iso.3.6.1.2.1.1.1.0", "value": "STRING: simulator"}
        ]
        rows = asyncio.run(collector.walk(engine, "community", target, "1.3.6.1.2.1.1"))
        self.assertEqual(rows, [("1.0", "simulator")])

    def test_json_lines_request_and_response_over_persistent_child(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "worker.py"
            executable.write_text("""#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
 r=json.loads(line)
 print(json.dumps({'id':r['id'],'ok':True,'varbinds':[{'oid':r['oid'],'value':'up'}]}),flush=True)
""")
            executable.chmod(0o700)
            client = NetSnmpWorker(str(executable))
            one = client.request(host="127.0.0.1", credentials={"community":"x"}, oid="1.3.6.1.2.1.1.1.0")
            process = client.process
            second = client.request(host="127.0.0.1", credentials={"community":"x"}, oid="1.3.6.1.2.1.1.5.0")
            self.assertIs(client.process, process)
            client.close()
            first = one
            self.assertEqual(first[0]["value"], "up")
            self.assertEqual(second[0]["oid"], "1.3.6.1.2.1.1.5.0")

    def test_crashed_helper_is_reported_and_restarted_on_next_request(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "started"
            executable = Path(directory) / "worker.py"
            executable.write_text(f"""#!/usr/bin/env python3
import json, pathlib, sys
marker=pathlib.Path({str(marker)!r})
if not marker.exists():
 marker.touch()
 sys.exit(17)
for line in sys.stdin:
 r=json.loads(line)
 print(json.dumps({{'id':r['id'],'ok':True,'varbinds':[]}}),flush=True)
""")
            executable.chmod(0o700)
            client = NetSnmpWorker(str(executable))
            with self.assertRaises(NetSnmpError) as error:
                client.request(host="127.0.0.1", credentials={"community": "x"}, oid="1.3.6.1.2.1.1.1.0")
            self.assertEqual(error.exception.code, "worker_exit")
            reply = client.request(host="127.0.0.1", credentials={"community": "x"}, oid="1.3.6.1.2.1.1.1.0")
            client.close()
            self.assertEqual(reply, [])

    def test_worker_error_is_structured_and_secret_not_added_to_message(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "worker.py"
            executable.write_text("""#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
 r=json.loads(line)
 print(json.dumps({'id':r['id'],'ok':False,'error_code':'auth_failure','error':'SNMP authentication failed'}),flush=True)
""")
            executable.chmod(0o700)
            client = NetSnmpWorker(str(executable))
            try:
                client.request(host="127.0.0.1", credentials={"community":"secret"}, oid="1.3.6.1.2.1.1.1.0")
            except NetSnmpError as error:
                self.assertEqual(error.code, "auth_failure")
                self.assertNotIn("secret", str(error))
            else:
                self.fail("Expected structured worker error")
            client.close()

    def test_missing_helper_fails_closed_without_pysnmp_silent_fallback(self):
        client = NetSnmpWorker("/definitely/missing/netsnmp-worker")
        with self.assertRaises(NetSnmpError) as caught:
            client.request(host="127.0.0.1", credentials={"community": "x"}, oid="1.3.6.1.2.1.1.1.0")
        self.assertEqual(caught.exception.code, "worker_unavailable")


if __name__ == "__main__":
    unittest.main()
