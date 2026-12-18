/**
 * `cdp browser-list` and `cdp browser-launch`: the launch helper as a command, for scripts that
 * should not parse a shell alias (a setup kit, a CI step). Same binaries and flags as the alias
 * `cdp install` writes (src/install/browser.ts), on every OS; inside WSL 2 it is the WINDOWS
 * browser, with a Windows profile dir, reached over the WSL host resolution in src/wsl.ts.
 *
 * CONTRACT (stable; scripts code against it):
 *   cdp browser-list [--json]
 *       one line per browser choice: `<choice>\t<found|missing>\t<binary>`; --json prints
 *       {"wsl":bool,"networking":"nat"|"mirrored"|null,"browsers":[{choice,found,binary}]}.
 *       Exit 0.
 *   cdp browser-launch --browser <choice> [--port <n>] [--profile-dir <dir>]
 *                      [--timeout-ms <n>] [--dry-run] [--json]
 *       starts the browser detached with its debug port open and waits until the port takes a
 *       TCP connection from here. Prints the endpoint (`http://host:port`, or the ws URL for
 *       Firefox); --json prints {"endpoint","browser","binary","args","alreadyRunning"}.
 *       Exit codes:
 *         0  the port answers (just launched, or it already did: nothing is started then)
 *         1  usage error
 *         2  no binary for that browser (set <CHOICE>_BIN)
 *         3  launched, but the port did not answer within --timeout-ms (default 20000);
 *            in WSL NAT mode this usually means the portproxy in docs/wsl.md is missing
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isWsl, realWslProbe, windowsToWslPath, wslBrowserHost, wslNetworkingMode, type WslProbe } from "../wsl.ts";
import { browserLaunchArgs, detectBrowser, type BrowserChoice } from "./browser.ts";

export const BROWSER_CHOICES: readonly BrowserChoice[] = ["arc", "chrome", "edge", "firefox", "vivaldi", "helium"];

export interface LaunchDeps {
  env?: NodeJS.ProcessEnv;
  wslProbe?: WslProbe;
  /** Start the process detached. Test seam. */
  spawnDetached?: (binary: string, args: string[]) => void;
  /** Does host:port take a TCP connection right now? Test seam. */
  portOpen?: (host: string, port: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

function defaultSpawn(binary: string, args: string[]): void {
  const child = spawn(binary, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

function defaultPortOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(1_000, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

interface LaunchArgs {
  browser?: BrowserChoice;
  port?: number;
  profileDir?: string;
  timeoutMs: number;
  dryRun: boolean;
  json: boolean;
}

function parsePort(v: string | undefined, flag: string): number {
  const n = Number(v);
  if (v === undefined || !/^\d+$/.test(v) || n < 1 || n > 65535) throw new Error(`${flag} must be an integer 1-65535 (got '${v ?? ""}')`);
  return n;
}

function parseLaunchArgs(argv: string[]): LaunchArgs {
  const out: LaunchArgs = { timeoutMs: 20_000, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "--browser": {
        const v = argv[++i]?.toLowerCase();
        if (!v || !(BROWSER_CHOICES as readonly string[]).includes(v)) {
          throw new Error(`--browser must be one of ${BROWSER_CHOICES.join(", ")} (got '${v ?? ""}')`);
        }
        out.browser = v as BrowserChoice;
        break;
      }
      case "--port":
        out.port = parsePort(argv[++i], "--port");
        break;
      case "--profile-dir":
        out.profileDir = argv[++i];
        if (!out.profileDir) throw new Error("--profile-dir needs a value");
        break;
      case "--timeout-ms":
      {
        const v = argv[++i];
        if (v === undefined || !/^\d+$/.test(v) || Number(v) < 1) throw new Error(`--timeout-ms must be a positive integer (got '${v ?? ""}')`);
        out.timeoutMs = Number(v);
      }
        break;
      case "--dry-run":
        out.dryRun = true;
        break;
      case "--json":
        out.json = true;
        break;
      default:
        throw new Error(`unknown option '${a}'`);
    }
  }
  return out;
}

export function browserLaunchHelp(): string {
  return `cdp browser-launch: start a browser with its debug port open and wait for the port.

Usage:
  cdp browser-launch --browser <${BROWSER_CHOICES.join("|")}> [--port <n>] [--profile-dir <dir>]
                     [--timeout-ms <n>] [--dry-run] [--json]
  cdp browser-list [--json]

Inside WSL 2 this starts the WINDOWS browser (docs/wsl.md). The profile is a dedicated one
(Chrome ignores the debug port on the default profile). Exit: 0 port answers, 1 usage,
2 browser not found (set <BROWSER>_BIN), 3 port did not answer in time.`;
}

export async function runBrowserList(argv: string[], deps: LaunchDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const probe = deps.wslProbe ?? realWslProbe;
  const out = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const wsl = isWsl(env, probe) ? probe : undefined;
  const browsers = BROWSER_CHOICES.map((c) => detectBrowser(c, wsl));
  if (argv.includes("--json")) {
    out(`${JSON.stringify({ wsl: !!wsl, networking: wsl ? wslNetworkingMode(env, wsl) : null, browsers })}\n`);
  } else {
    for (const b of browsers) out(`${b.choice}\t${b.found ? "found" : "missing"}\t${b.binary}\n`);
  }
  return 0;
}

export async function runBrowserLaunch(argv: string[], deps: LaunchDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const probe = deps.wslProbe ?? realWslProbe;
  const out = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const err = deps.stderr ?? ((s: string) => void process.stderr.write(s));
  const portOpen = deps.portOpen ?? defaultPortOpen;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  if (argv.includes("--help") || argv.includes("-h")) {
    out(`${browserLaunchHelp()}\n`);
    return 0;
  }
  let args: LaunchArgs;
  try {
    args = parseLaunchArgs(argv);
    if (!args.browser) throw new Error("--browser is required");
  } catch (e) {
    err(`cdp browser-launch: ${(e as Error).message}\n\n${browserLaunchHelp()}\n`);
    return 1;
  }
  const choice = args.browser!;
  const port = args.port ?? (choice === "firefox" ? 9223 : 9222);
  const wsl = isWsl(env, probe) ? probe : undefined;
  const info = detectBrowser(choice, wsl);
  const launchArgs = browserLaunchArgs({ choice, port, profileDir: args.profileDir, wsl }).map((a) =>
    // The alias keeps a literal $HOME for the shell to expand; a direct spawn has no shell.
    a.replace("$HOME", homedir()),
  );
  const host = wslBrowserHost(env, probe) ?? "127.0.0.1";
  const hostPart = host.includes(":") ? `[${host}]` : host;
  const endpoint = choice === "firefox" ? `ws://${hostPart}:${port}/session` : `http://${hostPart}:${port}`;
  const report = (alreadyRunning: boolean) =>
    args.json
      ? `${JSON.stringify({ endpoint, browser: choice, binary: info.binary, args: launchArgs, alreadyRunning })}\n`
      : `${endpoint}\n`;

  if (args.dryRun) {
    out(args.json ? report(false) : `${[info.binary, ...launchArgs].map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" ")}\n`);
    return 0;
  }
  if (await portOpen(host, port)) {
    out(report(true));
    return 0;
  }
  if (!info.found) {
    err(`cdp browser-launch: no ${choice} binary found (looked for ${info.binary}); set ${choice.toUpperCase()}_BIN.\n`);
    return 2;
  }
  const udd = launchArgs.find((a) => a.startsWith("--user-data-dir="));
  const ffIdx = launchArgs.indexOf("--profile");
  const profileDir = udd ? udd.slice("--user-data-dir=".length) : ffIdx !== -1 ? launchArgs[ffIdx + 1] : undefined;
  if (profileDir) {
    try {
      mkdirSync(wsl ? windowsToWslPath(profileDir) : profileDir, { recursive: true });
    } catch {
      // The browser creates it too; a failure here is not fatal.
    }
  }
  (deps.spawnDetached ?? defaultSpawn)(info.binary, launchArgs);

  const deadline = Date.now() + args.timeoutMs;
  while (Date.now() < deadline) {
    if (await portOpen(host, port)) {
      out(report(false));
      return 0;
    }
    await sleep(250);
  }
  const hint =
    wsl && wslNetworkingMode(env, wsl) === "nat"
      ? ` WSL NAT mode: Windows answers only on its loopback, so add the portproxy from docs/wsl.md (or use networkingMode=mirrored).`
      : "";
  err(`cdp browser-launch: started ${info.binary}, but ${host}:${port} did not answer within ${args.timeoutMs} ms.${hint}\n`);
  return 3;
}
