"""Times real jobs against the deployed worker, to work out what one costs.

It does what the jobs API would: uploads the song to uploads/<jobId>, creates
the job record, calls the endpoint and polls Redis. Before each run it deletes
the song's stems so the run misses the cache and starts the GPU. With the
default gap, longer than the 60 s scaledown, every run pays a cold start.

    python measure_cost.py --endpoint https://...modal.run --song song.mp3

It reads the same variables as the Modal secret from the environment, plus
SEPARATOR_PROXY_KEY and SEPARATOR_PROXY_SECRET for Modal's proxy auth. Modal's
usage page is the real bill: compare it for the minutes this ran against the
number of jobs. --t4-per-hour, if you pass today's T4 price from Modal's
pricing page, prints an estimate from the timings as well.
"""

import argparse
import io
import json
import os
import time
import urllib.error
import urllib.request
import uuid

from worker.contract import JOB_TTL_SECONDS, STEM_NAMES, job_key, now_ms, stem_key, upload_key
from worker.jobs import JobStore
from worker.r2 import hash_chunks, make_client

SCALEDOWN_SECONDS = 60
# Every run is a real GPU job on your bill.
MAX_RUNS = 5


def call_endpoint(url, token, job_id):
    body = json.dumps({"jobId": job_id, "uploadKey": upload_key(job_id), "model": "htdemucs"}).encode()
    request = urllib.request.Request(
        url, data=body, method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Modal-Key": os.environ["SEPARATOR_PROXY_KEY"],
            "Modal-Secret": os.environ["SEPARATOR_PROXY_SECRET"],
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 503:
            raise SystemExit("the endpoint says separation is paused: delete separation:paused for the run") from exc
        raise SystemExit(f"the endpoint answered {exc.code}: {exc.read().decode(errors='replace')}") from exc


def run_once(args, s3, jobs):
    job_id = str(uuid.uuid4())
    with open(args.song, "rb") as song:
        s3.put_object(Bucket=os.environ["R2_BUCKET"], Key=upload_key(job_id), Body=song)
    created = now_ms()
    record = {"jobId": job_id, "state": "running", "stage": "queued", "progress": 0, "hash": None,
              "createdAt": created, "updatedAt": created}
    jobs.command("SET", job_key(job_id), json.dumps(record), "EX", JOB_TTL_SECONDS)

    started = time.monotonic()
    response = call_endpoint(args.endpoint, os.environ["SEPARATOR_TOKEN"], job_id)
    answered = time.monotonic() - started
    if not response.get("ok") or response.get("cached"):
        return {"job": job_id, "endpoint_s": answered, "response": response}

    stages = {}
    while True:
        status = jobs.read(job_id)
        elapsed = time.monotonic() - started
        if status is None:
            return {"job": job_id, "endpoint_s": answered, "stages": stages, "total_s": elapsed,
                    "state": "record gone", "hash": response["hash"]}
        if status["state"] != "running":
            break
        stages.setdefault(status["stage"], elapsed)
        if elapsed > 400:
            raise SystemExit(f"job {job_id} is still running after 400 s")
        time.sleep(1)
    return {"job": job_id, "endpoint_s": answered, "stages": stages, "total_s": elapsed,
            "state": status["state"], "code": status.get("code"), "hash": response["hash"]}


def clear_stems(s3, song_hash):
    for stem in STEM_NAMES:
        s3.delete_object(Bucket=os.environ["R2_BUCKET"], Key=stem_key(song_hash, stem))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--song", required=True)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--gap", type=int, default=90, help="seconds between runs")
    parser.add_argument("--t4-per-hour", type=float, help="Modal's current T4 price in dollars")
    args = parser.parse_args()
    if not 1 <= args.runs <= MAX_RUNS:
        parser.error(f"--runs must be between 1 and {MAX_RUNS}")
    if args.gap < 0:
        parser.error("--gap can't be negative")

    s3 = make_client(os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"])
    jobs = JobStore(os.environ["UPSTASH_REDIS_REST_URL"], os.environ["UPSTASH_REDIS_REST_TOKEN"])

    with open(args.song, "rb") as song:
        song_hash = hash_chunks(iter(lambda: song.read(1 << 20), b""), io.BytesIO())

    results = []
    for index in range(args.runs):
        if index:
            print(f"waiting {args.gap} s so the GPU container scales down")
            time.sleep(args.gap)
        clear_stems(s3, song_hash)
        result = run_once(args, s3, jobs)
        results.append(result)
        print(json.dumps(result))

    print("one more run against the cache, which should never start the GPU:")
    print(json.dumps(run_once(args, s3, jobs)))

    if args.t4_per_hour:
        # Modal bills a container from boot until it scales down, so each
        # isolated job also pays the idle window.
        for result in results:
            if result.get("state") == "done":
                gpu_s = result["total_s"] - result["stages"].get("starting", result["total_s"]) + SCALEDOWN_SECONDS
                print(f"{result['job']}: about {gpu_s:.0f} GPU seconds after boot, "
                      f"${gpu_s * args.t4_per_hour / 3600:.4f} before boot time and CPU/memory")


if __name__ == "__main__":
    main()
