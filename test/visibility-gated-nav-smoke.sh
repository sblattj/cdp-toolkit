#!/usr/bin/env bash
# Live smoke for navigate_page / wait_for on visibility-gated sign-in pages (src/cdp/hiddenForm.ts) on a THROWAWAY headless browser:
# its own --user-data-dir and port, stopped by the EXIT trap. Never your everyday browser.
# Run: bun run visibility-gated:smoke   (BROWSER_BIN=/path/to/chromium-binary, PORT=9474 to override)
set -euo pipefail
BROWSER_BIN="${BROWSER_BIN:-/Applications/Helium.app/Contents/MacOS/Helium}"
PORT="${PORT:-9474}"
UD="$(mktemp -d "${TMPDIR:-/tmp}/cdp-visgated-smoke.XXXXXX")"
"$BROWSER_BIN" --headless=new --use-mock-keychain --password-store=basic --user-data-dir="$UD" \
  --remote-debugging-port="$PORT" --no-first-run --no-default-browser-check about:blank >"$UD.log" 2>&1 &
BPID=$!
trap 'kill "$BPID" 2>/dev/null || true; wait "$BPID" 2>/dev/null || true; rm -rf "${UD:?}" "${UD:?}.log"' EXIT
for _ in $(seq 1 50); do curl -sf "http://127.0.0.1:$PORT/json/version" >/dev/null && break; sleep 0.2; done
CDP_BASE="http://127.0.0.1:$PORT" CDP_STATE_DIR="$UD/state" CDP_ARTIFACT_DIR="$UD/artifacts" \
  bun run "$(dirname "$0")/visibility-gated-nav-smoke.ts"
