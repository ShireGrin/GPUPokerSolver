#!/usr/bin/env bash
#
# GoCD deploy script for GPUPokerSolver.
#
# 1. Builds GPUPokerSolver natively (incremental qmake/make; ROCm/HIP stays on host).
# 2. Builds and restarts poker-solver, poker-companion, and poker-web containers
#    (poker-solver bind-mounts ./build, ./src/resources, host ROCm, and host Qt6
#    read-only and passes /dev/kfd + /dev/dri).
#    postgres_db (texassolver_db) is never recreated or restarted.
#
# Usage:
#   bash ci/deploy.sh
#   CREATE_SHARED_NET=1 bash ci/deploy.sh   # create aicompany_default if missing
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHARED_NET="${SHARED_NET:-aicompany_default}"
JOBS="${JOBS:-8}"
FORCE_CPP_BUILD="${FORCE_CPP_BUILD:-0}"
STAMP_FILE="${REPO_ROOT}/build/.last_cpp_commit"

log() { printf '\n=== %s ===\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

cd "${REPO_ROOT}"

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

CHANGED=""
if [ -n "${CPP_BASE}" ]; then
    CHANGED="$(git diff --name-only "${CPP_BASE}" HEAD 2>/dev/null || true)"
fi

should_build_cpp=0
if [ "${FORCE_CPP_BUILD}" = "1" ] || [ -z "${CPP_BASE}" ] || [ ! -x "${REPO_ROOT}/build/GPUPokerSolver" ]; then
    should_build_cpp=1
elif printf '%s\n' "${CHANGED}" | grep -Eq '^(src/|include/|GPUPokerSolver\.pro$|ci/|solver/|scripts/generate_cuda\.py$)'; then
    should_build_cpp=1
fi

if [ "${should_build_cpp}" = "1" ]; then
    log "Native build (ci/build.sh, JOBS=${JOBS}, nice -n 15)"
    JOBS="${JOBS}" nice -n 15 bash "${REPO_ROOT}/ci/build.sh"
    git rev-parse HEAD > "${STAMP_FILE}" 2>/dev/null || true
else
    log "Skipping native C++ rebuild (no C++/solver changes since ${CPP_BASE:0:7})"
fi

log "Container deploy (poker-solver, poker-companion, poker-web)"
command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH"
if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
else
    die "docker compose plugin not found (install docker-compose-plugin)"
fi

if ! docker network inspect "${SHARED_NET}" >/dev/null 2>&1; then
    if [ "${CREATE_SHARED_NET:-0}" = "1" ]; then
        warn "network '${SHARED_NET}' missing; creating it (CREATE_SHARED_NET=1)"
        docker network create "${SHARED_NET}" >/dev/null
    else
        die "external Docker network '${SHARED_NET}' is missing. Create it once (docker network create ${SHARED_NET}) or re-run with CREATE_SHARED_NET=1."
    fi
fi

if [ "${should_build_cpp}" = "1" ]; then
    # Recreate poker-solver so it picks up the newly compiled build/GPUPokerSolver
    # binary immediately even when solver/Dockerfile itself did not change.
    "${COMPOSE[@]}" up -d --build --force-recreate --no-deps poker-solver
else
    "${COMPOSE[@]}" up -d --no-deps poker-solver
fi
"${COMPOSE[@]}" up -d --build --no-deps poker-companion poker-web

log "Deploy finished"
"${COMPOSE[@]}" ps poker-solver poker-companion poker-web
