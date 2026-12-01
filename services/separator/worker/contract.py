"""The separation shapes from packages/core/src/types.ts, copied by hand.

tests/test_contract.py reads types.ts and fails when the two drift apart.
"""

import re
import time

STEM_NAMES = ("vocals", "drums", "bass", "instrumental")
MODEL_IDS = ("htdemucs",)

ERROR_CODES = ("too_long", "decode", "model", "write", "timeout", "internal")

HASH_LENGTH = 32
HASH_PATTERN = re.compile(r"^[0-9a-f]{32}$")
JOB_ID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

STEM_EXT = "m4a"
STEM_CONTENT_TYPE = "audio/mp4"

JOB_TTL_SECONDS = 24 * 60 * 60

MAX_SONG_SECONDS = 600
MAX_UPLOAD_BYTES = 100_000_000

SEPARATION_PAUSED_KEY = "separation:paused"


def upload_key(job_id):
    return f"uploads/{job_id}"


def stem_key(song_hash, stem):
    return f"stems/{song_hash}/{stem}.{STEM_EXT}"


def job_key(job_id):
    return f"job:{job_id}"


def stem_keys(song_hash):
    return {stem: stem_key(song_hash, stem) for stem in STEM_NAMES}


class SeparationError(Exception):
    """A failure the API can show, tagged with one of ERROR_CODES."""

    def __init__(self, code, message):
        if code not in ERROR_CODES:
            raise ValueError(f"unknown error code: {code}")
        super().__init__(message)
        self.code = code
        self.message = message


# --- SeparateResponse -------------------------------------------------------


def cached_response(song_hash, stems):
    return {"ok": True, "hash": song_hash, "cached": True, "stems": dict(stems)}


def started_response(song_hash):
    return {"ok": True, "hash": song_hash, "cached": False}


def error_response(code, message):
    if code not in ERROR_CODES:
        raise ValueError(f"unknown error code: {code}")
    return {"ok": False, "code": code, "message": message}


# --- JobStatus --------------------------------------------------------------

STAGES = ("uploading", "queued", "starting", "separating")
JOB_FIELDS = ("jobId", "stage", "progress", "hash", "createdAt", "updatedAt")


def now_ms():
    return int(time.time() * 1000)


def job_status(record, *, state, updated_at, **changes):
    """The next JobStatus for a job, built from the record the API stored.

    Only the fields the contract names are kept, so a failed record never
    carries stems and a running one never carries a code.
    """
    fields = {name: record.get(name) for name in JOB_FIELDS}
    fields.update({name: value for name, value in changes.items() if name in JOB_FIELDS})
    fields["updatedAt"] = updated_at
    if fields["stage"] not in STAGES:
        raise ValueError(f"unknown stage: {fields['stage']}")

    if state == "running":
        return {**fields, "state": "running"}
    if state == "done":
        if not fields["hash"]:
            raise ValueError("a done job needs its hash")
        return {**fields, "state": "done", "stems": dict(changes["stems"])}
    if state == "failed":
        code = changes["code"]
        if code not in ERROR_CODES:
            raise ValueError(f"unknown error code: {code}")
        return {**fields, "state": "failed", "code": code}
    raise ValueError(f"unknown state: {state}")
