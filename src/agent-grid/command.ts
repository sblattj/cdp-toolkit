/**
 * `cdp agent-grid <enable|disable|status|run>`: the opt-in surface for the agent grid (#26).
 *
 * CLI-only on purpose, like `cdp install`: it is a per-machine switch, not something an agent
 * should flip mid-task, and it adds nothing to tools/list.
 *
 * OFF BY DEFAULT. Nothing runs and nothing is written until `enable`. `enable` installs a per-user
 * LaunchAgent that keeps `cdp agent-grid run` alive across logins; `disable` removes it and stops
 * the watcher. With no watcher running, every cdp-toolkit process skips activity records entirely
 * (activity.ts gridRunning), so off means no extra process, no extra files and no CDP traffic.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gridDir, listActive, liveWatcherPid } from "./activity.ts";
import { ensureHelper, helperPath } from "./helper.ts";
import { helperSink, runWatcher } from "./watcher.ts";
import type { Screen } from "./layout.ts";

export const LAUNCH_LABEL = "io.github.sblattj.cdp-toolkit.agent-grid";
export const DEFAULT_HOTKEY = "ctrl+opt+cmd+g";
/** Env passed through to the LaunchAgent so the watcher sees the same browser and directory. */
const PASS_ENV = ["CDP_BASE", "CDP_ENDPOINTS", "CDP_ENDPOINTS_FILE", "CDP_ARTIFACT_DIR", "CDP_AGENT_GRID_CACHE"];

export const AGENT_GRID_USAGE = `Usage: cdp agent-grid <enable|disable|status|run> [--hotkey ctrl+opt+cmd+g]

Opt-in, always-on-top grid of live thumbnails of every tab cdp-toolkit is driving (any process
sharing the browser). The grid never takes focus and clicks pass through it. macOS only.

  enable    compile the overlay helper (needs swiftc from the Command Line Tools), install a
            LaunchAgent and start the watcher. --hotkey sets the show/hide key (default
            ${DEFAULT_HOTKEY}; 'none' disables it).
  disable   stop the watcher and remove the LaunchAgent. Off is the default.
  status    show whether it is enabled, the watcher pid and the tabs active right now.
  run       run the watcher in the foreground (what the LaunchAgent runs).

cdp-toolkit processes must be 3.11.0 or later to report activity; restart running MCP servers
after upgrading.`;

function plistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCH_LABEL}.plist`);
}

function logPath(): string {
  return join(homedir(), "Library", "Logs", "cdp-toolkit-agent-grid.log");
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The LaunchAgent plist. Pure, so a test can check it. */
export function buildPlist(input: { program: string[]; env: Record<string, string>; log: string }): string {
  const args = input.program.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const env = Object.entries(input.env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(input.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(input.log)}</string>
</dict>
</plist>
`;
}

function run(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}`.trim() }),
    );
  });
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}

async function enable(argv: string[]): Promise<number> {
  if (process.platform !== "darwin") {
    console.error("cdp agent-grid: the overlay is macOS-only for now. See README 'Agent grid'.");
    return 1;
  }
  const bin = await ensureHelper();
  console.log(`overlay helper: ${bin}`);
  const hotkey = flag(argv, "hotkey") ?? DEFAULT_HOTKEY;
  const script = realpathSync(process.argv[1]!);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", CDP_AGENT_GRID_HOTKEY: hotkey };
  for (const k of PASS_ENV) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  await mkdir(join(homedir(), "Library", "Logs"), { recursive: true });
  const uid = process.getuid?.() ?? 501;
  await run("launchctl", ["bootout", `gui/${uid}/${LAUNCH_LABEL}`]);
  await writeFile(plistPath(), buildPlist({ program: [process.execPath, script, "agent-grid", "run"], env, log: logPath() }), "utf8");
  const boot = await run("launchctl", ["bootstrap", `gui/${uid}`, plistPath()]);
  if (boot.code !== 0) {
    console.error(`launchctl bootstrap failed: ${boot.out}`);
    return 1;
  }
  console.log(`agent grid enabled. Hotkey ${hotkey} shows or hides it; it shows itself when a tab starts being automated.`);
  console.log(`watcher: ${process.execPath} ${script} agent-grid run (log ${logPath()})`);
  if (script.includes("/.bun/install/cache/") || script.includes("/_npx/")) {
    console.log("note: this cdp lives in a package-runner cache that can be pruned. Install it globally and re-run enable if the watcher stops.");
  }
  if (/\/(fnm|\.nvm|\.volta|\.asdf|mise)\//.test(process.execPath)) {
    console.log(`note: the watcher runs ${process.execPath}, a version-managed runtime. Re-run enable after switching or removing that version.`);
  }
  return 0;
}

async function disable(): Promise<number> {
  const uid = process.getuid?.() ?? 501;
  if (process.platform === "darwin") await run("launchctl", ["bootout", `gui/${uid}/${LAUNCH_LABEL}`]);
  await unlink(plistPath()).catch(() => undefined);
  const pid = liveWatcherPid();
  if (pid !== undefined) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  console.log("agent grid disabled: watcher stopped, LaunchAgent removed.");
  return 0;
}

async function status(): Promise<number> {
  const pid = liveWatcherPid();
  const active = await listActive();
  const enabled = existsSync(plistPath());
  console.log(
    JSON.stringify(
      {
        enabled,
        watcherPid: pid ?? null,
        artifactDir: gridDir(),
        helper: process.platform === "darwin" ? (existsSync(helperPath()) ? helperPath() : "not built yet") : "unsupported on this platform",
        activeTabs: active.map((r) => ({ targetId: r.targetId, backend: r.backend, label: r.label, tool: r.tool, ageMs: Date.now() - r.at })),
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runForeground(argv: string[]): Promise<number> {
  const log = (l: string) => console.error(`${new Date().toISOString()} ${l}`);
  const bin = await ensureHelper();
  const hotkey = flag(argv, "hotkey") ?? process.env.CDP_AGENT_GRID_HOTKEY ?? DEFAULT_HOTKEY;
  let screen: Screen = { w: 1440, h: 900 };
  const sink = helperSink(bin, { hotkey, log, onScreen: (s) => (screen = s) });
  const ready = await Promise.race([sink.ready, new Promise<null>((r) => setTimeout(() => r(null), 10_000))]);
  if (!ready) {
    log("overlay helper did not report ready within 10 s");
    sink.child.kill();
    return 1;
  }
  screen = ready.screen;
  const ac = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => ac.abort());
  sink.child.on("exit", () => ac.abort());
  log(`agent grid watcher pid ${process.pid}, screen ${screen.w}x${screen.h}@${ready.scale}x, hotkey ${hotkey}`);
  await runWatcher({ sink, screen: () => screen, scale: ready.scale, log, signal: ac.signal });
  return 0;
}

export async function runAgentGrid(argv: string[]): Promise<number> {
  const sub = argv[0];
  try {
    switch (sub) {
      case "enable":
        return await enable(argv.slice(1));
      case "disable":
        return await disable();
      case "status":
        return await status();
      case "run":
        return await runForeground(argv.slice(1));
      default:
        console.log(AGENT_GRID_USAGE);
        return sub === undefined || sub === "--help" || sub === "-h" ? 0 : 1;
    }
  } catch (err) {
    console.error(`cdp agent-grid: ${(err as Error).message}`);
    return 1;
  }
}
