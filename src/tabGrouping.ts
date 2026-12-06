/**
 * Opt-in (CDP_TAB_GROUPS=1): put each tab this toolkit opens in a browser tab group (#30).
 *
 * A background tab joins its agent's group, a tab opened or shown for the person (focus:true) joins
 * the person's. The title is written to the tab's origin record as `group` only after the browser
 * confirms the tab is in it, so "still in its recorded group" is a check a cleanup can trust.
 *
 * OFF BY DEFAULT because it installs the tab-groups helper extension (./tools/tab-groups.ts) in the
 * browser profile. With the setting off nothing here touches the browser when a tab opens.
 *
 * NEVER IN THE CALLER'S WAY. Grouping is queued after the tab exists and is not awaited by new_page,
 * claim_page or select_page. Each job is bounded and every failure is swallowed: the tab then simply
 * has no `group`, which a cleanup must read as "leave it open".
 *
 * A TAB IS PLACED ONCE. The only later move is agent group -> person's group when the tab is shown,
 * and only if it is still where it was put. A tab the person dragged out is never put back, and a
 * tab with no origin record (the person's own, even when claimed) never gets here at all.
 */
import { currentEndpoint, withEndpointScope } from "./endpoints.ts";
import { defaultLabel, type LeaseBackend } from "./leases.ts";
import { forgetOrigin, readOrigin, updateOrigin, type OriginSummary } from "./origins.ts";
import { assignTabGroup, listTabGroups, type AssignTabGroupArgs, type AssignTabGroupResult, type ListTabGroupsResult } from "./tools/tab-groups.ts";

export const DEFAULT_AGENTS_GROUP = "agents";
export const DEFAULT_PERSON_GROUP = "For you";
/** One tab's whole budget, helper install and retries included. */
const JOB_TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 150;
/** After a browser turns out not to support groups, leave it alone this long. */
const UNSUPPORTED_PAUSE_MS = 300_000;
const TITLE_MAX = 64;

const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Read per call, like the other settings, so a test can change it. */
export function tabGroupsOn(): boolean {
  return TRUTHY.has((process.env.CDP_TAB_GROUPS ?? "").trim().toLowerCase());
}

const clean = (raw: string | undefined) => (raw ?? "").trim().slice(0, TITLE_MAX).trim();

/** CDP_TAB_GROUP_PERSON: the group for tabs opened or shown for the person. */
export function personGroupTitle(): string {
  return clean(process.env.CDP_TAB_GROUP_PERSON) || DEFAULT_PERSON_GROUP;
}

/**
 * The group for a background tab: its label, else CDP_AGENT_LABEL, else the shared group
 * (CDP_TAB_GROUP_AGENTS). The pid-derived default label counts as no label. Undefined, meaning "do
 * not group", when the title would be the person's: an agent tab must never land there.
 */
export function agentGroupTitle(label: string | undefined): string | undefined {
  const named = label === undefined || label === defaultLabel() || /^pid-\d+$/.test(label) ? "" : clean(label);
  const title = named || clean(process.env.CDP_AGENT_LABEL) || clean(process.env.CDP_TAB_GROUP_AGENTS) || DEFAULT_AGENTS_GROUP;
  return title === personGroupTitle() ? undefined : title;
}

/* ------------------------------ browser seam ------------------------------ */

export interface TabGroupBrowser {
  assign(args: AssignTabGroupArgs): Promise<AssignTabGroupResult>;
  list(): Promise<ListTabGroupsResult>;
}

const realBrowser: TabGroupBrowser = {
  assign: assignTabGroup,
  list: () => listTabGroups({ includeUngrouped: true }),
};
let browser = realBrowser;

/** Test hook: swap the helper-extension calls for fakes, or restore them with no argument. */
export function setTabGroupBrowser(fake?: TabGroupBrowser): void {
  browser = fake ?? realBrowser;
  pausedUntil.clear();
}

/* ------------------------------ queue ------------------------------ */

/** One queue per backend key (so per browser): a popup's job then runs after its opener's. */
const queues = new Map<LeaseBackend, Promise<void>>();
const pausedUntil = new Map<LeaseBackend, number>();

async function bounded<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((r) => {
    timer = setTimeout(() => r(undefined), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Queue `targetId` for its group and return at once. Call it after the tab's origin record is
 * written: the record says which group it belongs in. `opener` marks a popup.
 */
export function scheduleGrouping(backend: LeaseBackend, targetId: string, opts: { opener?: string } = {}): void {
  if (!tabGroupsOn() || backend === "firefox") return;
  const endpoint = currentEndpoint();
  const job: Promise<void> = (queues.get(backend) ?? Promise.resolve())
    .then(() => withEndpointScope(endpoint, () => bounded(place(backend, targetId, opts.opener), JOB_TIMEOUT_MS)))
    .then(() => undefined, () => undefined)
    .finally(() => {
      if (queues.get(backend) === job) queues.delete(backend);
    });
  queues.set(backend, job);
}

/** Resolves when every queued job is done, or after `timeoutMs`. For exits, so a late job can finish. */
export async function groupingSettled(timeoutMs: number): Promise<void> {
  const drain = async () => {
    while (queues.size) await Promise.all([...queues.values()]);
  };
  if (queues.size) await bounded(drain(), timeoutMs);
}

async function place(backend: LeaseBackend, targetId: string, opener: string | undefined): Promise<void> {
  if ((pausedUntil.get(backend) ?? 0) > Date.now()) return;
  // Twice at most: the tab can be shown to the person while it is joining its agent group.
  for (let pass = 0; pass < 2; pass++) {
    const rec = await readOrigin(backend, targetId);
    if (!rec || typeof rec.kept !== "boolean") return;
    const shown = rec.kept && rec.keptWhy === "shown";
    // Released open: given up on purpose, so it stays where it is.
    if (rec.kept && !shown) return;
    if (!shown && rec.group !== undefined) return;
    const title = shown ? personGroupTitle() : agentGroupTitle(rec.label);
    if (title === undefined || title === rec.group) return;
    const res = await assignWithRetry(backend, {
      targetId,
      title,
      ...(rec.group !== undefined ? { from: rec.group } : {}),
      ...(opener !== undefined ? { opener } : {}),
    });
    if (!res?.joined) {
      // Opened from a tab the person took out of its group, so it is theirs too: drop the record and
      // it reads as unknown, which nothing closes. An opener that was never grouped proves nothing.
      if (res?.openerOut && opener !== undefined && (await readOrigin(backend, opener))?.group !== undefined) await forgetOrigin(backend, targetId);
      return;
    }
    const now = await updateOrigin(backend, targetId, (r) => ({ ...r, group: title }));
    if (shown || now?.keptWhy !== "shown") return;
  }
}

/** Another server installing the helper restarts its worker and kills a call in flight, so retry. */
async function assignWithRetry(backend: LeaseBackend, args: AssignTabGroupArgs): Promise<AssignTabGroupResult | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await browser.assign(attempt === 1 ? args : { ...args, resume: true });
      if (r.unsupported) pausedUntil.set(backend, Date.now() + UNSUPPORTED_PAUSE_MS);
      return r;
    } catch {
      if (attempt >= ATTEMPTS) return undefined;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
    }
  }
}

/* ------------------------------ for cleanups ------------------------------ */

/**
 * Of `rows`, the tabs that are no longer in the group recorded for them: the person moved them, so
 * they are the person's now. A row with no `group` is not judged. When the groups cannot be read,
 * every grouped row is returned, because closing a tab is the mistake that cannot be undone.
 * Not gated on CDP_TAB_GROUPS: a recorded `group` means the helper is already in this browser.
 */
export async function tabsMovedOut(rows: Iterable<Pick<OriginSummary, "targetId" | "group">>): Promise<Set<string>> {
  const grouped = [...rows].filter((r) => r.group !== undefined);
  if (!grouped.length) return new Set();
  const listing = await browser.list().catch(() => undefined);
  if (!listing) return new Set(grouped.map((r) => r.targetId));
  const current = new Map<string, string | undefined>();
  for (const w of listing.windows) {
    for (const g of w.groups) for (const t of g.tabs) if (t.targetId) current.set(t.targetId, g.title);
    for (const t of w.ungroupedTabs ?? []) if (t.targetId) current.set(t.targetId, undefined);
  }
  return new Set(grouped.filter((r) => current.get(r.targetId) !== r.group).map((r) => r.targetId));
}
