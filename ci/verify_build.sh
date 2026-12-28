#!/usr/bin/env bash
#
# Path-aware, CPU-throttled build verification for GoCD master pipelines.
#
# - Caps make parallelism (default JOBS=8) and runs under `nice -n 15` so
#   background CI builds never starve the desktop/browser.
# - Skips the heavy C++/CUDA/HIP build when no C++/build files changed since
#   the last verified C++ build (tracked in build-ci/.last_cpp_commit) and
#   build-ci/GPUPokerSolver already exists.
# - Verifies web/ (npm ci && npm run build) and companion/ (py_compile)
#   whenever their files changed (or on initial/shallow checkouts).
#
# Usage:
#   bash ci/verify_build.sh
#   JOBS=8 FORCE_CPP_BUILD=1 bash ci/verify_build.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

JOBS="${JOBS:-8}"
FORCE_CPP_BUILD="${FORCE_CPP_BUILD:-0}"
STAMP_FILE="${REPO_ROOT}/build-ci/.last_cpp_commit"
NICE_CMD=()
if command -v nice >/dev/null 2>&1; then
    NICE_CMD=(nice -n 15)
fi

log() { printf '\n=== %s ===\n' "$*"; }

# Diff range for C++ change detection: since last verified C++ build if known,
# otherwise HEAD~1..HEAD.
CPP_BASE=""
if [ -f "${STAMP_FILE}" ]; then
    CANDIDATE="$(tr -d '[:space:]' < "${STAMP_FILE}")"
    if [ -n "${CANDIDATE}" ] && git cat-file -e "${CANDIDATE}^{commit}" 2>/dev/null; then
        CPP_BASE="${CANDIDATE}"
    fi
fi
if [ -z "${CPP_BASE}" ] && git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
    CPP_BASE="HEAD~1"
fi

CPP_CHANGED=""
if [ -n "${CPP_BASE}" ]; then
    CPP_CHANGED="$(git diff --name-only "${CPP_BASE}" HEAD 2>/dev/null || true)"
fi

HEAD_CHANGED=""
if git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
    HEAD_CHANGED="$(git diff --name-only HEAD~1 HEAD 2>/dev/null || true)"
fi

should_build_cpp=0
should_build_web=0
should_check_companion=0

if [ "${FORCE_CPP_BUILD}" = "1" ] || [ -z "${CPP_BASE}" ] || [ ! -x "${REPO_ROOT}/build-ci/GPUPokerSolver" ]; then
    should_build_cpp=1
elif printf '%s\n' "${CPP_CHANGED}" | grep -Eq '^(src/|include/|GPUPokerSolver\.pro$|ci/|scripts/generate_cuda\.py$)'; then
    should_build_cpp=1
fi

if [ -z "${HEAD_CHANGED}" ]; then
    should_build_web=1
    should_check_companion=1
else
    if printf '%s\n' "${HEAD_CHANGED}" | grep -Eq '^web/'; then
        should_build_web=1
    fi
    if printf '%s\n' "${HEAD_CHANGED}" | grep -Eq '^companion/'; then
        should_check_companion=1
    fi
fi

if [ "${should_build_cpp}" = "1" ]; then
    log "C++ build (JOBS=${JOBS}, nice -n 15)"
    mkdir -p "${REPO_ROOT}/build-ci"
    (
        cd "${REPO_ROOT}/build-ci"
        "${NICE_CMD[@]}" qmake "${REPO_ROOT}/GPUPokerSolver.pro"
        "${NICE_CMD[@]}" make -j"${JOBS}"
    )
    git rev-parse HEAD > "${STAMP_FILE}" 2>/dev/null || true
else
    log "Skipping C++ build (no C++ changes since ${CPP_BASE:0:7}; existing build-ci/GPUPokerSolver present)"
fi

if [ "${should_build_web}" = "1" ]; then
    log "Web UI build (npm ci && npm run build)"
    (
        cd "${REPO_ROOT}/web"
        "${NICE_CMD[@]}" npm ci
        "${NICE_CMD[@]}" npm run build
    )
fi

if [ "${should_check_companion}" = "1" ]; then
    log "Companion Python syntax check"
    (
        export PYTHONPYCACHEPREFIX
        PYTHONPYCACHEPREFIX="$(mktemp -d)"
        trap 'rm -rf "${PYTHONPYCACHEPREFIX}"' EXIT
        find "${REPO_ROOT}/companion" -name '*.py' -not -path '*/.venv/*' -print0 \
            | xargs -0 -r python3 -m py_compile
    )
fi

log "verify_build: OK"
