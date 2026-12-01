import json
import os
import subprocess
import sys
import textwrap
import time
import wave

import pytest

from conftest import JOB_ID, FakeBucket, record, song_hash
from worker import pipeline
from worker.contract import SeparationError, stem_keys, upload_key

SONG = b"an mp3, honestly" * 64
HASH = song_hash(SONG)
SECRET = "s3cret-token"
REQUEST = {"jobId": JOB_ID, "uploadKey": upload_key(JOB_ID), "model": "htdemucs"}


class FakeTools:
    """ffprobe and ffmpeg, answering the way the real ones would for a song of `seconds`."""

    def __init__(self, seconds=200.0, fail=None, on_encode=None):
        self.seconds = seconds
        self.fail = fail
        self.on_encode = on_encode
        self.calls = []
        self.encode_timeouts = []

    def __call__(self, cmd, **kwargs):
        self.calls.append(cmd)
        if "aac" in cmd:
            self.encode_timeouts.append(kwargs["timeout"])
            if self.on_encode:
                self.on_encode()
        step = "probe" if cmd[0] == "ffprobe" else "encode" if "aac" in cmd else "decode"
        if step == self.fail:
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="failed")
        if step == "probe":
            fmt = {"format_name": "mp3", "duration": str(self.seconds)}
            out = json.dumps({"streams": [{"codec_type": "audio"}], "format": fmt})
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")
        dest = cmd[-1]
        if step == "decode":
            with wave.open(dest, "wb") as wav:
                wav.setnchannels(2)
                wav.setsampwidth(2)
                wav.setframerate(100)
                wav.writeframes(b"\0\0\0\0" * int(min(self.seconds, 601) * 100))
        else:
            with open(dest, "wb") as f:
                f.write(b"aac")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")


# --- the token --------------------------------------------------------------


@pytest.mark.parametrize(
    ("header", "ok"),
    [
        (SECRET, True),
        (f"{SECRET}x", False),
        (SECRET[:-1], False),
        (f"Bearer {SECRET}", False),
        (f" {SECRET}", False),
        ("", False),
        (None, False),
    ],
)
def test_token(header, ok):
    assert pipeline.check_token(header, SECRET) is ok


def test_authorize():
    assert pipeline.authorize(SECRET, SECRET) is None
    status, response = pipeline.authorize("nope", SECRET)
    assert status == 401 and response["ok"] is False and response["code"] == "internal"
    status, response = pipeline.authorize(SECRET, "")
    assert status == 500 and response["ok"] is False


def test_no_secret_configured_lets_nobody_in():
    assert pipeline.check_token("", "") is False
    assert pipeline.check_token("anything", None) is False


def test_token_comparison_is_constant_time(monkeypatch):
    seen = []
    real = pipeline.hmac.compare_digest

    def spy(a, b):
        seen.append((a, b))
        return real(a, b)

    monkeypatch.setattr(pipeline.hmac, "compare_digest", spy)
    pipeline.check_token(SECRET, SECRET)
    assert seen == [(SECRET.encode(), SECRET.encode())]


# --- the request ------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        None,
        [],
        {**REQUEST, "jobId": "../stems"},
        {**REQUEST, "uploadKey": f"stems/{HASH}/vocals.m4a"},
        {**REQUEST, "uploadKey": "uploads/another-job"},
        {**REQUEST, "model": "htdemucs_ft"},
        {k: v for k, v in REQUEST.items() if k != "model"},
    ],
    ids=["null", "array", "bad id", "stem key", "other upload", "ft model", "no model"],
)
def test_bad_requests(body):
    assert pipeline.parse_request(body)[1]


def test_good_request():
    assert pipeline.parse_request(REQUEST) == (JOB_ID, None)


# --- the endpoint -----------------------------------------------------------


def call(bucket, jobs, tmp_path, *, body=REQUEST, auth=SECRET, tools=None):
    spawned = []
    status, response = pipeline.handle_separate(
        body, auth, secret=SECRET, bucket=bucket, jobs=jobs,
        spawn=lambda *args: spawned.append(args), workdir=str(tmp_path), run=tools or FakeTools(),
    )
    return status, response, spawned


def test_wrong_token_touches_nothing(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, jobs, tmp_path, auth="nope")
    assert status == 401
    assert response["ok"] is False
    assert spawned == [] and bucket.heads == [] and redis.calls == []


def test_cache_hit_never_starts_the_gpu(jobs, redis, tmp_path):
    keys = stem_keys(HASH)
    bucket = FakeBucket({upload_key(JOB_ID): SONG, **{key: b"aac" for key in keys.values()}})
    tools = FakeTools()
    status, response, spawned = call(bucket, jobs, tmp_path, tools=tools)

    assert status == 200
    assert response == {"ok": True, "hash": HASH, "cached": True, "stems": keys}
    assert spawned == []
    assert tools.calls == []
    stored = record(redis)
    assert stored["state"] == "done" and stored["hash"] == HASH and stored["stems"] == keys
    assert bucket.deleted == [upload_key(JOB_ID)]


def test_hash_is_the_workers_own(jobs, redis, tmp_path):
    # Whatever the browser claimed, the key comes from the bytes in R2.
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    body = {**REQUEST, "hash": "f" * 32}
    _status, response, spawned = call(bucket, jobs, tmp_path, body=body)
    assert response["hash"] == HASH
    assert spawned == [(JOB_ID, HASH)]


def test_miss_spawns_the_gpu(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG, f"stems/{HASH}/vocals.m4a": b"aac"})
    status, response, spawned = call(bucket, jobs, tmp_path)
    assert status == 200
    assert response == {"ok": True, "hash": HASH, "cached": False}
    assert spawned == [(JOB_ID, HASH)]
    stored = record(redis)
    assert stored["state"] == "running" and stored["stage"] == "queued" and stored["hash"] == HASH
    # The GPU function still needs the upload.
    assert bucket.deleted == []


def test_kill_switch_stops_the_gpu(jobs, redis, tmp_path):
    redis.data["separation:paused"] = "0"
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, jobs, tmp_path)
    assert status == 503 and response["ok"] is False
    assert spawned == []
    assert record(redis)["state"] == "failed"


def test_kill_switch_fails_closed_when_redis_is_down(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})

    class FlakyJobs(type(jobs)):
        def paused(self):
            raise ConnectionError("upstash is down")

    flaky = FlakyJobs(jobs.url, jobs.token, send=redis.send, clock=jobs.clock)
    status, _response, spawned = call(bucket, flaky, tmp_path)
    assert status == 503 and spawned == []


def test_kill_switch_still_serves_the_cache(jobs, redis, tmp_path):
    redis.data["separation:paused"] = "1"
    keys = stem_keys(HASH)
    bucket = FakeBucket({upload_key(JOB_ID): SONG, **{key: b"aac" for key in keys.values()}})
    status, response, _spawned = call(bucket, jobs, tmp_path)
    assert status == 200 and response["cached"] is True


def test_too_long_is_refused_before_the_gpu(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, jobs, tmp_path, tools=FakeTools(seconds=700))
    assert status == 200
    assert response["ok"] is False and response["code"] == "too_long"
    assert spawned == []
    assert record(redis)["state"] == "failed" and record(redis)["code"] == "too_long"


@pytest.mark.parametrize("state", ["done", "failed"])
def test_a_replayed_job_is_left_alone(jobs, redis, tmp_path, state):
    keys = stem_keys(HASH)
    finished = {**record(redis), "state": state, "hash": HASH}
    finished.update({"stems": keys} if state == "done" else {"code": "decode"})
    redis.data[f"job:{JOB_ID}"] = json.dumps(finished)
    bucket = FakeBucket()

    status, response, spawned = call(bucket, jobs, tmp_path)
    assert status == 409 and response["ok"] is False
    assert spawned == [] and bucket.deleted == []
    assert record(redis) == finished


def test_a_job_that_ends_while_hashing_never_reaches_the_gpu(jobs, redis, tmp_path):
    class EndsMidway(type(jobs)):
        def running(self, job_id, **changes):
            if changes.get("stage") == "queued":
                redis.data[f"job:{job_id}"] = json.dumps({**record(redis), "state": "failed", "code": "internal"})
            return super().running(job_id, **changes)

    ends = EndsMidway(jobs.url, jobs.token, send=redis.send, clock=jobs.clock)
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, ends, tmp_path)
    assert status == 409 and response["ok"] is False
    assert spawned == []
    assert record(redis)["state"] == "failed"


def test_a_job_without_a_record_is_refused(jobs, redis, tmp_path):
    redis.data.clear()
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, jobs, tmp_path)
    assert status == 404 and response["ok"] is False
    assert spawned == [] and upload_key(JOB_ID) in bucket.objects


def test_missing_upload(jobs, redis, tmp_path):
    status, response, spawned = call(FakeBucket(), jobs, tmp_path)
    assert response["code"] == "internal"
    assert spawned == []
    assert record(redis)["code"] == "internal"


def test_a_failed_failure_write_still_answers(jobs, redis, tmp_path):
    class Stuck(type(jobs)):
        def failed(self, job_id, code):
            raise ConnectionError("upstash is down")

    stuck = Stuck(jobs.url, jobs.token, send=redis.send, clock=jobs.clock)
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, stuck, tmp_path, tools=FakeTools(seconds=700))
    assert status == 200
    assert response == {"ok": False, "code": "too_long", "message": "the song is over 10 minutes"}
    assert spawned == []


def test_a_crash_outside_the_handler_is_still_json():
    def work():
        return {}["R2_BUCKET"]

    status, response = pipeline.guarded(work)
    assert status == 500
    assert response == {"ok": False, "code": "internal", "message": "the worker failed before it could answer"}
    assert pipeline.guarded(lambda: (200, {"ok": True})) == (200, {"ok": True})


def test_storage_outage_is_a_500(jobs, tmp_path):
    class Down(FakeBucket):
        def exists(self, key):
            raise ConnectionError("r2 is down")

    bucket = Down({upload_key(JOB_ID): SONG})
    status, response, spawned = call(bucket, jobs, tmp_path)
    assert status == 500 and response["ok"] is False and spawned == []
    assert bucket.deleted == [upload_key(JOB_ID)]


# --- separate.py as a subprocess ----------------------------------------------


def script(tmp_path, body):
    path = tmp_path / "fake_separate.py"
    path.write_text(textwrap.dedent(body))
    return [sys.executable, str(path)]


def emit_lines(*events, exit_code=0, sleep=0):
    lines = "\n".join(f"print({json.dumps(json.dumps(e))}, flush=True)" for e in events)
    return f"import sys, time\n{lines}\ntime.sleep({sleep})\nsys.exit({exit_code})\n"


DONE = {"type": "done", "stems": {s: f"/tmp/{s}.wav" for s in ("vocals", "drums", "bass", "instrumental")}}


def test_subprocess_events_and_stems(tmp_path):
    seen = []
    cmd = script(tmp_path, emit_lines(
        {"type": "progress", "value": 0.0},
        {"type": "stage", "value": "separating"},
        {"type": "progress", "value": 0.5},
        DONE,
    ))
    stems = pipeline.run_separate_py(cmd, seen.append, timeout=30)
    assert stems == DONE["stems"]
    assert [e["type"] for e in seen] == ["progress", "stage", "progress"]


@pytest.mark.parametrize(
    ("events", "exit_code", "code"),
    [
        ([{"type": "error", "code": "model", "message": "could not load"}], 1, "model"),
        ([{"type": "error", "code": "decode", "message": "bad file"}], 1, "decode"),
        ([{"type": "error", "code": "write", "message": "disk"}], 1, "write"),
        ([{"type": "error", "message": "an old-style error"}], 1, "internal"),
        ([{"type": "error", "code": "gremlins", "message": "?"}], 1, "internal"),
        ([], 1, "internal"),
        ([{"type": "done", "stems": {"vocals": "/tmp/v.wav"}}], 0, "internal"),
    ],
    ids=["model", "decode", "write", "no code", "unknown code", "crash", "missing stems"],
)
def test_subprocess_error_mapping(tmp_path, events, exit_code, code):
    cmd = script(tmp_path, emit_lines(*events, exit_code=exit_code))
    with pytest.raises(SeparationError) as exc:
        pipeline.run_separate_py(cmd, lambda _e: None, timeout=30)
    assert exc.value.code == code


def test_subprocess_timeout_kills_it(tmp_path):
    cmd = script(tmp_path, emit_lines({"type": "stage", "value": "separating"}, sleep=30))
    started = time.monotonic()
    with pytest.raises(SeparationError) as exc:
        pipeline.run_separate_py(cmd, lambda _e: None, timeout=1)
    assert exc.value.code == "timeout"
    assert time.monotonic() - started < 10


def test_subprocess_is_killed_when_handling_an_event_fails(tmp_path):
    pid_file = tmp_path / "pid"
    cmd = script(tmp_path, f"""
        import json, os, time
        open({str(pid_file)!r}, "w").write(str(os.getpid()))
        print(json.dumps({{"type": "progress", "value": 0.1}}), flush=True)
        time.sleep(30)
    """)

    def on_event(_event):
        raise ConnectionError("upstash blip")

    with pytest.raises(ConnectionError):
        pipeline.run_separate_py(cmd, on_event, timeout=30)
    pid = int(pid_file.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_progress_survives_a_redis_blip(jobs, redis, tmp_path):
    class Blip(type(jobs)):
        def running(self, job_id, **changes):
            if "progress" in changes and changes.get("stage") is None:
                raise ConnectionError("upstash blip")
            return super().running(job_id, **changes)

    blip = Blip(jobs.url, jobs.token, send=redis.send, clock=jobs.clock)
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    events = [{"type": "stage", "value": "separating"}, {"type": "progress", "value": 0.5}]
    assert separate_song(bucket, blip, tmp_path, separate=fake_separate(events)) == stem_keys(HASH)
    assert record(redis)["state"] == "done"


def test_separate_py_rejects_other_models(tmp_path):
    song = tmp_path / "song.wav"
    song.write_bytes(b"")
    result = subprocess.run(
        [sys.executable, pipeline.SEPARATE_PY, str(song), str(tmp_path), "htdemucs_ft", "cuda"],
        capture_output=True, text=True,
    )
    assert result.returncode == 2
    assert json.loads(result.stdout) == {"type": "error", "code": "internal", "message": "unknown model: htdemucs_ft"}


# --- the GPU function ---------------------------------------------------------


def fake_separate(events=(), error=None, then=None):
    def separate(cmd, on_event, timeout):
        assert cmd[-2:] == ["htdemucs", "cuda"]
        assert timeout > 0
        if then:
            then()
        for event in events:
            on_event(event)
        if error:
            raise error
        out_dir = cmd[-3]
        os.makedirs(out_dir, exist_ok=True)
        stems = {}
        for stem in ("vocals", "drums", "bass", "instrumental"):
            stems[stem] = os.path.join(out_dir, f"{stem}.wav")
            with open(stems[stem], "wb") as f:
                f.write(b"wav")
        return stems

    return separate


def separate_song(bucket, jobs, tmp_path, *, expected=HASH, tools=None, separate=None, deadline=None,
                  clock=time.monotonic):
    return pipeline.run_separation(
        JOB_ID, expected, bucket=bucket, jobs=jobs, workdir=str(tmp_path),
        deadline=deadline or clock() + 280, run=tools or FakeTools(),
        separate=separate or fake_separate(), clock=clock,
    )


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        def step():
            self.now += seconds

        return step


def test_encodes_get_only_the_time_left(jobs, redis, tmp_path):
    clock = FakeClock()
    tools = FakeTools()
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    separate_song(bucket, jobs, tmp_path, tools=tools, clock=clock, deadline=150,
                  separate=fake_separate(then=clock.advance(100)))
    assert tools.encode_timeouts == [150 - 100 - pipeline.r2.CALL_WORST - pipeline.WRITE_WORST] * 4
    assert record(redis)["state"] == "done"


def test_no_time_left_to_encode_is_a_timeout(jobs, redis, tmp_path):
    clock = FakeClock()
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    separate_song(bucket, jobs, tmp_path, clock=clock, deadline=150,
                  separate=fake_separate(then=clock.advance(130)))
    assert bucket.puts == []
    assert record(redis)["state"] == "failed" and record(redis)["code"] == "timeout"


def test_slow_encodes_near_the_deadline_end_as_a_timeout(jobs, redis, tmp_path):
    # Each encode eats 10 s of a 40 s budget, which leaves no room for an upload.
    clock = FakeClock()
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    tools = FakeTools(on_encode=clock.advance(10))
    separate_song(bucket, jobs, tmp_path, tools=tools, clock=clock, deadline=150,
                  separate=fake_separate(then=clock.advance(110)))
    assert bucket.puts == []
    assert record(redis)["code"] == "timeout"


def test_slow_uploads_stop_before_the_deadline(jobs, redis, tmp_path):
    clock = FakeClock()

    class SlowBucket(FakeBucket):
        def put_stem(self, key, path):
            clock.now += 25
            super().put_stem(key, path)

    bucket = SlowBucket({upload_key(JOB_ID): SONG})
    separate_song(bucket, jobs, tmp_path, clock=clock, deadline=150,
                  separate=fake_separate(then=clock.advance(60)))
    # 90 s left and 25 s per upload: the fourth would start with 15 s left,
    # under one upload plus the done write.
    assert len(bucket.puts) == 3
    assert clock.now <= 150
    assert record(redis)["code"] == "timeout"


def test_gpu_writes_four_aac_stems_and_finishes(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    events = [{"type": "progress", "value": 0.0}, {"type": "stage", "value": "separating"},
              {"type": "progress", "value": 0.5}]
    keys = separate_song(bucket, jobs, tmp_path, separate=fake_separate(events))

    assert keys == stem_keys(HASH)
    assert bucket.puts == list(stem_keys(HASH).values())
    assert bucket.deleted == [upload_key(JOB_ID)]
    stored = record(redis)
    assert stored["state"] == "done" and stored["stems"] == keys and stored["progress"] == 1
    stages = [json.loads(c[2])["stage"] for c in redis.calls if c[0] == "SET"]
    assert stages[0] == "starting" and "separating" in stages


def test_gpu_skips_a_job_that_already_ended(jobs, redis, tmp_path):
    failed = {**record(redis), "state": "failed", "code": "internal"}
    redis.data[f"job:{JOB_ID}"] = json.dumps(failed)
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    assert separate_song(bucket, jobs, tmp_path, separate=fake_separate(error=AssertionError())) is None
    assert bucket.puts == []
    assert record(redis) == failed


def test_gpu_refuses_a_replaced_upload(jobs, redis, tmp_path):
    # Hashed as one song by the endpoint, then overwritten through the still
    # valid PUT URL: nothing may be stored under either hash.
    bucket = FakeBucket({upload_key(JOB_ID): b"a different song"})
    assert separate_song(bucket, jobs, tmp_path) is None
    assert bucket.puts == []
    assert record(redis)["code"] == "internal"


def test_gpu_uses_stems_another_job_just_finished(jobs, redis, tmp_path):
    keys = stem_keys(HASH)
    bucket = FakeBucket({upload_key(JOB_ID): SONG, **{key: b"aac" for key in keys.values()}})
    tools = FakeTools()
    assert separate_song(bucket, jobs, tmp_path, tools=tools, separate=fake_separate(error=AssertionError())) == keys
    assert tools.calls == []
    assert record(redis)["state"] == "done"


@pytest.mark.parametrize(
    ("tools", "separate", "fail_puts", "code"),
    [
        (FakeTools(seconds=601), None, False, "too_long"),
        (FakeTools(fail="probe"), None, False, "decode"),
        (FakeTools(fail="decode"), None, False, "decode"),
        (None, fake_separate(error=SeparationError("model", "no weights")), False, "model"),
        (None, fake_separate(error=SeparationError("timeout", "slow")), False, "timeout"),
        (FakeTools(fail="encode"), None, False, "write"),
        (None, None, True, "write"),
    ],
    ids=["too long", "probe", "decode", "model", "timeout", "encode", "upload"],
)
def test_gpu_error_mapping(jobs, redis, tmp_path, tools, separate, fail_puts, code):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    bucket.fail_puts = fail_puts
    assert separate_song(bucket, jobs, tmp_path, tools=tools, separate=separate) is None
    stored = record(redis)
    assert stored["state"] == "failed" and stored["code"] == code
    assert bucket.deleted == [upload_key(JOB_ID)]
    assert not [key for key in bucket.objects if not key.startswith(f"stems/{HASH}/")]


def test_gpu_too_long_never_reaches_the_model(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    separate_song(bucket, jobs, tmp_path, tools=FakeTools(seconds=601), separate=fake_separate(error=AssertionError()))
    assert record(redis)["code"] == "too_long"


def test_gpu_out_of_time_before_separating(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})

    def separate(cmd, on_event, timeout):
        raise SeparationError("timeout", "separation took too long") if timeout <= 0 else AssertionError()

    separate_song(bucket, jobs, tmp_path, separate=separate, deadline=time.monotonic() + 10)
    assert record(redis)["code"] == "timeout"


def test_gpu_unexpected_error_still_marks_the_job(jobs, redis, tmp_path):
    bucket = FakeBucket({upload_key(JOB_ID): SONG})
    with pytest.raises(RuntimeError):
        separate_song(bucket, jobs, tmp_path, separate=fake_separate(error=RuntimeError("cuda fell over")))
    assert record(redis)["code"] == "internal"


def test_progress_writes_are_throttled(jobs, redis):
    now = [0.0]
    progress = pipeline.Progress(jobs, JOB_ID, clock=lambda: now[0])
    progress.stage("separating")
    for step in range(20):
        now[0] += 0.25
        progress.value(step / 20)
    sets = [c for c in redis.calls if c[0] == "SET"]
    assert len(sets) == 1 + 3
