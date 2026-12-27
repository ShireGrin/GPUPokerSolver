"""Regression & equivalence test for GPU Buffer Aliasing + Adaptive Turn-Chunking.

Drives ``build/GPUPokerSolver -c`` on a deterministic flop Hold'em spot in both
``fp32`` and ``fp16`` with ``GPUPOKER_TURN_CHUNKS=1``, ``4``, and ``7`` (plus
``auto``), asserting:
  * zero NaN/Inf in exploitability
  * K=4 and K=7 exploitability matches K=1 within < 0.1% relative error
  * estimated VRAM strictly decreases: K=7 < K=4 < K=1
"""

import argparse
import math
import os
import re
import subprocess
import sys
import tempfile
import time

FLOP_SPOT = """set_pot 40
set_effective_stack 120
set_board 7h,4d,As
set_range_oop AA,KK,QQ,JJ,TT,AKs,AQs,KQs,77,44
set_range_ip AA,KK,QQ,JJ,TT,99,AKs,AQs,AJs,KQs,87s
set_bet_sizes oop,flop,bet,50
set_bet_sizes oop,flop,allin
set_bet_sizes ip,flop,bet,50
set_bet_sizes ip,flop,allin
set_bet_sizes oop,turn,bet,50
set_bet_sizes oop,turn,allin
set_bet_sizes ip,turn,bet,50
set_bet_sizes ip,turn,allin
set_bet_sizes oop,river,bet,50
set_bet_sizes oop,river,allin
set_bet_sizes ip,river,bet,50
set_bet_sizes ip,river,allin
set_allin_threshold 0.67
build_tree
set_thread_num 8
set_accuracy 0.0
set_max_iteration 30
set_print_interval 100000
set_use_isomorphism 1
set_solver gpu_hip
set_gpu_mode single
"""

RE_EXPL = re.compile(r"Total exploitability\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+|nan|inf))\s+precent", re.I)
RE_VRAM_MB = re.compile(r"ESTIMATED TOTAL DEMAND:\s+([0-9.]+)\s+MB")
RE_CHUNK_K = re.compile(r"Turn Chunk K:\s+(\d+)")


def run_case(binary: str, resource_dir: str, preset: str, chunks: str, timeout_s: float) -> dict:
    script = FLOP_SPOT + f"set_precision {preset}\nstart_solve\n"
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as tf:
        tf.write(script)
        script_path = tf.name

    env = os.environ.copy()
    env["GPUPOKER_TURN_CHUNKS"] = chunks
    env["GPUPOKER_MULTI_GPU"] = "0"
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            [binary, "-c", "-r", resource_dir, "-i", script_path],
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout_s,
        )
    finally:
        if os.path.exists(script_path):
            os.remove(script_path)

    elapsed_ms = (time.monotonic() - t0) * 1000.0
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0:
        raise RuntimeError(
            f"Solver failed for preset={preset} chunks={chunks} rc={proc.returncode}:\n{combined[-2000:]}"
        )

    expl_matches = RE_EXPL.findall(combined)
    vram_matches = RE_VRAM_MB.findall(combined)
    k_matches = RE_CHUNK_K.findall(combined)
    if not expl_matches or not vram_matches or not k_matches:
        raise RuntimeError(
            f"Missing expected output markers for preset={preset} chunks={chunks}:\n{combined[-2000:]}"
        )

    expl = float(expl_matches[-1])
    vram_mb = float(vram_matches[-1])
    actual_k = int(k_matches[-1])
    if not math.isfinite(expl) or expl < 0.0:
        raise AssertionError(f"Non-finite or negative exploitability ({expl}) for preset={preset} chunks={chunks}")
    return {
        "preset": preset,
        "requested_chunks": chunks,
        "actual_k": actual_k,
        "exploitability": expl,
        "vram_mb": vram_mb,
        "elapsed_ms": elapsed_ms,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify turn-chunking equivalence & VRAM savings")
    parser.add_argument("--binary", default=os.path.join("build", "GPUPokerSolver"))
    parser.add_argument("--resource-dir", default="")
    parser.add_argument("--timeout", type=float, default=180.0)
    args = parser.parse_args()

    if not os.path.exists(args.binary):
        print(f"[test_turn_chunking] binary not found: {args.binary}", file=sys.stderr)
        return 1

    resource_dir = args.resource_dir
    if not resource_dir:
        for cand in ("src/resources", "resources", "build/resources"):
            if os.path.isdir(os.path.join(cand, "compairer")):
                resource_dir = cand
                break
        if not resource_dir:
            resource_dir = "src/resources"

    for preset in ("fp32", "fp16", "bf16", "fp8"):
        results = {}
        for k_str in ("1", "4", "7"):
            res = run_case(args.binary, resource_dir, preset, k_str, args.timeout)
            results[int(k_str)] = res
            print(
                f"[test_turn_chunking] preset={preset:4s} K={res['actual_k']} "
                f"expl={res['exploitability']:.6f}% vram={res['vram_mb']:.2f} MB "
                f"time={res['elapsed_ms']:.0f} ms"
            )
            if res["actual_k"] != int(k_str):
                raise AssertionError(f"Expected K={k_str}, got K={res['actual_k']}")

        base_expl = results[1]["exploitability"]
        tol_pct = 0.5 if preset == "fp8" else 0.1
        for k in (4, 7):
            rel_diff_pct = abs(results[k]["exploitability"] - base_expl) / max(abs(base_expl), 1e-6) * 100.0
            print(f"[test_turn_chunking] preset={preset:4s} K={k} vs K=1 rel_diff={rel_diff_pct:.5f}%")
            if rel_diff_pct > tol_pct:
                raise AssertionError(
                    f"preset={preset} K={k} exploitability drifted by {rel_diff_pct:.4f}% "
                    f"({results[k]['exploitability']} vs {base_expl})"
                )

        if not (results[7]["vram_mb"] < results[4]["vram_mb"] < results[1]["vram_mb"]):
            raise AssertionError(
                f"Expected strict VRAM reduction K=7 < K=4 < K=1 for {preset}, got "
                f"{results[7]['vram_mb']:.2f} / {results[4]['vram_mb']:.2f} / {results[1]['vram_mb']:.2f} MB"
            )

    auto_res = run_case(args.binary, resource_dir, "fp16", "auto", args.timeout)
    print(
        f"[test_turn_chunking] preset=fp16 auto -> K={auto_res['actual_k']} "
        f"expl={auto_res['exploitability']:.6f}% vram={auto_res['vram_mb']:.2f} MB"
    )
    print("[test_turn_chunking] ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
