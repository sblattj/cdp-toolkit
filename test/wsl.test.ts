/**
 * Unit tests for src/wsl.ts and the `cdp browser-launch` / `cdp browser-list` commands
 * (src/install/launch.ts). A fake probe stands in for /proc, wslinfo and cmd.exe; spawn and the
 * port check are injected, so no process starts and no socket opens.
 */
import { describe, expect, test } from "bun:test";
import { EndpointConfigError, loadEndpoints } from "../src/endpoints.ts";
import { aliasLine } from "../src/install/browser.ts";
import { runBrowserLaunch, runBrowserList } from "../src/install/launch.ts";
import { defaultGateway, isWsl, windowsLocalAppData, windowsToWslPath, wslBrowserHost, wslKind, wslNetworkingMode, type WslProbe } from "../src/wsl.ts";

const WSL2 = "Linux version 6.6.87.2-microsoft-standard-WSL2 (root@builder) #1 SMP";
const WSL1 = "Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com) (gcc version 5.4.0 (GCC) ) #1237-Microsoft";
const ROUTE = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\nlo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\neth0\t00000000\t01501DAC\t0003\t0\t0\t0\t00000000\n";
const CHROME = "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe";
const LAD = "C:\\Users\\dev\\AppData\\Local";

function probe(o: { version?: string; mode?: string; route?: string; lad?: string; files?: string[] } = {}): WslProbe & { calls: string[] } {
  const calls: string[] = [];
  const files: Record<string, string> = {};
  if (o.version !== undefined) files["/proc/version"] = o.version;
  files["/proc/net/route"] = o.route ?? ROUTE;
  for (const f of o.files ?? []) files[f] = "";
  return {
    calls,
    readFile: (p) => files[p],
    exists: (p) => p in files,
    run: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "wslinfo") return o.mode;
      if (cmd === "cmd.exe") return o.lad ? `${o.lad}\r\n` : undefined;
      return undefined;
    },
  };
}
const ENV = {} as NodeJS.ProcessEnv;

describe("wsl detection", () => {
  test("kernel strings", () => {
    expect(wslKind(ENV, probe({ version: WSL2 }))).toBe("wsl2");
    expect(wslKind(ENV, probe({ version: WSL1 }))).toBe("wsl1");
    expect(wslKind(ENV, probe({ version: "Linux version 6.8.0-51-generic" }))).toBeUndefined();
    expect(isWsl(ENV, probe())).toBe(false);
  });
  test("CDP_WSL=off/0/false disables", () => {
    for (const v of ["off", "0", "false", "NO"]) expect(isWsl({ CDP_WSL: v }, probe({ version: WSL2 }))).toBe(false);
  });
  test("networking mode: wslinfo, override, and no wslinfo means nat", () => {
    expect(wslNetworkingMode(ENV, probe({ mode: "mirrored\n" }))).toBe("mirrored");
    expect(wslNetworkingMode(ENV, probe({ mode: "nat\n" }))).toBe("nat");
    expect(wslNetworkingMode(ENV, probe())).toBe("nat");
    const p = probe({ mode: "nat" });
    expect(wslNetworkingMode({ CDP_WSL_NETWORKING: "mirrored" }, p)).toBe("mirrored");
    expect(p.calls).toEqual([]);
  });
  test("default gateway parses little-endian hex and skips non-default routes", () => {
    expect(defaultGateway(probe())).toBe("172.29.80.1");
    expect(defaultGateway(probe({ route: "Iface\tDestination\tGateway\tFlags\neth0\t00501DAC\t00000000\t0001\n" }))).toBeUndefined();
  });
  test("host: WSL 1 and mirrored keep loopback; NAT gives the gateway; nothing probed off WSL", () => {
    expect(wslBrowserHost(ENV, probe({ version: WSL1 }))).toBeUndefined();
    expect(wslBrowserHost(ENV, probe({ version: WSL2, mode: "mirrored" }))).toBeUndefined();
    expect(wslBrowserHost(ENV, probe({ version: WSL2, mode: "nat" }))).toBe("172.29.80.1");
    const mac = probe();
    expect(wslBrowserHost(ENV, mac)).toBeUndefined();
    expect(mac.calls).toEqual([]);
  });
  test("Windows paths", () => {
    expect(windowsLocalAppData(probe({ lad: LAD }))).toBe(LAD);
    expect(windowsLocalAppData(probe({ lad: "%LOCALAPPDATA%" }))).toBeUndefined();
    expect(windowsToWslPath(LAD)).toBe("/mnt/c/Users/dev/AppData/Local");
    expect(windowsToWslPath("D:\\")).toBe("/mnt/d");
  });
});

describe("endpoint config", () => {
  test("CDP_PORT alone (not WSL) moves the loopback port", () => {
    expect(loadEndpoints({ CDP_PORT: "9333" }, probe()).default.base).toBe("http://127.0.0.1:9333");
  });
  test("a bad CDP_PORT is a config error", () => {
    expect(() => loadEndpoints({ CDP_PORT: "nine" }, probe())).toThrow(EndpointConfigError);
    expect(() => loadEndpoints({ CDP_PORT: "70000" }, probe())).toThrow(EndpointConfigError);
  });
  test("a named default from CDP_ENDPOINTS is never rewritten under WSL", () => {
    const cfg = loadEndpoints({ CDP_ENDPOINTS: "default=http://127.0.0.1:9444" }, probe({ version: WSL2, mode: "nat" }));
    expect(cfg.default.base).toBe("http://127.0.0.1:9444");
  });
});

describe("alias quoting in WSL mode", () => {
  test("firefox gets a quoted Windows --profile and keeps --marionette", () => {
    const p = probe({ version: WSL2, lad: LAD, files: ["/mnt/c/Program Files/Mozilla Firefox/firefox.exe"] });
    const line = aliasLine({ choice: "firefox", port: 9223, wsl: p });
    expect(line).toBe(
      `alias cdp-firefox='"/mnt/c/Program Files/Mozilla Firefox/firefox.exe" --remote-debugging-port 9223 --marionette --no-remote --profile "${LAD}\\cdp-toolkit\\firefox-profile"'`,
    );
  });
  test("an apostrophe in the Windows user name cannot end the alias early", () => {
    const p = probe({ version: WSL2, lad: "C:\\Users\\o'brien\\AppData\\Local", files: [CHROME] });
    expect(aliasLine({ choice: "chrome", port: 9222, wsl: p })).toContain(`o'\\''brien`);
  });
  test("no cmd.exe: the profile falls back to C:\\cdp-toolkit", () => {
    const p = probe({ version: WSL2, files: [CHROME] });
    expect(aliasLine({ choice: "chrome", port: 9222, wsl: p })).toContain(`--user-data-dir="C:\\cdp-toolkit\\chrome-profile"`);
  });
});

function sink() {
  const lines: string[] = [];
  return { lines, write: (s: string) => void lines.push(s) };
}

describe("cdp browser-launch", () => {
  const wslNat = () => probe({ version: WSL2, mode: "nat", lad: LAD, files: [CHROME] });

  test("dry run in WSL prints the Windows command", async () => {
    const out = sink();
    const code = await runBrowserLaunch(["--browser", "chrome", "--dry-run"], { env: {}, wslProbe: wslNat(), stdout: out.write });
    expect(code).toBe(0);
    expect(out.lines.join("")).toBe(`"${CHROME}" --remote-debugging-port=9222 --user-data-dir=${LAD}\\cdp-toolkit\\chrome-profile\n`);
  });

  test("launches detached, waits for the port on the Windows host, prints the endpoint", async () => {
    const out = sink();
    const spawned: string[][] = [];
    let polls = 0;
    const code = await runBrowserLaunch(["--browser", "chrome", "--port", "9333", "--json"], {
      env: {},
      wslProbe: wslNat(),
      stdout: out.write,
      spawnDetached: (b, a) => void spawned.push([b, ...a]),
      portOpen: async (host, port) => {
        expect([host, port]).toEqual(["172.29.80.1", 9333]);
        return ++polls > 2;
      },
      sleep: async () => {},
    });
    expect(code).toBe(0);
    expect(spawned).toEqual([[CHROME, "--remote-debugging-port=9333", `--user-data-dir=${LAD}\\cdp-toolkit\\chrome-profile`]]);
    const j = JSON.parse(out.lines.join(""));
    expect(j).toMatchObject({ endpoint: "http://172.29.80.1:9333", browser: "chrome", alreadyRunning: false });
  });

  test("port already answering: exit 0, nothing spawned", async () => {
    const out = sink();
    let spawned = false;
    const code = await runBrowserLaunch(["--browser", "chrome"], {
      env: {},
      wslProbe: probe({ version: WSL2, mode: "mirrored", files: [CHROME] }),
      stdout: out.write,
      spawnDetached: () => void (spawned = true),
      portOpen: async () => true,
    });
    expect([code, spawned, out.lines.join("")]).toEqual([0, false, "http://127.0.0.1:9222\n"]);
  });

  test("no binary: exit 2", async () => {
    const err = sink();
    const code = await runBrowserLaunch(["--browser", "vivaldi"], { env: {}, wslProbe: wslNat(), stderr: err.write, portOpen: async () => false });
    expect(code).toBe(2);
    expect(err.lines.join("")).toContain("VIVALDI_BIN");
  });

  test("port never answers: exit 3 with the NAT portproxy hint", async () => {
    const err = sink();
    const code = await runBrowserLaunch(["--browser", "chrome", "--timeout-ms", "1"], {
      env: {},
      wslProbe: wslNat(),
      stderr: err.write,
      spawnDetached: () => {},
      portOpen: async () => false,
      sleep: async () => new Promise((r) => setTimeout(r, 5)),
    });
    expect(code).toBe(3);
    expect(err.lines.join("")).toContain("portproxy");
  });

  test("usage errors: exit 1", async () => {
    const err = sink();
    expect(await runBrowserLaunch([], { stderr: err.write })).toBe(1);
    expect(await runBrowserLaunch(["--browser", "netscape"], { stderr: err.write })).toBe(1);
    expect(await runBrowserLaunch(["--browser", "chrome", "--port", "0"], { stderr: err.write })).toBe(1);
  });
});

describe("cdp browser-list", () => {
  test("json lists the Windows browsers and the networking mode", async () => {
    const out = sink();
    expect(await runBrowserList(["--json"], { env: {}, wslProbe: probe({ version: WSL2, mode: "mirrored", lad: LAD, files: [CHROME] }), stdout: out.write })).toBe(0);
    const j = JSON.parse(out.lines.join(""));
    expect(j.wsl).toBe(true);
    expect(j.networking).toBe("mirrored");
    expect(j.browsers.find((b: { choice: string }) => b.choice === "chrome")).toEqual({ choice: "chrome", binary: CHROME, found: true });
    expect(j.browsers.find((b: { choice: string }) => b.choice === "edge").found).toBe(false);
  });
  test("off WSL: networking is null", async () => {
    const out = sink();
    await runBrowserList(["--json"], { env: {}, wslProbe: probe(), stdout: out.write });
    expect(JSON.parse(out.lines.join("")).wsl).toBe(false);
  });
});

describe("containers on the WSL kernel", () => {
  test("/.dockerenv or /run/.containerenv means not WSL; CDP_WSL=on forces it", () => {
    for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
      const p = probe({ version: WSL2, mode: "nat", files: [marker] });
      expect(isWsl(ENV, p)).toBe(false);
      expect(loadEndpoints({}, p).default.base).toBe("http://127.0.0.1:9222");
      expect(isWsl({ CDP_WSL: "on" }, p)).toBe(true);
    }
  });
});

describe("brave", () => {
  test("WSL finds the Windows brave.exe", () => {
    const exe = "/mnt/c/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe";
    expect(aliasLine({ choice: "brave", port: 9222, wsl: probe({ version: WSL2, lad: LAD, files: [exe] }) })).toContain(`"${exe}"`);
  });
});

describe("lighthouse hostname", () => {
  test("only a non-loopback host is passed on", async () => {
    const { cdpHostname } = await import("../src/tools/lighthouse.ts");
    expect(cdpHostname("http://127.0.0.1:9222")).toBeUndefined();
    expect(cdpHostname("http://localhost:9222")).toBeUndefined();
    expect(cdpHostname("http://172.29.80.1:9222")).toBe("172.29.80.1");
  });
});

describe("browserAnswers: readiness is an HTTP reply, not a TCP accept", () => {
  const { createServer } = require("node:net") as typeof import("node:net");
  async function withServer(onConn: (s: import("node:net").Socket) => void, fn: (port: number) => Promise<void>) {
    const srv = createServer(onConn);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as import("node:net").AddressInfo).port;
    try {
      await fn(port);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }
  const reply = (status: string, body: string) => (s: import("node:net").Socket) =>
    s.once("data", () => s.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));

  test("a listener that accepts and closes (portproxy, no browser) is not ready", async () => {
    const { browserAnswers } = await import("../src/install/launch.ts");
    await withServer((s) => s.destroy(), async (port) => {
      expect(await browserAnswers("127.0.0.1", port, false)).toBe(false);
      expect(await browserAnswers("127.0.0.1", port, true)).toBe(false);
    });
  });
  test("chromium: /json/version with a Browser field is ready; a 404 or other JSON is not", async () => {
    const { browserAnswers } = await import("../src/install/launch.ts");
    await withServer(reply("200 OK", '{"Browser":"Chrome/1.0"}'), async (port) => expect(await browserAnswers("127.0.0.1", port, false)).toBe(true));
    await withServer(reply("404 Not Found", "nope"), async (port) => expect(await browserAnswers("127.0.0.1", port, false)).toBe(false));
    await withServer(reply("200 OK", '{"ok":true}'), async (port) => expect(await browserAnswers("127.0.0.1", port, false)).toBe(false));
  });
  test("chromium: a reply on a socket the server keeps open is ready (real Chrome does this)", async () => {
    const { browserAnswers } = await import("../src/install/launch.ts");
    const body = '{\n   "Browser": "Chrome/1.0"\n}';
    const held = (s: import("node:net").Socket) =>
      s.once("data", () => s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
    await withServer(held, async (port) => expect(await browserAnswers("127.0.0.1", port, false, 800)).toBe(true));
  });
  test("firefox: any HTTP reply is ready", async () => {
    const { browserAnswers } = await import("../src/install/launch.ts");
    await withServer(reply("404 Not Found", "nope"), async (port) => expect(await browserAnswers("127.0.0.1", port, true)).toBe(true));
  });
  test("nothing listening is not ready", async () => {
    const { browserAnswers } = await import("../src/install/launch.ts");
    let free = 0;
    await withServer(() => {}, async (port) => void (free = port));
    expect(await browserAnswers("127.0.0.1", free, false)).toBe(false);
  });
});
