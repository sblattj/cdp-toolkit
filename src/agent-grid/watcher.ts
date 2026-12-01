/**
 * The agent-grid watcher: one long-lived process that shows every tab ANY cdp-toolkit process is
 * driving, as live tiles in the overlay helper (helper.ts).
 *
 * DISCOVERY IS FILES, NOT CDP. Every cdp-toolkit process sharing the artifact directory writes
 * agentgrid-active-*.json records while this watcher's pid file exists (activity.ts). The watcher
 * polls that directory. With no fresh records it touches the browser not at all: no /json/list,
 * no socket. CDP work starts only when there is something to show.
 *
 * CDP HYGIENE, because a bad attach here would hurt the user's real browsing:
 *   - It attaches ONLY to target ids it is about to show, with Target.attachToTarget{flatten}.
 *     It never sends Target.setAutoAttach or Target.setDiscoverTargets, so it can never pause a
 *     new tab with waitForDebuggerOnStart (the Playwright/Puppeteer failure that blanks links).
 *   - It never activates, focuses, resizes, navigates or emulates anything. It only reads pixels:
 *     Page.startScreencast, and Page.captureScreenshot when the tab is backgrounded. Chrome emits
 *     NO screencast frames for a background tab (measured: 0 frames in 3 s on a headed instance,
 *     and test/screencast-smoke.ts measured 1 vs 386), while captureScreenshot of the same
 *     background tab returns in ~25 ms, reflects DOM changes, and leaves the page's
 *     visibilityState 'hidden' and hasFocus() false before and after.
 *   - The browser socket closes when the last tile goes away.
 */
import { CdpConnection } from "../client.ts";
import { browserWsUrl, listTargets } from "../client.ts";
import { chromeLeaseBackend } from "../leases.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  DEFAULT_ACTIVE_WINDOW_MS,
  PID_FILE,
  gridDir,
  listActive,
  liveWatcherPid,
  selectTiles,
  type ActivityRecord,
} from "./activity.ts";
import { layoutTiles, type Rect, type Screen } from "./layout.ts";

export const MAX_TILES = 8;

/** Where tiles and frames go. The Swift helper in production; a recorder in tests. */
export interface GridSink {
  layout(tiles: Array<Rect & { id: string; caption: string }>): void;
  frame(id: string, jpegBase64: string): void;
  show(): void;
  hide(): void;
  close(): void;
}

export interface WatcherOptions {
  sink: GridSink;
  /** The screen visible frame, or a getter when it can change (the helper reports changes). */
  screen: Screen | (() => Screen);
  scale?: number;
  pollMs?: number;
  windowMs?: number;
  /** Poll a background tab with captureScreenshot when no screencast frame arrived for this long. */
  stillMs?: number;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

interface Tile {
  id: string;
  sessionId?: string;
  lastFrameAt: number;
  lastShotAt: number;
  lastShot?: string;
  busy: boolean;
  offFrame?: () => void;
}

export function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(/:$/, "");
  } catch {
    return "";
  }
}

export function captionFor(rec: ActivityRecord | undefined, now: number): string {
  if (!rec) return "";
  const ago = Math.max(0, Math.round((now - rec.at) / 1000));
  return [rec.label, hostOf(rec.url), rec.tool ? `${rec.tool} ${ago}s ago` : `${ago}s ago`].filter(Boolean).join(" · ");
}

/** Claim the pid file. Refuses if another live watcher holds it. */
export async function claimPidFile(dir: string = gridDir()): Promise<void> {
  const other = liveWatcherPid(dir);
  if (other !== undefined && other !== process.pid) {
    throw new Error(`an agent grid watcher is already running (pid ${other})`);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, PID_FILE), String(process.pid), "utf8");
}

export async function releasePidFile(dir: string = gridDir()): Promise<void> {
  const path = join(dir, PID_FILE);
  const pid = Number((await readFile(path, "utf8").catch(() => "")).trim());
  if (pid === process.pid) await unlink(path).catch(() => undefined);
}

export async function runWatcher(opts: WatcherOptions): Promise<void> {
  const log = opts.log ?? (() => undefined);
  const pollMs = opts.pollMs ?? 500;
  const windowMs = opts.windowMs ?? DEFAULT_ACTIVE_WINDOW_MS;
  const stillMs = opts.stillMs ?? 1_000;
  const backend = chromeLeaseBackend();
  const scale = opts.scale ?? 1;

  let conn: CdpConnection | undefined;
  const tiles = new Map<string, Tile>();
  let order: string[] = [];
  let lastLayoutKey = "";

  const openConn = async (): Promise<CdpConnection> => {
    if (conn) return conn;
    conn = await new CdpConnection(await browserWsUrl(), { timeoutMs: 5_000 }).connect();
    log(`connected to browser for ${backend}`);
    return conn;
  };

  const closeConn = (): void => {
    if (!conn) return;
    conn.close();
    conn = undefined;
    log("closed browser socket (no tiles)");
  };

  const attach = async (id: string, rect: Rect): Promise<void> => {
    const c = await openConn();
    const tile: Tile = { id, lastFrameAt: 0, lastShotAt: 0, busy: false };
    tiles.set(id, tile);
    try {
      const { sessionId } = await c.send<{ sessionId: string }>("Target.attachToTarget", { targetId: id, flatten: true });
      tile.sessionId = sessionId;
      tile.offFrame = c.on("Page.screencastFrame", (params, sid) => {
        if (sid !== sessionId) return;
        const p = params as { data: string; sessionId: number };
        tile.lastFrameAt = Date.now();
        opts.sink.frame(id, p.data);
        void c.send("Page.screencastFrameAck", { sessionId: p.sessionId }, { sessionId }).catch(() => undefined);
      });
      await c.send(
        "Page.startScreencast",
        { format: "jpeg", quality: 60, maxWidth: Math.round(rect.w * scale), maxHeight: Math.round(rect.h * scale), everyNthFrame: 1 },
        { sessionId },
      );
      log(`tile + ${id}`);
    } catch (err) {
      log(`attach ${id} failed: ${(err as Error).message}`);
    }
  };

  const detach = async (id: string): Promise<void> => {
    const tile = tiles.get(id);
    tiles.delete(id);
    if (!tile) return;
    tile.offFrame?.();
    if (conn && tile.sessionId) {
      await conn.send("Page.stopScreencast", {}, { sessionId: tile.sessionId }).catch(() => undefined);
      await conn.send("Target.detachFromTarget", { sessionId: tile.sessionId }).catch(() => undefined);
    }
    log(`tile - ${id}`);
  };

  /** Background tabs paint nothing, so screencast is silent: take a still instead. */
  const still = async (tile: Tile, rect: Rect, now: number): Promise<void> => {
    if (!conn || !tile.sessionId || tile.busy) return;
    if (now - tile.lastFrameAt < stillMs || now - tile.lastShotAt < stillMs) return;
    tile.busy = true;
    tile.lastShotAt = now;
    try {
      const sid = tile.sessionId;
      const m = await conn.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>(
        "Page.getLayoutMetrics",
        {},
        { sessionId: sid },
      );
      const vv = m.cssVisualViewport;
      const s = Math.min(1, (rect.w * scale) / Math.max(1, vv.clientWidth));
      const shot = await conn.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 60, clip: { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale: s } },
        { sessionId: sid, timeoutMs: 4_000 },
      );
      if (shot.data && shot.data !== tile.lastShot) {
        tile.lastShot = shot.data;
        opts.sink.frame(tile.id, shot.data);
      }
    } catch (err) {
      log(`still ${tile.id} failed: ${(err as Error).message}`);
    } finally {
      tile.busy = false;
    }
  };

  const tick = async (): Promise<void> => {
    const now = Date.now();
    const records = await listActive({ windowMs, now });
    const forBackend = records.filter((r) => r.backend === backend);
    if (forBackend.length === 0 && tiles.size === 0) {
      if (order.length) {
        order = [];
        opts.sink.layout([]);
        opts.sink.hide();
        lastLayoutKey = "";
      }
      return; // nothing to show: no CDP traffic at all
    }
    let liveIds: Set<string>;
    try {
      // "other" too: another process's CDP_HIDDEN_TABS tab is listed as type "other" (only the owning
      // process relabels it, cdp/hiddenTabs.ts markHiddenTargets). Only ids with an activity record are
      // ever tiled, so a browser's own "other" targets never show.
      liveIds = new Set((await listTargets()).filter((t) => t.type === "page" || t.type === "other").map((t) => t.id));
    } catch (err) {
      log(`target list failed: ${(err as Error).message}`);
      return;
    }
    const next = selectTiles({ records: forBackend, backend, liveIds, previous: order, max: MAX_TILES });
    const added = next.filter((id) => !order.includes(id));
    const removed = order.filter((id) => !next.includes(id));
    order = next;
    for (const id of removed) await detach(id);
    const screen = typeof opts.screen === "function" ? opts.screen() : opts.screen;
    const rects = layoutTiles(order.length, screen);
    const byId = new Map(forBackend.map((r) => [r.targetId, r]));
    const tileRects = order.map((id, i) => ({ id, ...rects[i]!, caption: captionFor(byId.get(id), now) }));
    const key = JSON.stringify(tileRects);
    if (key !== lastLayoutKey) {
      opts.sink.layout(tileRects);
      lastLayoutKey = key;
    }
    for (const id of added) await attach(id, rects[order.indexOf(id)]!);
    // Auto-show when a tab STARTS being automated, even if the user hid the grid with the hotkey.
    if (added.length) opts.sink.show();
    if (order.length === 0) {
      opts.sink.hide();
      closeConn();
      return;
    }
    await Promise.all(order.map((id, i) => (tiles.get(id) ? still(tiles.get(id)!, rects[i]!, now) : undefined)));
  };

  await claimPidFile();
  try {
    while (!opts.signal?.aborted) {
      await tick().catch((err) => log(`tick failed: ${(err as Error).message}`));
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    for (const id of [...tiles.keys()]) await detach(id);
    closeConn();
    await releasePidFile();
    opts.sink.close();
  }
}

/* ------------------------------ the helper sink ------------------------------ */

export interface HelperSink extends GridSink {
  ready: Promise<{ screen: Screen; scale: number; window: number }>;
  child: ChildProcess;
}

/** Spawn the compiled Swift helper and speak its newline-JSON protocol. */
export function helperSink(bin: string, opts: { hotkey?: string; log?: (l: string) => void; onScreen?: (s: Screen) => void } = {}): HelperSink {
  const args = opts.hotkey === "none" ? ["--no-hotkey"] : opts.hotkey ? ["--hotkey", opts.hotkey] : [];
  const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
  const send = (o: unknown): void => {
    if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(o)}\n`);
  };
  let resolveReady!: (v: { screen: Screen; scale: number; window: number }) => void;
  const ready = new Promise<{ screen: Screen; scale: number; window: number }>((r) => (resolveReady = r));
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let msg: { t?: string; screen?: Screen; scale?: number; window?: number; visible?: boolean; source?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.t === "ready" && msg.screen) resolveReady({ screen: msg.screen, scale: msg.scale ?? 1, window: msg.window ?? 0 });
    else if (msg.t === "screen" && msg.screen) opts.onScreen?.(msg.screen);
    else if (msg.t === "visibility") opts.log?.(`grid ${msg.visible ? "shown" : "hidden"} (${msg.source})`);
  });
  createInterface({ input: child.stderr! }).on("line", (l) => opts.log?.(`helper: ${l}`));
  return {
    ready,
    child,
    layout: (tiles) => send({ t: "layout", tiles }),
    frame: (id, jpeg) => send({ t: "frame", id, jpeg }),
    show: () => send({ t: "show" }),
    hide: () => send({ t: "hide" }),
    close: () => {
      send({ t: "quit" });
      child.stdin?.end();
    },
  };
}
