"""OpenSearch-backed durable polling job and lease primitives."""
import json
import hashlib
import time
import uuid

JOB_INDEX = "nms-poll-jobs"
JOB_MAPPING = {"mappings": {"properties": {
    "job_id": {"type": "keyword"}, "device_id": {"type": "keyword"},
    "job_type": {"type": "keyword"}, "state": {"type": "keyword"},
    "due_at": {"type": "date"}, "lease_owner": {"type": "keyword"},
    "lease_until": {"type": "date"}, "attempts": {"type": "integer"},
    "schedule_bucket": {"type": "long"},
    "max_attempts": {"type": "integer"}, "payload": {"type": "object", "enabled": False},
    "last_error": {"type": "text", "index": False}, "created_at": {"type": "date"},
    "updated_at": {"type": "date"},
}}}


def ensure_queue_index(os_request, index=JOB_INDEX):
    try:
        os_request("GET", f"/{index}/_mapping")
    except RuntimeError as error:
        if "HTTP 404" not in str(error):
            raise
        os_request("PUT", f"/{index}", JOB_MAPPING)


def enqueue(os_request, device_id, due_at, payload=None, index=JOB_INDEX, job_id=None):
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    job_id = job_id or str(uuid.uuid4())
    doc = {"job_id": job_id, "device_id": device_id, "job_type": "poll", "state": "pending",
           "due_at": due_at, "lease_owner": None, "lease_until": None, "attempts": 0,
           "max_attempts": 3, "payload": payload or {}, "created_at": now, "updated_at": now}
    try:
        os_request("PUT", f"/{index}/_doc/{job_id}?op_type=create", doc)
    except RuntimeError as error:
        if "HTTP 409" in str(error):
            return None
        raise
    return job_id


def scheduled_job_id(device_id, interval_seconds, timestamp=None):
    """One durable in-flight slot per device prevents overlapping poll jobs."""
    safe_id = hashlib.sha256(str(device_id).encode()).hexdigest()[:32]
    return f"poll-{safe_id}"


def schedule_device_poll(os_request, device_id, due_at, payload, interval_seconds, index=JOB_INDEX):
    """Create first poll job or reset a terminal job; active jobs are left untouched."""
    job_id = scheduled_job_id(device_id, 1)
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    bucket = int(time.time() // max(1, int(interval_seconds)))
    body = {"scripted_upsert": True, "script": {"lang": "painless", "source": """
      if (ctx.op == 'create' || ((ctx._source.state == 'completed' || ctx._source.state == 'failed') &&
           ctx._source.schedule_bucket != params.bucket)) {
        ctx._source.job_id=params.id; ctx._source.device_id=params.device;
        ctx._source.job_type='poll'; ctx._source.state='pending'; ctx._source.due_at=params.due;
        ctx._source.lease_owner=null; ctx._source.lease_until=null; ctx._source.attempts=0;
        ctx._source.max_attempts=3; ctx._source.payload=params.payload;
        ctx._source.schedule_bucket=params.bucket;
        ctx._source.last_error=null; ctx._source.updated_at=params.now;
      } else { ctx.op='none'; }
    """, "params": {"id": job_id, "device": device_id, "due": due_at,
                    "payload": payload, "now": now, "bucket": bucket}}, "upsert": {
        "job_id": job_id, "device_id": device_id, "job_type": "poll", "state": "pending",
        "due_at": due_at, "lease_owner": None, "lease_until": None, "attempts": 0,
        "max_attempts": 3, "schedule_bucket": bucket, "payload": payload, "created_at": now, "updated_at": now}}
    try:
        result = os_request("POST", f"/{index}/_update/{job_id}?retry_on_conflict=3&refresh=true", body)
    except RuntimeError as error:
        if "HTTP 409" in str(error):
            return None
        raise
    return job_id if result.get("result") != "noop" else None


def list_claimable(os_request, limit=200, index=JOB_INDEX):
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    query = {"bool": {"should": [
        {"bool": {"filter": [{"terms": {"state": ["pending", "retry"]}}, {"range": {"due_at": {"lte": now}}}]}},
        {"bool": {"filter": [{"term": {"state": "leased"}}, {"range": {"lease_until": {"lte": now}}}]}},
    ], "minimum_should_match": 1}}
    result = os_request("POST", f"/{index}/_search", {"size": max(1, min(1000, limit)),
        "query": query, "sort": [{"due_at": "asc"}]})
    return [{"id": hit.get("_id"), **hit.get("_source", {})}
            for hit in result.get("hits", {}).get("hits", [])]


def renew(os_request, job_id, worker_id, lease_seconds=60, index=JOB_INDEX):
    now_ms = int(time.time() * 1000)
    body = {"script": {"lang": "painless", "source": """
      if (ctx._source.state == 'leased' && ctx._source.lease_owner == params.owner) {
        ctx._source.lease_until=Instant.ofEpochMilli(params.until).toString();
        ctx._source.updated_at=Instant.ofEpochMilli(params.now).toString();
      } else { ctx.op='none'; }
    """, "params": {"owner": worker_id, "now": now_ms,
                    "until": now_ms + int(lease_seconds * 1000)}}}
    try:
        result = os_request("POST", f"/{index}/_update/{job_id}?retry_on_conflict=3&refresh=true", body)
    except RuntimeError as error:
        if "HTTP 409" in str(error):
            return False
        raise
    return result.get("result") != "noop"


def claim(os_request, job_id, worker_id, lease_seconds=60, index=JOB_INDEX):
    """Atomically claim only pending/due or expired jobs using an update script."""
    now_ms = int(time.time() * 1000)
    body = {"script": {"lang": "painless", "source": """
      boolean expiredLease = ctx._source.state == 'leased' && ctx._source.lease_until != null &&
          Instant.parse(ctx._source.lease_until).toEpochMilli() <= params.now;
      boolean dueJob = ((ctx._source.state == 'pending' || ctx._source.state == 'retry') &&
          ctx._source.due_at != null && Instant.parse(ctx._source.due_at).toEpochMilli() <= params.now) ||
          expiredLease;
      if (expiredLease && ctx._source.attempts >= ctx._source.max_attempts) {
        ctx._source.state='failed'; ctx._source.lease_owner=null; ctx._source.lease_until=null;
        ctx._source.last_error='lease expired after maximum attempts';
        ctx._source.updated_at=Instant.ofEpochMilli(params.now).toString();
      } else if (dueJob && ctx._source.attempts < ctx._source.max_attempts) {
        ctx._source.state='leased'; ctx._source.lease_owner=params.owner;
        ctx._source.lease_until=Instant.ofEpochMilli(params.until).toString();
        ctx._source.attempts += 1; ctx._source.updated_at=Instant.ofEpochMilli(params.now).toString();
      } else { ctx.op='none'; }
    """, "params": {"now": now_ms, "until": now_ms + int(lease_seconds * 1000), "owner": worker_id}}}
    try:
        result = os_request("POST", f"/{index}/_update/{job_id}?_source=true&retry_on_conflict=3&refresh=true", body)
    except RuntimeError as error:
        if "HTTP 409" in str(error):
            return None
        raise
    if result.get("result") == "noop":
        return None
    source = result.get("get", {}).get("_source")
    return source if source and source.get("state") == "leased" and source.get("lease_owner") == worker_id else None


def finish(os_request, job_id, worker_id, error=None, retry_at=None, index=JOB_INDEX):
    """Complete or release a lease; ownership check prevents stale workers overwriting it."""
    state = "retry" if error and retry_at else ("failed" if error else "completed")
    body = {"script": {"lang": "painless", "source": """
      if (ctx._source.state == 'leased' && ctx._source.lease_owner == params.owner) {
        ctx._source.state=params.state; ctx._source.lease_owner=null; ctx._source.lease_until=null;
        ctx._source.updated_at=Instant.ofEpochMilli(params.now).toString();
        ctx._source.last_error=params.error;
        if (params.retry_at != null) ctx._source.due_at=params.retry_at;
      } else { ctx.op='none'; }
    """, "params": {"owner": worker_id, "state": state, "now": int(time.time()*1000),
                    "error": str(error)[:350] if error else None, "retry_at": retry_at}}}
    try:
        result = os_request("POST", f"/{index}/_update/{job_id}?retry_on_conflict=3&refresh=true", body)
    except RuntimeError as error:
        if "HTTP 409" in str(error):
            return False
        raise
    return result.get("result") != "noop"
