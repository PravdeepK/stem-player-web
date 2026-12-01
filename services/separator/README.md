# Separator

The worker that turns an uploaded song into four stems. It runs on Modal and wraps the desktop app's `separate.py` with Demucs `htdemucs` on a GPU.

The jobs API creates a job record in Redis, then POSTs a `SeparateRequest` to the `separate` endpoint with the shared secret. The endpoint runs on a small CPU container. It downloads `uploads/<jobId>` from R2 and hashes it (the first 32 hex characters of SHA-256, the same as the desktop's cache ids). If `stems/<hash>/` already holds all four stems, it answers `cached: true` straight away. Otherwise it checks the song's length and the kill switch, spawns `separate_song` on the GPU and answers `cached: false`. From then on the API polls the job record, which the GPU function moves through `starting` and `separating` to `done` or `failed`.

The GPU function downloads and hashes the upload again, because the presigned PUT is still valid for a few minutes and the file could have been replaced. If the hash differs from the endpoint's, the job fails and nothing is stored. It then checks the length from the header, decodes to WAV (stopping a second past the limit) and checks the real length, runs `separate.py` with `cuda`, encodes each stem as 192 kbit/s AAC in .m4a and uploads it to `stems/<hash>/<stem>.m4a`.

The shapes in `worker/contract.py` are copied by hand from `packages/core/src/types.ts`, and `tests/test_contract.py` reads types.ts to check they still match.

## Files

- `app.py`: the Modal app, its two images and the container limits.
- `separate.py`: the desktop wrapper, with `cuda` allowed, `htdemucs` as the only model, no weight download stage and an error code on every failure.
- `worker/pipeline.py`: what the endpoint and the GPU function do, with R2, Redis and the subprocess passed in so the tests can fake them.
- `worker/audio.py`: ffprobe, decoding and AAC encoding.
- `worker/r2.py`, `worker/jobs.py`: R2 over its S3 API, and the job record over Upstash's REST API.
- `measure_cost.py`: times real jobs against the deployed app.
- `requirements-*.in` and their compiled `.txt` locks.

## Tests

They need Python 3.13 and nothing else: no torch, no GPU and no Modal account. Two tests use a real `ffmpeg` and are skipped when it isn't installed.

```sh
cd services/separator
python3.13 -m venv .venv
.venv/bin/pip install --require-hashes -r requirements-dev.txt
.venv/bin/python -m pytest
```

The repo's CI only runs the JavaScript checks. A job for these would be:

```yaml
  separator:
    name: Separator tests
    runs-on: ubuntu-latest
    timeout-minutes: 10
    defaults:
      run:
        working-directory: services/separator
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v6
        with:
          python-version: "3.13"
      - run: sudo apt-get update && sudo apt-get install -y ffmpeg
      - run: pip install --require-hashes -r requirements-dev.txt
      - run: python -m pytest
```

## Deploying

You need a Modal account, the R2 bucket and an Upstash database. From this folder, with the dev requirements installed:

```sh
.venv/bin/modal setup

# The site's production env needs this same value as SEPARATOR_TOKEN.
SEPARATOR_TOKEN="$(openssl rand -hex 32)"; echo "$SEPARATOR_TOKEN"

.venv/bin/modal secret create stems-separator \
  SEPARATOR_TOKEN="$SEPARATOR_TOKEN" \
  R2_ACCOUNT_ID=... \
  R2_ACCESS_KEY_ID=... \
  R2_SECRET_ACCESS_KEY=... \
  R2_BUCKET=... \
  UPSTASH_REDIS_REST_URL=https://....upstash.io \
  UPSTASH_REDIS_REST_TOKEN=...

.venv/bin/modal deploy app.py
```

The endpoint also sits behind Modal's proxy auth, which refuses a request before any container starts unless it carries a proxy auth token. Create one in the Modal dashboard under Settings, Proxy Auth Tokens. It comes as a token ID and a secret, which the site's production env takes as `SEPARATOR_PROXY_KEY` and `SEPARATOR_PROXY_SECRET`. The site sends them as the `Modal-Key` and `Modal-Secret` headers. The shared secret goes separately in `X-Separator-Token`, because Modal's proxy auth reads `Authorization` and the two shouldn't share it.

`modal deploy` can print "Please add a payment method to use T4 GPU functions" and still exit 0, so check its output for "App deployed".

The deploy prints the endpoint's URL, something like `https://<workspace>--stems-separator-separate.modal.run`, which is what the site's Modal client calls.

The first deploy builds the GPU image, which downloads torch with its CUDA libraries (several GB) and the `htdemucs` weights (84 MB) and loads them once with the Hugging Face hub switched off, so a missing file fails the build instead of a job. Later deploys reuse the cached layers unless a lock file changes.

The R2 key only needs object read and write on the one bucket. Deleting an upload is a write.

## Measuring the cost of a job

Modal bills a GPU container from boot until it scales down, so a job on its own pays the cold start, the separation and the 60 s idle window. With the app deployed, and the secret's values plus `SEPARATOR_PROXY_KEY` and `SEPARATOR_PROXY_SECRET` exported in your shell:

```sh
.venv/bin/python measure_cost.py \
  --endpoint https://<workspace>--stems-separator-separate.modal.run \
  --song ~/Music/some-4-minute-song.mp3 --runs 3
```

The values can live in `services/separator/.env`, which git ignores. Load them with `set -a; . ./.env; set +a` before running the script.

On macOS with the python.org build of Python, the script's requests fail with `CERTIFICATE_VERIFY_FAILED`. Point it at certifi's bundle, which the venv already has through modal: put `SSL_CERT_FILE="$(.venv/bin/python -m certifi)"` in front of the command.

Production starts with the kill switch on, and the worker refuses to start the GPU while it is, so delete `separation:paused` for the run and set it again afterwards:

```sh
curl -s -X POST "$UPSTASH_REDIS_REST_URL" -H "Authorization: Bearer $UPSTASH_REDIS_REST_TOKEN" -d '["DEL","separation:paused"]'
# ... run measure_cost.py ...
curl -s -X POST "$UPSTASH_REDIS_REST_URL" -H "Authorization: Bearer $UPSTASH_REDIS_REST_TOKEN" -d '["SET","separation:paused","1"]'
```

`--runs` is capped at 5, since every run is a real GPU job.

It uploads the song, creates a job record the way the API does, deletes any stems for that song first so every run reaches the GPU, and waits 90 s between runs so each one starts cold. It prints the timings of each stage, then makes one cached run, which should answer without starting the GPU. Afterwards, Modal's usage page for the app over those few minutes, divided by the number of runs, is the real cost per job. Run it again with a 10-minute song for the worst case. Pass `--t4-per-hour` with the price from Modal's pricing page to also get an estimate from the timings.

The GPU function gets `GPU_CPU` cores beside the T4, 2 for now. More cores make the separation and the four encodes faster, which saves T4 seconds, but each core is billed too. During the measuring, deploy with `GPU_CPU` set to 1, 2 and 4 in turn, run the same song each time, and keep whichever costs least per job.

## Pins

`requirements-gpu.in` is the desktop's list from `electron/stemEngine.js` with one change: torch is the `+cu126` build from PyTorch's index instead of the PyPI wheel. On Linux the PyPI wheel for 2.13.0 is built for CUDA 13, which needs a newer NVIDIA driver than a host is guaranteed to have, while CUDA 12.6 runs on any driver from the 12.x line. The CUDA libraries (`nvidia-*`, `triton`, `cuda-*`) are new to the list because the macOS wheel doesn't need them. ffmpeg comes from Debian's packages and isn't pinned.

After changing an `.in` file, recompile its lock with the command at the top of the file.
