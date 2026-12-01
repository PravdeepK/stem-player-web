"""ffmpeg steps around the separation: the length check, decoding and AAC."""

import json
import subprocess
import wave

from .contract import MAX_SONG_SECONDS, SeparationError

SAMPLE_RATE = 44_100
AAC_BITRATE = "192k"
# The site takes mp3, wav, flac, m4a and mp4. ffmpeg's mov demuxer reads both
# m4a and mp4, and names itself "mov,mp4,m4a,3gp,3g2,mj2". Only local files
# may be opened, so a playlist-style input can't make ffmpeg read other paths
# or URLs.
DEMUXERS = "mp3,wav,flac,mov"
ALLOWED_FORMATS = ("mp3", "wav", "flac", "mov,mp4,m4a,3gp,3g2,mj2")
SAFE_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", DEMUXERS]

# Longest one stem's encode may take. A 10-minute stem takes a few seconds.
ENCODE_CAP = 60


def run_tool(cmd, code, message, timeout, run=subprocess.run):
    if timeout <= 0:
        raise SeparationError("timeout", f"no time left to run {cmd[0]}")
    try:
        result = run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise SeparationError("timeout", f"{cmd[0]} took longer than {timeout:.0f} s") from exc
    if result.returncode != 0:
        print(f"{cmd[0]} failed:", result.stderr.strip(), flush=True)
        raise SeparationError(code, message)
    return result.stdout


def check_duration(seconds):
    if seconds is not None and seconds > MAX_SONG_SECONDS:
        raise SeparationError("too_long", f"the song is over {MAX_SONG_SECONDS // 60} minutes")


def parse_probe(output):
    """The duration ffprobe reports, or None when the container doesn't say.

    Raises when there is no audio stream at all.
    """
    try:
        info = json.loads(output)
    except json.JSONDecodeError as exc:
        raise SeparationError("decode", "the file couldn't be read as audio") from exc
    streams = info.get("streams", [])
    if not any(stream.get("codec_type") == "audio" for stream in streams):
        raise SeparationError("decode", "the file has no audio")
    if info.get("format", {}).get("format_name") not in ALLOWED_FORMATS:
        raise SeparationError("decode", "the file isn't mp3, wav, flac, m4a or mp4")
    try:
        return float(info.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        return None


def probe_duration(path, run=subprocess.run):
    output = run_tool(
        ["ffprobe", "-v", "error", *SAFE_INPUT, "-show_entries", "format=format_name,duration:stream=codec_type",
         "-of", "json", path],
        "decode",
        "the file couldn't be read as audio",
        timeout=30,
        run=run,
    )
    return parse_probe(output)


def check_song(path, run=subprocess.run):
    """Rejects a song over the limit from its header alone, before any decoding."""
    check_duration(probe_duration(path, run=run))


def wav_seconds(path):
    with wave.open(path, "rb") as wav:
        return wav.getnframes() / wav.getframerate()


def decode_to_wav(src, dest, run=subprocess.run):
    """Decodes the song to a stereo 44.1 kHz WAV and checks its real length.

    A header can understate the length (a VBR mp3 without one is only an
    estimate), so the decoded samples settle it. Decoding stops one second past
    the limit, so a 100 MB file of hours of low-bitrate audio can't fill the
    disk before it's rejected.
    """
    run_tool(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-y", *SAFE_INPUT, "-i", src,
            "-map", "0:a:0", "-t", str(MAX_SONG_SECONDS + 1),
            "-ac", "2", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", dest,
        ],
        "decode",
        "the file couldn't be decoded",
        timeout=120,
        run=run,
    )
    seconds = wav_seconds(dest)
    if seconds == 0:
        raise SeparationError("decode", "the file has no audio")
    check_duration(seconds)
    return seconds


def encode_stem(src, dest, run=subprocess.run, timeout=ENCODE_CAP):
    run_tool(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file", "-f", "wav", "-i", src,
            "-c:a", "aac", "-b:a", AAC_BITRATE, "-movflags", "+faststart", dest,
        ],
        "write",
        "a stem couldn't be encoded",
        timeout=min(ENCODE_CAP, timeout),
        run=run,
    )
