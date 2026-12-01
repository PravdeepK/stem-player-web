import hashlib
import io

import pytest
from botocore.stub import ANY, Stubber

from conftest import FakeBucket, StreamingBody, song_hash
from worker.contract import SeparationError, stem_keys
from worker.r2 import CALL_WORST, Bucket, hash_chunks, make_client

HASH = "0123456789abcdef0123456789abcdef"


def test_hash_is_the_first_32_hex_of_sha256():
    data = b"not really an mp3" * 1000
    out = io.BytesIO()
    got = hash_chunks([data[:5000], data[5000:]], out)
    assert got == hashlib.sha256(data).hexdigest()[:32]
    assert out.getvalue() == data


def test_hash_matches_the_desktop_cache_id():
    # stemCache.js: sha256(file).digest("hex").slice(0, 32)
    assert song_hash(b"") == "e3b0c44298fc1c149afbf4c8996fb924"


def test_hash_stops_at_the_size_limit():
    with pytest.raises(SeparationError) as exc:
        hash_chunks([b"x" * 6, b"x" * 6], io.BytesIO(), max_bytes=10)
    assert exc.value.code == "internal"


@pytest.fixture
def stubbed():
    client = make_client("account", "key", "secret")
    with Stubber(client) as stub:
        yield Bucket(client, "stems-bucket"), stub


def test_every_r2_call_is_bounded():
    config = make_client("account", "key", "secret").meta.config
    assert (config.connect_timeout, config.read_timeout) == (3, 10)
    assert config.retries["total_max_attempts"] == 2
    assert 2 * (3 + 10) <= CALL_WORST


def test_download_hashes_what_r2_sends(stubbed, tmp_path):
    bucket, stub = stubbed
    data = b"song bytes" * 100
    stub.add_response(
        "get_object",
        {"Body": StreamingBody(data), "ContentLength": len(data)},
        {"Bucket": "stems-bucket", "Key": "uploads/job"},
    )
    path = tmp_path / "upload"
    assert bucket.download("uploads/job", str(path)) == song_hash(data)
    assert path.read_bytes() == data


def test_download_of_a_missing_upload(stubbed, tmp_path):
    bucket, stub = stubbed
    stub.add_client_error("get_object", "NoSuchKey", http_status_code=404)
    with pytest.raises(SeparationError) as exc:
        bucket.download("uploads/job", str(tmp_path / "upload"))
    assert exc.value.code == "internal"


def test_download_refuses_an_oversized_object_before_reading_it(stubbed, tmp_path):
    bucket, stub = stubbed
    stub.add_response("get_object", {"Body": StreamingBody(b""), "ContentLength": 100_000_001})
    with pytest.raises(SeparationError):
        bucket.download("uploads/job", str(tmp_path / "upload"))


def test_cache_hit_needs_all_four_stems(stubbed):
    bucket, stub = stubbed
    keys = stem_keys(HASH)
    for key in keys.values():
        stub.add_response("head_object", {}, {"Bucket": "stems-bucket", "Key": key})
    assert bucket.cached_stems(HASH) == keys


def test_a_half_written_set_is_a_miss(stubbed):
    bucket, stub = stubbed
    stub.add_response("head_object", {})
    stub.add_client_error("head_object", "404", http_status_code=404)
    assert bucket.cached_stems(HASH) is None


def test_other_r2_errors_are_not_a_miss(stubbed):
    bucket, stub = stubbed
    stub.add_client_error("head_object", "403", http_status_code=403)
    with pytest.raises(Exception, match="403"):
        bucket.cached_stems(HASH)


def test_stems_go_up_as_aac(stubbed, tmp_path):
    bucket, stub = stubbed
    path = tmp_path / "vocals.m4a"
    path.write_bytes(b"aac")
    stub.add_response(
        "put_object",
        {},
        {"Bucket": "stems-bucket", "Key": f"stems/{HASH}/vocals.m4a", "Body": ANY, "ContentType": "audio/mp4"},
    )
    bucket.put_stem(f"stems/{HASH}/vocals.m4a", str(path))


def test_fake_bucket_layout():
    bucket = FakeBucket({key: b"aac" for key in stem_keys(HASH).values()})
    assert bucket.cached_stems(HASH) == {
        "vocals": f"stems/{HASH}/vocals.m4a",
        "drums": f"stems/{HASH}/drums.m4a",
        "bass": f"stems/{HASH}/bass.m4a",
        "instrumental": f"stems/{HASH}/instrumental.m4a",
    }
