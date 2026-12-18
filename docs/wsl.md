# cdp-toolkit in WSL 2, driving a Windows browser

You run your agent and cdp-toolkit inside a WSL 2 distro (Ubuntu, say), and the browser you
want to drive is the Windows one: Chrome, Edge, Brave, Vivaldi or Firefox installed on Windows.
The toolkit sees it is in WSL and finds the Windows side by itself. With mirrored networking the
only setup is starting the browser with a debug port. The default NAT mode also needs one Windows
port proxy, run once as administrator (below).

## How the toolkit finds the Windows browser

A Windows browser opens its debug port on **Windows loopback only**. Headed Chrome hardcodes
`127.0.0.1` for its DevTools server, so `--remote-debugging-address` does nothing outside
headless mode. How Linux reaches that loopback depends on WSL's networking mode
([Microsoft's networking page](https://learn.microsoft.com/windows/wsl/networking)):

| WSL networking | What the toolkit connects to | Extra setup on Windows |
|---|---|---|
| **mirrored** (`networkingMode=mirrored`) | `http://127.0.0.1:9222`. Mirrored mode shares loopback with Windows. | none |
| **nat** (the default) | The Windows host, read from the Linux default route (`ip route show \| grep -i default` gives the same address), e.g. `http://172.29.80.1:9222` | a port proxy, below |
| WSL 1 | `http://127.0.0.1:9222` (WSL 1 shares the Windows network stack) | none |

The mode comes from `wslinfo --networking-mode` (WSL 2.0.4 and later). With no `wslinfo`, the
toolkit assumes `nat`, since older WSL has no mirrored mode. Detection reads `/proc/version`
first, so it costs nothing on macOS or plain Linux, where nothing changes. A container on Docker
Desktop's WSL 2 backend shares the WSL kernel but is not the distro: `/.dockerenv` or
`/run/.containerenv` turns detection off there (`CDP_WSL=on` turns it back on).

One behavior change inside WSL 2 NAT mode: a browser running in the Linux distro itself (a
headless Chrome in Ubuntu, say) is no longer the default target, because the default is now the
Windows host. Set `CDP_WSL=off` (or `CDP_BASE`) to keep the old `127.0.0.1`.

S-T: "mirrored" means Linux and Windows share one `localhost`. In "nat" mode WSL is a small
VM behind a virtual router, and Windows is that router's address.

Knobs, all optional:

| Variable | Effect |
|---|---|
| `CDP_PORT` | Port of the default endpoint (default `9222`). Pair it with the host the toolkit finds. `cdp install` writes this inside WSL instead of a fixed `CDP_BASE`, because the NAT address can change at every boot. |
| `CDP_WSL_HOST` | Use this host instead of the detected one. |
| `CDP_WSL_NETWORKING` | `nat` or `mirrored`. Skips the `wslinfo` call. |
| `CDP_WSL` | `off` ignores WSL completely: plain `127.0.0.1`, as on Linux. `on` forces WSL mode inside a container. |
| `CDP_BASE` | Still wins verbatim when set, WSL or not. |

A Firefox attach given as a bare port (`CDP_FIREFOX_ENDPOINT=9223`, `--connect 9223`) resolves
to the same Windows host. A `host:port` or a `ws://` URL is used exactly as written.

## Recommended: mirrored mode

Add this to `%UserProfile%\.wslconfig` on Windows, then run `wsl --shutdown` from PowerShell:

```ini
[wsl2]
networkingMode=mirrored
```

With this setting, `127.0.0.1:9222` inside WSL is the Windows browser's port. No proxy and no
firewall rule are needed.

## Starting the Windows browser with its debug port

Chrome only opens the port on a **dedicated profile**. Since Chrome 136, `--remote-debugging-port`
on the default profile is ignored. Each command below uses its own profile under
`%LOCALAPPDATA%\cdp-toolkit`, which is the same place the WSL helper uses.

**From WSL** (easiest), with cdp-toolkit's launch helper:

```sh
cdp browser-list                        # which Windows browsers are installed
cdp browser-launch --browser chrome     # starts the Windows chrome.exe, waits for the port
cdp browser-launch --browser edge --port 9333 --json
```

`cdp browser-launch` starts the browser detached, waits until the browser answers from WSL
(an HTTP reply from `/json/version`, so a port proxy with no browser behind it does not count),
and prints the endpoint. Exit codes: `0` the port answers (it may have been running
already, in which case nothing is started), `1` a usage error, `2` no binary found (set
`CHROME_BIN`, `EDGE_BIN`, `BRAVE_BIN`, `VIVALDI_BIN`, `FIREFOX_BIN`, ...), `3` started but the port did not
answer in time (`--timeout-ms`, default 20000). In NAT mode, exit 3 usually means the port proxy
below is missing.

`cdp install` inside WSL writes the same Windows command as a shell alias (`cdp-chrome`,
`cdp-edge`, ...) and registers the MCP server with `CDP_PORT` rather than a fixed `CDP_BASE`.

**From Windows PowerShell**, by hand:

```powershell
# Chrome
& "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\cdp-toolkit\chrome-profile"
# Edge
& "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\cdp-toolkit\edge-profile"
# Brave
& "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe" --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\cdp-toolkit\brave-profile"
# Vivaldi (per-user install)
& "$env:LOCALAPPDATA\Vivaldi\Application\vivaldi.exe" --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\cdp-toolkit\vivaldi-profile"
# Firefox (BiDi on 9223; keep --marionette for orphan-session recovery)
& "$env:ProgramFiles\Mozilla Firefox\firefox.exe" --remote-debugging-port 9223 --marionette --no-remote --profile "$env:LOCALAPPDATA\cdp-toolkit\firefox-profile"
```

Check it from WSL: `curl -s http://127.0.0.1:9222/json/version` (mirrored) or
`curl -s "http://$(ip route show | awk '/default/ {print $3}'):9222/json/version"` (NAT).

## NAT mode: a port proxy on Windows

In NAT mode, WSL reaches Windows at the Windows side of the WSL virtual switch, but the browser
listens only on `127.0.0.1`. A Windows port proxy closes that gap. Run in an **elevated**
PowerShell, using the address WSL reports as its default gateway:

```powershell
$wslHost = "172.29.80.1"   # from WSL: ip route show | awk '/default/ {print $3}'
netsh interface portproxy add v4tov4 listenaddress=$wslHost listenport=9222 connectaddress=127.0.0.1 connectport=9222
```

If Windows Firewall blocks it, allow the port for the WSL VM. Microsoft documents this
Hyper-V firewall form (the GUID is WSL's VM creator id):

```powershell
New-NetFirewallHyperVRule -Name "cdp-toolkit-9222" -DisplayName "cdp-toolkit from WSL" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 9222
```

The proxy listens only on the WSL-facing address, never on `0.0.0.0`.
DevTools has no authentication, so anyone who can reach that port controls the browser. The NAT
address can change after `wsl --shutdown` or a reboot. When it does, delete the old proxy and add
the new one (`netsh interface portproxy delete v4tov4 listenaddress=<old> listenport=9222`).
Mirrored mode avoids all of this.

Chrome accepts a DevTools request whose `Host` header is an IP address or `localhost`, so
connecting through the proxy by IP passes that check. Firefox's Remote Agent checks the `Host`
header more strictly. Through a NAT proxy it may need `--remote-allow-hosts <that address>`.
This is unverified; mirrored mode avoids the question.

## What is verified

- Detection, host resolution, the launch command and the generated alias are covered by unit
  tests (`test/wsl.test.ts`, `test/wsl-windows-browser.test.ts`) against a fake WSL distro.
- Mirrored-mode loopback and the NAT default-gateway rule come from Microsoft's WSL networking
  page. Loopback-only binding comes from Chromium's `remote_debugging_server.cc`. The IP-or-
  localhost Host check comes from `devtools_http_handler.cc`.
- `cdp browser-launch` itself (start, wait for the HTTP reply, exit 0 and 3, already running)
  was run against a real throwaway headless browser on macOS.
- Not yet run on a real Windows machine with WSL: the port proxy and firewall commands above,
  whether a Windows browser started from WSL keeps running after the command exits, `cmd.exe`
  being on the WSL `PATH` (it is by default; without it the profile falls back to
  `C:\cdp-toolkit`), the Windows install paths for Arc and Helium (guesses; set `ARC_BIN` /
  `HELIUM_BIN`), and Firefox's `--remote-allow-hosts` need.
