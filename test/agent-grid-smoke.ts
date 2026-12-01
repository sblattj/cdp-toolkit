/**
 * Live proof for the agent grid (#26) against a DISPOSABLE headless browser.
 *
 * Owns everything it touches: its own headless Chromium-family browser (CHROME_BIN, its own
 * --user-data-dir and port, killed in finally), its own CDP_ARTIFACT_DIR, and a counting proxy in
 * front of the browser so every CDP connection and message is attributable. Never point it at a
 * browser you care about.
 *
 *   CHROME_BIN=/path/to/chromium bun run test/agent-grid-smoke.ts [--base /path/to/pre-feature/checkout] [--overlay]
 *
 * Phases:
 *   OFF   two lanes (separate CLI processes) drive two tabs with no watcher. Expect: no agentgrid
 *         files, no watcher, and (with --base) the exact same CDP connection and message counts as
 *         the same workload on the pre-feature code.
 *   ON    start the watcher (in-process, real runWatcher), drive the same two lanes. Expect: two
 *         tiles, frames for both, captions naming each lane, auto-show; a tab opened by a
 *         non-toolkit path (HTTP /json/new) still loads (nothing paused it); the watcher never sent
 *         Target.setAutoAttach. With --overlay the sink is the real Swift helper: the frontmost app
 *         must not change when tiles appear, and the overlay window is screen-captured.
 *   QUIET lanes stop. Expect: tiles drop, the grid hides, the watcher's browser socket closes.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const BASE_CHECKOUT = argv.includes("--base") ? resolve(argv[argv.indexOf("--base") + 1]!) : undefined;
const OVERLAY = argv.includes("--overlay");
const HERE = fileURLToPath(new URL("..", import.meta.url));
const CHROME = process.env.CHROME_BIN;
if (!CHROME) throw new Error("set CHROME_BIN to a Chromium-family browser binary (never your daily browser profile)");

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ browser + proxy ------------------------------ */

const profile = mkdtempSync(join(tmpdir(), "agrid-smoke-profile-"));
const artifacts = mkdtempSync(join(tmpdir(), "agrid-smoke-artifacts-"));
const browserPort = 9400 + Math.floor(Math.random() * 400);
const browser = spawn(CHROME, ["--headless=new", `--user-data-dir=${profile}`, `--remote-debugging-port=${browserPort}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const real = `127.0.0.1:${browserPort}`;

/** Per-client-tag traffic counters. The tag is the first path segment the client used (see below). */
interface Stats { conns: number; open: number; msgs: number; methods: Map<string, number>; http: number }
const stats = new Map<string, Stats>();
const stat = (tag: string): Stats => {
  let s = stats.get(tag);
  if (!s) stats.set(tag, (s = { conns: 0, open: 0, msgs: 0, methods: new Map(), http: 0 }));
  return s;
};
// Each client gets its own proxy port so traffic is attributable: lanes, base lanes, watcher.
type Sock = { data: { tag: string; up: WebSocket; queue: string[] }; send(m: string): void; close(): void };
type ServeOpts = {
  port: number;
  fetch(req: Request, srv: { port: number; upgrade(req: Request, o: { data: Sock["data"] }): boolean }): Response | undefined | Promise<Response | undefined>;
  websocket: { open(ws: Sock): void; message(ws: Sock, m: string | Buffer): void; close(ws: Sock): void };
};
// bun-types is not an allowed devDep (tsconfig.json), so declare the slice of Bun this uses.
declare const Bun: { serve(o: ServeOpts): { port: number; stop(force?: boolean): void }; sleep(ms: number): Promise<void> };
const proxies: Array<{ stop(): void }> = [];
function proxy(tag: string): string {
  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/devtools/")) {
        const up = new WebSocket(`ws://${real}${url.pathname}`);
        if (srv.upgrade(req, { data: { tag, up, queue: [] } })) return undefined;
        return new Response("no upgrade", { status: 400 });
      }
      stat(tag).http++;
      const res = await fetch(`http://${real}${url.pathname}${url.search}`, { method: req.method });
      const text = (await res.text()).replaceAll(real, `127.0.0.1:${srv.port}`).replaceAll(`localhost:${browserPort}`, `127.0.0.1:${srv.port}`);
      return new Response(text, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
    },
    websocket: {
      open(ws: Sock) {
        const s = stat(ws.data.tag);
        s.conns++;
        s.open++;
        ws.data.up.onopen = () => {
          for (const m of ws.data.queue.splice(0)) ws.data.up.send(m);
        };
        ws.data.up.onmessage = (e) => ws.send(String(e.data));
        ws.data.up.onclose = () => ws.close();
      },
      message(ws: Sock, msg: string | Buffer) {
        const text = String(msg);
        const s = stat(ws.data.tag);
        s.msgs++;
        try {
          const m = JSON.parse(text) as { method?: string };
          if (m.method) s.methods.set(m.method, (s.methods.get(m.method) ?? 0) + 1);
        } catch {
          /* not json */
        }
        if (ws.data.up.readyState === WebSocket.OPEN) ws.data.up.send(text);
        else ws.data.queue.push(text);
      },
      close(ws: Sock) {
        stat(ws.data.tag).open--;
        ws.data.up.close();
      },
    },
  });
  proxies.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/* ------------------------------ lanes ------------------------------ */

function cli(checkout: string, base: string, label: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    const child = spawn("bun", ["run", join(checkout, "src/cli.ts"), ...args], {
      env: { ...process.env, CDP_BASE: base, CDP_ARTIFACT_DIR: artifacts, CDP_AGENT_LABEL: label, CDP_RESTORE_FRONT_APP: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("exit", (code) => {
      clearTimeout(t);
      code === 0 ? res(out) : rej(new Error(`${label} ${args[0]} exit ${code}: ${err.slice(0, 400)}`));
    });
  });
}

const pageFor = (label: string) =>
  `data:text/html,<title>${label}</title><body style="margin:0;font:bold 64px sans-serif;background:${label.endsWith("a") ? "%23224" : "%23422"};color:white"><div id=l>${label}</div><div id=n>0</div></body>`;

/** One lane: open a tab, then change its DOM `steps` times. Returns the tab's targetId. */
async function lane(checkout: string, base: string, label: string, steps: number): Promise<string> {
  const opened = JSON.parse(await cli(checkout, base, label, ["new_page", "--url", pageFor(label)])) as { targetId?: string; id?: string };
  const id = opened.targetId ?? opened.id;
  if (!id) throw new Error(`new_page returned no id: ${JSON.stringify(opened)}`);
  for (let i = 1; i <= steps; i++) {
    await cli(checkout, base, label, ["evaluate_script", "--target", id, "--expression", `document.getElementById('n').textContent='step ${i}'`]);
    await sleep(300);
  }
  return id;
}

const gridFiles = () => readdirSync(artifacts).filter((n) => n.startsWith("agentgrid-"));
const pagesNow = async () => (await (await fetch(`http://${real}/json/list`)).json()) as Array<{ id: string; type: string; title: string; url: string }>;

/* ------------------------------ run ------------------------------ */

let exitCode = 1;
try {
  for (let i = 0; i < 60 && !(await fetch(`http://${real}/json/version`).then((r) => r.ok).catch(() => false)); i++) await sleep(250);
  console.log(`browser ${CHROME} headless on :${browserPort}, artifacts ${artifacts}`);

  // ---------- OFF ----------
  const offBase = proxy("off");
  const offIds = await Promise.all([lane(HERE, offBase, "lane-a", 3), lane(HERE, offBase, "lane-b", 3)]);
  const off = stat("off");
  check("OFF: no agentgrid files written", gridFiles().length === 0, `files=${JSON.stringify(gridFiles())}`);
  const watcherProcs = (() => {
    try {
      return execFileSync("pgrep", ["-f", "agent-grid run"]).toString().trim();
    } catch {
      return "";
    }
  })();
  check("OFF: no watcher process", watcherProcs === "", `pgrep -f 'agent-grid run' -> ${watcherProcs || "(none)"}`);
  if (BASE_CHECKOUT) {
    const baseProxy = proxy("base");
    await Promise.all([lane(BASE_CHECKOUT, baseProxy, "lane-a", 3), lane(BASE_CHECKOUT, baseProxy, "lane-b", 3)]);
    const b = stat("base");
    check(
      "OFF == pre-feature baseline (same workload)",
      b.conns === off.conns && b.msgs === off.msgs && b.http === off.http,
      `feature-off conns=${off.conns} msgs=${off.msgs} http=${off.http} | pre-feature conns=${b.conns} msgs=${b.msgs} http=${b.http}`,
    );
  }
  for (const id of offIds) await fetch(`http://${real}/json/close/${id}`);

  // ---------- ON ----------
  process.env.CDP_ARTIFACT_DIR = artifacts;
  const watchBase = proxy("watcher");
  process.env.CDP_BASE = watchBase;
  const { runWatcher, helperSink } = await import("../src/agent-grid/watcher.ts");
  const { resetEndpointCache } = await import("../src/endpoints.ts");
  resetEndpointCache();

  const frames = new Map<string, number>();
  const layouts: Array<Array<{ id: string; caption: string; x: number; y: number; w: number; h: number }>> = [];
  let shows = 0;
  let hides = 0;
  let helper: ReturnType<typeof helperSink> | undefined;
  let screen = { w: 1496, h: 939 };
  let scale = 1;
  let frontBefore = "";
  const front = () => {
    try {
      const asn = execFileSync("lsappinfo", ["front"]).toString().trim();
      return /"?pid"?\s*=\s*(\d+)/.exec(execFileSync("lsappinfo", ["info", "-only", "pid", asn]).toString())?.[1] ?? "";
    } catch {
      return "";
    }
  };
  if (OVERLAY) {
    const { ensureHelper } = await import("../src/agent-grid/helper.ts");
    helper = helperSink(await ensureHelper(), { hotkey: "none" });
    const ready = await helper.ready;
    screen = ready.screen;
    scale = ready.scale;
    frontBefore = front();
    console.log(`overlay helper ready: screen ${screen.w}x${screen.h}@${scale}x window ${ready.window}, frontmost pid ${frontBefore}`);
  }
  const sink = {
    layout: (t: (typeof layouts)[number]) => {
      layouts.push(t);
      helper?.layout(t);
    },
    frame: (id: string, jpeg: string) => {
      frames.set(id, (frames.get(id) ?? 0) + 1);
      helper?.frame(id, jpeg);
    },
    show: () => {
      shows++;
      helper?.show();
    },
    hide: () => {
      hides++;
      helper?.hide();
    },
    close: () => helper?.close(),
  };
  const ac = new AbortController();
  const logLines: string[] = [];
  const watching = runWatcher({ sink, screen, scale, pollMs: 300, windowMs: 4_000, stillMs: 700, signal: ac.signal, log: (l) => logLines.push(l) });
  await sleep(500);
  check("ON: watcher pid file present", existsSync(join(artifacts, "agentgrid-watcher.pid")), "agentgrid-watcher.pid");
  check("ON: idle watcher holds no browser socket", stat("watcher").conns === 0, `watcher conns=${stat("watcher").conns}`);

  const onLaneP = proxy("on");
  const lanesP = Promise.all([lane(HERE, onLaneP, "lane-a", 8), lane(HERE, onLaneP, "lane-b", 8)]);
  await sleep(2_500);
  // A tab opened by a NON-toolkit path while the grid is attached elsewhere must load normally.
  const humanTab = (await (await fetch(`http://${real}/json/new?${encodeURI("data:text/html,<title>human-tab-loaded</title>hi")}`, { method: "PUT" })).json()) as { id: string };
  await sleep(1_500);
  const human = (await pagesNow()).find((p) => p.id === humanTab.id);
  check("ON: a tab opened outside the toolkit loads (not paused)", human?.title === "human-tab-loaded", `title=${JSON.stringify(human?.title)}`);

  if (OVERLAY) {
    const after = front();
    check("ON: frontmost app unchanged after tiles appeared", after === frontBefore && after !== "", `before=${frontBefore} after=${after}`);
    const ready = await helper!.ready;
    const shot = join(tmpdir(), "agent-grid-overlay.png");
    execFileSync("screencapture", ["-x", "-o", "-l", String(ready.window), shot]);
    check("ON: overlay window captured", existsSync(shot) && statSync(shot).size > 0, shot);
  }

  const laneIds = await lanesP;
  const maxTiles = Math.max(...layouts.map((l) => l.length));
  check("ON: both lanes became tiles", maxTiles === 2 && laneIds.every((id) => layouts.some((l) => l.some((t) => t.id === id))), `max tiles=${maxTiles}`);
  check("ON: frames arrived for both tiles", laneIds.every((id) => (frames.get(id) ?? 0) > 0), laneIds.map((id) => `${id.slice(0, 6)}=${frames.get(id) ?? 0}`).join(" "));
  const captions = layouts.flat().map((t) => t.caption);
  check("ON: captions name each lane, its host and the tool", ["lane-a", "lane-b"].every((l) => captions.some((c) => c.startsWith(`${l} · `) && /evaluate_script|new_page/.test(c))), JSON.stringify([...new Set(captions)].slice(0, 4)));
  const two = layouts.find((l) => l.length === 2)!;
  check("ON: tiles stay in the left half, top-left anchored", two.every((t) => t.x + t.w <= screen.w / 2) && two[0]!.x === 8 && two[0]!.y === 8, JSON.stringify(two.map(({ x, y, w, h }) => ({ x, y, w, h }))));
  check("ON: grid auto-showed", shows >= 1, `show commands=${shows}`);
  const w = stat("watcher");
  check(
    "ON: watcher never sent Target.setAutoAttach / setDiscoverTargets / activateTarget / bringToFront",
    !["Target.setAutoAttach", "Target.setDiscoverTargets", "Target.activateTarget", "Page.bringToFront"].some((m) => w.methods.has(m)),
    `methods: ${[...w.methods].map(([m, n]) => `${m}=${n}`).join(", ")}`,
  );
  check("ON: lane records name the right tool and label", gridFiles().some((n) => n.startsWith("agentgrid-active-")), JSON.stringify(gridFiles()));

  // ---------- QUIET ----------
  await sleep(6_000);
  const last = layouts.at(-1) ?? [];
  check("QUIET: tiles dropped after the activity window", last.length === 0, `last layout tiles=${last.length}`);
  check("QUIET: grid hidden", hides >= 1, `hide commands=${hides}`);
  check("QUIET: watcher browser socket closed", stat("watcher").open === 0 && stat("watcher").conns >= 1, `watcher conns=${stat("watcher").conns} open=${stat("watcher").open}`);

  ac.abort();
  await watching;
  check("STOP: pid file removed on exit", !existsSync(join(artifacts, "agentgrid-watcher.pid")), "agentgrid-watcher.pid gone");
  if (process.env.AGRID_LOG) console.log(logLines.join("\n"));
  exitCode = checks.every((c) => c.ok) ? 0 : 1;
} catch (err) {
  console.error(`smoke failed: ${(err as Error).stack}`);
} finally {
  for (const p of proxies) p.stop();
  browser.kill("SIGKILL");
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  rmSync(artifacts, { recursive: true, force: true });
  console.log(`\n${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
  process.exit(exitCode);
}
