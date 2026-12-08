#!/usr/bin/env bash
# CHROME_BIN=/path/to/chromium-family-binary bash test/guarded-close-smoke.sh
set -euo pipefail
: "${CHROME_BIN:?set CHROME_BIN to a Chromium-family browser binary}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
pid=""
cleanup() {
  local status=$? attempt
  trap - EXIT
  trap '' INT TERM
  set +e
  if [ -n "$pid" ]; then
    # The launch has its own process group so cleanup reaches browser children
    # even when the browser itself has already exited.
    kill -TERM -- "-$pid" 2>/dev/null || true
    for ((attempt=0; attempt<20; ++attempt)); do
      kill -0 -- "-$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 -- "-$pid" 2>/dev/null; then
      kill -KILL -- "-$pid" 2>/dev/null || true
      for ((attempt=0; attempt<10; ++attempt)); do
        kill -0 -- "-$pid" 2>/dev/null || break
        sleep 0.1
      done
    fi
    # Bash reaps an exited child. Avoid an unbounded wait if it is still alive.
    if ! kill -0 -- "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
    fi
  fi
  for ((attempt=0; attempt<4; ++attempt)); do
    if rm -rf "${work:?}" 2>/dev/null; then
      exit "$status"
    fi
    if ((attempt < 3)); then sleep 0.15; fi
  done
  printf 'warning: could not remove smoke test directory %s\n' "$work" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

set -m
"$CHROME_BIN" --headless=new --use-mock-keychain --password-store=basic \
  --user-data-dir="$work/profile" --remote-debugging-port=0 \
  --enable-unsafe-extension-debugging --no-first-run --no-default-browser-check about:blank >"$work/browser.log" 2>&1 &
pid=$!
set +m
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
