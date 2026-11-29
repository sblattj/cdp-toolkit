#!/usr/bin/env bash
# Live smoke for issue #25 (discarded / frozen background tabs) on a THROWAWAY headless Vivaldi:
# its own --user-data-dir and port, stopped by the EXIT trap. Never your everyday browser.
# Run: bun run discarded:smoke   (VIVALDI=/path/to/binary, PORT=9339 to override)
set -euo pipefail
VIVALDI="${VIVALDI:-/Applications/Vivaldi.app/Contents/MacOS/Vivaldi}"
PORT="${PORT:-9339}"
UD="$(mktemp -d "${TMPDIR:-/tmp}/cdp-discarded-smoke.XXXXXX")"
"$VIVALDI" --headless=new --user-data-dir="$UD" --remote-debugging-port="$PORT" \
  --no-first-run --no-default-browser-check about:blank >"$UD.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null || true; wait "$VPID" 2>/dev/null || true; rm -rf "$UD" "$UD.log"' EXIT
for _ in $(seq 1 50); do curl -sf "http://127.0.0.1:$PORT/json/version" >/dev/null && break; sleep 0.2; done
CDP_BASE="http://127.0.0.1:$PORT" bun run "$(dirname "$0")/discarded-tab-smoke.ts"
