/**
 * Enabling a CDP domain on a tab the browser froze or discarded (issue #25).
 *
 * WHAT HANGS. Every renderer-side command (`Runtime.enable`, `Page.enable`, `DOM.enable`,
 * `Page.getFrameTree`...) on a DISCARDED tab (Chrome memory saver, Vivaldi "hibernate") is
 * queued until the tab gets a renderer again, which only a reload or the user switching to it
 * does. So the call used to sit out the whole per-command timeout (15s) and fail with a bare
 * "'Runtime.enable' timed out after 15000ms".
 *
 * WHAT WAS MEASURED on headless Vivaldi (tabs discarded with chrome.tabs.discard, the API behind
 * Vivaldi's Hibernate):
 *   - discarded: Runtime/Page/DOM.enable never answer. Page.setWebLifecycleState {active} answers
 *     {} at once but does NOT wake it. Page.reload wakes it without activating it, and the queued
 *     enable then resolves. Page.getNavigationHistory answers at once, and EVERY entry's
 *     transitionType reads "reload" (also for a tab with link-clicked history and one moved back
 *     a step). Page.captureScreenshot usually fails at once with "Internal error", but on some
 *     discarded tabs it hangs instead, so it is a hint, not a test.
 *   - frozen with Page.setWebLifecycleState {frozen}: every command still answered at once.
 *   - main thread busy in a long loop: a fresh session's Runtime.enable waited for the loop
 *     (it is not an interrupt), and the screenshot waited too.
 *   No browser-side field marks a tab as discarded (Target.getTargetInfo and /json/list read the
 *   same as a live tab's).
 *
 * THE FLOW. Send the enable. If it has not answered within PROBE_MS, try to wake the page with
 * Page.setWebLifecycleState {state:'active'} (browser-side, never takes focus: nothing here sends
 * Target.activateTarget or Page.bringToFront) and give it GRACE_MS. Still silent: ask, in
 * parallel, for a 1x1 screenshot and the navigation history. Then
 *   1. the screenshot failed at once         -> no renderer: "tab is discarded", fail now;
 *   2. the current entry is NOT "reload"     -> not discarded (a busy page): keep waiting for the
 *                                               enable on its normal timeout, as before;
 *   3. otherwise                             -> "not answering, most likely discarded", fail now.
 * So a discarded tab fails in about 1s. The price of row 3: a page whose last navigation was a
 * reload and whose main thread is busy for over ~1s also fails fast, with a hint to retry.
 */
import type { PageConnection } from "./session.ts";

/** How long an enable may take before the wake attempt. A healthy tab answers in ~0ms. */
export const PROBE_MS = Number(process.env.CDP_WAKE_PROBE_MS) || 600;
/** How long to give the page after the wake attempt. */
export const GRACE_MS = Number(process.env.CDP_WAKE_GRACE_MS) || 250;
/** Deadline for the two browser-side checks (both answer in ~0ms when they answer). */
const CHECK_MS = 250;

export const ASLEEP_HINT =
  "Hint: reload it in the background with navigate_page {reload: true} (it does not take focus), " +
  "or switch to the tab in the browser yourself, then retry.";

export type AsleepReason = "discarded" | "unresponsive";

/** Thrown for a tab that cannot answer. `code` matches the Driver contract's "timeout". */
export interface TabAsleepError extends Error {
  code: "timeout";
  data: { reason: AsleepReason; method: string; elapsedMs: number };
}

export function isTabAsleepError(e: unknown): e is TabAsleepError {
  const reason = e instanceof Error ? (e as Partial<TabAsleepError>).data?.reason : undefined;
  return reason === "discarded" || reason === "unresponsive";
}

const TIMED_OUT = Symbol("timed-out");
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMED_OUT>((r) => {
    timer = setTimeout(() => r(TIMED_OUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const isTimeout = (e: unknown) => /timed out/i.test(e instanceof Error ? e.message : String(e));

/** "error": the screenshot failed at once (no renderer). "other": it worked or never answered. */
async function screenshotCheck(conn: PageConnection): Promise<"error" | "other"> {
  const shot = conn
    .send("Page.captureScreenshot", { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }, { timeoutMs: CHECK_MS })
    .then(() => "other" as const, (e: unknown) => (isTimeout(e) ? ("other" as const) : ("error" as const)));
  const r = await within(shot, CHECK_MS);
  return r === TIMED_OUT ? "other" : r;
}

/** The current history entry's transitionType, or undefined when it cannot be read. */
async function currentTransition(conn: PageConnection): Promise<string | undefined> {
  const h = conn
    .send<{ currentIndex?: number; entries?: Array<{ transitionType?: string }> }>("Page.getNavigationHistory", {}, { timeoutMs: CHECK_MS })
    .catch(() => undefined);
  const r = await within(h, CHECK_MS);
  if (r === TIMED_OUT || !r) return undefined;
  return r.entries?.[r.currentIndex ?? -1]?.transitionType;
}

function asleep(reason: AsleepReason, method: string, start: number): TabAsleepError {
  const elapsedMs = Date.now() - start;
  const what =
    reason === "discarded"
      ? "tab is discarded (no renderer)"
      : "tab is not answering, most likely discarded (possibly frozen, or its main thread is busy: then just retry)";
  return Object.assign(
    new Error(
      `${what}: '${method}' got no answer within ${elapsedMs}ms, and waking it with ` +
        `Page.setWebLifecycleState did not help. Browsers unload background tabs to save memory ` +
        `(Chrome memory saver, Vivaldi hibernate); such a tab stays unloaded until it reloads. ${ASLEEP_HINT}`,
    ),
    { code: "timeout" as const, data: { reason, method, elapsedMs } },
  ) as TabAsleepError;
}

/**
 * Send `method` (normally `<Domain>.enable`), waking a frozen tab and failing in about 1s on a
 * discarded one. Resolves with the method's result; rejects with its own error, a TabAsleepError,
 * or (busy page) the usual timeout with a hint appended.
 */
export async function sendWaking<T = Record<string, unknown>>(
  conn: PageConnection,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const start = Date.now();
  const pending = conn.send<T>(method, params);
  const first = await within(pending, PROBE_MS);
  if (first !== TIMED_OUT) return first;

  await within(conn.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined), GRACE_MS);
  const second = await within(pending, GRACE_MS);
  if (second !== TIMED_OUT) return second;

  const [shot, transition] = await Promise.all([screenshotCheck(conn), currentTransition(conn)]);
  if (shot === "error" || transition === "reload" || transition === undefined) {
    // The abandoned enable keeps its own timer; swallow its eventual rejection.
    pending.catch(() => undefined);
    throw asleep(shot === "error" ? "discarded" : "unresponsive", method, start);
  }

  // Not discarded (its history was not rewritten to "reload"): a busy page. Wait as before.
  try {
    return await pending;
  } catch (e) {
    if (!isTimeout(e)) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw Object.assign(new Error(`${msg}: the tab is not answering (its main thread looks busy). ${ASLEEP_HINT}`), { code: "timeout" as const });
  }
}
