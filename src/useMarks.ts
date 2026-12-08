/**
 * Proof that no tool has changed a tab, for close_page {ifUntouched}. Two kinds of file in the lease
 * directory, next to the origin records. Both only ever count while they exist, so a file that is
 * lost (a temp cleanup, for example), late or unreadable keeps the tab open.
 *
 * `unused-<targetId>`: no tool that may change the page has run on this tab. Written once, by the
 * process that opened the tab, and deleted BEFORE such a tool runs. The name holds no endpoint or
 * namespace, so it counts however the caller named the browser.
 *
 * `opening-<uuid>`: a tab is being created. Its creator tracks the tab only if it can still delete
 * this file itself at the end. A use of a tab that may be that one deletes it first.
 *
 * The order makes it safe without a lock. Creator: opening, tab, unused, record, delete opening.
 * User: delete opening, then delete unused. If the creator's delete came first, unused was already
 * there and the user deletes it. If the user's came first, the creator does not track the tab.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { leaseDir } from "./leases.ts";

/** An `opening` file older than this counts for nothing. */
const OPENING_EXPIRES_MS = 3_500;
/** The creator must have its record on disk by then. Longer than NEW_TARGET_SETTLE_MS, so a slow page still counts. */
const OPENING_LIMIT_MS = 2_800;
/** Leftovers younger than this are not cleaned up: their tab may still be getting its record. */
const LEFTOVER_MS = 60_000;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const safeId = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");
const unusedFile = (targetId: string) => join(leaseDir(), `unused-${safeId(targetId)}`);

/** `code` makes it pass through the driver's and MCP's error mapping unchanged. */
export class UseMarkError extends Error {
  readonly code = "page-error" as const;
  constructor(path: string, cause: unknown) {
    super(
      `Not run: this tool may change the page, and that could not be recorded by deleting ${path} (${codeOf(cause) ?? "unreadable"}). ` +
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

/** Does a record say the tab is tracked? Its creator wrote `unused` before it, so the tab is past the
 *  point where a use could come too early. Any doubt is a no. */
async function hasTrackedRecord(all: readonly string[], targetId: string): Promise<boolean> {
  for (const name of all) {
    if (!name.startsWith("origin-") || !name.endsWith(`-${safeId(targetId)}.json`)) continue;
    try {
      const rec = JSON.parse(await readFile(join(leaseDir(), name), "utf8")) as { targetId?: unknown; firstDocument?: unknown };
      if (rec.targetId === targetId && rec.firstDocument !== undefined) return true;
    } catch {
      /* not proof */
    }
  }
  return false;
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

/** Afterwards no tab that was being created when `all` was read can become tracked without its
 *  `unused` file being on disk already. */
async function stopOpenings(all: readonly string[]): Promise<void> {
  const files = all.filter((name) => name.startsWith("opening-")).map((name) => join(leaseDir(), name));
  const left = await Promise.all(files.map((file) => unlink(file).then(() => false, (error) => codeOf(error) !== "ENOENT")));
  const deadline = performance.now() + OPENING_EXPIRES_MS;
  for (const [i, file] of files.entries()) {
    while (left[i] && performance.now() < deadline && await stillOpening(file)) await delay(25);
  }
}

/** Delete one `unused` file. False when there is none; throws when there is or may be one left. */
async function dropUnused(file: string): Promise<boolean> {
  try {
    await unlink(file);
    return true;
  } catch (error) {
    // A sandbox can refuse the delete without looking whether the file exists.
    if (codeOf(error) === "ENOENT" || await stat(file).then(() => false, (e) => codeOf(e) === "ENOENT")) return false;
    throw new UseMarkError(file, error);
  }
}

async function markOne(targetId: string): Promise<void> {
  const file = unusedFile(targetId);
  if (await dropUnused(file)) return;
  // Used before, never tracked, or still being created.
  const all = await names();
  if (all.some((name) => name.startsWith("opening-")) && !(await hasTrackedRecord(all, targetId))) await stopOpenings(all);
  await dropUnused(file);
}

/**
 * Record that a tool may change these tabs, or every tracked tab when the tool runs somewhere that
 * can reach any of them. Call it BEFORE the tool acts. Throws UseMarkError, which refuses the call,
 * only when a tab would still count as unused afterwards, or that can't be told.
 */
export async function markUsed(tabs: readonly string[] | "every"): Promise<void> {
  if (tabs !== "every") {
    for (const id of tabs) await markOne(id);
    return;
  }
  await stopOpenings(await names());
  for (const name of await names()) if (name.startsWith("unused-")) await dropUnused(join(leaseDir(), name));
}

/** Only a file that is certainly there reads as unused. */
export async function isUnused(targetId: string): Promise<boolean> {
  return stat(unusedFile(targetId)).then((info) => info.isFile(), () => false);
}

/** A tab that is being created. Call `unused` with its id before its record is written, then `done`. */
export interface Opening {
  unused(targetId: string): Promise<void>;
  /** True: no use can have been missed, so the tab may be tracked. */
  done(): Promise<boolean>;
}

/** Announce a tab before the browser is asked for it. */
export async function announceOpening(): Promise<Opening> {
  const file = join(leaseDir(), `opening-${randomUUID()}`);
  const wall = Date.now();
  const mono = performance.now();
  const written = await mkdir(leaseDir(), { recursive: true })
    .then(() => writeFile(file, JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx" }))
    .then(() => true, () => false);
  let proof: string | undefined;
  return {
    async unused(targetId) {
      if (written) await writeFile(unusedFile(targetId), "", { flag: "wx" }).then(() => { proof = unusedFile(targetId); }, () => undefined);
    },
    async done() {
      const removed = await unlink(file).then(() => true, () => false);
      // Measured after the delete: a stall before it must not count as in time.
      const took = Math.max(Math.abs(Date.now() - wall), performance.now() - mono);
      if (proof && removed && took < OPENING_LIMIT_MS) return true;
      if (proof) await unlink(proof).catch(() => undefined);
      return false;
    },
  };
}

/**
 * Remove leftovers: old `opening` files, and `unused` files of tabs that are not in `liveIds` and have
 * no record. Removing one can only keep a tab open. Never throws.
 */
export async function sweepMarks(liveIds: readonly string[]): Promise<void> {
  const all = await names().catch(() => [] as string[]);
  const live = new Set(liveIds.map(safeId));
  for (const name of all) {
    const id = name.startsWith("unused-") ? name.slice("unused-".length) : undefined;
    if (id === undefined && !name.startsWith("opening-")) continue;
    if (id !== undefined && (live.has(id) || all.some((n) => n.startsWith("origin-") && n.endsWith(`-${id}.json`)))) continue;
    const file = join(leaseDir(), name);
    const info = await stat(file).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs >= LEFTOVER_MS) await unlink(file).catch(() => undefined);
  }
}
