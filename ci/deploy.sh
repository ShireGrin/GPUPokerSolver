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

log() { printf '\n=== %s ===\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

log "Native build (ci/build.sh)"
bash "${REPO_ROOT}/ci/build.sh"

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

cd "${REPO_ROOT}"
# Recreate poker-solver so it picks up the newly compiled build/GPUPokerSolver
# binary immediately even when solver/Dockerfile itself did not change.
"${COMPOSE[@]}" up -d --build --force-recreate --no-deps poker-solver
"${COMPOSE[@]}" up -d --build --no-deps poker-companion poker-web

log "Deploy finished"
"${COMPOSE[@]}" ps poker-solver poker-companion poker-web
