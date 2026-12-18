/**
 * WSL 2: cdp-toolkit running inside a Linux distro on Windows, driving a browser that runs on
 * the Windows side.
 *
 * A LEAF MODULE ON PURPOSE, like endpoints.ts (which imports it): node builtins only.
 *
 * WHERE THE WINDOWS BROWSER IS. A Windows browser binds its DevTools port to Windows loopback
 * (headed Chrome hardcodes 127.0.0.1 in chrome/browser/devtools/remote_debugging_server.cc, so
 * `--remote-debugging-address` does nothing there). How Linux reaches it depends on WSL's
 * networking mode (learn.microsoft.com/windows/wsl/networking):
 *   mirrored  Linux and Windows share loopback: 127.0.0.1 inside WSL IS Windows' 127.0.0.1, so
 *             the default endpoint stays http://127.0.0.1:9222 and nothing else is needed.
 *   nat       (the default) Linux sees Windows as its default gateway; Microsoft's documented
 *             way to find it is `ip route show | grep -i default`. We read the same route from
 *             /proc/net/route. Windows only answers there through a `netsh interface portproxy`
 *             from that address to 127.0.0.1 (docs/wsl.md has the commands).
 *   WSL 1     shares Windows' network stack outright, so loopback works as on mirrored.
 * The mode comes from `wslinfo --networking-mode` (WSL 2.0.4+, prints `nat` or `mirrored`);
 * with no wslinfo (older WSL, which predates mirrored mode) it is nat.
 *
 * CONTAINERS on Docker Desktop's WSL 2 backend share the WSL kernel string but are not the distro:
 * /.dockerenv or /run/.containerenv means "not WSL" unless CDP_WSL=on says otherwise.
 *
 * KNOBS: CDP_WSL=off ignores WSL entirely (CDP_WSL=on forces it inside a container); CDP_WSL_HOST=<ip> names the Windows host;
 * CDP_WSL_NETWORKING=nat|mirrored skips the wslinfo call. None of this runs outside WSL: the
 * first check reads /proc/version, which macOS does not have, and a plain Linux kernel does
 * not say "microsoft".
 *
 * Everything takes a WslProbe so tests can describe a distro without one.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** The world as this module sees it: files, existence, and short commands. */
export interface WslProbe {
  readFile(path: string): string | undefined;
  exists(path: string): boolean;
  /** stdout of a command that exited 0, else undefined. */
  run(cmd: string, args: readonly string[]): string | undefined;
}

export const realWslProbe: WslProbe = {
  readFile(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  exists: (path) => existsSync(path),
  run(cmd, args) {
    const r = spawnSync(cmd, [...args], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
      // cmd.exe warns (on stderr) and falls back to C:\Windows when started from a Linux path.
      cwd: existsSync("/mnt/c") ? "/mnt/c" : undefined,
    });
    return r.status === 0 && typeof r.stdout === "string" ? r.stdout : undefined;
  },
};

export type WslKind = "wsl1" | "wsl2";
export type WslNetworking = "nat" | "mirrored";

function off(env: NodeJS.ProcessEnv): boolean {
  return /^(off|0|false|no)$/i.test(env.CDP_WSL ?? "");
}

/** WSL 1 or 2 from the kernel string, else undefined (macOS, plain Linux, CDP_WSL=off). */
export function wslKind(env: NodeJS.ProcessEnv = process.env, probe: WslProbe = realWslProbe): WslKind | undefined {
  if (off(env)) return undefined;
  const version = probe.readFile("/proc/version");
  if (!version || !/microsoft/i.test(version)) return undefined;
  const forced = /^(on|1|true|yes)$/i.test(env.CDP_WSL ?? "");
  if (!forced && (probe.exists("/.dockerenv") || probe.exists("/run/.containerenv"))) return undefined;
  // WSL 2 kernels say "microsoft-standard-WSL2"; WSL 1's fake kernel says "4.4.0-19041-Microsoft".
  return /WSL2|microsoft-standard/i.test(version) ? "wsl2" : "wsl1";
}

export function isWsl(env: NodeJS.ProcessEnv = process.env, probe: WslProbe = realWslProbe): boolean {
  return wslKind(env, probe) !== undefined;
}

export function wslNetworkingMode(env: NodeJS.ProcessEnv = process.env, probe: WslProbe = realWslProbe): WslNetworking {
  const forced = env.CDP_WSL_NETWORKING?.trim().toLowerCase();
  if (forced === "nat" || forced === "mirrored") return forced;
  const out = probe.run("wslinfo", ["--networking-mode"])?.trim().toLowerCase();
  return out === "mirrored" ? "mirrored" : "nat";
}

/** The default route's gateway from /proc/net/route (little-endian hex), as a dotted quad. */
export function defaultGateway(probe: WslProbe = realWslProbe): string | undefined {
  const table = probe.readFile("/proc/net/route");
  if (!table) return undefined;
  for (const line of table.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[1] !== "00000000") continue;
    const flags = Number.parseInt(cols[3]!, 16);
    if (!(flags & 0x2)) continue; // RTF_GATEWAY
    const hex = cols[2]!;
    if (!/^[0-9A-Fa-f]{8}$/.test(hex) || hex === "00000000") continue;
    const bytes = [6, 4, 2, 0].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    return bytes.join(".");
  }
  return undefined;
}

const memo = new Map<string, string | undefined>();

/**
 * The host a Windows-side browser answers on, when it is NOT loopback; undefined means "keep
 * 127.0.0.1" (not WSL, WSL 1, mirrored mode, or no gateway found). Memoized per env for the
 * real probe only, so a long-lived server spawns wslinfo once, not per call.
 */
export function wslBrowserHost(env: NodeJS.ProcessEnv = process.env, probe: WslProbe = realWslProbe): string | undefined {
  const key = JSON.stringify([env.CDP_WSL ?? null, env.CDP_WSL_HOST ?? null, env.CDP_WSL_NETWORKING ?? null]);
  if (probe === realWslProbe && memo.has(key)) return memo.get(key);
  const host = resolveHost(env, probe);
  if (probe === realWslProbe) memo.set(key, host);
  return host;
}

function resolveHost(env: NodeJS.ProcessEnv, probe: WslProbe): string | undefined {
  const kind = wslKind(env, probe);
  if (!kind) return undefined;
  const explicit = env.CDP_WSL_HOST?.trim();
  if (explicit) return explicit;
  if (kind === "wsl1") return undefined;
  if (wslNetworkingMode(env, probe) === "mirrored") return undefined;
  return defaultGateway(probe);
}

/* ------------------------------- the Windows side, for cdp install ------------------------------- */

/** %LOCALAPPDATA% as Windows spells it (C:\Users\me\AppData\Local), read through cmd.exe. */
export function windowsLocalAppData(probe: WslProbe = realWslProbe): string | undefined {
  const out = probe.run("cmd.exe", ["/d", "/c", "echo %LOCALAPPDATA%"])?.trim();
  return out && /^[A-Za-z]:\\/.test(out) ? out : undefined;
}

/** C:\Users\me -> /mnt/c/Users/me (WSL's default automount root). */
export function windowsToWslPath(winPath: string): string {
  const m = /^([A-Za-z]):\\?(.*)$/.exec(winPath);
  if (!m) return winPath;
  const rest = m[2]!.replace(/\\/g, "/");
  return `/mnt/${m[1]!.toLowerCase()}${rest ? `/${rest}` : ""}`;
}
