"""Headless precision benchmark & regression harness for the HIP CFR solver.

Drives the built ``build/GPUPokerSolver -c`` binary with a small deterministic
Hold'em spot across every precision preset (fp32 / bf16 / fp16 / mixed_fp8 /
fp8) plus a large-pot BF16-vs-FP32 sanity spot, then asserts:

  * zero NaN/Inf in exploitability / EVs (big tournament pots must not overflow)
  * exploitability stays reasonably close to the FP32 baseline
  * predicted VRAM strictly decreases: bf16/fp16 < fp32, mixed_fp8/fp8 < fp16

``--json`` emits a flat dict of numeric metrics on stdout (consumed by the
``metrics`` collector in ``.cerebral/verify.json``). The process exits non-zero
on any regression, NaN/Inf or crash. If no GPU / no built binary is available it
reports a structured ``*_available`` metric and exits 0 (skip, not fail).
"""

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

PRESETS = ["fp32", "bf16", "fp16", "mixed_fp8", "fp8"]

# Deterministic small Hold'em spot (turn -> fast tree). Fixed ranges/board/bet
# sizes so every preset exercises the exact same game tree.
SMALL_SPOT = """set_pot 50
set_effective_stack 200
set_board Qs,Jh,2h,7c
set_range_oop QQ,JJ,TT,99,88,77,66,55,44,33,22,AK,AQs,AQo,AJs,KQs,KQo,QJs,JTs,T9s,98s,87s,76s
set_range_ip QQ,JJ,TT,99,88,77,66,55,AK,AQs,AQo,AJs,AJo,ATs,KQs,KQo,KJs,QJs,JTs,T9s,98s,87s,76s,65s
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
set_thread_num 4
set_accuracy 0.0
set_max_iteration 60
set_print_interval 100000
set_use_isomorphism 1
set_solver gpu_hip
set_gpu_mode single
"""

# Large-pot sanity spot: pot=100,000 / stack=200,000 (typical deep MTT chips).
# FP16 overflows above 65,504 here; BF16 must stay finite.
BIGPOT_SPOT = """set_pot 100000
set_effective_stack 200000
set_board Qs,Jh,2h,7c
set_range_oop QQ,JJ,TT,99,88,77,66,55,AK,AQs,KQs,QJs,JTs,T9s
set_range_ip QQ,JJ,TT,99,88,77,66,55,AK,AQs,KQs,QJs,JTs,T9s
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
set_thread_num 4
set_accuracy 0.0
set_max_iteration 30
set_print_interval 100000
set_use_isomorphism 1
set_solver gpu_hip
set_gpu_mode single
"""

TOTAL_EXPLOIT_RE = re.compile(r"Total exploitability\s+([-+0-9.eE]+|nan|inf|-inf)\s+precent")
VRAM_RE = re.compile(r"ESTIMATED TOTAL DEMAND:\s+([0-9.]+)\s+MB")


def find_binary(repo_root):
    """Locate the built solver binary (``GPUPokerSolver`` first, then legacy
    ``TexasSolverGui`` names as secondary fallbacks)."""
    candidates = [
        os.path.join(repo_root, "build", "GPUPokerSolver"),
        os.path.join(repo_root, "build-ci", "GPUPokerSolver"),
        os.path.join(repo_root, "GPUPokerSolver"),
        os.path.join(repo_root, "build", "TexasSolverGui"),
        os.path.join(repo_root, "build-ci", "TexasSolverGui"),
        os.path.join(repo_root, "TexasSolverGui"),
    ]
    for c in candidates:
        if os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return shutil.which("GPUPokerSolver") or shutil.which("TexasSolverGui")


def detect_gpu():
    """Best-effort GPU detection (rocm-smi / rocminfo). Missing GPU => skip."""
    if os.environ.get("BENCH_PRECISION_FORCE_CPU"):
        return False
    for cmd in (["rocm-smi", "--showproductname"], ["rocminfo"]):
        if shutil.which(cmd[0]):
            try:
                out = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=30)
                if out.returncode == 0 and out.stdout.strip():
                    return True
            except (OSError, subprocess.SubprocessError):
                continue
    return False


def run_preset(binary, repo_root, spot, preset, iterations):
    """Run a single preset, return (exploitability, vram_mb, solve_ms, stdout)."""
    script = spot + f"set_precision {preset}\nset_max_iteration {iterations}\nstart_solve\n"
    fd, path = tempfile.mkstemp(prefix=f"bench_prec_{preset}_", suffix=".txt")
    with os.fdopen(fd, "w") as f:
        f.write(script)
    env = os.environ.copy()
    rocm_lib = "/opt/rocm/core-7.13/lib"
    if os.path.isdir(rocm_lib):
        env["LD_LIBRARY_PATH"] = rocm_lib + ":" + env.get("LD_LIBRARY_PATH", "")
    t0 = time.time()
    try:
        res = subprocess.run(
            [binary, "-c", "-r", os.path.join(repo_root, "src", "resources"), "-i", path],
            check=False, capture_output=True, text=True, timeout=900, env=env,
            cwd=repo_root,
        )
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    solve_ms = (time.time() - t0) * 1000.0
    combined = (res.stdout or "") + "\n" + (res.stderr or "")

    expl = None
    vram = None
    for m in TOTAL_EXPLOIT_RE.finditer(combined):
        try:
            expl = float(m.group(1))
        except ValueError:
            expl = float("nan")
    for m in VRAM_RE.finditer(combined):
        try:
            vram = float(m.group(1))
        except ValueError:
            pass

    if res.returncode != 0 and expl is None:
        raise RuntimeError(
            f"preset '{preset}' crashed (rc={res.returncode}); tail:\n{combined[-1500:]}"
        )
    if expl is None:
        raise RuntimeError(f"preset '{preset}' produced no exploitability; tail:\n{combined[-1500:]}")
    if vram is None:
        raise RuntimeError(f"preset '{preset}' produced no VRAM estimate; tail:\n{combined[-1500:]}")
    return expl, vram, solve_ms, combined


def is_finite(x):
    return x is not None and isinstance(x, (int, float)) and math.isfinite(x)


def main():
    ap = argparse.ArgumentParser(description="HIP precision accuracy/VRAM/speed benchmark")
    ap.add_argument("--json", action="store_true", help="emit flat JSON metrics on stdout")
    ap.add_argument("--iterations", type=int, default=60, help="CFR iterations per preset")
    ap.add_argument("--bigpot-iterations", type=int, default=30)
    ap.add_argument("--exploit-tolerance-pct", type=float, default=200.0,
                    help="max allowed exploitability delta vs FP32, percent of FP32 value (or absolute when FP32~0)")
    ap.add_argument("--binary", default=None, help="path to GPUPokerSolver binary")
    args = ap.parse_args()

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    metrics = {}
    failures = []

    def emit(ok):
        metrics["bench_precision_ok"] = 1.0 if ok else 0.0
        if args.json:
            print(json.dumps(metrics, sort_keys=True))
        else:
            print("== Precision benchmark metrics ==")
            for k in sorted(metrics):
                print(f"  {k}: {metrics[k]}")
        return 0 if ok else 1

    binary = args.binary or find_binary(repo_root)
    if not binary:
        sys.stderr.write("bench_precision: no built GPUPokerSolver binary found; skipping.\n")
        metrics["bench_precision_available"] = 0.0
        return emit(True)

    if not detect_gpu():
        sys.stderr.write("bench_precision: no AMD GPU detected; skipping.\n")
        metrics["bench_precision_available"] = 0.0
        return emit(True)

    metrics["bench_precision_available"] = 1.0

    results = {}
    for preset in PRESETS:
        try:
            expl, vram, ms, _ = run_preset(binary, repo_root, SMALL_SPOT, preset, args.iterations)
        except Exception as exc:  # noqa: BLE001
            failures.append(f"{preset}: {exc}")
            metrics[f"{preset}_exploitability"] = float("nan")
            metrics[f"{preset}_vram_mb"] = float("nan")
            metrics[f"{preset}_solve_ms"] = float("nan")
            continue
        results[preset] = (expl, vram, ms)
        metrics[f"{preset}_exploitability"] = expl
        metrics[f"{preset}_vram_mb"] = vram
        metrics[f"{preset}_solve_ms"] = ms
        if not is_finite(expl):
            failures.append(f"{preset}: non-finite exploitability {expl}")
        if not is_finite(vram):
            failures.append(f"{preset}: non-finite VRAM {vram}")

    # Large-pot BF16 vs FP32 sanity spot.
    for preset in ("fp32", "bf16"):
        try:
            expl, vram, ms, _ = run_preset(binary, repo_root, BIGPOT_SPOT, preset, args.bigpot_iterations)
        except Exception as exc:  # noqa: BLE001
            failures.append(f"bigpot {preset}: {exc}")
            metrics[f"{preset}_bigpot_exploitability"] = float("nan")
            continue
        metrics[f"{preset}_bigpot_exploitability"] = expl
        if not is_finite(expl):
            failures.append(f"bigpot {preset}: non-finite exploitability {expl}")

    # ---- Assertions ----
    fp32 = results.get("fp32")
    if fp32 is None:
        failures.append("fp32 baseline missing; cannot validate regressions")
    else:
        fp32_expl, fp32_vram, _ = fp32
        tol = args.exploit_tolerance_pct
        for preset in ("bf16", "fp16", "mixed_fp8", "fp8"):
            r = results.get(preset)
            if r is None:
                continue
            expl, vram, _ = r
            if not is_finite(expl):
                continue
            if abs(fp32_expl) > 1e-6:
                delta_pct = abs(expl - fp32_expl) / abs(fp32_expl) * 100.0
                metrics[f"{preset}_exploit_delta_pct"] = delta_pct
                if delta_pct > tol:
                    failures.append(
                        f"{preset}: exploitability {expl:.6g} diverges from fp32 {fp32_expl:.6g} "
                        f"({delta_pct:.1f}% > {tol:.1f}%)"
                    )
            else:
                if abs(expl) > 1e-3:
                    failures.append(f"{preset}: exploitability {expl:.6g} vs fp32 ~0")

        for preset in ("bf16", "fp16"):
            r = results.get(preset)
            if r and is_finite(r[1]) and is_finite(fp32_vram):
                if not (r[1] < fp32_vram):
                    failures.append(f"{preset} VRAM {r[1]:.3f}MB not < fp32 {fp32_vram:.3f}MB")
                metrics[f"{preset}_vram_savings_pct"] = (1.0 - r[1] / fp32_vram) * 100.0 if fp32_vram else 0.0
        fp16 = results.get("fp16")
        if fp16 and is_finite(fp16[1]):
            fp16_vram = fp16[1]
            for preset in ("mixed_fp8", "fp8"):
                r = results.get(preset)
                if r and is_finite(r[1]):
                    if not (r[1] < fp16_vram):
                        failures.append(f"{preset} VRAM {r[1]:.3f}MB not < fp16 {fp16_vram:.3f}MB")
                    metrics[f"{preset}_vram_savings_pct"] = (1.0 - r[1] / fp32_vram) * 100.0 if fp32_vram else 0.0

    bp_fp32 = metrics.get("fp32_bigpot_exploitability")
    bp_bf16 = metrics.get("bf16_bigpot_exploitability")
    if is_finite(bp_fp32) and is_finite(bp_bf16):
        if abs(bp_fp32) > 1e-6:
            metrics["bf16_bigpot_delta_pct"] = abs(bp_bf16 - bp_fp32) / abs(bp_fp32) * 100.0
        else:
            metrics["bf16_bigpot_delta_pct"] = abs(bp_bf16 - bp_fp32)

    if failures:
        for f in failures:
            sys.stderr.write(f"bench_precision FAIL: {f}\n")
        return emit(False)
    return emit(True)


if __name__ == "__main__":
    sys.exit(main())
