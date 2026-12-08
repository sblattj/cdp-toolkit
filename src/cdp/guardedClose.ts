import { openBrowser } from "../client.ts";
import type { GuardedCloseResult, GuardedCloseStatus } from "../driver.ts";

const SETUP_TIMEOUT_MS = 1_000;
const CLOSE_TIMEOUT_MS = 3_000;

function refused(status: GuardedCloseStatus, reason: string): GuardedCloseResult {
  return { success: false, status, reason };
}

export type SessionSend = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** `whyNot` runs on the page session as the last step before the close. A reason keeps the tab open.
 *
 * The caller has already resolved the exact id and checked its lease. A private
 * browser socket observes target destruction even after the page session detaches. */
export async function closeRespectingBeforeUnload(
  targetId: string,
  whyNot?: (send: SessionSend) => Promise<string | undefined>,
): Promise<GuardedCloseResult> {
  const conn = await openBrowser({ timeoutMs: SETUP_TIMEOUT_MS }).catch(() => undefined);
  if (!conn) return refused("not-requested", "The browser debugger connection could not be opened. No close was requested.");
  let closeRequested = false;
  let targetGone = false;
  let dialog: { type: unknown } | undefined;
  let dispatchError: string | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const result = Promise.withResolvers<GuardedCloseResult>();
  try {
    conn.on("Target.targetDestroyed", (event) => {
      if (event.targetId !== targetId) return;
      targetGone = true;
      if (closeRequested) result.resolve({ success: true });
    });
    await conn.send("Target.setDiscoverTargets", { discover: true });
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });

    conn.on("Page.javascriptDialogClosed", (event, sourceSession) => {
      if (sourceSession !== sessionId) return;
      const closedDialog = dialog;
      dialog = undefined;
      if (closeRequested && closedDialog?.type === "beforeunload" && event.result === false && !targetGone) {
        result.resolve(refused("canceled", "The beforeunload dialog was declined and the close was canceled."));
      }
    });
    conn.on("Page.javascriptDialogOpening", (event, sourceSession) => {
      if (sourceSession !== sessionId) return;
      dialog = { type: event.type };
      if (!closeRequested || event.type !== "beforeunload") return;
      // Only decline beforeunload. A competing session may answer first; the
      // dialog-closed event or exact target destruction then gives the outcome.
      void conn.send("Page.handleJavaScriptDialog", { accept: false }, { sessionId }).catch(() => {});
    });

    // Page.enable reaches the renderer. An already-open dialog may block the
    // reply without replaying its opening event to this new session.
    try {
      await conn.send("Page.enable", {}, { sessionId });
      await conn.send("Runtime.evaluate", { expression: "void 0" }, { sessionId });
    } catch (error) {
      if (targetGone) return refused("not-requested", "The target disappeared before close was requested.");
      return refused("not-requested", `The page could not be prepared for closing. It may be unresponsive or have an open dialog. No close was requested. ${(error as Error).message}`);
    }
    if (targetGone) return refused("not-requested", "The target disappeared before close was requested.");
    if (dialog) return refused("dialog", "A JavaScript dialog is already open and needs attention. No close was requested.");

    if (whyNot) {
      const reason = await whyNot((method, params = {}) => conn.send(method, params, { sessionId }))
        .catch(() => "The last check before the close could not be completed.");
      if (reason) return refused("kept", reason);
      if (targetGone) return refused("not-requested", "The target disappeared before close was requested.");
      if (dialog) return refused("dialog", "A JavaScript dialog is already open and needs attention. No close was requested.");
    }

    closeRequested = true;
    deadline = setTimeout(async () => {
      const waitingDialog = dialog;
      if (waitingDialog) {
        // Check on the browser socket. It still responds while a dialog blocks
        // the renderer. A closed or replaced dialog invalidates this observation.
        const info = await conn.send<{ targetInfo: { targetId: string } }>(
          "Target.getTargetInfo", { targetId }, { timeoutMs: SETUP_TIMEOUT_MS },
        ).catch(() => undefined);
        if (!targetGone && dialog === waitingDialog && info?.targetInfo?.targetId === targetId) {
          result.resolve(refused("dialog", "A JavaScript dialog is still open and needs attention. Chromium may continue the close when it is answered."));
          return;
        }
      }
      const detail = dispatchError ? ` Chromium reported: ${dispatchError}.` : "";
      result.resolve(refused("unconfirmed", `The tab could not be confirmed closed before the deadline. Chromium may still finish the close.${detail}`));
    }, CLOSE_TIMEOUT_MS);
    // Page.close acknowledges the request, not destruction. Wait for the exact
    // target even if the session reports an error after dispatch.
    void conn.send("Page.close", {}, { sessionId, timeoutMs: CLOSE_TIMEOUT_MS }).catch((error: Error) => {
      dispatchError = error.message;
    });
    return await result.promise;
  } catch (error) {
    if (targetGone) return refused("not-requested", "The target disappeared before close was requested.");
    return refused("not-requested", `Could not start a guarded close: ${(error as Error).message}. No close was requested.`);
  } finally {
    clearTimeout(deadline);
    conn.close();
  }
}

/* CDP: Target.setDiscoverTargets/targetDestroyed/attachToTarget;
 * Page.enable/close/javascriptDialogOpening/javascriptDialogClosed/handleJavaScriptDialog;
 * Target.getTargetInfo; Runtime.evaluate. */
