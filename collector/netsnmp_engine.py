"""Persistent JSON-lines client for the native Net-SNMP worker."""
import itertools
import json
import os
import math
import subprocess
import threading
from pathlib import Path


class NetSnmpError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class NetSnmpWorker:
    """Synchronous persistent helper client; keep one instance per polling thread."""
    def __init__(self, executable=None, timeout=10):
        self.executable = executable or os.getenv("NETSNMP_WORKER") or str(
            Path(__file__).with_name("netsnmp-worker"))
        self.timeout = timeout
        self.process = None
        self.lock = threading.RLock()
        self.ids = itertools.count(1)

    def start(self):
        if self.process and self.process.poll() is None:
            return
        if self.process:
            self._close_streams(self.process)
            self.process = None
        try:
            self.process = subprocess.Popen([self.executable], stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
        except OSError as error:
            raise NetSnmpError("worker_unavailable", "Net-SNMP helper is unavailable; check NETSNMP_WORKER and build dependencies") from error

    def request(self, *, host, port=161, version="2c", credentials,
                      operation="get", oid, timeout=2, retries=1,
                      max_rows=10000, max_repetitions=25, context_name=""):
        if operation not in {"get", "getnext", "getbulk", "walk"}:
            raise ValueError("Unsupported SNMP operation")
        request_id = next(self.ids)
        if isinstance(credentials, str):
            credentials = {"community": credentials}
        host_address = f"[{host}]:{int(port)}" if ":" in host and not host.startswith("[") else f"{host}:{int(port)}"
        payload = {"id": request_id, "host": host_address, "version": version,
                   "credentials": credentials, "operation": operation, "oid": oid,
                   "context_name": context_name,
                   "timeout_us": int(float(timeout) * 1_000_000), "retries": int(retries),
                   "max_rows": int(max_rows), "max_repetitions": int(max_repetitions)}
        with self.lock:
            self.start()
            try:
                self.process.stdin.write(json.dumps(payload, separators=(",", ":")) + "\n")
                self.process.stdin.flush()
                row_batches = max(1, math.ceil(int(max_rows) / max(1, int(max_repetitions)))) if operation == "walk" else 1
                ipc_timeout = min(120, max(self.timeout, float(timeout) * (int(retries) + 1) * row_batches + 5))
                ready, _, _ = __import__("select").select([self.process.stdout], [], [], ipc_timeout)
                if not ready:
                    self.close()
                    raise NetSnmpError("worker_timeout", "Net-SNMP worker response timed out")
                line = self.process.stdout.readline()
            except (BrokenPipeError, OSError) as error:
                self.close()
                raise NetSnmpError("worker_io", "Net-SNMP worker communication failed") from error
            if not line:
                process = self.process
                code = process.poll()
                self.process = None
                self._close_streams(process)
                raise NetSnmpError("worker_exit", f"Net-SNMP worker exited ({code})")
            try:
                result = json.loads(line)
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                raise NetSnmpError("invalid_worker_response", "Net-SNMP worker returned invalid JSON") from error
            if result.get("id") != request_id:
                raise NetSnmpError("protocol_mismatch", "Net-SNMP worker response ID mismatch")
            if not result.get("ok"):
                raise NetSnmpError(result.get("error_code", "snmp_error"), result.get("error", "SNMP request failed"))
            return result.get("varbinds", [])

    def close(self):
        with self.lock:
            process, self.process = self.process, None
            if process and process.returncode is None:
                process.terminate()
                try: process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if process:
                self._close_streams(process)

    @staticmethod
    def _close_streams(process):
        for stream in (process.stdin, process.stdout):
            if stream:
                try:
                    stream.close()
                except OSError:
                    pass
