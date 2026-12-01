"""The Python copies against packages/core/src/types.ts, field for field.

The TypeScript is read as text. That only works because the separation part
of types.ts sticks to plain object types and string unions, so a test here
failing to parse is as much a signal as one failing to match.
"""

import re
from pathlib import Path

import pytest

from worker import contract

TYPES_TS = Path(__file__).resolve().parents[3] / "packages" / "core" / "src" / "types.ts"
SOURCE = TYPES_TS.read_text()


def ts_const(name):
    match = re.search(rf"export const {name} = (.+?);\n", SOURCE)
    assert match, f"{name} not found in types.ts"
    return match.group(1)


def ts_number(name):
    expr = ts_const(name).replace("_", "")
    assert re.fullmatch(r"[\d\s*+]+", expr), f"{name} isn't plain arithmetic: {expr}"
    return eval(expr)


def ts_type(name):
    match = re.search(rf"export type {name}(?:<[^>]*>)? =(.+?);\n(?:\n|//|export|interface)", SOURCE, re.S)
    assert match, f"type {name} not found in types.ts"
    return match.group(1)


def ts_strings(text):
    return tuple(re.findall(r'"([^"]*)"', text))


def ts_fields(body):
    """{name: type} for the fields of an object type's body."""
    body = re.sub(r"//[^\n]*", "", body)
    fields = {}
    for part in re.split(r"[;\n]", body):
        part = part.strip()
        if part:
            name, _, kind = part.partition(":")
            fields[name.strip()] = kind.strip()
    return fields


def ts_interface(name):
    match = re.search(rf"interface {name} \{{(.*?)\n\}}", SOURCE, re.S)
    assert match, f"interface {name} not found in types.ts"
    return ts_fields(match.group(1))


def ts_variants(type_name):
    """The object literal of each member of a union, as {name: type}."""
    return [ts_fields(body) for body in re.findall(r"\{([^{}]*)\}", ts_type(type_name))]


def ts_key(name, **args):
    match = re.search(rf"export const {name} = \(([^)]*)\) => `([^`]*)`;", SOURCE)
    assert match, f"{name} not found in types.ts"
    params = [p.split(":")[0].strip() for p in match.group(1).split(",")]
    assert sorted(params) == sorted(args), f"{name} takes {params}"

    def fill(m):
        ref = m.group(1)
        return args[ref] if ref in args else ts_strings(ts_const(ref))[0]

    return re.sub(r"\$\{(\w+)\}", fill, match.group(2))


def matches(kind, value):
    """Whether a Python value fits a TypeScript type from the contract."""
    if kind in ("true", "false"):
        return value is (kind == "true")
    if kind.startswith('"'):
        return value == kind.strip('"')
    if kind == "string":
        return isinstance(value, str)
    if kind == "string | null":
        return value is None or isinstance(value, str)
    if kind == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if kind == "StemMap<string>":
        return isinstance(value, dict) and tuple(value) == contract.STEM_NAMES and all(
            isinstance(v, str) for v in value.values()
        )
    if kind == "Stage":
        return value in ts_strings(ts_type("Stage"))
    if kind == "SeparationErrorCode":
        return value in ts_strings(ts_type("SeparationErrorCode"))
    raise AssertionError(f"no rule for the TypeScript type {kind!r}")


def assert_shape(fields, value):
    assert set(value) == set(fields)
    for name, kind in fields.items():
        assert matches(kind, value[name]), f"{name}: {value[name]!r} isn't {kind}"


HASH = "0123456789abcdef0123456789abcdef"
JOB_ID = "0b6f0b8e-3c1d-4a5e-9f2a-7d8c9e0f1a2b"


def test_names_and_codes():
    assert contract.STEM_NAMES == ts_strings(ts_const("STEM_NAMES"))
    assert contract.MODEL_IDS == ts_strings(ts_const("MODEL_IDS"))
    assert contract.ERROR_CODES == ts_strings(ts_type("SeparationErrorCode"))
    assert contract.STAGES == ts_strings(ts_type("Stage"))


def test_hashes_and_ids():
    assert contract.HASH_LENGTH == ts_number("HASH_LENGTH")
    assert f"/{contract.HASH_PATTERN.pattern}/" == ts_const("HASH_PATTERN")
    assert f"/{contract.JOB_ID_PATTERN.pattern}/" == ts_const("JOB_ID_PATTERN")


def test_storage():
    assert contract.STEM_EXT == ts_strings(ts_const("STEM_EXT"))[0]
    assert contract.STEM_CONTENT_TYPE == ts_strings(ts_const("STEM_CONTENT_TYPE"))[0]
    assert contract.JOB_TTL_SECONDS == ts_number("JOB_TTL_SECONDS")
    assert contract.upload_key(JOB_ID) == ts_key("uploadKey", jobId=JOB_ID)
    assert contract.job_key(JOB_ID) == ts_key("jobKey", jobId=JOB_ID)
    assert contract.SEPARATION_PAUSED_KEY == ts_strings(ts_const("SEPARATION_PAUSED_KEY"))[0]
    for stem in contract.STEM_NAMES:
        assert contract.stem_key(HASH, stem) == ts_key("stemKey", hash=HASH, stem=stem)


@pytest.mark.parametrize("name", ["MAX_SONG_SECONDS", "MAX_UPLOAD_BYTES"])
def test_limits(name):
    if f"export const {name} " not in SOURCE:
        pytest.skip(f"{name} isn't in types.ts yet")
    assert getattr(contract, name) == ts_number(name)


def test_separate_request_fields():
    # parse_request reads exactly these.
    assert set(ts_interface("SeparateRequest")) == {"jobId", "uploadKey", "model"}


def test_separate_response_shapes():
    cached, started, failed = ts_variants("SeparateResponse")
    stems = contract.stem_keys(HASH)
    assert_shape(cached, contract.cached_response(HASH, stems))
    assert_shape(started, contract.started_response(HASH))
    assert_shape(failed, contract.error_response("too_long", "too long"))


def test_job_status_shapes():
    base = ts_interface("JobFields")
    running, done, failed = ts_variants("JobStatus")
    stored = {"jobId": JOB_ID, "state": "running", "stage": "queued", "progress": 0, "hash": None,
              "createdAt": 1, "updatedAt": 1}

    assert_shape({**base, **running}, contract.job_status(stored, state="running", updated_at=2))
    assert_shape({**base, **running}, contract.job_status(stored, state="running", updated_at=2, hash=HASH))
    assert_shape(
        {**base, **done},
        contract.job_status(stored, state="done", updated_at=2, hash=HASH, stems=contract.stem_keys(HASH)),
    )
    assert_shape({**base, **failed}, contract.job_status(stored, state="failed", updated_at=2, code="decode"))


def test_job_status_drops_fields_of_other_states():
    stored = {"jobId": JOB_ID, "state": "done", "stage": "separating", "progress": 1, "hash": HASH,
              "createdAt": 1, "updatedAt": 1, "stems": contract.stem_keys(HASH), "extra": True}
    failed = contract.job_status(stored, state="failed", updated_at=2, code="internal")
    assert "stems" not in failed and "extra" not in failed


def test_job_status_rejects_what_the_contract_doesnt_allow():
    stored = {"jobId": JOB_ID, "stage": "queued", "progress": 0, "hash": None, "createdAt": 1, "updatedAt": 1}
    with pytest.raises(ValueError):
        contract.job_status(stored, state="done", updated_at=2, stems={})
    with pytest.raises(ValueError):
        contract.job_status(stored, state="failed", updated_at=2, code="oops")
    with pytest.raises(ValueError):
        contract.job_status(stored, state="running", updated_at=2, stage="model")
