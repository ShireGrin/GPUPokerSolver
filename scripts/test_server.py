"""End-to-end smoke test for the headless SolverHttpServer.

Uses only the Python standard library. Starts the solver binary with
`--server --port <ephemeral>` and verifies:

  GET  /health
  POST /tree/build
  POST /tree/estimate
  POST /solve/lock
  POST /solve/start (202 Accepted)
  GET  /solve/status
  GET  /solve/node?node_id=root&cards=...

Defaults to a tiny river spot with the CPU PCfr engine so the test finishes
quickly and does not require GPU/HIP hardware.
"""

import argparse
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

TINY_BOARD = "2c,7d,9h,As,Kd"
TINY_RANGE_OOP = "AA,KK,QQ,JJ,TT"
TINY_RANGE_IP = "99,88,77,66,55"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_json(url, method="GET", payload=None, timeout=15.0):
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        try:
            parsed = json.loads(body) if body else {}
        except json.JSONDecodeError:
            parsed = {"raw": body}
        return exc.code, parsed


def wait_for_health(base_url, proc, deadline_s=15.0):
    deadline = time.time() + deadline_s
    last_error = None
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"server exited early with code {proc.returncode}")
        try:
            status, body = http_json(base_url + "/health", timeout=2.0)
            if status == 200 and body.get("status") == "ok":
                return body
        except (urllib.error.URLError, OSError) as exc:
            last_error = exc
        time.sleep(0.1)
    raise RuntimeError(f"server did not become healthy: {last_error!r}")


def assert_eq(actual, expected, label):
    if actual != expected:
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")


def check_asymmetric_bets(base_url):
    """OOP and IP must keep independent per-street bet sizes (no overwrite)."""
    # pot=100 so percentage bet sizes (33%, 75%, 100%) map 1:1 to chip amounts.
    build_payload = {
        "board": TINY_BOARD,
        "range_oop": TINY_RANGE_OOP,
        "range_ip": TINY_RANGE_IP,
        "initial_round": 3,
        "engine": "cpu_pcfr",
        "pot": 100.0,
        "effective_stack": 300.0,
        "oop": {"river": {"bet": [33]}},
        "ip": {"river": {"bet": [75, 100]}},
    }
    status, body = http_json(base_url + "/tree/build", "POST", build_payload)
    assert_eq(status, 200, "asymmetric /tree/build HTTP status")
    assert_eq(body.get("status"), "ok", "asymmetric /tree/build status")

    # Root is OOP's decision node: should see only the OOP river bet size.
    status, root_body = http_json(base_url + "/solve/node?node_id=root")
    assert_eq(status, 200, "asymmetric /solve/node root HTTP status")
    root_actions = root_body.get("actions", [])
    root_amounts = [a.get("amount") for a in root_actions]
    print(f"[test_server] asymmetric root (OOP) actions: {root_actions!r}")
    assert any(abs(a - 33.0) < 1.5 for a in root_amounts if isinstance(a, (int, float))), (
        f"OOP root missing ~33% bet: {root_actions!r}"
    )
    assert not any(abs(a - 75.0) < 1.5 or abs(a - 100.0) < 1.5 for a in root_amounts if isinstance(a, (int, float))), (
        f"OOP root unexpectedly saw IP bet sizes: {root_actions!r}"
    )

    # Follow OOP's check to reach IP's decision node.
    check_child = None
    for action in root_actions:
        name = str(action.get("action", "")).lower()
        if "check" in name:
            check_child = action.get("child_node_id")
            break
    assert check_child, f"root has no check action: {root_actions!r}"

    status, ip_body = http_json(base_url + f"/solve/node?node_id={check_child}")
    assert_eq(status, 200, "asymmetric /solve/node IP child HTTP status")
    assert ip_body.get("player") != root_body.get("player"), (
        f"IP child player {ip_body.get('player')} should differ from OOP root {root_body.get('player')}"
    )
    ip_actions = ip_body.get("actions", [])
    ip_amounts = [a.get("amount") for a in ip_actions]
    print(f"[test_server] asymmetric IP child actions: {ip_actions!r}")
    assert any(abs(a - 75.0) < 1.5 for a in ip_amounts if isinstance(a, (int, float))), (
        f"IP child missing ~75% bet: {ip_actions!r}"
    )
    assert any(abs(a - 100.0) < 1.5 for a in ip_amounts if isinstance(a, (int, float))), (
        f"IP child missing ~100% bet: {ip_actions!r}"
    )
    assert not any(abs(a - 33.0) < 1.5 for a in ip_amounts if isinstance(a, (int, float))), (
        f"IP child unexpectedly saw OOP bet size: {ip_actions!r}"
    )
    print("[test_server] asymmetric bet sizes OK")


def check_tree_structure(base_url, expected_board):
    """GET /tree/structure must return a compact recursive tree rooted at ROOT."""
    status, body = http_json(base_url + "/tree/structure")
    assert_eq(status, 200, "/tree/structure HTTP status")
    assert_eq(body.get("board"), expected_board, "/tree/structure board")
    root = body.get("root")
    assert isinstance(root, dict), f"/tree/structure missing root object: {body!r}"
    assert_eq(root.get("node_id"), "ROOT", "/tree/structure root node_id")
    assert_eq(root.get("type"), "action", "/tree/structure root type")

    seen = 0
    visited_nodes = []

    def walk(node):
        nonlocal seen
        seen += 1
        assert seen < 100000, "tree walk exploded"
        assert isinstance(node, dict), f"node is not an object: {node!r}"
        node_type = node.get("type")
        assert node_type in ("action", "chance", "showdown", "terminal"), (
            f"unexpected node type: {node_type!r} in {node!r}"
        )
        assert "node_id" in node, f"node missing node_id: {node!r}"
        assert "round" in node, f"node missing round: {node!r}"
        assert "pot" in node, f"node missing pot: {node!r}"
        if node_type == "action":
            assert "player" in node, f"action node missing player: {node!r}"
            actions = node.get("actions")
            assert isinstance(actions, list) and actions, (
                f"action node missing actions: {node!r}"
            )
            for act in actions:
                assert "action" in act and "amount" in act, f"bad action entry: {act!r}"
                child = act.get("child")
                if child is not None:
                    walk(child)
            visited_nodes.append(node)
        elif node_type == "chance":
            child = node.get("child")
            assert child is not None, f"chance node missing child: {node!r}"
            walk(child)
        # showdown/terminal are leaves

    walk(root)
    root_actions = root.get("actions", [])
    names = [str(a.get("action", "")).upper() for a in root_actions]
    assert any("CHECK" in n or "FOLD" in n for n in names), (
        f"root actions look wrong: {root_actions!r}"
    )
    print(f"[test_server] /tree/structure ok: {seen} nodes, root actions={names!r}")
    return root


def run_smoke(binary, port, engine, iterations, timeout_s):
    base_url = f"http://127.0.0.1:{port}"
    cmd = [
        binary,
        "--server",
        "--bind",
        "127.0.0.1",
        "--port",
        str(port),
        "--mode",
        "holdem",
    ]
    print(f"[test_server] starting: {' '.join(cmd)}")
    # The HIP backend links against libamdhip64, which is not on the default
    # loader path. Prepend the common ROCm lib dirs so the smoke test can run
    # the HIP-linked binary in GPU-less/CI containers.
    env = os.environ.copy()
    rocm_lib_dirs = ["/opt/rocm/lib", "/opt/rocm/core-7.13/lib"]
    existing = [d for d in rocm_lib_dirs if os.path.isdir(d)]
    if existing:
        env["LD_LIBRARY_PATH"] = ":".join(existing + [env.get("LD_LIBRARY_PATH", "")])
    # Capture server output to a temp file rather than a 64 KiB PIPE so verbose
    # GPU/solver logging can never block the server on anon_pipe_write.
    with tempfile.TemporaryFile(mode="w+") as log_file:
        proc = subprocess.Popen(
            cmd,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
        )
        _run_smoke_checks(base_url, proc, log_file, engine, iterations, timeout_s)


def _run_smoke_checks(base_url, proc, log_file, engine, iterations, timeout_s):
    try:
        health = wait_for_health(base_url, proc)
        print(f"[test_server] /health ok: {health!r}")

        build_payload = {
            "board": TINY_BOARD,
            "range_oop": TINY_RANGE_OOP,
            "range_ip": TINY_RANGE_IP,
            "initial_round": 3,
            "engine": engine,
            "pot": 10.0,
            "effective_stack": 90.0,
        }
        status, body = http_json(base_url + "/tree/build", "POST", build_payload)
        assert_eq(status, 200, "/tree/build HTTP status")
        assert_eq(body.get("status"), "ok", "/tree/build status")
        print(f"[test_server] /tree/build ok: {body!r}")

        # /health must expose board + round once a tree exists.
        status, health_body = http_json(base_url + "/health")
        assert_eq(status, 200, "/health after build HTTP status")
        assert "board" in health_body, "/health missing board after /tree/build"
        assert_eq(health_body.get("board"), TINY_BOARD, "/health board")
        assert health_body.get("round") == 3, (
            f"/health round expected 3, got {health_body.get('round')!r}"
        )

        # /tree/structure must return the compact recursive tree.
        check_tree_structure(base_url, TINY_BOARD)

        estimate_payload = {"engine": engine}
        status, body = http_json(base_url + "/tree/estimate", "POST", estimate_payload)
        assert_eq(status, 200, "/tree/estimate HTTP status")
        assert "system_ram_gb" in body, "/tree/estimate missing system_ram_gb"
        assert "fits" in body, "/tree/estimate missing fits"
        if engine == "gpu_hip":
            assert "total_gb" in body, "/tree/estimate missing total_gb"
            assert body.get("total_gb", 0) > 0, "/tree/estimate total_gb must be > 0"
        else:
            assert "cpu_gb" in body, "/tree/estimate missing cpu_gb"
            assert body.get("cpu_gb", 0) > 0, "/tree/estimate cpu_gb must be > 0"
        print(f"[test_server] /tree/estimate ok: {body!r}")

        # Asymmetric OOP vs IP bet sizes must be preserved independently.
        check_asymmetric_bets(base_url)

        # Rebuild the default tree for the rest of the smoke flow.
        status, body = http_json(base_url + "/tree/build", "POST", build_payload)
        assert_eq(status, 200, "rebuilt /tree/build HTTP status")
        assert_eq(body.get("status"), "ok", "rebuilt /tree/build status")

        # Pre-solve node browsing: /solve/node must work right after /tree/build,
        # before /solve/start, and report is_presolve with non-empty combos.
        status, presolve_body = http_json(base_url + "/solve/node?node_id=root")
        assert_eq(status, 200, "pre-solve /solve/node HTTP status")
        assert presolve_body.get("is_presolve") is True, (
            f"pre-solve /solve/node missing is_presolve: {presolve_body.get('is_presolve')!r}"
        )
        assert len(presolve_body.get("combos", [])) > 0, "pre-solve /solve/node empty combos"
        assert presolve_body.get("strategy") is not None, "pre-solve /solve/node missing strategy"
        print(
            f"[test_server] pre-solve /solve/node ok: {len(presolve_body.get('combos', []))} combos"
        )

        # Query parsing: multiple '&' params, comma-separated cards, URL encoding.
        status, node_body = http_json(
            base_url + "/solve/node?node_id=root&cards=As%2CAd"
        )
        assert_eq(status, 200, "/solve/node query HTTP status")
        assert_eq(str(node_body.get("node_id", "")).lower(), "root", "/solve/node query node_id")

        # Per-combo lock mask: strategy is action_count * range_size, mask is range_size.
        combos = node_body.get("combos", [])
        actions = node_body.get("actions", [])
        if combos and actions:
            range_size = len(combos)
            action_count = len(actions)
            strategy = [1.0 / action_count] * (action_count * range_size)
            mask = [True] * range_size
            lock_payload = {
                "node_id": "root",
                "deal_index": 0,
                "strategy": strategy,
                "mask": mask,
            }
            status, lock_body = http_json(base_url + "/solve/lock", "POST", lock_payload)
            assert_eq(status, 200, "/solve/lock HTTP status")
            assert_eq(lock_body.get("status"), "ok", "/solve/lock status")
            print(f"[test_server] /solve/lock ok: {lock_body!r}")
        else:
            print("[test_server] /solve/lock skipped: root node has no combos/actions")

        solve_payload = {
            "engine": engine,
            "iterations": iterations,
            "accuracy": 0.5,
            "log_interval": 1,
            "threads": 1,
        }
        status, body = http_json(base_url + "/solve/start", "POST", solve_payload)
        assert_eq(status, 202, "/solve/start HTTP status")
        assert_eq(body.get("status"), "started", "/solve/start status")
        print(f"[test_server] /solve/start ok (202): {body!r}")

        deadline = time.time() + timeout_s
        final_status = None
        live_node_checked = False
        while time.time() < deadline:
            status, body = http_json(base_url + "/solve/status")
            assert_eq(status, 200, "/solve/status HTTP status")
            assert isinstance(body.get("elapsed_ms"), (int, float)), (
                f"/solve/status missing elapsed_ms: {body!r}"
            )
            state = body.get("state")
            if state == "solving" and not live_node_checked:
                # Querying /solve/node while solving must not return 409.
                live_node_checked = True
                live_status, live_node_body = http_json(base_url + "/solve/node?node_id=root")
                assert_eq(live_status, 200, "live /solve/node during solving HTTP status")
                print(
                    f"[test_server] live /solve/node during solving ok: "
                    f"is_solving={live_node_body.get('is_solving')!r}"
                )
            if state in ("solved", "error"):
                final_status = body
                break
            time.sleep(0.2)
        assert final_status is not None, "/solve/status produced no response"
        assert_eq(final_status.get("state"), "solved", "/solve/status final state")
        assert final_status.get("elapsed_ms", 0) > 0, (
            f"/solve/status elapsed_ms must be > 0 after solve: {final_status.get('elapsed_ms')!r}"
        )
        print(f"[test_server] /solve/status ok: {final_status!r}")

        # /gpu/status must report vram_used_gb when HIP devices are present.
        status, gpu_body = http_json(base_url + "/gpu/status")
        assert_eq(status, 200, "/gpu/status HTTP status")
        for dev in gpu_body.get("devices", []):
            if "vram_total_gb" in dev:
                assert "vram_used_gb" in dev, (
                    f"/gpu/status device missing vram_used_gb: {dev!r}"
                )
                assert dev.get("vram_used_gb", 0) >= 0, (
                    f"/gpu/status vram_used_gb must be >= 0: {dev.get('vram_used_gb')!r}"
                )
        print(f"[test_server] /gpu/status ok: {gpu_body.get('available')!r}")

        status, body = http_json(base_url + "/solve/node")
        assert_eq(status, 200, "/solve/node HTTP status")
        assert "type" in body, "/solve/node missing type"
        assert "strategy" in body, "/solve/node missing strategy"
        print(f"[test_server] /solve/node ok: type={body.get('type')}")

        # ---- Live solver log ring buffer ----------------------------------
        status, logs_body = http_json(base_url + "/solve/logs")
        assert_eq(status, 200, "GET /solve/logs HTTP status")
        assert isinstance(logs_body.get("lines"), list), "/solve/logs missing lines list"
        assert "next_seq" in logs_body, "/solve/logs missing next_seq"
        print(f"[test_server] /solve/logs ok: {len(logs_body['lines'])} lines")

        status, clear_body = http_json(base_url + "/solve/logs/clear", "POST", {})
        assert_eq(status, 200, "POST /solve/logs/clear HTTP status")
        assert_eq(clear_body.get("status"), "ok", "/solve/logs/clear status")
        assert "next_seq" in clear_body, "/solve/logs/clear missing next_seq"
        print(f"[test_server] /solve/logs/clear ok: {clear_body!r}")

        # ---- Compact saved solves export/import round-trip ----------------
        status, export_body = http_json(base_url + "/solve/export", "POST", {}, timeout=60.0)
        assert_eq(status, 200, "POST /solve/export HTTP status")
        assert_eq(export_body.get("status"), "ok", "/solve/export status")
        blob_b64 = export_body.get("blob_b64")
        config_text = export_body.get("config_text")
        assert isinstance(blob_b64, str) and blob_b64, "/solve/export missing blob_b64"
        assert isinstance(config_text, str) and config_text, "/solve/export missing config_text"
        assert export_body.get("size_bytes", 0) > 0, "/solve/export size_bytes must be > 0"
        base64.b64decode(blob_b64)
        print(f"[test_server] /solve/export ok: {export_body.get('size_bytes')} bytes")

        status, pre_import_body = http_json(base_url + "/solve/node")
        assert_eq(status, 200, "/solve/node pre-import HTTP status")
        pre_import_strategy = pre_import_body.get("strategy")

        import_payload = {"blob_b64": blob_b64, "config_text": config_text}
        status, import_body = http_json(
            base_url + "/solve/import", "POST", import_payload, timeout=60.0
        )
        assert_eq(status, 200, "POST /solve/import HTTP status")
        assert_eq(import_body.get("status"), "ok", "/solve/import status")
        assert "board" in import_body, "/solve/import missing board"
        assert "round" in import_body, "/solve/import missing round"
        assert "exploitability" in import_body, "/solve/import missing exploitability"
        print(f"[test_server] /solve/import ok: {import_body!r}")

        status, post_import_body = http_json(base_url + "/solve/node")
        assert_eq(status, 200, "/solve/node post-import HTTP status")
        post_import_strategy = post_import_body.get("strategy")
        assert post_import_strategy is not None, "/solve/node post-import missing strategy"

        def _flatten(values):
            out = []
            for item in values:
                if isinstance(item, list):
                    out.extend(_flatten(item))
                elif isinstance(item, (int, float)):
                    out.append(float(item))
            return out

        if pre_import_strategy is not None:
            pre_flat = _flatten(pre_import_strategy)
            post_flat = _flatten(post_import_strategy)
            assert_eq(len(post_flat), len(pre_flat), "/solve/node strategy length after import")
            for idx, (a, b) in enumerate(zip(pre_flat, post_flat)):
                assert abs(a - b) < 1e-4, (
                    f"/solve/node strategy mismatch after import at {idx}: {a!r} vs {b!r}"
                )
        print("[test_server] /solve/import strategy round-trip ok")

        print("[test_server] SMOKE TEST PASSED")
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        log_file.seek(0)
        output = log_file.read()
        log_file.close()
        if output:
            print("[test_server] server output (tail):")
            print(output[-2000:])


def main():
    parser = argparse.ArgumentParser(description="Smoke test the headless solver HTTP server")
    parser.add_argument(
        "--binary",
        default=os.path.join("build", "GPUPokerSolver"),
        help="Path to the GPUPokerSolver binary",
    )
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 = ephemeral)")
    parser.add_argument("--engine", default="cpu_pcfr", help="Solver engine (default: cpu_pcfr)")
    parser.add_argument("--iterations", type=int, default=20, help="Iterations to run")
    parser.add_argument("--timeout", type=float, default=120.0, help="Solve timeout in seconds")
    args = parser.parse_args()

    if not os.path.exists(args.binary):
        print(
            f"[test_server] binary not found: {args.binary} (pass --binary)",
            file=sys.stderr,
        )
        return 1

    port = args.port or free_port()
    try:
        run_smoke(args.binary, port, args.engine, args.iterations, args.timeout)
    except Exception as exc:  # noqa: BLE001
        print(f"[test_server] FAILED: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
