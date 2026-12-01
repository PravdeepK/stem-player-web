import hashlib
import io
import json

import pytest

from worker.contract import HASH_LENGTH, SeparationError
from worker.jobs import JobStore
from worker.r2 import Bucket, hash_chunks

JOB_ID = "0b6f0b8e-3c1d-4a5e-9f2a-7d8c9e0f1a2b"


def song_hash(data):
    return hashlib.sha256(data).hexdigest()[:HASH_LENGTH]


class FakeBucket(Bucket):
    """R2 as a dict. cached_stems is the real method, run over this."""

    def __init__(self, objects=None):
        super().__init__(client=None, name="test")
        self.objects = dict(objects or {})
        self.heads = []
        self.puts = []
        self.fail_puts = False
        self.deleted = []

    def download(self, key, path):
        if key not in self.objects:
            raise SeparationError("internal", "the upload is missing")
        with open(path, "wb") as out:
            return hash_chunks([self.objects[key]], out)

    def exists(self, key):
        self.heads.append(key)
        return key in self.objects

    def delete(self, key):
        self.objects.pop(key, None)
        self.deleted.append(key)

    def put_stem(self, key, path):
        if self.fail_puts:
            raise OSError("R2 said no")
        with open(path, "rb") as f:
            self.objects[key] = f.read()
        self.puts.append(key)


class FakeRedis:
    """Enough of Upstash's REST API for GET, EXISTS and SET ... XX KEEPTTL."""

    def __init__(self):
        self.data = {}
        self.ttl = {}
        self.calls = []

    def send(self, url, token, command):
        self.calls.append(command)
        op, key, *rest = command
        if op == "EXISTS":
            return {"result": int(key in self.data)}
        if op == "GET":
            return {"result": self.data.get(key)}
        if op == "SET":
            value, *flags = rest
            if "XX" in flags and key not in self.data:
                return {"result": None}
            self.data[key] = value
            if "KEEPTTL" not in flags:
                self.ttl.pop(key, None)
            return {"result": "OK"}
        return {"error": f"unsupported: {op}"}


def api_record(job_id=JOB_ID, stage="queued"):
    """The record the jobs API writes before it calls the worker."""
    return {
        "jobId": job_id,
        "state": "running",
        "stage": stage,
        "progress": 0,
        "hash": None,
        "createdAt": 1_700_000_000_000,
        "updatedAt": 1_700_000_000_000,
    }


@pytest.fixture
def redis():
    fake = FakeRedis()
    fake.data[f"job:{JOB_ID}"] = json.dumps(api_record())
    fake.ttl[f"job:{JOB_ID}"] = 86_400
    return fake


@pytest.fixture
def jobs(redis):
    clock = iter(range(1_700_000_001_000, 1_700_000_999_000, 1000))
    return JobStore("https://redis.test/", "redis-token", send=redis.send, clock=lambda: next(clock))


def record(redis, job_id=JOB_ID):
    return json.loads(redis.data[f"job:{job_id}"])


class StreamingBody(io.BytesIO):
    def iter_chunks(self, size):
        while chunk := self.read(size):
            yield chunk
