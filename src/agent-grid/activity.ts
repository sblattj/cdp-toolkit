/**
 * Agent-grid activity records: "which tabs is ANY cdp-toolkit process driving right now".
 *
 * WHY A FILE PER TAB, IN THE LEASE DIRECTORY. Same reason as leases.ts and origins.ts: one
 * MCP server process per agent drives one shared browser, so module state would only ever
 * see this process's own tabs. The grid watcher is a separate process that has to see all
 * of them, so the signal has to live on disk where every process writes and the watcher
 * reads. Lease `lastUsedAt` is NOT enough on its own: touchLease only runs for a tab that is
 * already leased (leases.ts assertLeaseOk), and outside CDP_REQUIRE_LEASE most driven tabs
 * carry no lease at all.
 *
 * WHERE IT IS WRITTEN. assertLeaseOk (src/leases.ts) is the single choke point every
 * target-resolution path goes through (client.ts resolveTarget, shared-tools.ts
 * resolveContext, the Firefox driver), and recordOrigin (src/origins.ts) is where every tab
 * this toolkit creates is recorded. Both call noteActivity, so a tool added tomorrow lights
 * up the grid with no action from its author.
 *
 * WHY IT COSTS NOTHING WHEN THE FEATURE IS OFF. noteActivity first asks gridRunning(), which
 * is true only while a watcher process has its pid file in the directory AND that pid is
 * alive. That answer is cached for a couple of seconds, so with the grid off a tool call
 * costs at most one stat() every few seconds and writes nothing. No watcher, no records.
 *
 * WHY THROTTLED. activity.ts (the human-input beacon) declined per-click disk writes. This
 * module writes at most once per tab per THROTTLE_MS per process, and only while the grid
 * is on, which keeps a burst of clicks to one small write.
 *
 * WRITES ARE TEMP-THEN-RENAME so the watcher never reads half a record. Filenames start with
 * `agentgrid-`, which the lease and origin readdir regexes (^lease-, ^origin-) never match.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Read per call so tests can redirect it; must match leases.ts leaseDir(). */
export function gridDir(): string {
  return process.env.CDP_ARTIFACT_DIR ?? "/tmp/cdp-toolkit";
}

export const PID_FILE = "agentgrid-watcher.pid";
const ACTIVE_PREFIX = "agentgrid-active-";
const ACTIVE_RE = /^agentgrid-active-(.+)\.json$/;

/** One write per tab per process at most this often. */
export const THROTTLE_MS = 750;
/** A tab with no tool call for this long drops off the grid. */
export const DEFAULT_ACTIVE_WINDOW_MS = 30_000;

export interface ActivityRecord {
  /** Lease backend key: "chrome", "chrome@<endpoint>" or "firefox". */
  backend: string;
  targetId: string;
  /** CDP_AGENT_LABEL, else pid-<pid>. Shown in the tile caption. */
  label: string;
  pid: number;
  /** Epoch ms of the last tool call that resolved this tab. */
  at: number;
  /** Name of that tool, when the dispatch scope knew it. */
  tool?: string;
  url?: string;
}

/* ---------------------------- tool-name scope ---------------------------- */

const toolScope = new AsyncLocalStorage<string>();

/** mcp.ts runTool and cli.ts wrap each dispatch in this so the caption can say what ran. */
export function withToolName<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return toolScope.run(name, fn);
}

export function currentToolName(): string | undefined {
  return toolScope.getStore();
}

/* ------------------------------ is it on? ------------------------------ */

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The watcher pid from the pid file, if the file exists and that process is alive. */
export function liveWatcherPid(dir: string = gridDir()): number | undefined {
  try {
    const pid = Number(readFileSync(join(dir, PID_FILE), "utf8").trim());
    return pidAlive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

let cache: { dir: string; until: number; on: boolean } | undefined;
const CACHE_MS = 2_000;

/**
 * Whether a grid watcher is running for this artifact directory. Cached for CACHE_MS so the
 * off path is one stat() every two seconds at most. The stat comes first: with no pid file
 * there is no read and no kill(0).
 */
export function gridRunning(now: number = Date.now()): boolean {
  const dir = gridDir();
  if (cache && cache.dir === dir && now < cache.until) return cache.on;
  let on = false;
  try {
    statSync(join(dir, PID_FILE));
    on = liveWatcherPid(dir) !== undefined;
  } catch {
    on = false;
  }
  cache = { dir, until: now + CACHE_MS, on };
  return on;
}

/** Test hook: forget the cached answer and the throttle table. */
export function resetActivityCache(): void {
  cache = undefined;
  lastWrite.clear();
}

/* ------------------------------ writing ------------------------------ */

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._@-]/g, "_");
}

export function activityFile(backend: string, targetId: string, dir: string = gridDir()): string {
  return join(dir, `${ACTIVE_PREFIX}${safeId(backend)}-${safeId(targetId)}.json`);
}

const lastWrite = new Map<string, number>();

export function agentLabel(): string {
  const raw = (process.env.CDP_AGENT_LABEL ?? "").trim();
  return raw.length ? raw.slice(0, 64) : `pid-${process.pid}`;
}

/**
 * Record that this process just drove `targetId`. Never throws and never blocks the
 * caller's real work on disk errors: this is an annotation for a viewer.
 */
export async function noteActivity(
  backend: string,
  targetId: string,
  ctx: { url?: string; label?: string; now?: number } = {},
): Promise<void> {
  const now = ctx.now ?? Date.now();
  if (!gridRunning(now)) return;
  const key = `${backend}\u0000${targetId}`;
  const prev = lastWrite.get(key);
  if (prev !== undefined && now - prev < THROTTLE_MS) return;
  lastWrite.set(key, now);
  const rec: ActivityRecord = {
    backend,
    targetId,
    label: ctx.label && ctx.label.length ? ctx.label : agentLabel(),
    pid: process.pid,
    at: now,
    tool: currentToolName(),
    url: ctx.url,
  };
  const dir = gridDir();
  const file = activityFile(backend, targetId, dir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, JSON.stringify(rec), "utf8");
    await rename(tmp, file);
  } catch {
    await unlink(tmp).catch(() => undefined);
  }
}

/* ------------------------------ reading ------------------------------ */

/**
 * Every activity record newer than `windowMs`, newest first. Records older than 10x the
 * window are deleted on read (the same reap-on-read rule origins.ts uses), so the directory
 * stays bounded with nothing scheduled.
 */
export async function listActive(
  opts: { windowMs?: number; now?: number; dir?: string } = {},
): Promise<ActivityRecord[]> {
  const dir = opts.dir ?? gridDir();
  const now = opts.now ?? Date.now();
  const windowMs = opts.windowMs ?? DEFAULT_ACTIVE_WINDOW_MS;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: ActivityRecord[] = [];
  for (const name of names) {
    if (!ACTIVE_RE.test(name)) continue;
    const path = join(dir, name);
    let rec: ActivityRecord;
    try {
      rec = JSON.parse(await readFile(path, "utf8")) as ActivityRecord;
    } catch {
      continue;
    }
    if (typeof rec?.targetId !== "string" || typeof rec.at !== "number") continue;
    const age = now - rec.at;
    if (age > windowMs * 10) {
      await unlink(path).catch(() => undefined);
      continue;
    }
    if (age <= windowMs) out.push(rec);
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}

/**
 * Which tiles to show: active records for this watcher's backend whose tab still exists,
 * capped at `max`, kept in FIRST-SEEN order so tiles do not jump around on every click.
 * Pure, so the selection rules are unit-tested without a browser.
 */
export function selectTiles(input: {
  records: ActivityRecord[];
  backend: string;
  liveIds: Set<string>;
  previous: string[];
  max: number;
}): string[] {
  const active = new Set(
    input.records.filter((r) => r.backend === input.backend && input.liveIds.has(r.targetId)).map((r) => r.targetId),
  );
  // The `max` most recently driven tabs win a slot (records are newest first)...
  const winners = new Set<string>();
  for (const r of input.records) {
    if (winners.size >= input.max) break;
    if (active.has(r.targetId)) winners.add(r.targetId);
  }
  // ...but tiles already on screen keep their position, and newcomers go at the end.
  const kept = input.previous.filter((id) => winners.has(id));
  for (const id of winners) if (!kept.includes(id)) kept.push(id);
  return kept;
}
