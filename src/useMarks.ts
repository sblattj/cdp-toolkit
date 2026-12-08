/**
 * Which tabs a tool may have changed, for close_page {ifUntouched}. Two kinds of file in the lease
 * directory, next to the origin records:
 *
 * `touched-<targetId>`: a tool that may change the page was about to run on this tab. The name holds
 * no endpoint or namespace, so it counts however the caller named the browser. Written BEFORE the
 * tool runs, whether or not the tab has a record, and never removed while the tab can have one.
 *
 * `opening-<uuid>`: a tab is being created and its record is not on disk yet. Only a caller that
 * cannot write its mark looks at it. Such a caller must not run on a tab whose record is about to
 * say "nothing happened here", so it waits until the file is gone or too old to count. The creator
 * gives up tracking well before that age, and also when somebody else removed the file.
 *
 * A tab can close only with a record that names its first document (origins.ts) and no mark, so
 * whatever is missing, late or unreadable keeps the tab open.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { currentEndpoint } from "./endpoints.ts";
import { BACKEND_KEY_SOURCE, leaseDir } from "./leases.ts";

/** An `opening` file older than this counts for nothing. */
const OPENING_EXPIRES_MS = 3_500;
/** The creator must have its record on disk by then. Longer than NEW_TARGET_SETTLE_MS, so a slow page still counts. */
const OPENING_LIMIT_MS = 2_800;
/** Leftovers younger than this are not cleaned up: their tab may still be getting its record. */
const LEFTOVER_MS = 60_000;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const safeId = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");
export const touchedFile = (targetId: string) => join(leaseDir(), `touched-${safeId(targetId)}`);

/** `code` makes it pass through the driver's and MCP's error mapping unchanged. */
export class UseMarkError extends Error {
  readonly code = "page-error" as const;
  constructor(path: string, cause: unknown) {
    super(
      `Not run: this tool may change the page, and that could not be recorded in ${path} (${codeOf(cause) ?? "unreadable"}). ` +
        `Without that record close_page {ifUntouched} could close the tab and lose the change. ` +
        `Make ${leaseDir()} readable and writable for this process and check that the disk is not full, then call the tool again.`,
    );
    this.name = "UseMarkError";
  }
}

/** Names in the lease directory. None when it does not exist; any other failure throws. */
async function names(): Promise<string[]> {
  try {
    return await readdir(leaseDir());
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw new UseMarkError(leaseDir(), error);
  }
}

/** The (file-safe) ids whose record says, or may say, that the tab is still tracked. */
async function trackedIds(): Promise<Set<string>> {
  const record = new RegExp(`^origin-(?:${BACKEND_KEY_SOURCE})-(.+)\\.json$`);
  const ids = new Set<string>();
  await Promise.all((await names()).map(async (name) => {
    if (!name.startsWith("origin-") || !name.endsWith(".json")) return;
    try {
      const rec = JSON.parse(await readFile(join(leaseDir(), name), "utf8")) as { targetId?: unknown; firstDocument?: unknown };
      if (rec.firstDocument === undefined) return;
      if (typeof rec.targetId === "string") return void ids.add(safeId(rec.targetId));
    } catch (error) {
      if (codeOf(error) === "ENOENT") return;
    }
    const id = record.exec(name)?.at(-1);
    if (id) ids.add(id);
  }));
  return ids;
}

/** Can this `opening` file still belong to a tab that is about to get a record? */
async function stillOpening(file: string): Promise<boolean> {
  const info = await stat(file).catch((error) => codeOf(error) === "ENOENT" ? undefined : null);
  if (info === undefined) return false;
  if (info && Date.now() - info.mtimeMs > OPENING_EXPIRES_MS) return false;
  try {
    const owner = JSON.parse(await readFile(file, "utf8")) as { pid?: unknown; host?: unknown };
    // A pid says nothing about a process on another host or in another container.
    if (owner.host === hostname() && typeof owner.pid === "number") process.kill(owner.pid, 0);
  } catch (error) {
    if (codeOf(error) === "ESRCH") return false;
  }
  return true;
}

async function openingsDone(): Promise<void> {
  const files = (await names()).filter((name) => name.startsWith("opening-")).map((name) => join(leaseDir(), name));
  const deadline = performance.now() + OPENING_EXPIRES_MS;
  for (const file of files) while (performance.now() < deadline && await stillOpening(file)) await delay(25);
}

async function markOne(targetId: string): Promise<void> {
  const file = touchedFile(targetId);
  try {
    await writeFile(file, JSON.stringify({ base: currentEndpoint().base }), { flag: "wx" });
  } catch (error) {
    // No directory: no tab has a record, and none is being opened, since that creates it first.
    if (codeOf(error) === "ENOENT") return;
    if (codeOf(error) === "EEXIST" || await stat(file).then(() => true, () => false)) return;
    await openingsDone();
    if ((await trackedIds()).has(safeId(targetId))) throw new UseMarkError(file, error);
  }
}

/**
 * Record that a tool may change these tabs, or every tracked tab when the tool runs somewhere that
 * can reach any of them. Call it BEFORE the tool acts. Throws UseMarkError, which refuses the call,
 * only when a tab that is or may be tracked cannot be marked.
 */
export async function markUsed(tabs: readonly string[] | "every"): Promise<void> {
  if (tabs !== "every") {
    for (const id of tabs) await markOne(id);
    return;
  }
  // A tab being created right now has no id to mark. Without its file it is never tracked.
  const left = await Promise.all((await names()).filter((name) => name.startsWith("opening-"))
    .map((name) => unlink(join(leaseDir(), name)).then(() => false, (error) => codeOf(error) !== "ENOENT")));
  if (left.includes(true)) await openingsDone();
  for (const id of await trackedIds()) await markOne(id);
}

/** Only a mark that is certainly absent reads as unused. */
export async function mayBeUsed(targetId: string): Promise<boolean> {
  return stat(touchedFile(targetId)).then(() => true, (error) => codeOf(error) !== "ENOENT");
}

/**
 * Announce a tab before the browser is asked for it. Call the returned function once the tab's record
 * is on disk: true means no use can have been missed, so the tab may be tracked.
 */
export async function announceOpening(): Promise<() => Promise<boolean>> {
  const file = join(leaseDir(), `opening-${randomUUID()}`);
  const wall = Date.now();
  const mono = performance.now();
  const written = await mkdir(leaseDir(), { recursive: true })
    .then(() => writeFile(file, JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx" }))
    .then(() => true, () => false);
  return async () => {
    const took = Math.max(Math.abs(Date.now() - wall), performance.now() - mono);
    const removed = await unlink(file).then(() => true, () => false);
    return written && removed && took < OPENING_LIMIT_MS;
  };
}

/**
 * Remove leftovers. `liveIds` is a complete listing the current browser just answered with. A mark
 * goes only if it was made on that browser, its tab is not in the listing and no record is left for
 * it: without a record the tab can never be closable again. Never throws.
 */
export async function sweepMarks(liveIds: readonly string[]): Promise<void> {
  const all = await names().catch(() => [] as string[]);
  const live = new Set(liveIds.map(safeId));
  for (const name of all) {
    const file = join(leaseDir(), name);
    const opening = name.startsWith("opening-");
    if (!opening && !name.startsWith("touched-")) continue;
    try {
      if (Date.now() - (await stat(file)).mtimeMs < LEFTOVER_MS) continue;
      if (!opening) {
        const id = name.slice("touched-".length);
        if (!live.size || live.has(id)) continue;
        if ((JSON.parse(await readFile(file, "utf8")) as { base?: unknown }).base !== currentEndpoint().base) continue;
        if ((await readdir(leaseDir())).some((n) => n.startsWith("origin-") && n.endsWith(`-${id}.json`))) continue;
      }
      await unlink(file);
    } catch {
      /* unreadable or already gone: leave it */
    }
  }
}
