/**
 * Tab origins: a creation ledger recording every tab THIS TOOLKIT opened.
 *
 * WHY THIS IS NOT list_leases. A lease answers "who is DRIVING this tab right
 * now". Provenance is a different and longer-lived question: "who OPENED this
 * tab". The two diverge the moment an agent releases, expires, or dies, and
 * that is exactly when a human most needs the answer, because from then on the
 * agent's abandoned tab is indistinguishable from one the human opened. So a
 * record here deliberately OUTLIVES the lease and is never removed by
 * release_page, by expiry, or by reclamation.
 *
 * WHY ONE FILE PER TAB, IN THE LEASE DIRECTORY. Same reasoning as leases.ts:
 * two MCP server processes drive one browser, so module state would protect
 * one process and miss the collision that matters, and a single registry file
 * would need its own lock. Exclusive-create ("wx") per tab gives the atomicity
 * for free, and the filename carries enough to describe a row whose contents
 * cannot be read.
 *
 * WHY THE ONLY DELETE IS A REAP ON READ. A background sweeper would be a
 * second lifetime to reason about and a process that has to be running. The
 * ledger is read rarely (list_pages) and the browser's own target list is
 * already in hand at that moment, so dropping records for targets that no
 * longer exist costs nothing and keeps the directory bounded without anything
 * scheduled.
 *
 * WHAT THIS CANNOT PROVE. The absence of a record is not evidence that a human
 * opened the tab: an agent driving Chrome by some other means, a tab restored
 * from a previous session, or a record lost to a write failure all read the
 * same way. That is why the annotation on list_pages says "unknown" and never
 * "human". Never add a "human" value here.
 */
import { focusDenied } from "./focusPolicy.ts";
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserDriver, PageInfo } from "./driver.ts";
import { BACKEND_KEY_SOURCE, defaultLabel, isLongLivedProcess, leaseDir, listLeases, type LeaseBackend } from "./leases.ts";
import { popupsSettled, reserveAgentTab } from "./ownedTabs.ts";
import { scheduleGrouping } from "./tabGrouping.ts";
import { noteActivity } from "./agent-grid/activity.ts";
import { runsCode } from "./pageTouch.ts";
import { announceOpening, markUsed, sweepMarks } from "./useMarks.ts";

/** What list_pages can say about where a tab came from. There is deliberately
 *  no "human": see the file header. */
export type PageOrigin = "agent" | "unknown";

/** Why a tab was left open on purpose: opened or shown for the person, or release_page{close:false}. */
export type KeptWhy = "shown" | "released";

/**
 * What a cleanup needs to tell a leftover from a tab someone wants (#30). Every field is optional
 * because records written before 3.13.0 lack them: A MISSING FIELD MEANS UNKNOWN, AND AN UNKNOWN TAB
 * IS LEFT OPEN.
 */
export interface OriginOwnership {
  /** "server": the MCP server, whose tabs end with it. "cli": a one-shot call, whose tab is meant to outlive it. */
  openedBy?: "server" | "cli";
  kept?: boolean;
  /** Present only with kept:true. */
  keptWhy?: KeptWhy;
  /** Title of the tab group the toolkit put it in (./tabGrouping.ts). Written once the tab is in it. */
  group?: string;
}

export interface OriginRecord extends OriginOwnership {
  backend: LeaseBackend;
  targetId: string;
  /** Caller-supplied agent label, or leases.ts's pid-derived default. */
  label: string;
  /** The MCP server process that created the tab. Recorded for diagnosis only:
   *  unlike a lease, this record stays meaningful after that pid is gone. */
  pid: number;
  createdAt: number;
  /** Id of the first document the tab loaded; null until it is known. Missing: the tab is not tracked.
   *  close_page {ifUntouched} closes only a tab that still shows it. Not part of any listing. */
  firstDocument?: string | null;
}

/** Same character policy as leaseFile, so the two stores agree on what a
 *  filename-safe id looks like and a reader can compare them. */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Sibling of leases.ts's lease-<backend>-<targetId>.json, same directory. */
export function originFile(backend: LeaseBackend, targetId: string): string {
  return join(leaseDir(), `origin-${backend}-${safeId(targetId)}.json`);
}

// Same backend-key grammar as leases.ts: `origin-chrome@teams-<id>.json` for a named
// endpoint. listOrigins' liveBackend scoping then keeps one endpoint's target list from
// reaping another endpoint's records.
const ORIGIN_FILE_RE = new RegExp(`^origin-(${BACKEND_KEY_SOURCE})-(.+)\\.json$`);

/**
 * Record that this toolkit just created `targetId`.
 *
 * ATOMICITY MATCHES leases.ts: exclusive create, never a modify in place.
 * Later changes (kept, group) go through updateOrigin, which replaces the file
 * with a rename, so a reader never sees a half-written update.
 *
 * ON EEXIST THE NEW RECORD WINS, and that is the answer to target-id reuse.
 * A browser is free to hand out an id that a closed tab used to hold. Reaping
 * on read makes that benign in the normal case: the old record is dropped the
 * first time anyone lists pages after the old tab closed, so the id is usually
 * free by the time it is reused. If nobody read the ledger in between, the
 * stale record is still sitting there when this runs, and the unlink-then-
 * recreate below replaces it. The residual case is a reused id whose new tab
 * this toolkit did NOT create: that tab inherits the old record and reports
 * origin "agent" with a createdAt older than the tab itself. It errs toward
 * flagging a tab as agent-created, which is the safe direction for a tool whose
 * job is to help a human find stray agent tabs, and the stale createdAt is the
 * tell. Do not "fix" it by trusting the record blindly in the other direction.
 *
 * FAILURES ARE SWALLOWED DELIBERATELY. This is an annotation, not the work the
 * caller asked for: new_page must not fail because a provenance record could
 * not be persisted. The cost is real and worth stating plainly: a tab created
 * while the artifact directory is unwritable reports origin "unknown" forever,
 * with no signal anywhere. If agent tabs ever start reading as unknown, an
 * ENOSPC or EACCES here is the first place to look.
 */
export async function recordOrigin(
  backend: LeaseBackend,
  targetId: string,
  opts: { label?: string; now?: number; keptWhy?: KeptWhy; openedBy?: OriginRecord["openedBy"] | "unknown"; track?: boolean } = {},
): Promise<void> {
  const openedBy = opts.openedBy ?? (isLongLivedProcess() ? "server" : "cli");
  const record: OriginRecord = {
    backend,
    targetId,
    label: typeof opts.label === "string" && opts.label.length ? opts.label : defaultLabel(),
    pid: process.pid,
    createdAt: opts.now ?? Date.now(),
    ...(openedBy === "unknown" ? {} : { openedBy }),
    kept: opts.keptWhy !== undefined,
    ...(opts.keptWhy !== undefined ? { keptWhy: opts.keptWhy } : {}),
    ...(opts.track === true ? { firstDocument: null } : {}),
  };
  // A tab this toolkit just opened is a tab an agent is driving: light its grid tile now
  // rather than on the next call. No-op unless a grid watcher is running; never throws. The caption
  // names the driving PROCESS (CDP_AGENT_LABEL), not this tab's lease label, which new_page fills
  // with defaultLabel() when the caller gives none; and "now", not opts.now, which a re-record of an
  // existing tab (shared-tools.ts) sets to the tab's original creation time.
  await noteActivity(backend, targetId);
  const file = originFile(backend, targetId);
  try {
    await mkdir(leaseDir(), { recursive: true });
    try {
      await writeFile(file, JSON.stringify(record), { flag: "wx" });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // A record already exists for this id: the browser reused it. Replace
    // rather than modify in place, so a reader never sees a partial rewrite.
    await unlink(file).catch(() => undefined);
    await writeFile(file, JSON.stringify(record), { flag: "wx" });
  } catch {
    /* annotation only, never fail the caller's real work: see the doc comment */
  }
}

/** An update holds its lock for a few file calls; one older than this belongs to a dead process. */
const LOCK_STALE_MS = 1_000;
const LOCK_WAIT_MS = 1_500;

/**
 * Change a record in place, safely against other processes. Returns the new record, or undefined
 * when there is none (or an unreadable one): an update never creates a record. Throws when the
 * change could not be written.
 *
 * Two servers can update one tab at once (one records its group while another marks it kept), and a
 * plain read-then-write would put kept:false back over kept:true. So the new contents are written to
 * `<record>.lock`, created exclusively BEFORE the record is read, and renamed over the record. That
 * rename is both the publish and the unlock. If a stalled holder wakes after its lock was taken over,
 * the worst it can leave is a record that does not parse, which reads as unreadable: left open.
 */
export async function updateOrigin(
  backend: LeaseBackend,
  targetId: string,
  change: (rec: OriginRecord) => OriginRecord,
): Promise<OriginRecord | undefined> {
  if (!(await readOrigin(backend, targetId))) return undefined;
  const file = originFile(backend, targetId);
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let handle: Awaited<ReturnType<typeof open>>;
  for (;;) {
    try {
      handle = await open(lock, "wx");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > deadline) throw err;
    }
    const held = await stat(lock).catch(() => undefined);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await unlink(lock).catch(() => undefined);
    else await new Promise((r) => setTimeout(r, 5));
  }
  try {
    const rec = await readOrigin(backend, targetId);
    if (!rec) {
      await unlink(lock).catch(() => undefined);
      return undefined;
    }
    const next = change(rec);
    await handle.writeFile(JSON.stringify(next));
    await rename(lock, file);
    return next;
  } catch (err) {
    await unlink(lock).catch(() => undefined);
    throw err;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Record that a tab is being left open on purpose. Call it BEFORE showing or releasing the tab, so a
 * process killed in between leaves kept:true behind, never a wanted tab marked as a leftover. If the
 * change cannot be written the record is deleted instead: the tab then reads as unknown, which is
 * also left open. The proof that the tab is unused goes first: that holds however the caller named the
 * browser. Throws only UseMarkError, before anything happened to the tab.
 */
export async function markKept(backend: LeaseBackend, targetId: string, why: KeptWhy): Promise<void> {
  // A popup's record may still be on its way to disk; marking before it lands would be lost.
  await popupsSettled();
  if (backend !== "firefox") await markUsed([targetId]);
  try {
    // "shown" wins over "released": the person has seen the tab either way.
    await updateOrigin(backend, targetId, (r) => ({ ...r, kept: true, keptWhy: r.kept === true && r.keptWhy === "shown" ? "shown" : why }));
  } catch {
    await forgetOrigin(backend, targetId);
  }
}

/** Delete one record, so the tab reads as unknown and nothing closes it. Never throws. */
export async function forgetOrigin(backend: LeaseBackend, targetId: string): Promise<void> {
  await unlink(originFile(backend, targetId)).catch(() => undefined);
}

/** The ownership fields of a record read from disk, each kept only if it has a value we know. */
function ownershipOf(rec: OriginRecord): OriginOwnership {
  return {
    ...(rec.openedBy === "server" || rec.openedBy === "cli" ? { openedBy: rec.openedBy } : {}),
    ...(typeof rec.kept === "boolean" ? { kept: rec.kept } : {}),
    ...(rec.keptWhy === "shown" || rec.keptWhy === "released" ? { keptWhy: rec.keptWhy } : {}),
    ...(typeof rec.group === "string" ? { group: rec.group } : {}),
  };
}

/**
 * Read one origin record, or undefined if this toolkit did not create the tab.
 *
 * UNLIKE readLease, AN UNREADABLE FILE IS NOT RETHROWN HERE. The asymmetry is
 * deliberate and rests on what each answer authorizes. readLease's answer gates
 * ADMISSION to a tab, so "unreadable" reading as "unleased" would hand a held
 * tab to a stranger, and failing the call is the lesser harm. This answer gates
 * nothing: it decorates a listing. Failing list_pages because one provenance
 * file is unreadable would break a working tool over a cosmetic field. The
 * honesty requirement is met a different way, by listOrigins, which reports an
 * unreadable row rather than omitting it, so "unreadable" never silently reads
 * as "no record". Callers that need that distinction use listOrigins, not this.
 */
export async function readOrigin(backend: LeaseBackend, targetId: string): Promise<OriginRecord | undefined> {
  let raw: string;
  try {
    raw = await readFile(originFile(backend, targetId), "utf8");
  } catch {
    return undefined;
  }
  try {
    const rec = JSON.parse(raw) as OriginRecord;
    if (typeof rec?.targetId === "string" && typeof rec?.label === "string" && typeof rec?.createdAt === "number") return rec;
  } catch {
    /* unparseable: see listOrigins, which surfaces it as an unreadable row */
  }
  return undefined;
}

export interface OriginSummary extends OriginOwnership {
  backend: LeaseBackend;
  targetId: string;
  label: string;
  pid: number;
  createdAt: number;
  /**
   * Present ONLY on a row this function could not read: the errno of the failed
   * read, or "unparseable" for a file whose contents are not an origin record.
   * Same convention, and the same reason, as LeaseSummary.unreadable: a
   * silently skipped file is the one thing that makes a broken record
   * impossible to diagnose, and it would make a tab that HAS a record read as
   * a clean "no record at all". Every other field on such a row is a
   * placeholder derived from the FILENAME and nothing else.
   */
  unreadable?: string;
}

/**
 * Enumerate the ledger, dropping records for targets the browser no longer has.
 *
 * `liveIds` is the reap set and is optional on purpose. When it is undefined
 * nothing is reaped: a caller that could not enumerate the browser's targets
 * must not be able to delete the ledger by failing. Passing an EMPTY array is
 * a real statement ("the browser has no targets") and does reap.
 *
 * `liveBackend` scopes the reap to the browser those ids came from, exactly as
 * listLeases does: a Chrome target list says nothing about whether a Firefox
 * context is still open, and reaping on it would delete live Firefox records.
 */
export async function listOrigins(
  opts: { liveIds?: readonly string[]; liveBackend?: LeaseBackend } = {},
): Promise<OriginSummary[]> {
  let names: string[] = [];
  try {
    names = await readdir(leaseDir());
  } catch {
    // Unlike listLeases, an unreadable directory is reported as an empty
    // ledger rather than thrown: every consumer of this list degrades to
    // origin "unknown", which is the honest answer when provenance cannot be
    // read, and no caller of this function is making an authorization decision.
    return [];
  }
  const live = opts.liveIds === undefined ? undefined : new Set(opts.liveIds.map((id) => safeId(id)));
  const out: OriginSummary[] = [];
  for (const name of names) {
    const parts = ORIGIN_FILE_RE.exec(name);
    if (!parts) continue;
    const backend = parts[1] as LeaseBackend;
    const nameId = parts[2] as string;
    // The reap test runs on the FILENAME id, which is the only id an unreadable
    // row has. safeId() is applied to both sides so the comparison is like for
    // like; an id that safeId rewrote is an identifying label, not a key, so a
    // collision would at worst spare a record from reaping.
    const scoped = live !== undefined && (opts.liveBackend === undefined || opts.liveBackend === backend);
    if (scoped && !live.has(nameId)) {
      await unlink(join(leaseDir(), name)).catch(() => undefined);
      continue;
    }
    const fromName: OriginSummary = { backend, targetId: nameId, label: "", pid: 0, createdAt: 0 };
    let rec: OriginRecord;
    try {
      rec = JSON.parse(await readFile(join(leaseDir(), name), "utf8")) as OriginRecord;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Vanished between readdir and readFile: reaped by a concurrent reader.
      if (code === "ENOENT") continue;
      out.push({ ...fromName, unreadable: code ?? "unparseable" });
      continue;
    }
    if (typeof rec?.targetId !== "string" || typeof rec?.label !== "string" || typeof rec?.createdAt !== "number") {
      out.push({ ...fromName, unreadable: "unparseable" });
      continue;
    }
    out.push({ backend: rec.backend, targetId: rec.targetId, label: rec.label, pid: rec.pid, createdAt: rec.createdAt, ...ownershipOf(rec) });
  }
  if (opts.liveIds !== undefined && opts.liveBackend !== undefined && opts.liveBackend !== "firefox") await sweepMarks(opts.liveIds);
  return out;
}

/**
 * listOrigins keyed by targetId, for annotating a page listing.
 *
 * NEVER THROWS. The whole annotation is best-effort: a caller that cannot read
 * the ledger reports every page as origin "unknown", which is what a consumer
 * with no ledger at all has always seen. An empty map and a missing ledger are
 * the same thing to the caller by construction.
 */
export async function originIndex(
  backend: LeaseBackend,
  liveIds?: readonly string[],
): Promise<Map<string, OriginSummary>> {
  const rows = await listOrigins({ liveIds, liveBackend: backend }).catch(() => [] as OriginSummary[]);
  const index = new Map<string, OriginSummary>();
  for (const row of rows) {
    if (row.backend !== backend) continue;
    index.set(row.targetId, row);
  }
  return index;
}

const tracking = new Set<Promise<void>>();

/** Add the first document to a new tab's record once it is known, or stop tracking the tab. In the
 *  background, because a slow page must not hold up new_page. */
function finishTracking(driver: BrowserDriver, backend: LeaseBackend, targetId: string, complete: boolean): void {
  const job: Promise<void> = (async () => {
    const id = await driver.firstDocument!(targetId);
    await updateOrigin(backend, targetId, ({ firstDocument: _, ...rec }) => (complete && id ? { ...rec, firstDocument: id } : rec));
  })().catch(() => undefined).finally(() => tracking.delete(job));
  tracking.add(job);
}

/** Resolves when every new tab's record is final. Bounded by the driver's own wait for the document. */
export async function trackingSettled(): Promise<void> {
  while (tracking.size) await Promise.all([...tracking]);
}

/**
 * Open a tab AND record its provenance. THE ONLY WAY THE TOOLKIT SHOULD CREATE
 * A PAGE. Both creation paths (new_page in shared-tools.ts, claim_page opening
 * a fresh tab in leases-tools.ts) route through here so a third path added
 * later cannot forget the ledger write by omission: `driver.newPage(` should
 * appear in exactly one place outside the drivers themselves, which is here.
 */
export async function newTrackedPage(
  driver: BrowserDriver,
  backend: LeaseBackend,
  opts: { url?: string; label?: string; focus?: boolean } = {},
): Promise<PageInfo> {
  // This process's ownership (./ownedTabs.ts): checked against CDP_MAX_AGENT_TABS BEFORE the tab
  // exists, recorded after, so the MCP server can close it on exit. A focus:true tab is for the
  // human: not counted, and kept on exit. A no-op under the CLI.
  const slot = await reserveAgentTab(driver, backend, { forHuman: opts.focus === true, label: opts.label });
  // A tab opened for the person, or by running code, is never closed by close_page {ifUntouched}.
  const track = driver.firstDocument !== undefined && opts.focus !== true && !runsCode(opts.url);
  const opened = track ? await announceOpening() : undefined;
  let page: PageInfo;
  try {
    // Background by default: only an explicit focus:true may switch the user's visible tab,
    // and not even that under CDP_DENY_FOCUS.
    page = await driver.newPage(opts.url, { focus: opts.focus === true && !focusDenied() });
  } catch (e) {
    slot.cancel();
    await opened?.done();
    throw e;
  }
  slot.commit(page.id);
  await opened?.unused(page.id); // before the record: useMarks.ts relies on the order
  // Meant for the person even when CDP_DENY_FOCUS kept it in the background.
  await recordOrigin(backend, page.id, {
    label: opts.label,
    ...(opts.focus === true ? { keptWhy: "shown" as const } : {}),
    track,
  });
  if (opened) finishTracking(driver, backend, page.id, await opened.done());
  // A hidden tab is in no window, so it has no tab strip to be grouped in.
  if (page.hidden !== true) scheduleGrouping(backend, page.id);
  return page;
}

/** What "label:<name>" resolution found, common to all three selector-grammar
 *  copies (shared-tools.ts's pickPage, client.ts's pickTarget, bidi/driver.ts's
 *  pickContext): 0, 1 or >1 live targetIds carrying the queried label, plus
 *  every label actually in use, for a miss error that teaches something. */
export interface LabelResolution {
  matchIds: string[];
  /** Deduped, sorted. Empty when no live target has any recorded label. */
  knownLabels: string[];
}

/**
 * The shared core of "label:<name>" resolution: exact match against BOTH the
 * origin ledger (agent-created tabs) and live lease records (covers a
 * taken-over tab claimed with a label, which has no origin record — see
 * leases-tools.ts's claimPage), scoped to `liveIds` so a label whose tab is
 * gone neither matches nor pollutes the miss list.
 *
 * PURE OVER ITS INPUTS BEYOND THE TWO READS: no reap, no write, no lease gate.
 * Each of the three callers formats its own error in its own idiom
 * (SharedToolError, CdpError, DriverError), so this returns data, never
 * throws — a caller decides what "matches.length !== 1" means to it.
 */
export async function resolveLiveLabel(backend: LeaseBackend, label: string, liveIds: readonly string[]): Promise<LabelResolution> {
  const live = new Set(liveIds);
  const [origins, leases] = await Promise.all([originIndex(backend), listLeases({ liveBackend: backend })]);
  const knownLabels = new Set<string>();
  const matchIds = new Set<string>();
  for (const rec of origins.values()) {
    if (rec.unreadable !== undefined || !live.has(rec.targetId)) continue;
    knownLabels.add(rec.label);
    if (rec.label === label) matchIds.add(rec.targetId);
  }
  for (const rec of leases) {
    if (rec.backend !== backend || rec.unreadable !== undefined || !live.has(rec.targetId)) continue;
    knownLabels.add(rec.label);
    if (rec.label === label) matchIds.add(rec.targetId);
  }
  return { matchIds: [...matchIds], knownLabels: [...knownLabels].sort() };
}
