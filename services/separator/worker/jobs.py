"""The job record in Upstash Redis, over its REST API.

The API creates the record with its TTL; this side only ever rewrites it.
SET ... XX KEEPTTL means a record that has already expired stays gone instead
of coming back without a TTL.
"""

import json
import urllib.request

from .contract import SEPARATION_PAUSED_KEY, job_key, job_status, now_ms


# Seconds one Upstash command may take. A record write is a GET and a SET, so
# WRITE_WORST is what the GPU function keeps back for its last one.
COMMAND_TIMEOUT = 5
WRITE_WORST = 2 * COMMAND_TIMEOUT


def post_json(url, token, payload, timeout=COMMAND_TIMEOUT):
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


TERMINAL_STATES = ("done", "failed")


class RedisError(Exception):
    pass


class JobStore:
    def __init__(self, url, token, send=post_json, clock=now_ms):
        self.url = url.rstrip("/")
        self.token = token
        self.send = send
        self.clock = clock

    def command(self, *args):
        reply = self.send(self.url, self.token, [str(arg) for arg in args])
        if "error" in reply:
            raise RedisError(reply["error"])
        return reply.get("result")

    def paused(self):
        # Only a plain 0 means running. Anything else, a missing result or a
        # string, counts as paused, the same as the API's check.
        result = self.command("EXISTS", SEPARATION_PAUSED_KEY)
        return not (type(result) is int and result == 0)

    def read(self, job_id):
        raw = self.command("GET", job_key(job_id))
        return json.loads(raw) if raw is not None else None

    def write(self, job_id, state, **changes):
        """Moves the job on. Returns False if the record has expired or the job
        has already finished, since a late or replayed request must not turn a
        done job into a failed one."""
        record = self.read(job_id)
        if record is None or record.get("state") in TERMINAL_STATES:
            return False
        status = job_status(record, state=state, updated_at=self.clock(), **changes)
        self.command("SET", job_key(job_id), json.dumps(status), "XX", "KEEPTTL")
        return True

    def running(self, job_id, **changes):
        return self.write(job_id, "running", **changes)

    def done(self, job_id, song_hash, stems):
        return self.write(job_id, "done", hash=song_hash, stems=stems, progress=1)

    def failed(self, job_id, code):
        return self.write(job_id, "failed", code=code)
