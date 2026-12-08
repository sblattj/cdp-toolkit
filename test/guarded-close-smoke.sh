#!/usr/bin/env bash
# CHROME_BIN=/path/to/chromium-family-binary bash test/guarded-close-smoke.sh
set -euo pipefail
: "${CHROME_BIN:?set CHROME_BIN to a Chromium-family browser binary}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
pid=""
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

"$CHROME_BIN" --headless=new --use-mock-keychain --password-store=basic \
  --user-data-dir="$work/profile" --remote-debugging-port=0 \
  --enable-unsafe-extension-debugging --no-first-run --no-default-browser-check about:blank >"$work/browser.log" 2>&1 &
pid=$!
for ((attempt=0; attempt<100; ++attempt)); do
  [ ! -s "$work/profile/DevToolsActivePort" ] || break
  kill -0 "$pid"
  sleep 0.1
done
read -r port < "$work/profile/DevToolsActivePort"
test "$port" != 9222
unset CDP_BROWSER_WS CDP_USER_DATA_DIR CDP_ENDPOINTS CDP_ENDPOINTS_FILE CDP_REQUIRE_LEASE CDP_TIMEOUT_MS
export CDP_BASE="http://127.0.0.1:$port" CDP_ARTIFACT_DIR="$work/artifacts" CDP_STATE_DIR="$work/state"
export CDP_RESTORE_FRONT_APP=0 CDP_TOOL_PROFILE=full CDP_BROWSER=chrome CDP_HIDDEN_TABS=0 CDP_TAB_GROUPS=0
bun run "$here/${1:-guarded-close-smoke}.ts"
