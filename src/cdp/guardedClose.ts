import { openBrowser } from "../client.ts";
import type { GuardedCloseResult, GuardedCloseStatus } from "../driver.ts";

const SETUP_TIMEOUT_MS = 1_000;
const CLOSE_TIMEOUT_MS = 3_000;

function refused(status: GuardedCloseStatus, reason: string): GuardedCloseResult {
  return { success: false, status, reason };
}

/** The caller has already resolved the exact id and checked its lease. A private
 * browser socket observes target destruction even after the page session detaches. */
export async function closeRespectingBeforeUnload(targetId: string): Promise<GuardedCloseResult> {
  const conn = await openBrowser({ timeoutMs: SETUP_TIMEOUT_MS }).catch(() => undefined);
  if (!conn) return refused("not-requested", "The browser debugger connection could not be opened. No close was requested.");
  let closeRequested = false;
  let targetGone = false;
  let dialogOpen = false;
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

    conn.on("Page.javascriptDialogClosed", (_, sourceSession) => {
      if (sourceSession === sessionId) dialogOpen = false;
    });
    conn.on("Page.javascriptDialogOpening", (event, sourceSession) => {
      if (sourceSession !== sessionId) return;
      dialogOpen = true;
      if (!closeRequested) return;
      if (event.type !== "beforeunload") {
        result.resolve(refused("dialog", "A JavaScript dialog needs attention; the tool left it unanswered."));
        return;
      }
      // Declining beforeunload means Stay. Other dialog types are left alone.
      void conn.send("Page.handleJavaScriptDialog", { accept: false }, { sessionId }).then(
        () => result.resolve(refused("canceled", "The beforeunload dialog was dismissed and the close was canceled.")),
        () => result.resolve(refused("dialog", "The beforeunload dialog could not be dismissed and may need attention.")),
      );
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
    if (dialogOpen) return refused("dialog", "A JavaScript dialog is already open and needs attention. No close was requested.");

    closeRequested = true;
    deadline = setTimeout(() => {
      result.resolve(refused("unconfirmed", "The tab could not be confirmed closed before the deadline. Chromium may still finish the close."));
    }, CLOSE_TIMEOUT_MS);
    // Page.close acknowledges the request, not destruction. Only the exact
    // target's Target.targetDestroyed event confirms success.
    void conn.send("Page.close", {}, { sessionId, timeoutMs: CLOSE_TIMEOUT_MS }).catch((error: Error) => {
      result.resolve(refused("unconfirmed", `Could not confirm the close request: ${error.message}. Chromium may still finish the close.`));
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
 * Runtime.evaluate. */
