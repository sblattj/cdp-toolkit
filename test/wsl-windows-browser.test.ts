/**
 * cdp-toolkit inside WSL 2 driving a browser that runs on the Windows side.
 *
 * Every test injects a fake WSL probe (files + commands), so nothing here reads /proc, spawns
 * wslinfo or cmd.exe, or opens a socket: it runs the same on macOS, Linux and in CI.
 *
 * The fake describes a WSL 2 distro the way the real one looks:
 *   - WSL_DISTRO_NAME is set and /proc/version names the Microsoft kernel;
 *   - `wslinfo --networking-mode` prints `nat` or `mirrored`;
 *   - /proc/net/route's default route points at the Windows host in NAT mode (172.29.80.1 here,
 *     stored little-endian hex as 01501DAC, which is how the kernel writes it).
 */
import { describe, expect, test } from "bun:test";
import { loadEndpoints } from "../src/endpoints.ts";
import { aliasLine, browserLaunchArgs } from "../src/install/browser.ts";
import { composeServerConfig } from "../src/install/wizard.ts";
import { normalizeBidiEndpoint } from "../src/backend.ts";

const WSL_VERSION =
  "Linux version 6.6.87.2-microsoft-standard-WSL2 (root@builder) (gcc (GCC) 11.2.0, GNU ld (GNU Binutils) 2.37) #1 SMP PREEMPT_DYNAMIC";
const LINUX_VERSION = "Linux version 6.8.0-51-generic (buildd@lcy02-amd64-001) (gcc 13.2.0) #52-Ubuntu SMP";
const ROUTE_NAT =
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
  "eth0\t00000000\t01501DAC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
  "eth0\t00501DAC\t00000000\t0001\t0\t0\t0\t00F0FFFF\t0\t0\t0\n";

type Mode = "nat" | "mirrored";

function fakeProbe(opts: { version: string; mode?: Mode; localAppData?: string; files?: string[] }) {
  const files: Record<string, string> = { "/proc/version": opts.version, "/proc/net/route": ROUTE_NAT };
  for (const f of opts.files ?? []) files[f] = "";
  return {
    readFile: (path: string): string | undefined => files[path],
    exists: (path: string): boolean => path in files,
    run: (cmd: string, args: readonly string[]): string | undefined => {
      if (cmd === "wslinfo" && args[0] === "--networking-mode") return opts.mode ? `${opts.mode}\n` : undefined;
      if (cmd === "cmd.exe" && args.join(" ").includes("%LOCALAPPDATA%")) return opts.localAppData ? `${opts.localAppData}\r\n` : undefined;
      return undefined;
    },
  };
}

const WSL_ENV = { WSL_DISTRO_NAME: "Ubuntu" } as NodeJS.ProcessEnv;
// The probe is an optional trailing argument; the cast keeps this file compiling against a
// signature that does not take it yet (origin/main), so the red is an assertion failure.
const load = loadEndpoints as unknown as (env: NodeJS.ProcessEnv, probe?: unknown) => ReturnType<typeof loadEndpoints>;

describe("default endpoint inside WSL 2", () => {
  test("NAT mode: the default endpoint is the Windows host from the default route", () => {
    const cfg = load({ ...WSL_ENV }, fakeProbe({ version: WSL_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://172.29.80.1:9222");
  });

  test("NAT mode with no wslinfo (older WSL): still the Windows host", () => {
    const cfg = load({ ...WSL_ENV }, fakeProbe({ version: WSL_VERSION }));
    expect(cfg.default.base).toBe("http://172.29.80.1:9222");
  });

  test("CDP_PORT moves the port of the resolved Windows host", () => {
    const cfg = load({ ...WSL_ENV, CDP_PORT: "9333" }, fakeProbe({ version: WSL_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://172.29.80.1:9333");
  });

  test("CDP_WSL_HOST overrides the detected host", () => {
    const cfg = load({ ...WSL_ENV, CDP_WSL_HOST: "10.0.0.7" }, fakeProbe({ version: WSL_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://10.0.0.7:9222");
  });

  // Controls: these hold on origin/main too and must keep holding.
  test("mirrored mode: loopback reaches Windows, so the default stays 127.0.0.1", () => {
    const cfg = load({ ...WSL_ENV }, fakeProbe({ version: WSL_VERSION, mode: "mirrored" }));
    expect(cfg.default.base).toBe("http://127.0.0.1:9222");
  });

  test("CDP_WSL=off keeps loopback even in NAT mode", () => {
    const cfg = load({ ...WSL_ENV, CDP_WSL: "off" }, fakeProbe({ version: WSL_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://127.0.0.1:9222");
  });

  test("CDP_BASE wins verbatim under WSL", () => {
    const cfg = load({ ...WSL_ENV, CDP_BASE: "http://127.0.0.1:9555" }, fakeProbe({ version: WSL_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://127.0.0.1:9555");
  });

  test("plain Linux (no Microsoft kernel) is untouched", () => {
    const cfg = load({}, fakeProbe({ version: LINUX_VERSION, mode: "nat" }));
    expect(cfg.default.base).toBe("http://127.0.0.1:9222");
  });

  test("no /proc at all (macOS) is untouched", () => {
    const cfg = load({}, { readFile: () => undefined, exists: () => false, run: () => undefined });
    expect(cfg.default.base).toBe("http://127.0.0.1:9222");
  });
});

describe("Firefox attach by bare port inside WSL 2", () => {
  const norm = normalizeBidiEndpoint as unknown as (raw: string, probe?: unknown, env?: NodeJS.ProcessEnv) => string;
  test("NAT mode: a bare port attaches to the Windows host", () => {
    expect(norm("9223", fakeProbe({ version: WSL_VERSION, mode: "nat" }), { ...WSL_ENV })).toBe("ws://172.29.80.1:9223/session");
  });
  test("control: an explicit host:port is kept as written", () => {
    expect(norm("127.0.0.1:9223", fakeProbe({ version: WSL_VERSION, mode: "nat" }), { ...WSL_ENV })).toBe("ws://127.0.0.1:9223/session");
  });
});

describe("cdp install inside WSL 2", () => {
  const CHROME_EXE = "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe";
  const LAD = "C:\\Users\\dev\\AppData\\Local";
  const probe = () => fakeProbe({ version: WSL_VERSION, mode: "nat", localAppData: LAD, files: [CHROME_EXE] });
  const alias = aliasLine as unknown as (o: Record<string, unknown>) => string;
  const args = browserLaunchArgs as unknown as (o: Record<string, unknown>) => string[];
  const compose = composeServerConfig as unknown as (b: string, p: number, o?: unknown) => { env?: Record<string, string> };

  test("the alias launches the Windows chrome.exe with a Windows profile dir", () => {
    const line = alias({ choice: "chrome", port: 9222, wsl: probe() });
    expect(line).toContain(`"${CHROME_EXE}"`);
    expect(line).toContain("--remote-debugging-port=9222");
    expect(line).toContain(`--user-data-dir="${LAD}\\cdp-toolkit\\chrome-profile"`);
    expect(line).not.toContain("$HOME");
  });

  // No `--remote-debugging-address` in any mode: headed Chrome binds its DevTools server to
  // 127.0.0.1 regardless (chrome/browser/devtools/remote_debugging_server.cc), so NAT mode is
  // bridged with a Windows portproxy instead (docs/wsl.md), never with a flag that does nothing.
  test("the launch args carry no --remote-debugging-address", () => {
    expect(args({ choice: "chrome", port: 9222, wsl: probe() }).some((a) => a.startsWith("--remote-debugging-address"))).toBe(false);
  });

  test("the MCP config does not pin 127.0.0.1 (the host is resolved per boot)", () => {
    const cfg = compose("chrome", 9333, { wsl: probe() });
    expect(cfg.env?.CDP_BASE).toBeUndefined();
    expect(cfg.env?.CDP_PORT).toBe("9333");
  });

  test("control: outside WSL the alias and MCP config are unchanged", () => {
    expect(args({ choice: "chrome", port: 9222 })).toEqual(["--remote-debugging-port=9222", "--user-data-dir=$HOME/.cdp-toolkit/chrome-profile"]);
    expect(compose("chrome", 9222).env).toEqual({ CDP_BASE: "http://127.0.0.1:9222" });
  });
});
