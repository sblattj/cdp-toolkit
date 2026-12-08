/**
 * close_page {ifUntouched}: is this still the inspected document, with nothing in it to lose?
 * Both functions return the reason to keep the tab, or undefined. Anything unknown is a reason.
 * Reasons never carry page content.
 */
import { setTimeout as delay } from "node:timers/promises";
import { chromeLeaseBackend } from "../leases.ts";
import { readOrigin } from "../origins.ts";
import { isUnused } from "../useMarks.ts";
import { openPage } from "../client.ts";
import { activeTab, inspectForClose, readPageState, type PageState } from "../tools/inspect-page-close-state.ts";
import { HELPER_EXTENSION_ID, liveTabGroupsHelper } from "../tools/tab-groups.ts";
import type { SessionSend } from "./guardedClose.ts";
import { requestWorkerStart } from "./workers.ts";

const HELPER_WAIT_MS = 3_000;
const ACTIVE_MS = 1_000;
/** Most real pages have these. They stand for edits the page check can't see, which the record and the
 *  activation, input and text checks rule out together. */
const RULED_OUT = new Set(["scripted-page", "unload-listener"]);

const OTHER_DOCUMENT = "The tab no longer shows the inspected document.";

/** How the browser reports the load of a newly opened tab. A page that leaves by itself can be gone before the
 *  first look (firstDocument.ts), but then reads "form_submit" or "link". A plain new tab sometimes reads "reload",
 *  but so does a form result that was reloaded over the debugger, so "reload" keeps the tab. */
const FIRST_LOAD = "auto_toplevel";

const ACTIVE = "The tab is the active tab in its window.";

const USED = "A tool that may change the page has run on this tab, or the proof that none has is gone.";

/** The proof is read last, so a tool that starts during this check still counts. */
async function recordReason(targetId: string, documentId: string): Promise<string | undefined> {
  const origin = await readOrigin(chromeLeaseBackend(), targetId);
  if (origin?.keptWhy === "shown") return "The tab was opened or shown for a person.";
  if (origin?.kept) return "The tab was released to stay open.";
  if (!origin || origin.firstDocument === undefined) {
    return "There is no record that this toolkit opened the tab and that no tool that may change the page has run on it.";
  }
  if (!(await isUnused(targetId))) return USED;
  if (typeof origin.firstDocument !== "string") return "The first document in the tab is not recorded yet.";
  if (origin.firstDocument !== documentId) return "The tab has navigated since it was opened.";
  return await isUnused(targetId) ? undefined : USED;
}

function pageReason(state: PageState | undefined): string | undefined {
  if (!state || typeof state.used !== "boolean" || typeof state.hasText !== "boolean") return "The page's use could not be read.";
  if (state.used) return "The page was on screen or received input.";
  if (state.hasText) return "A text field on the page holds text.";
  if (state.changed || state.editor || state.playing) return "The page has a changed field, an editor or playing media.";
  if (state.formUnreadable || state.mediaUnreadable) return "A field or media element on the page could not be read.";
  return undefined;
}

/** Start the tab-groups helper if it is installed and asleep. Never installs it. */
async function wakeHelper(targetId: string): Promise<void> {
  if (await liveTabGroupsHelper()) return;
  if (!(await requestWorkerStart(HELPER_EXTENSION_ID, targetId)).startRequested) return;
  const deadline = Date.now() + HELPER_WAIT_MS;
  while (!(await liveTabGroupsHelper()) && Date.now() < deadline) await delay(50);
}

export async function whyKept(targetId: string, documentId: string): Promise<string | undefined> {
  const recorded = await recordReason(targetId, documentId);
  if (recorded) return recorded;
  await wakeHelper(targetId).catch(() => undefined);
  const { inspection, state } = await inspectForClose({ target: targetId });
  if (inspection.documentId !== null && inspection.documentId !== documentId) return OTHER_DOCUMENT;
  if (inspection.unknown.length) {
    return `Could not be determined: ${inspection.unknown.map(({ field, reason }) => `${field} (${reason})`).join(", ")}`;
  }
  if (inspection.documentId !== documentId) return OTHER_DOCUMENT;
  if (inspection.active !== false) return ACTIVE;
  const blockers = inspection.blockers.filter((kind) => !RULED_OUT.has(kind));
  if (blockers.length) return `The page has: ${blockers.join(", ")}.`;
  return pageReason(state);
}

/** The last look, on the session that is about to send the close. */
export async function whyKeptNow(send: SessionSend, targetId: string, documentId: string): Promise<string | undefined> {
  const frame = async () => (await send<{ frameTree: { frame: { id: string; loaderId: string } } }>("Page.getFrameTree")).frameTree.frame;
  const active = await activeTab(targetId, async (id) => (await openPage(id, { timeoutMs: ACTIVE_MS })).conn, AbortSignal.timeout(ACTIVE_MS));
  if (active !== false) return active ? ACTIVE : "Whether the tab is active could not be read again before the close.";
  const { executionContextId } = await send<{ executionContextId: number }>(
    "Page.createIsolatedWorld", { frameId: (await frame()).id, worldName: "cdp-toolkit-close-inspection" },
  );
  const { result, exceptionDetails } = await send<{ result?: { value?: PageState }; exceptionDetails?: unknown }>(
    "Runtime.evaluate", { expression: `(${readPageState.toString()})()`, contextId: executionContextId, returnByValue: true },
  );
  const reason = pageReason(exceptionDetails ? undefined : result?.value);
  if (reason) return reason;
  if ((await frame()).loaderId !== documentId) return OTHER_DOCUMENT;
  // The back/forward cache can bring the first document back, with its id, after others were used.
  const { entries } = await send<{ entries: Array<{ transitionType?: string }> }>("Page.getNavigationHistory");
  if (entries.length !== 1) return "The tab does not have exactly one history entry.";
  const how = entries[0]!.transitionType;
  if (how === "form_submit") return "The page is the result of a submitted form.";
  if (how === "link") return "The page was opened by another page in the tab.";
  if (how === "reload") return "The page may have been reloaded.";
  if (how !== FIRST_LOAD) return "How the page was loaded could not be determined.";
  return recordReason(targetId, documentId);
}

/* CDP: Page.getFrameTree/createIsolatedWorld/getNavigationHistory; Runtime.evaluate. */
