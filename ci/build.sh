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
# qmake discovery order (first match wins):
#   1. Explicit QMAKE=... (must exist; no silent fallback)
#   2. qmake already on PATH (e.g. GoCD agent /opt/Qt/*/gcc_64/bin)
#   3. Common Qt prefixes, searched in this order (first executable wins):
#        $HOME/Qt/*/gcc_64/bin/qmake
#        /opt/Qt/*/gcc_64/bin/qmake
#        /mnt/*/Qt/*/gcc_64/bin/qmake       (Qt on mounted external drives)
#        /media/*/Qt/*/gcc_64/bin/qmake     (Qt on auto-mounted media)
#        /usr/lib/qt6/bin/qmake
#        /usr/bin/qmake6
#      Within each globbed group the highest version sorts last, so the last
#      executable match in a group is used; the first group that yields any
#      executable match wins over later groups.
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

log() { printf '\n=== %s ===\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

log "Toolchain"
if [ -n "${QMAKE:-}" ]; then
    # Explicit QMAKE=... is honored exactly; fail loudly, never fall back.
    command -v "${QMAKE}" >/dev/null 2>&1 \
        || die "QMAKE=${QMAKE} not found or not executable (pass QMAKE=/path/to/qmake)"
    QMAKE_BIN="${QMAKE}"
elif command -v qmake >/dev/null 2>&1; then
    QMAKE_BIN="$(command -v qmake)"
else
    # Non-interactive SSH (GoCD build-ssh) often lacks qmake on PATH; discover
    # a Qt install under common prefixes, preferring the highest version.
    QMAKE_BIN=""
    # nullglob keeps unmatched globs from expanding to a literal pattern; the
    # [ -x ] guard then skips non-executables safely under `set -euo pipefail`.
    shopt -s nullglob
    for candidate in \
        ${HOME:+"${HOME}"/Qt/*/gcc_64/bin/qmake} \
        /opt/Qt/*/gcc_64/bin/qmake \
        /mnt/*/Qt/*/gcc_64/bin/qmake \
        /media/*/Qt/*/gcc_64/bin/qmake \
        /usr/lib/qt6/bin/qmake \
        /usr/bin/qmake6; do
        [ -x "${candidate}" ] && QMAKE_BIN="${candidate}" && break
    done
    shopt -u nullglob
    [ -n "${QMAKE_BIN}" ] \
        || die "qmake not found (install Qt 6, or pass QMAKE=/path/to/qmake)"
fi
echo "Using qmake: ${QMAKE_BIN}"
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
