/**
 * The first document a new tab loads, for close_page {ifUntouched}. The browser's use signals (on
 * screen, input) belong to one document, so they speak for the whole tab only while that document is
 * still the tab's first one.
 *
 * A debugger sees the first document for certain in two cases: the tab still shows the empty
 * placeholder (url "") and the next main-frame navigation is watched, or the look comes right after
 * the first commit. Anything else is unknown, and the tab is then never closed.
 */
import { openBrowser } from "../client.ts";
import { isLongLivedProcess } from "../leases.ts";

/** A document found when the first commit can be longer ago than this may not be the first. */
const FRESH_MS = 500;
const COMMAND_MS = 1_000;
/** How long a slow page is watched. The CLI exits after its one call, so it waits only briefly. */
const watchMs = () => (isLongLivedProcess() ? 30_000 : 1_000);

interface Frame { id: string; loaderId: string; url: string; parentId?: string }

const watches = new Map<string, Promise<string | undefined>>();

/** Start watching. `ready` resolves when it is safe to attach (createSettledTarget). Never throws. */
export function watchFirstDocument(targetId: string, ready: Promise<void>, ageMs: () => number): void {
  watches.set(targetId, ready.then(() => watch(targetId, ageMs)).catch(() => undefined));
}

/** The result for a tab this process just created, once. */
export async function takeFirstDocument(targetId: string): Promise<string | undefined> {
  const result = watches.get(targetId);
  watches.delete(targetId);
  return result;
}

async function watch(targetId: string, ageMs: () => number): Promise<string | undefined> {
  const conn = await openBrowser({ timeoutMs: COMMAND_MS });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const next = new Promise<string | undefined>((resolve) => {
      conn.on("Page.frameNavigated", (event, source) => {
        const frame = event.frame as Frame | undefined;
        if (source === sessionId && frame && !frame.parentId) resolve(frame.loaderId);
      });
      conn.on("Target.detachedFromTarget", (event) => {
        if (event.sessionId === sessionId) resolve(undefined);
      });
      timer = setTimeout(() => resolve(undefined), watchMs());
    });
    await conn.send("Page.enable", {}, { sessionId });
    const { frame } = (await conn.send<{ frameTree: { frame: Frame } }>("Page.getFrameTree", {}, { sessionId })).frameTree;
    if (frame.url === "") return await next;
    return ageMs() < FRESH_MS ? frame.loaderId : undefined;
  } finally {
    clearTimeout(timer);
    conn.close();
  }
}

/* CDP: Target.attachToTarget/detachedFromTarget; Page.enable/getFrameTree/frameNavigated. */
