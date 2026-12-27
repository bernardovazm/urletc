#!/usr/bin/env bash
# Reproducible end-to-end run: create a local Python venv + Playwright, build, boot
# `vite preview`, run the Playwright suite against it, and tear down.
#
# Env knobs:
#   E2E_PORT       preview port (default 5199; 5173 is often taken on dev machines)
#   E2E_BASE       target URL (default http://localhost:$E2E_PORT)
#   E2E_VENV       venv dir (default .venv-e2e, gitignored)
#   E2E_NO_SERVER  =1 to skip build+preview and test an already-running E2E_BASE
#   E2E_SKIP_BUILD =1 to reuse the existing dist/ instead of rebuilding
#   E2E_WITH_DEPS  =1 to `playwright install --with-deps` (CI; needs root)
#   E2E_NO_HISTORY =1 to skip the slow two-context history replay harness
#   E2E_NO_TERM    =1 to skip the terminal harness (agent, browsers and command-line clients)
#                  and the program's Linux desktop part
set -euo pipefail
cd "$(dirname "$0")/.."

# The suites read the interface in English; the page follows the browser's language, which
# Playwright takes from the environment. scripts/e2e-i18n.py sets its own per context.
export LANG=en_US.UTF-8 LANGUAGE=en

PORT="${E2E_PORT:-5199}"
BASE="${E2E_BASE:-http://localhost:$PORT}"
VENV="${E2E_VENV:-.venv-e2e}"

# 1. Python venv + Playwright (idempotent).
if [ ! -x "$VENV/bin/python" ]; then
  echo "> creating venv at $VENV"
  python3 -m venv "$VENV"
fi
PY="$VENV/bin/python"
"$PY" -m pip install --quiet --upgrade pip
"$PY" -m pip install --quiet -r requirements.txt
if [ "${E2E_WITH_DEPS:-0}" = "1" ]; then
  "$PY" -m playwright install --with-deps chromium
else
  "$PY" -m playwright install chromium
fi

# 2. Build + preview (unless pointed at an already-running server).
SERVER_PID=""
if [ "${E2E_NO_SERVER:-0}" != "1" ]; then
  # Build unless told not to. Reusing an existing dist/ by default lets a run pass
  # against a build from an older commit, so rebuilding is the default and skipping it
  # has to be asked for explicitly.
  if [ "${E2E_SKIP_BUILD:-0}" = "1" ]; then
    echo "> E2E_SKIP_BUILD=1, using the existing dist/"
    [ -f dist/index.html ] || { echo "no dist/index.html to test"; exit 1; }
  else
    # A namespace of this run's own, so its contexts never meet real tabs or another run
    # behind the same public IP (see APP_ID in src/p2p/session.ts).
    # The terminal harness hands the same namespace to its agent (E2E_NS).
    export E2E_NS="${VITE_RENDEZVOUS_NS:-e2e$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')}"
    VITE_RENDEZVOUS_NS="$E2E_NS" npm run build
  fi
  echo "> starting preview on :$PORT"
  npm run preview -- --port "$PORT" --strictPort >/tmp/urletc-e2e-preview.log 2>&1 &
  SERVER_PID=$!
  trap '[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true' EXIT
fi

# 3. Wait for the server to answer.
for i in $(seq 1 60); do
  if curl -sf -o /dev/null "$BASE/"; then break; fi
  sleep 0.5
  if [ "$i" = 60 ]; then echo "preview did not come up at $BASE" >&2; exit 1; fi
done

# The Python suites raise their own failed checks as annotations. A failure that raises
# none (an uncaught exception, or a check script that reports only to its output) would
# otherwise be visible only in the job log, which needs a signed-in account to read, so on
# Actions its last lines become one. The suites after a failed one still run, so one run shows
# all that is wrong.
failed=0
run_suite() {
  local out rc
  out=$(mktemp)
  set +e
  E2E_BASE="$BASE" "$@" 2>&1 | tee "$out"
  rc=${PIPESTATUS[0]}
  set -e
  if [ "$rc" != 0 ] && [ -n "${GITHUB_ACTIONS:-}" ] && ! grep -q '^::error' "$out"; then
    echo "::error title=$(basename "${!#}") failed::$(tail -n 25 "$out" | sed 's/%/%25/g' | awk 'BEGIN { ORS = "%0A" } { print }')"
  fi
  rm -f "$out"
  [ "$rc" = 0 ] || failed=1
}

# 4. Room log core and agent CLI against in-memory relays: no network, a few seconds.
run_suite node scripts/room-log-check.mjs

# 4b. Page links: the core and the page function against in-memory relays.
run_suite node scripts/page-check.mjs

# 4c. Page view counting: the counted path never carries a fragment or token.
run_suite node scripts/metrics-check.mjs

# 4c2. Usage reports: what one may hold, its sealing, the function that passes it on, the reader.
run_suite node scripts/reports-check.mjs

# 4d. Terminal core and agent rules: values, links, rooms, the sealed channel, no network.
run_suite node scripts/term-check.mjs

# 4e. Translations: every interface text has a Portuguese and a Spanish entry.
run_suite node scripts/i18n-check.mjs

# 4f. Rules that stand alone: AI answers and commands, QR symbols, names, registrable domains.
run_suite node scripts/units-check.mjs

# 5. Run the suite.
run_suite "$PY" scripts/e2e-console.py

# 5b. Interface language: Portuguese and Spanish browsers, and the choice in Settings.
run_suite "$PY" scripts/e2e-i18n.py

# 5c. The AI chat answered by a chat site through the browser extension, against stand-ins.
run_suite "$PY" scripts/e2e-ai-site.py

# 6. Two-context history replay. Its own harness because it needs a second browser
#    context and real rendezvous between them, which the single-page suite above is not
#    shaped for. Slower than everything else here, hence the opt-out.
if [ "${E2E_NO_HISTORY:-0}" != "1" ]; then
  run_suite "$PY" scripts/e2e-history.py
fi

# 6b. Usage and quality reports: what the production site's pages send, and the switch.
run_suite "$PY" scripts/e2e-reports.py

# 6c. The microphone: what the other side hears under each profile, over the real relays.
run_suite "$PY" scripts/e2e-mic.py

# 6d. Private messages and calls: what one person gets and the rest of the room does not.
run_suite "$PY" scripts/e2e-direct.py

# 6e. Watch together: players kept in step, against a stand-in for the site's own.
run_suite "$PY" scripts/e2e-watch.py

# 7. Terminal access: the agent, browser contexts and command-line clients meeting it over
#    the real relays, under the build's namespace.
if [ "${E2E_NO_TERM:-0}" != "1" ]; then
  run_suite node scripts/linux-check.mjs
  run_suite "$PY" scripts/e2e-term.py
  run_suite "$PY" scripts/e2e-control.py
  run_suite "$PY" scripts/e2e-sound.py
fi
exit "$failed"
