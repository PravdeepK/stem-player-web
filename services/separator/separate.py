#!/usr/bin/env python3
"""Thin Demucs wrapper, adapted from the Stem Player desktop app.

Usage:
    python separate.py <input_audio_path> <output_dir> [model] [device]

[model] is "htdemucs", the only model the site offers. [device] is "cpu"
(default), "mps" or "cuda". Writes 4 stems (vocals, drums, bass, instrumental)
as WAV files into <output_dir>. Reports to the caller over stdout using
newline-delimited JSON messages:

    {"type": "progress", "value": 0.0-1.0}
    {"type": "stage", "value": "separating"}
    {"type": "done", "stems": {"vocals": "...", "drums": "...", "bass": "...", "instrumental": "..."}}
    {"type": "error", "code": "...", "message": "..."}

"separating" comes once the model is loaded, and progress restarts at 0 for the
song. The weights are baked into the server image, so unlike the desktop there
is no "model" download stage. Every error carries a code from the site's
SeparationErrorCode: "model" means the weights couldn't load, which no retry
would fix.

On error it also exits with a non-zero status. Human-readable diagnostics go to
stderr, which ends up in the worker's logs.
"""

import json
import os
import sys
import threading
import traceback

_emit_lock = threading.Lock()


def emit(obj):
    """Write one JSON message to stdout and flush immediately."""
    with _emit_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def fail(code, message):
    emit({"type": "error", "code": code, "message": message})


def log(*args):
    print(*args, file=sys.stderr, flush=True)


ALLOWED_MODELS = {"htdemucs"}
ALLOWED_DEVICES = {"cpu", "mps", "cuda"}


def main():
    if len(sys.argv) not in (3, 4, 5):
        fail("internal", "expected <input> <output_dir> [model] [device]")
        return 2

    input_path = os.path.abspath(sys.argv[1])
    output_dir = os.path.abspath(sys.argv[2])
    model_name = sys.argv[3] if len(sys.argv) >= 4 else "htdemucs"
    if model_name not in ALLOWED_MODELS:
        fail("internal", f"unknown model: {model_name}")
        return 2
    device = sys.argv[4] if len(sys.argv) == 5 else "cpu"
    if device not in ALLOWED_DEVICES:
        fail("internal", f"unknown device: {device}")
        return 2

    if not os.path.isfile(input_path):
        fail("internal", f"input file not found: {input_path}")
        return 1

    os.makedirs(output_dir, exist_ok=True)

    try:
        import torch  # noqa: F401  (imported for side effects / clearer error if missing)
        from demucs.api import LoadAudioError, Separator, save_audio
    except Exception as exc:  # pragma: no cover - environment problem
        log("failed to import demucs:", repr(exc))
        log(traceback.format_exc())
        fail("internal", "demucs is not installed for this Python interpreter")
        return 1

    emit({"type": "progress", "value": 0.0})

    # --- progress plumbing --------------------------------------------------
    # The Demucs callback dict carries: model_idx_in_bag, models, audio_length,
    # segment_offset, state ("start"/"end"). htdemucs is a single model, but the
    # bag arithmetic is kept from the desktop, where htdemucs_ft is a 4-model bag.
    state = {"last": 0.0}

    def callback(data):
        try:
            if data.get("state") != "end":
                return
            models = max(1, int(data.get("models", 1)))
            model_idx = int(data.get("model_idx_in_bag", 0))
            audio_length = max(1, int(data.get("audio_length", 1)))
            seg_off = int(data.get("segment_offset", 0))
            frac = (model_idx + min(1.0, seg_off / audio_length)) / models
            # Reserve the last 5% for writing files to disk.
            frac = max(0.0, min(0.95, frac * 0.95))
            if frac > state["last"]:
                state["last"] = frac
                emit({"type": "progress", "value": round(frac, 4)})
        except Exception as exc:  # never let progress math kill the run
            log("progress callback error:", repr(exc))

    # Separator() only loads the weights, on the CPU whatever the device, so a
    # failure here is the weights, never the GPU.
    try:
        separator = Separator(
            model=model_name,
            device=device,
            progress=False,
            callback=callback,
        )
    except Exception as exc:
        log("failed to construct Separator:", repr(exc))
        log(traceback.format_exc())
        fail("model", f"could not load the {model_name} model")
        return 1

    emit({"type": "stage", "value": "separating"})
    emit({"type": "progress", "value": 0.0})

    try:
        _origin, stems = separator.separate_audio_file(input_path)
    except LoadAudioError as exc:
        log("could not read the input:", repr(exc))
        fail("decode", "the file couldn't be decoded")
        return 1
    except Exception as exc:
        log("separation failed:", repr(exc))
        log(traceback.format_exc())
        fail("internal", "audio separation failed")
        return 1

    # The 4 stem WAVs are written straight into output_dir (the caller decides
    # the folder layout). Demucs' "other" stem is exposed as "instrumental".
    rename = {"other": "instrumental"}
    written = {}
    try:
        for name, source in stems.items():
            out_name = rename.get(name, name)
            out_path = os.path.join(output_dir, f"{out_name}.wav")
            save_audio(source, out_path, samplerate=separator.samplerate)
            written[out_name] = out_path
    except Exception as exc:
        log("failed to write stems:", repr(exc))
        log(traceback.format_exc())
        fail("write", "failed to write stem files to disk")
        return 1

    expected = {"vocals", "drums", "bass", "instrumental"}
    missing = expected - set(written)
    if missing:
        log("missing expected stems:", missing, "got:", set(written))
        fail("internal", f"separation produced incomplete output (missing: {sorted(missing)})")
        return 1

    emit({"type": "progress", "value": 1.0})
    emit({"type": "done", "stems": written})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        fail("internal", "cancelled")
        sys.exit(130)
    except Exception as exc:  # last-resort catch-all
        log("unexpected error:", repr(exc))
        log(traceback.format_exc())
        fail("internal", "unexpected error in separation process")
        sys.exit(1)
