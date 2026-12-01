"""What the two Modal functions do, with R2, Redis and the GPU passed in.

app.py wires these to the real services; the tests pass fakes.
"""

import hmac
import json
import os
import queue
import subprocess
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

from . import audio, r2
from .jobs import TERMINAL_STATES, WRITE_WORST
from .contract import (
    ERROR_CODES,
    JOB_ID_PATTERN,
    MODEL_IDS,
    STEM_NAMES,
    SeparationError,
    cached_response,
    error_response,
    started_response,
    stem_keys,
    upload_key,
)

SEPARATE_PY = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "separate.py")

# separate.py's own progress fills the bar up to here; encoding and uploading
# the four stems take the rest.
SEPARATE_SHARE = 0.9
# The page polls every 2 s, so writing progress more often than this only
# spends Upstash commands.
PROGRESS_INTERVAL = 1.5
# Seconds kept back from separate.py for encoding and uploading four stems.
# The four encodes run side by side, so this is one encode plus four uploads
# with room to spare. If they turn out slower, the per-step checks still end
# the job as a timeout before the deadline.
ENCODE_RESERVE = 60


# The shared secret has its own header because Modal's proxy auth reads
# Authorization, and the two shouldn't compete for it.
TOKEN_HEADER = "x-separator-token"


def check_token(header, secret):
    """True when the X-Separator-Token header carries the shared secret."""
    if not secret or not header:
        return False
    return hmac.compare_digest(header.encode(), secret.encode())


def authorize(header, secret):
    """None when the caller may go on, otherwise the (status, response) to send.

    A missing secret is the worker's misconfiguration rather than the caller's
    mistake, so it's a 500, but it still lets nobody in.
    """
    if not secret:
        return 500, error_response("internal", "the worker has no token configured")
    if not check_token(header, secret):
        return 401, error_response("internal", "unauthorized")
    return None


def parse_request(body):
    """The job id from a SeparateRequest, or an error message."""
    if not isinstance(body, dict):
        return None, "expected a JSON object"
    job_id = body.get("jobId")
    if not isinstance(job_id, str) or not JOB_ID_PATTERN.match(job_id):
        return None, "bad jobId"
    # Only the upload this job owns, so a caller can't point the worker at
    # stems or another job's file.
    if body.get("uploadKey") != upload_key(job_id):
        return None, "uploadKey doesn't match jobId"
    if body.get("model") not in MODEL_IDS:
        return None, "unknown model"
    return job_id, None


def is_paused(jobs):
    """True while the kill switch is on, and whenever Redis can't say."""
    try:
        return jobs.paused()
    except Exception:
        traceback.print_exc()
        return True


def discard_upload(bucket, job_id):
    """Deletes the song once nothing needs it. The bucket's 24 h lifecycle
    rule removes it anyway, so a failure here is only logged."""
    try:
        bucket.delete(upload_key(job_id))
    except Exception:
        traceback.print_exc()


def mark_failed(jobs, job_id, code):
    """Writes the failure if Redis lets it. The endpoint still answers with a
    proper SeparateResponse when it can't, and the API acts on that."""
    try:
        jobs.failed(job_id, code)
    except Exception:
        traceback.print_exc()


def guarded(work):
    """Runs work() and turns anything it raises, a missing env key included,
    into a JSON 500, so the API always gets a SeparateResponse to read."""
    try:
        return work()
    except Exception:
        traceback.print_exc()
        return 500, error_response("internal", "the worker failed before it could answer")


def handle_separate(body, token, *, secret, bucket, jobs, spawn, workdir, run=subprocess.run):
    """The endpoint: (HTTP status, SeparateResponse)."""
    refusal = authorize(token, secret)
    if refusal:
        return refusal
    job_id, problem = parse_request(body)
    if problem:
        return 400, error_response("internal", problem)

    song_path = os.path.join(workdir, "upload")
    try:
        # The API creates the record before it calls, so a missing one is a
        # job nobody is waiting for, and a finished one is a replay.
        stored = jobs.read(job_id)
        if stored is None:
            return 404, error_response("internal", "no such job")
        if stored.get("state") in TERMINAL_STATES:
            return 409, error_response("internal", "the job has already finished")

        song_hash = bucket.download(upload_key(job_id), song_path)
        jobs.running(job_id, hash=song_hash)

        stems = bucket.cached_stems(song_hash)
        if stems:
            discard_upload(bucket, job_id)
            jobs.done(job_id, song_hash, stems)
            return 200, cached_response(song_hash, stems)

        # Checked here as well as on the GPU, so a song that's too long never
        # starts a GPU container.
        audio.check_song(song_path, run=run)

        # The API checks the kill switch too; this second check covers a job
        # that was already on its way when the switch went on.
        if is_paused(jobs):
            discard_upload(bucket, job_id)
            mark_failed(jobs, job_id, "internal")
            return 503, error_response("internal", "separation is paused")

        # The record can expire or end while the upload was hashed; then no one
        # would read the result, so the GPU isn't started.
        if jobs.running(job_id, stage="queued", progress=0) is False:
            discard_upload(bucket, job_id)
            return 409, error_response("internal", "the job ended before it could start")
        spawn(job_id, song_hash)
        return 200, started_response(song_hash)
    except SeparationError as exc:
        discard_upload(bucket, job_id)
        mark_failed(jobs, job_id, exc.code)
        return 200, error_response(exc.code, exc.message)
    except Exception:
        # R2 or Redis itself failing. The record may not be writable either,
        # so the API marks the job failed when it sees the 500.
        traceback.print_exc()
        discard_upload(bucket, job_id)
        return 500, error_response("internal", "the worker couldn't start the job")


class Progress:
    """Writes progress to the job record, at most every PROGRESS_INTERVAL.

    A failed write is only logged: a Redis blip shouldn't throw away a GPU run
    that's going fine, and the final done or failed write still has to land.
    """

    def __init__(self, jobs, job_id, clock=time.monotonic):
        self.jobs = jobs
        self.job_id = job_id
        self.clock = clock
        self.last = None

    def write(self, **changes):
        try:
            return self.jobs.running(self.job_id, **changes)
        except Exception:
            traceback.print_exc()
            return None

    def stage(self, stage):
        self.last = self.clock()
        return self.write(stage=stage, progress=0)

    def value(self, value, force=False):
        now = self.clock()
        if force or self.last is None or now - self.last >= PROGRESS_INTERVAL:
            self.last = now
            self.write(progress=round(value, 4))


def run_separate_py(cmd, on_event, timeout):
    """Runs separate.py, handing each JSON line to on_event, and returns the
    "done" message's stems. Kills it if it outlives `timeout` seconds."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True)
    lines = queue.Queue()

    def pump():
        for line in proc.stdout:
            lines.put(line)
        lines.put(None)

    threading.Thread(target=pump, daemon=True).start()
    deadline = time.monotonic() + timeout
    stems = None
    error = None
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise queue.Empty
            line = lines.get(timeout=remaining)
            if line is None:
                break
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                print("separate.py:", line.rstrip(), flush=True)
                continue
            if event.get("type") == "done":
                stems = event.get("stems")
            elif event.get("type") == "error":
                error = event
            else:
                on_event(event)
        proc.wait(timeout=max(1, deadline - time.monotonic()))
    except (queue.Empty, subprocess.TimeoutExpired) as exc:
        raise SeparationError("timeout", "separation took too long") from exc
    finally:
        # On any way out, a child left running would hold the GPU's memory in
        # a container the next job reuses.
        if proc.poll() is None:
            proc.kill()
            proc.wait()

    if error:
        code = error.get("code") or "internal"
        if code not in ERROR_CODES:
            code = "internal"
        raise SeparationError(code, error.get("message") or "separation failed")
    if proc.returncode != 0 or not stems or set(stems) != set(STEM_NAMES):
        raise SeparationError("internal", f"separate.py exited with {proc.returncode} and no stems")
    return stems


def run_separation(job_id, expected_hash, *, bucket, jobs, workdir, deadline, device="cuda",
                   run=subprocess.run, separate=run_separate_py, clock=time.monotonic):
    """The GPU function's body. Every outcome ends in the job record."""
    progress = Progress(jobs, job_id, clock=clock)
    try:
        # False means the record expired or the job already ended, so nobody
        # will read the result. None is a Redis error, which isn't a reason to
        # drop a job that may be fine.
        if progress.stage("starting") is False:
            print(f"job {job_id} has no running record, so it won't be separated", flush=True)
            return None
        song_path = os.path.join(workdir, "upload")
        song_hash = bucket.download(upload_key(job_id), song_path)
        # The presigned PUT stays valid for a few minutes, so the file could
        # have been replaced since the endpoint hashed it. Stems are only ever
        # stored under the hash of the bytes separated here.
        if song_hash != expected_hash:
            raise SeparationError("internal", "the upload changed after it was checked")

        # Another job may have finished the same song while this one queued.
        stems = bucket.cached_stems(song_hash)
        if stems:
            jobs.done(job_id, song_hash, stems)
            return stems

        audio.check_song(song_path, run=run)
        wav_path = os.path.join(workdir, "song.wav")
        audio.decode_to_wav(song_path, wav_path, run=run)

        def on_event(event):
            if event.get("type") == "stage" and event.get("value") == "separating":
                progress.stage("separating")
            elif event.get("type") == "progress":
                progress.value(float(event["value"]) * SEPARATE_SHARE)

        # Encoding and uploading need time after separate.py finishes, and the
        # failure has to be written before Modal's own timeout kills the
        # container, or the page would poll a running job until the record expires.
        out_dir = os.path.join(workdir, "stems")
        cmd = [sys.executable, SEPARATE_PY, wav_path, out_dir, "htdemucs", device]
        wavs = separate(cmd, on_event, timeout=deadline - clock() - ENCODE_RESERVE)

        # Each step below only starts if its worst case still fits before the
        # deadline, so the job always ends in a state the page can see.
        m4as = {stem: os.path.join(out_dir, f"{stem}.m4a") for stem in STEM_NAMES}
        # The done write needs its time too, so the last upload can't finish
        # right at the deadline and leave nothing for it.
        after_upload = r2.CALL_WORST + WRITE_WORST
        encode_timeout = deadline - clock() - after_upload
        with ThreadPoolExecutor(len(STEM_NAMES)) as pool:
            encodes = [pool.submit(audio.encode_stem, wavs[stem], m4as[stem], run=run, timeout=encode_timeout)
                       for stem in STEM_NAMES]
            for encode in encodes:
                encode.result()

        keys = stem_keys(song_hash)
        for index, stem in enumerate(STEM_NAMES):
            if deadline - clock() < after_upload:
                raise SeparationError("timeout", "no time left to store the stems")
            m4a_path = m4as[stem]
            try:
                bucket.put_stem(keys[stem], m4a_path)
            except Exception as exc:
                traceback.print_exc()
                raise SeparationError("write", "a stem couldn't be stored") from exc
            progress.value(SEPARATE_SHARE + (1 - SEPARATE_SHARE) * (index + 1) / len(STEM_NAMES), force=True)

        jobs.done(job_id, song_hash, keys)
        return keys
    except SeparationError as exc:
        print(f"job {job_id} failed ({exc.code}): {exc.message}", flush=True)
        jobs.failed(job_id, exc.code)
        return None
    except Exception:
        traceback.print_exc()
        jobs.failed(job_id, "internal")
        raise
    finally:
        discard_upload(bucket, job_id)

