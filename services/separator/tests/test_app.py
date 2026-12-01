"""app.py's Modal settings, read from its source so the test needs no Modal account.

These are the caps that keep the GPU bill bounded, so a change to one of them
should have to change this file too.
"""

import ast
import re
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
APP = ast.parse((HERE / "app.py").read_text())


def settings(function_name):
    for node in APP.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == function_name:
            for decorator in node.decorator_list:
                if isinstance(decorator, ast.Call) and ast.unparse(decorator.func) == "app.function":
                    return {kw.arg: ast.unparse(kw.value) for kw in decorator.keywords}
    raise AssertionError(f"no @app.function on {function_name}")


def constant(name):
    for node in APP.body:
        if isinstance(node, ast.Assign) and ast.unparse(node.targets[0]) == name:
            return ast.literal_eval(node.value)
    raise AssertionError(f"{name} not found in app.py")


def test_gpu_limits():
    gpu = settings("separate_song")
    assert gpu["max_containers"] == "1"
    assert gpu["retries"] == "0"
    assert gpu["scaledown_window"] == "60"
    assert gpu["timeout"] == "GPU_TIMEOUT"
    assert constant("GPU_TIMEOUT") == 300
    assert gpu["image"] == "gpu_image"
    assert "min_containers" not in gpu and "buffer_containers" not in gpu
    assert gpu["cpu"] == "GPU_CPU"
    assert constant("GPU_CPU") == 2.0


def test_worker_gives_up_before_modal_does():
    assert 0 < constant("TIMEOUT_MARGIN") < constant("GPU_TIMEOUT")


def test_endpoint_runs_without_a_gpu():
    endpoint = settings("separate")
    assert "gpu" not in endpoint
    assert endpoint["image"] == "cpu_image"
    assert int(endpoint["timeout"]) <= 60
    # Modal refuses any retries setting on a web function, 0 included, and
    # never retries a web request.
    assert "retries" not in endpoint
    assert int(endpoint["max_containers"]) <= 2
    assert float(endpoint["cpu"]) <= 0.25
    assert int(endpoint["memory"]) <= 512
    assert int(endpoint["scaledown_window"]) <= 10


def test_endpoint_needs_modal_proxy_auth():
    for node in APP.body:
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "separate":
            endpoint = [d for d in node.decorator_list if ast.unparse(d).startswith("modal.fastapi_endpoint")]
            assert endpoint and "requires_proxy_auth=True" in ast.unparse(endpoint[0])
            return
    raise AssertionError("no separate endpoint")


def test_endpoint_checks_the_token_before_reading_the_body():
    source = (HERE / "app.py").read_text()
    endpoint = source[source.index("async def separate("):]
    assert endpoint.index("authorize(") < endpoint.index("request.json()")
    assert "request.headers.get(TOKEN_HEADER)" in endpoint
    assert "asyncio.to_thread(guarded, work)" in endpoint
    assert "except Exception:\n        body = None" in endpoint
    assert '"authorization"' not in endpoint.lower()


def test_both_need_the_secret():
    assert settings("separate")["secrets"] == "secrets"
    assert settings("separate_song")["secrets"] == "secrets"


def test_every_pin_is_exact():
    for name in ("requirements-gpu.txt", "requirements-cpu.txt", "requirements-dev.txt"):
        pins = re.findall(r"^([A-Za-z0-9_.\-\[\]]+)(\S*) \\$", (HERE / name).read_text(), re.M)
        assert pins, name
        for package, spec in pins:
            assert spec.startswith("=="), f"{name}: {package}{spec}"
        assert "--hash=sha256:" in (HERE / name).read_text()


def test_gpu_lock_keeps_the_desktop_versions():
    lock = (HERE / "requirements-gpu.txt").read_text()
    for line in (HERE / "requirements-gpu.in").read_text().splitlines():
        if line and not line.startswith("#"):
            assert re.search(rf"^{re.escape(line)} \\$", lock, re.M), f"{line} isn't in the lock"
