#!/usr/bin/env bash
# Launch the PT4 + texassolver_db Companion API.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Load repo-root .env if present (python-dotenv also loads it inside db.py).
if [[ -f "${REPO_ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${REPO_ROOT}/.env"
  set +a
fi

HOST="${COMPANION_HOST:-127.0.0.1}"
PORT="${COMPANION_PORT:-8766}"

cd "${SCRIPT_DIR}"
exec python3 -m uvicorn app:app --host "${HOST}" --port "${PORT}" "$@"
