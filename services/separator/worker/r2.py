"""Uploads and stems in the R2 bucket, through its S3 API."""

import hashlib

from .contract import HASH_LENGTH, MAX_UPLOAD_BYTES, STEM_CONTENT_TYPE, SeparationError, stem_keys

CHUNK_BYTES = 1 << 20

# Every R2 call is bounded by these, so the GPU function can tell whether one
# more call fits before its deadline. CALL_WORST is two attempts of a connect
# plus a stalled read, and a little for the backoff between them.
CONNECT_TIMEOUT = 3
READ_TIMEOUT = 10
MAX_ATTEMPTS = 2
CALL_WORST = MAX_ATTEMPTS * (CONNECT_TIMEOUT + READ_TIMEOUT) + 4
# READ_TIMEOUT is per socket operation, so it catches a stalled connection but
# not one that keeps trickling bytes. A slow, steady stem upload can outlast
# CALL_WORST; at roughly 15 MB per stem that needs a very poor link to R2.


def make_client(account_id, access_key_id, secret_access_key):
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key_id,
        aws_secret_access_key=secret_access_key,
        region_name="auto",
        # boto3 1.36 started adding CRC checksums to every request by default,
        # and R2 rejected them when that shipped. Sending them only when an
        # operation requires one keeps uploads off that edge.
        config=Config(
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            connect_timeout=CONNECT_TIMEOUT,
            read_timeout=READ_TIMEOUT,
            retries={"total_max_attempts": MAX_ATTEMPTS, "mode": "standard"},
        ),
    )


def hash_chunks(chunks, out, max_bytes=MAX_UPLOAD_BYTES):
    """Copies chunks into `out` and returns the song's hash.

    The API checked the size before the job started, but the presigned PUT
    stays valid for a few minutes after that, so the count here is the one
    that holds.
    """
    digest = hashlib.sha256()
    total = 0
    for chunk in chunks:
        total += len(chunk)
        if total > max_bytes:
            raise SeparationError("internal", "the upload is over the size limit")
        digest.update(chunk)
        out.write(chunk)
    return digest.hexdigest()[:HASH_LENGTH]


def is_missing(exc):
    error = getattr(exc, "response", {}).get("Error", {})
    return error.get("Code") in ("404", "NoSuchKey", "NotFound")


class Bucket:
    def __init__(self, client, name):
        self.client = client
        self.name = name

    def download(self, key, path):
        """Saves the object to `path` and returns the hash of its bytes."""
        from botocore.exceptions import ClientError

        try:
            obj = self.client.get_object(Bucket=self.name, Key=key)
        except ClientError as exc:
            if is_missing(exc):
                raise SeparationError("internal", "the upload is missing") from exc
            raise
        if obj.get("ContentLength", 0) > MAX_UPLOAD_BYTES:
            raise SeparationError("internal", "the upload is over the size limit")
        with open(path, "wb") as out:
            return hash_chunks(obj["Body"].iter_chunks(CHUNK_BYTES), out)

    def exists(self, key):
        from botocore.exceptions import ClientError

        try:
            self.client.head_object(Bucket=self.name, Key=key)
        except ClientError as exc:
            if is_missing(exc):
                return False
            raise
        return True

    def cached_stems(self, song_hash):
        """The stem keys if all four are already there, otherwise None.

        Stems are uploaded one by one, so a run that died halfway leaves an
        incomplete set, which counts as a miss.
        """
        keys = stem_keys(song_hash)
        if all(self.exists(key) for key in keys.values()):
            return keys
        return None

    def put_stem(self, key, path):
        with open(path, "rb") as body:
            self.client.put_object(Bucket=self.name, Key=key, Body=body, ContentType=STEM_CONTENT_TYPE)

    def delete(self, key):
        self.client.delete_object(Bucket=self.name, Key=key)
