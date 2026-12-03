#!/usr/bin/env bash
#
# Out-of-source qmake build for GPUPokerSolver.
#
# Usage:
#   bash ci/build.sh                                  # build into ./build, all cores
#   JOBS=4 bash ci/build.sh                           # limit parallelism (RAM-constrained CI)
#   BUILD_DIR=/tmp/gps-build bash ci/build.sh         # build somewhere else
#   CLEAN=1 bash ci/build.sh                          # wipe the build dir first
#   QMAKE=/opt/Qt/6.11.3/gcc_64/bin/qmake bash ci/build.sh
#
# The project is developed against Qt 6.11. A Qt5 qmake is only warned about
# (not rejected) so the mismatch is loud in CI logs instead of silently
# producing a differently-linked binary.
#
# The CUDA and HIP solver backends are opt-in in GPUPokerSolver.pro:
#   system(which nvcc > /dev/null 2>&1)  -> DEFINES += USE_GPU_CUDA
#   system(test -f /opt/rocm/bin/hipcc)  -> DEFINES += USE_GPU_HIP
# This script reports which of them the build will pick, because a "green" build
# with both disabled compiles a CPU-only solver and that should be visible.
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${BUILD_DIR:-${REPO_ROOT}/build}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 2)}"
QMAKE_BIN="${QMAKE:-qmake}"

log() { printf '\n=== %s ===\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

log "Toolchain"
command -v "${QMAKE_BIN}" >/dev/null 2>&1 \
    || die "${QMAKE_BIN} not found (install Qt 6, or pass QMAKE=/path/to/qmake)"
"${QMAKE_BIN}" -v
g++ --version | head -n 1

QT_VERSION="$("${QMAKE_BIN}" -query QT_VERSION)"
QT_MAJOR="${QT_VERSION%%.*}"
echo "Qt version: ${QT_VERSION}"
case "${QT_MAJOR}" in
    6) ;;
    5) warn "qmake reports Qt ${QT_VERSION}; this project is developed against Qt 6.11" ;;
    *) die "Unsupported Qt major version: ${QT_MAJOR}" ;;
esac

if command -v nvcc >/dev/null 2>&1; then
    nvcc --version | tail -n 2
    echo "CUDA solver: ENABLED (nvcc on PATH => .pro adds CudaKernels.cu / USE_GPU_CUDA)"
else
    echo "CUDA solver: disabled (no nvcc => CudaKernels.cu is not compiled)"
fi

if [ -x /opt/rocm/bin/hipcc ]; then
    echo "HIP solver: ENABLED (/opt/rocm/bin/hipcc present => USE_GPU_HIP)"
else
    echo "HIP solver: disabled (no /opt/rocm/bin/hipcc)"
fi

if [ "${CLEAN:-0}" = "1" ]; then
    log "Cleaning ${BUILD_DIR}"
    rm -rf "${BUILD_DIR}"
fi

mkdir -p "${BUILD_DIR}"
cd "${BUILD_DIR}"

log "qmake"
"${QMAKE_BIN}" "${REPO_ROOT}/GPUPokerSolver.pro"

log "make -j${JOBS}"
make -j"${JOBS}"

log "Build finished"
if [ -x "${BUILD_DIR}/GPUPokerSolver" ]; then
    ls -l "${BUILD_DIR}/GPUPokerSolver"
else
    die "expected binary ${BUILD_DIR}/GPUPokerSolver was not produced"
fi
