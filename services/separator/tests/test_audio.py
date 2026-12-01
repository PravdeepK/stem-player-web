import json
import math
import shutil
import struct
import subprocess
import wave

import pytest

from worker import audio
from worker.contract import MAX_SONG_SECONDS, SeparationError

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg isn't installed")


def write_tone(path, seconds, rate=22_050):
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(int(seconds * rate))
        )
        wav.writeframes(frames)


def fake_run(stdout="", returncode=0):
    def run(cmd, **_kwargs):
        return subprocess.CompletedProcess(cmd, returncode, stdout=stdout, stderr="boom")

    return run


def probe_output(duration, streams=("audio",), format_name="mp3"):
    fmt = {"format_name": format_name}
    if duration is not None:
        fmt["duration"] = str(duration)
    return json.dumps({"streams": [{"codec_type": kind} for kind in streams], "format": fmt})


@pytest.mark.parametrize(
    ("seconds", "ok"),
    [(0.5, True), (MAX_SONG_SECONDS, True), (MAX_SONG_SECONDS + 0.01, False), (3600, False), (None, True)],
)
def test_duration_rule(seconds, ok):
    if ok:
        audio.check_duration(seconds)
    else:
        with pytest.raises(SeparationError) as exc:
            audio.check_duration(seconds)
        assert exc.value.code == "too_long"


def test_probe_reads_the_duration():
    assert audio.probe_duration("song.mp3", run=fake_run(probe_output(212.4))) == 212.4


def test_probe_without_a_duration_leaves_it_to_the_decode():
    assert audio.probe_duration("song.mp3", run=fake_run(probe_output(None))) is None
    assert audio.probe_duration("song.mp3", run=fake_run(probe_output("N/A"))) is None


def test_long_song_is_rejected_from_its_header():
    with pytest.raises(SeparationError) as exc:
        audio.check_song("song.mp3", run=fake_run(probe_output(601)))
    assert exc.value.code == "too_long"


@pytest.mark.parametrize(
    "run",
    [
        fake_run(returncode=1),
        fake_run("not json"),
        fake_run(probe_output(30, streams=("video",))),
        fake_run(probe_output(30, streams=())),
        fake_run(probe_output(30, format_name="ogg")),
        fake_run(probe_output(30, format_name="matroska,webm")),
        fake_run(probe_output(30, format_name=None)),
    ],
    ids=["ffprobe fails", "garbage", "video only", "no streams", "ogg", "webm", "no format"],
)
def test_unreadable_files_are_decode_errors(run):
    with pytest.raises(SeparationError) as exc:
        audio.check_song("song.mp3", run=run)
    assert exc.value.code == "decode"


@pytest.mark.parametrize("format_name", ["mp3", "wav", "flac", "mov,mp4,m4a,3gp,3g2,mj2"])
def test_allowed_formats(format_name):
    assert audio.probe_duration("song", run=fake_run(probe_output(30, format_name=format_name))) == 30


def test_ffmpeg_only_opens_local_files_in_allowed_formats():
    seen = []

    def run(cmd, **_kwargs):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")

    for step in (lambda: audio.probe_duration("s", run=run), lambda: audio.decode_to_wav("s", "d.wav", run=run)):
        with pytest.raises(SeparationError):
            step()
    for cmd in seen:
        # ffprobe takes the path last, ffmpeg after -i.
        before_input = cmd[: cmd.index("-i") if "-i" in cmd else -1]
        assert before_input[before_input.index("-protocol_whitelist") + 1] == "file"
        assert before_input[before_input.index("-format_whitelist") + 1] == "mp3,wav,flac,mov"


def test_a_hung_tool_is_a_timeout():
    def run(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])

    with pytest.raises(SeparationError) as exc:
        audio.probe_duration("song.mp3", run=run)
    assert exc.value.code == "timeout"


def test_encode_with_no_time_left_never_runs():
    def run(cmd, **_kwargs):
        raise AssertionError("ffmpeg ran")

    with pytest.raises(SeparationError) as exc:
        audio.encode_stem("vocals.wav", "vocals.m4a", run=run, timeout=-1)
    assert exc.value.code == "timeout"


def test_encode_timeout_is_capped():
    seen = []

    def run(cmd, **kwargs):
        seen.append(kwargs["timeout"])
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    audio.encode_stem("vocals.wav", "vocals.m4a", run=run, timeout=500)
    audio.encode_stem("vocals.wav", "vocals.m4a", run=run, timeout=12)
    assert seen == [audio.ENCODE_CAP, 12]


def test_failed_encode_is_a_write_error():
    with pytest.raises(SeparationError) as exc:
        audio.encode_stem("vocals.wav", "vocals.m4a", run=fake_run(returncode=1))
    assert exc.value.code == "write"


def test_decode_caps_how_much_it_reads():
    seen = []

    def run(cmd, **_kwargs):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")

    with pytest.raises(SeparationError):
        audio.decode_to_wav("song.mp3", "song.wav", run=run)
    cmd = seen[0]
    assert cmd[cmd.index("-t") + 1] == str(MAX_SONG_SECONDS + 1)


def test_decoded_length_overrides_the_header(tmp_path, monkeypatch):
    # ffmpeg is faked as having written a WAV longer than the limit.
    def run(cmd, **_kwargs):
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(audio, "wav_seconds", lambda _path: MAX_SONG_SECONDS + 1)
    with pytest.raises(SeparationError) as exc:
        audio.decode_to_wav("song.mp3", str(tmp_path / "song.wav"), run=run)
    assert exc.value.code == "too_long"


@needs_ffmpeg
def test_real_round_trip(tmp_path):
    src = tmp_path / "tone.wav"
    write_tone(src, 1.5)
    assert audio.probe_duration(str(src)) == pytest.approx(1.5, abs=0.01)

    wav = tmp_path / "song.wav"
    assert audio.decode_to_wav(str(src), str(wav)) == pytest.approx(1.5, abs=0.01)
    with wave.open(str(wav)) as decoded:
        assert (decoded.getnchannels(), decoded.getframerate()) == (2, 44_100)

    m4a = tmp_path / "vocals.m4a"
    audio.encode_stem(str(wav), str(m4a))
    assert m4a.read_bytes()[4:8] == b"ftyp"
    assert audio.probe_duration(str(m4a)) == pytest.approx(1.5, abs=0.05)


@needs_ffmpeg
@pytest.mark.parametrize("ext", ["flac", "m4a", "mp3"])
def test_real_allowed_formats_decode(tmp_path, ext):
    src = tmp_path / f"song.{ext}"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", str(src)], check=True)
    audio.check_song(str(src))
    assert audio.decode_to_wav(str(src), str(tmp_path / "song.wav")) == pytest.approx(1, abs=0.1)


@needs_ffmpeg
def test_real_ogg_is_refused(tmp_path):
    src = tmp_path / "song.ogg"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", str(src)], check=True)
    for step in (lambda: audio.check_song(str(src)), lambda: audio.decode_to_wav(str(src), str(tmp_path / "s.wav"))):
        with pytest.raises(SeparationError) as exc:
            step()
        assert exc.value.code == "decode"


@needs_ffmpeg
def test_real_playlist_is_refused(tmp_path):
    secret = tmp_path / "secret.wav"
    write_tone(secret, 1)
    playlist = tmp_path / "song.mp3"
    playlist.write_text(f"#EXTM3U\n#EXTINF:1,\nfile://{secret}\n")
    for step in (lambda: audio.check_song(str(playlist)),
                 lambda: audio.decode_to_wav(str(playlist), str(tmp_path / "s.wav"))):
        with pytest.raises(SeparationError) as exc:
            step()
        assert exc.value.code == "decode"


@needs_ffmpeg
def test_real_garbage_is_a_decode_error(tmp_path):
    junk = tmp_path / "song.mp3"
    junk.write_bytes(b"\x00not audio at all" * 200)
    with pytest.raises(SeparationError) as exc:
        audio.check_song(str(junk))
    assert exc.value.code == "decode"
