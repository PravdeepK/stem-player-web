import json

import pytest

from conftest import JOB_ID, record
from worker.contract import stem_keys
from worker.jobs import JobStore, RedisError

HASH = "0123456789abcdef0123456789abcdef"


def test_updates_keep_the_ttl_and_never_create(jobs, redis):
    jobs.running(JOB_ID, stage="starting")
    op, key, value, *flags = redis.calls[-1]
    assert (op, key) == ("SET", f"job:{JOB_ID}")
    assert set(flags) == {"XX", "KEEPTTL"}
    assert redis.ttl[key] == 86_400


def test_running_keeps_what_the_api_stored(jobs, redis):
    jobs.running(JOB_ID, hash=HASH)
    got = record(redis)
    assert got["hash"] == HASH
    assert got["stage"] == "queued"
    assert got["createdAt"] == 1_700_000_000_000
    assert got["updatedAt"] > got["createdAt"]


def test_done(jobs, redis):
    jobs.done(JOB_ID, HASH, stem_keys(HASH))
    got = record(redis)
    assert got["state"] == "done"
    assert got["progress"] == 1
    assert got["stems"]["instrumental"] == f"stems/{HASH}/instrumental.m4a"


def test_failed_has_a_code_and_no_stems(jobs, redis):
    # A stray field in the stored record doesn't survive the rewrite.
    redis.data[f"job:{JOB_ID}"] = json.dumps({**record(redis), "hash": HASH, "stems": stem_keys(HASH)})
    jobs.failed(JOB_ID, "write")
    got = record(redis)
    assert got["state"] == "failed"
    assert got["code"] == "write"
    assert "stems" not in got


def test_a_finished_job_is_never_rewritten(jobs, redis):
    jobs.done(JOB_ID, HASH, stem_keys(HASH))
    done = record(redis)
    assert jobs.failed(JOB_ID, "internal") is False
    assert jobs.running(JOB_ID, stage="starting") is False
    assert record(redis) == done


def test_an_expired_record_stays_gone(jobs, redis):
    redis.data.clear()
    assert jobs.running(JOB_ID, stage="starting") is False
    assert redis.data == {}
    assert [call[0] for call in redis.calls] == ["GET"]


def test_the_last_write_fits_the_margin():
    import inspect

    from worker import jobs as jobs_module

    assert inspect.signature(jobs_module.post_json).parameters["timeout"].default == jobs_module.COMMAND_TIMEOUT
    # The failed write after a missed done write has to fit app.py's 20 s margin.
    assert jobs_module.WRITE_WORST <= 10


def test_redis_errors_surface():
    store = JobStore("https://redis.test", "t", send=lambda *_: {"error": "WRONGPASS"})
    with pytest.raises(RedisError, match="WRONGPASS"):
        store.read(JOB_ID)


def test_request_goes_to_the_rest_url_with_the_token():
    seen = {}

    def send(url, token, command):
        seen.update(url=url, token=token, command=command)
        return {"result": json.dumps({"jobId": JOB_ID})}

    JobStore("https://redis.test/", "secret", send=send).read(JOB_ID)
    assert seen == {"url": "https://redis.test", "token": "secret", "command": ["GET", f"job:{JOB_ID}"]}


@pytest.mark.parametrize(
    ("reply", "paused"),
    [({"result": 0}, False), ({"result": 1}, True), ({}, True), ({"result": None}, True),
     ({"result": "0"}, True), ({"result": "1"}, True), ({"result": False}, True), ({"result": 2}, True)],
)
def test_kill_switch_fails_closed_on_odd_replies(reply, paused):
    store = JobStore("https://redis.test", "t", send=lambda *_: reply)
    assert store.paused() is paused
