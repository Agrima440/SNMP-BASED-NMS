import unittest
from unittest.mock import patch

import collector


class PollPipelineTests(unittest.IsolatedAsyncioTestCase):
    async def run_inline(self, function, *args):
        return function(*args)

    async def test_claim_poll_store_completion_pipeline(self):
        job = {"device_id": "router-1", "attempts": 1, "max_attempts": 3,
               "payload": {"device": {"id": "router-1", "host": "192.0.2.10"}}}

        async def successful_poll(device):
            self.assertEqual(device, job["payload"]["device"])
            return True

        with patch.object(collector.poll_queue, "claim", return_value=job) as claim, \
             patch.object(collector.poll_queue, "finish", return_value=True) as finish:
            result = await collector.execute_poll_job("job-1", "worker-1", 60, "jobs-test",
                                                      self.run_inline, successful_poll)

        self.assertTrue(result)
        claim.assert_called_once()
        finish.assert_called_once()
        self.assertEqual(finish.call_args.args[1:4], ("job-1", "worker-1", None))
        self.assertEqual(finish.call_args.args[-1], "jobs-test")

    async def test_failed_poll_persists_retry_state(self):
        job = {"device_id": "router-1", "attempts": 2, "max_attempts": 3,
               "payload": {"device": {"id": "router-1", "host": "192.0.2.10"}}}

        async def failed_poll(device):
            return False

        with patch.object(collector.poll_queue, "claim", return_value=job), \
             patch.object(collector.poll_queue, "finish", return_value=True) as finish:
            result = await collector.execute_poll_job("job-1", "worker-1", 60, "jobs-test",
                                                      self.run_inline, failed_poll)

        self.assertFalse(result)
        args = finish.call_args.args
        self.assertEqual(args[3], "device_poll_failed")
        self.assertIsNotNone(args[4])
        self.assertEqual(args[5], "jobs-test")

    async def test_duplicate_or_stale_claim_is_not_polled(self):
        async def unexpected_poll(device):
            self.fail("stale or duplicate job must not be polled")

        with patch.object(collector.poll_queue, "claim", return_value=None) as claim:
            result = await collector.execute_poll_job("job-1", "worker-2", 60, "jobs-test",
                                                      self.run_inline, unexpected_poll)

        self.assertFalse(result)
        claim.assert_called_once()

    def test_queue_payload_drops_secret_values_and_keeps_credential_reference(self):
        device = {"id": "router-1", "credential_id": "vault-ref", "community": "private",
                  "snmp": {"auth_password": "private-auth", "privacy_password": "private-privacy"}}
        safe = collector.queue_safe_device(device)
        self.assertEqual(safe["credential_id"], "vault-ref")
        self.assertNotIn("community", safe)
        self.assertNotIn("auth_password", safe["snmp"])
        self.assertNotIn("privacy_password", safe["snmp"])


if __name__ == "__main__":
    unittest.main()
