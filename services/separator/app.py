"""The separation worker on Modal.

`separate` is the endpoint the jobs API calls. It runs on a small CPU
container, hashes the upload and answers from the cache when it can. Only on a
miss does it spawn `separate_song`, the GPU function that runs separate.py.
"""

from __future__ import annotations

import asyncio
import os
import tempfile
import time

import modal

from worker.pipeline import TOKEN_HEADER, authorize, guarded, handle_separate, run_separation

APP_NAME = "stems-separator"
SECRET_NAME = "stems-separator"
HERE = os.path.dirname(os.path.abspath(__file__))
TORCH_INDEX = "https://download.pytorch.org/whl/cu126"
MODEL_CACHE = "/models"

GPU_TIMEOUT = 300
# Cores beside the T4. Demucs does its STFTs on the CPU, and the four AAC
# encodes after it run side by side. More cores shorten the run, and every
# second saved is a T4 second, but Modal bills each core too. 2 is a starting
# point until the cost runs compare 1, 2 and 4.
GPU_CPU = 2.0
# Seconds before Modal's timeout when the worker gives up on its own, so it
# still has time to mark the job failed. The done write is budgeted inside the
# deadline, so this margin is only ever spent on a failed write (two Upstash
# commands of at most 5 s each).
TIMEOUT_MARGIN = 20

BAKE_MODEL = "python -c \"from demucs.hf import get_hf_model; get_hf_model('htdemucs')\""

base_image = (
    modal.Image.debian_slim(python_version="3.13")
    .apt_install("ffmpeg")
    .uv_pip_install(requirements=[f"{HERE}/requirements-cpu.txt"], extra_options="--require-hashes")
)

gpu_image = (
    base_image.uv_pip_install(
        requirements=[f"{HERE}/requirements-gpu.txt"],
        extra_index_url=TORCH_INDEX,
        extra_options="--index-strategy unsafe-best-match --require-hashes",
    )
    .env({"HF_HOME": MODEL_CACHE})
    .run_commands(BAKE_MODEL)
    # From here on the hub is off, and the same load runs again to prove the
    # weights in the image are enough. demucs falls back to downloading from
    # its old AWS bucket when the hub load fails, so get_hf_model is called
    # directly here rather than get_model, which would hide a miss.
    .env({"HF_HUB_OFFLINE": "1"})
    .run_commands(BAKE_MODEL)
    .add_local_file(f"{HERE}/separate.py", "/root/separate.py")
    .add_local_python_source("worker")
)

cpu_image = base_image.add_local_python_source("worker")

with cpu_image.imports():
    import fastapi
    from fastapi.responses import JSONResponse

app = modal.App(APP_NAME)
secrets = [modal.Secret.from_name(SECRET_NAME)]


def bucket():
    from worker.r2 import Bucket, make_client

    client = make_client(os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"])
    return Bucket(client, os.environ["R2_BUCKET"])


def jobs():
    from worker.jobs import JobStore

    return JobStore(os.environ["UPSTASH_REDIS_REST_URL"], os.environ["UPSTASH_REDIS_REST_TOKEN"])


@app.function(
    image=gpu_image,
    secrets=secrets,
    gpu="T4",
    cpu=GPU_CPU,
    memory=4096,
    max_containers=1,
    timeout=GPU_TIMEOUT,
    retries=0,
    scaledown_window=60,
)
def separate_song(job_id: str, song_hash: str):
    deadline = time.monotonic() + GPU_TIMEOUT - TIMEOUT_MARGIN
    with tempfile.TemporaryDirectory() as workdir:
        run_separation(job_id, song_hash, bucket=bucket(), jobs=jobs(), workdir=workdir, deadline=deadline)


# The endpoint only streams the upload to disk, hashes it and runs ffprobe, so
# a quarter of a core and 512 MB are plenty. Two containers let a second job
# start while the first is still downloading a large upload, instead of
# queueing behind it past the API's own time limit. A short scaledown means an
# idle container costs seconds, not a minute.
@app.function(
    image=cpu_image,
    secrets=secrets,
    cpu=0.25,
    memory=512,
    max_containers=2,
    timeout=60,
    scaledown_window=5,
)
# Modal's proxy refuses a request without the workspace's proxy auth token
# before any container starts, so a stranger who guesses the URL can't keep
# one warm. The shared secret in X-Separator-Token is checked again inside.
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
async def separate(request: fastapi.Request):
    # The token is checked before the body is read, so a caller without it
    # can't make the container parse anything.
    token = request.headers.get(TOKEN_HEADER)
    secret = os.environ.get("SEPARATOR_TOKEN", "")
    refusal = authorize(token, secret)
    if refusal:
        status, payload = refusal
        return JSONResponse(payload, status_code=status)

    # Any body that isn't JSON, or a client that went away mid-read, is
    # answered as a bad request by parse_request.
    try:
        body = await request.json()
    except Exception:
        body = None

    def work():
        with tempfile.TemporaryDirectory() as workdir:
            return handle_separate(
                body,
                token,
                secret=secret,
                bucket=bucket(),
                jobs=jobs(),
                spawn=separate_song.spawn,
                workdir=workdir,
            )

    # Hashing and the R2 calls block, so they run off the event loop.
    status, payload = await asyncio.to_thread(guarded, work)
    return JSONResponse(payload, status_code=status)
