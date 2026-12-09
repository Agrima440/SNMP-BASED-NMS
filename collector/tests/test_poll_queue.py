import unittest
from unittest.mock import Mock

import poll_queue


class DurableQueueTests(unittest.TestCase):
    def test_enqueue_creates_pending_job_with_retry_metadata(self):
        request = Mock(return_value={})
        job_id = poll_queue.enqueue(request, "device-1", "2026-01-01T00:00:00Z", {"profile": "generic"}, job_id="job-1")
        self.assertEqual(job_id, "job-1")
        method, path, doc = request.call_args.args
        self.assertEqual((method, path), ("PUT", "/nms-poll-jobs/_doc/job-1?op_type=create"))
        self.assertEqual(doc["state"], "pending")
        self.assertEqual(doc["max_attempts"], 3)

    def test_claim_uses_atomic_lease_and_noop_means_already_claimed(self):
        request = Mock(return_value={"result": "noop"})
        self.assertIsNone(poll_queue.claim(request, "job-1", "worker-a"))
        self.assertIn("_update/job-1", request.call_args.args[1])
        self.assertIn("lease_owner=params.owner", request.call_args.args[2]["script"]["source"])

    def test_concurrent_claim_conflict_is_treated_as_lost_race(self):
        request = Mock(side_effect=RuntimeError("OpenSearch HTTP 409: version conflict"))
        self.assertIsNone(poll_queue.claim(request, "job-1", "worker-b"))
        self.assertIn("retry_on_conflict=3", request.call_args.args[1])

    def test_concurrent_schedule_conflict_is_retryable_noop(self):
        request = Mock(side_effect=RuntimeError("OpenSearch HTTP 409: version conflict"))
        result = poll_queue.schedule_device_poll(request, "device-1", "2026-01-01T00:00:00Z",
                                                  {"device": {"id": "device-1"}}, 60)
        self.assertIsNone(result)
        self.assertIn("retry_on_conflict=3", request.call_args.args[1])

    def test_expired_worker_lease_is_reclaimed_or_exhausted(self):
        request = Mock(return_value={"result": "updated", "get": {"_source": {
            "state": "leased", "lease_owner": "worker-b", "attempts": 2}}})
        claimed = poll_queue.claim(request, "job-1", "worker-b", lease_seconds=45)
        script = request.call_args.args[2]["script"]["source"]
        self.assertEqual(claimed["lease_owner"], "worker-b")
        self.assertIn("expiredLease", script)
        self.assertIn("attempts >= ctx._source.max_attempts", script)
        self.assertIn("attempts < ctx._source.max_attempts", script)

    def test_finish_requires_current_lease_owner(self):
        request = Mock(return_value={"result": "updated"})
        self.assertTrue(poll_queue.finish(request, "job-1", "worker-a"))
        script = request.call_args.args[2]["script"]["source"]
        self.assertIn("ctx._source.lease_owner == params.owner", script)
        self.assertIn("completed", request.call_args.args[2]["script"]["params"]["state"])
        self.assertIn("ctx._source.last_error=params.error", request.call_args.args[2]["script"]["source"])

    def test_ensure_index_only_creates_when_missing(self):
        request = Mock(side_effect=[RuntimeError("OpenSearch HTTP 404: missing"), {}])
        poll_queue.ensure_queue_index(request, "jobs-test")
        self.assertEqual(request.call_count, 2)
        self.assertEqual(request.call_args.args[0:2], ("PUT", "/jobs-test"))

    def test_one_stable_job_id_per_device_prevents_overlapping_schedules(self):
        self.assertEqual(poll_queue.scheduled_job_id("device-1", 30),
                         poll_queue.scheduled_job_id("device-1", 60))
        request = Mock(return_value={"result": "noop"})
        self.assertIsNone(poll_queue.schedule_device_poll(request, "device-1", "2026-01-01T00:00:00Z",
            {"device": {"id": "device-1"}}, 60))
        script = request.call_args.args[2]["script"]["source"]
        self.assertIn("state == 'completed'", script)
        self.assertIn("schedule_bucket", script)

    def test_claimable_scan_includes_retry_and_expired_lease(self):
        request = Mock(return_value={"hits": {"hits": []}})
        self.assertEqual(poll_queue.list_claimable(request), [])
        query = request.call_args.args[2]["query"]["bool"]["should"]
        self.assertIn("retry", query[0]["bool"]["filter"][0]["terms"]["state"])
        self.assertEqual(query[1]["bool"]["filter"][0]["term"]["state"], "leased")


if __name__ == "__main__":
    unittest.main()
