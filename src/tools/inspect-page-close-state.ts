import { openPage, type PageConnection } from "../client.ts";
import { LeaseConflictError } from "../leases.ts";
import { liveTabGroupsHelper } from "./tab-groups.ts";

const INSPECTION_MS = 2_500;
const COMMAND_MS = 1_000;

type Blocker = "author-closed-shadow" | "embedded-document" | "editor" | "unload-listener" | "scripted-page";
type Unknown = { field: "documentId" | "active" | "dom" | "unloadListeners"; reason: string };

interface Inspection {
  targetId: string | null;
  documentId: string | null;
  active: boolean | "unknown";
  blockers: Blocker[];
  unknown: Unknown[];
}

interface Frame {
  id: string;
  loaderId: string;
  url: string;
  urlFragment?: string;
  mimeType: string;
}

interface DocumentNode {
  nodeName: string;
  shadowRootType?: "user-agent" | "open" | "closed";
  attributes?: string[];
  children?: DocumentNode[];
  shadowRoots?: DocumentNode[];
  contentDocument?: DocumentNode;
  childNodeCount?: number;
}

function incomplete(targetId: string | null, reason: string): Inspection {
  return {
    targetId, documentId: null, active: "unknown", blockers: [],
    unknown: (["documentId", "active", "dom", "unloadListeners"] as const).map((field) => ({ field, reason })),
  };
}

function inspectDom(root: DocumentNode, blockers: Set<Blocker>): void {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    // Native form controls often have a user-agent root. It is not author content.
    if (node.shadowRootType === "user-agent") continue;
    if (node.shadowRootType === "closed") blockers.add("author-closed-shadow");
    const tagName = node.nodeName.toUpperCase();
    if (node.contentDocument || /^(IFRAME|FRAME|EMBED|OBJECT|FENCEDFRAME|PORTAL)$/.test(tagName)) {
      blockers.add("embedded-document");
    }
    let scriptType = "";
    const attributes = node.attributes ?? [];
    for (let i = 0; i < attributes.length; i += 2) {
      const name = attributes[i]!;
      const value = attributes[i + 1]!.trim().toLowerCase();
      if (name === "contenteditable" && ["", "true", "plaintext-only"].includes(value)) blockers.add("editor");
      if (name === "type") scriptType = value;
      if (/^on[a-z]/.test(name) && value) blockers.add("scripted-page");
    }
    // Data blocks such as JSON-LD don't execute.
    if (tagName === "SCRIPT" && (!scriptType || scriptType === "module" ||
        /^(?:text|application)\/(?:x-)?(?:java|ecma)script(?:[0-9.]+)?(?:\s*;|$)|^text\/(?:jscript|livescript)$/.test(scriptType))) {
      blockers.add("scripted-page");
    }
    if (node.childNodeCount && !node.children) throw new Error("incomplete DOM tree");
    for (const child of node.children ?? []) pending.push(child);
    for (const shadow of node.shadowRoots ?? []) pending.push(shadow);
    if (node.contentDocument) pending.push(node.contentDocument);
  }
}

async function mainFrame(conn: PageConnection): Promise<Frame> {
  const { frameTree } = await conn.send<{ frameTree: { frame: Frame } }>("Page.getFrameTree");
  return frameTree.frame;
}

async function activeTab(targetId: string, attach: Attach, signal: AbortSignal): Promise<boolean | undefined> {
  const worker = await liveTabGroupsHelper(signal);
  if (!worker) return undefined;
  const conn = await attach(worker.id);
  try {
    const { result, exceptionDetails } = await conn.send<{
      result?: { value?: boolean };
      exceptionDetails?: unknown;
    }>("Runtime.evaluate", {
      expression: `(async () => {
        const id = ${JSON.stringify(targetId)};
        const target = (await chrome.debugger.getTargets()).find(t => t.id === id && t.type === "page");
        if (!target || typeof target.tabId !== "number") return;
        const tab = await chrome.tabs.get(target.tabId);
        const current = (await chrome.debugger.getTargets()).some(t => t.id === id && t.tabId === tab.id);
        return current ? tab.active : undefined;
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    return !exceptionDetails && typeof result?.value === "boolean" ? result.value : undefined;
  } finally {
    conn.close();
  }
}

type Attach = (target: string) => Promise<PageConnection>;

/** Observe one document under the ordinary target lease gate. All attaches and
 * remote handles are scoped to the call. Never install an extension here. */
export async function inspectPageCloseState(args: { target: string; lease?: string }): Promise<Inspection> {
  if (typeof args?.target !== "string" || !args.target.trim()) {
    throw new Error("inspect_page_close_state requires an explicit page target");
  }

  const connections = new Set<PageConnection>();
  let targetId: string | null = null;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attach = async (target: string, options: { lease?: string; pageOnly?: boolean } = {}) => {
    const opened = await openPage(target, { ...options, timeoutMs: COMMAND_MS, signal: abort.signal });
    if (abort.signal.aborted) {
      opened.conn.close();
      throw new Error("inspection already ended");
    }
    connections.add(opened.conn);
    if (options.pageOnly) targetId = opened.target.id;
    return opened.conn;
  };

  const inspect = async (): Promise<Inspection> => {
    const conn = await attach(args.target, { lease: args.lease, pageOnly: true });
    let mainFrameChanged = false;
    let rootFrameId: string | undefined;
    conn.on("Page.frameNavigated", (event) => {
      if (!(event.frame as { parentId?: string } | undefined)?.parentId) mainFrameChanged = true;
    });
    conn.on("Page.navigatedWithinDocument", (event) => {
      if (event.frameId === rootFrameId || rootFrameId === undefined) mainFrameChanged = true;
    });
    await conn.send("Page.enable");
    const before = await mainFrame(conn);
    rootFrameId = before.id;
    if (!before.id || !before.loaderId) return incomplete(targetId, "Chromium did not report a main document identity.");

    const blockers = new Set<Blocker>();
    const unknown: Unknown[] = [];
    const activeCheck = activeTab(targetId!, attach, abort.signal).catch(() => undefined);
    try {
      const { root } = await conn.send<{ root: DocumentNode }>("DOM.getDocument", { depth: -1, pierce: true });
      // A standalone PDF is rendered by Chromium's own viewer. Its closed
      // plugin shadow root is not an author-created HTML shadow root.
      if (before.mimeType === "application/pdf") blockers.add("embedded-document");
      else inspectDom(root, blockers);

      // Use native DOM bindings in an isolated world so a page-replaced
      // document getter cannot run code as a result of this inspection.
      const { executionContextId } = await conn.send<{ executionContextId: number }>(
        "Page.createIsolatedWorld", { frameId: before.id, worldName: "cdp-toolkit-close-inspection" },
      );
      const mode = await conn.send<{ result?: { value?: string }; exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: "document.designMode", contextId: executionContextId, returnByValue: true, throwOnSideEffect: true,
      });
      if (mode.exceptionDetails || typeof mode.result?.value !== "string") throw new Error("designMode unavailable");
      if (mode.result.value.toLowerCase() === "on") blockers.add("editor");
    } catch {
      unknown.push({ field: "dom", reason: "Chromium did not complete the DOM or editor inspection." });
    }

    try {
      const window = await conn.send<{ result?: { objectId?: string }; exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: "this", throwOnSideEffect: true,
      });
      const objectId = window.result?.objectId;
      if (window.exceptionDetails || !objectId) throw new Error("window unavailable");
      const { listeners } = await conn.send<{ listeners: Array<{ type: string }> }>("DOMDebugger.getEventListeners", { objectId });
      if (listeners.some(({ type }) => type === "beforeunload" || type === "unload")) blockers.add("unload-listener");
    } catch {
      unknown.push({ field: "unloadListeners", reason: "Chromium did not complete the Window listener inspection." });
    }

    const active = await activeCheck;
    if (active === undefined) unknown.push({
      field: "active",
      reason: "Browser tab activation was unavailable. The tab-groups helper may be inactive or the target may lack a browser tab.",
    });
    const after = await mainFrame(conn);
    if (mainFrameChanged || before.id !== after.id || before.loaderId !== after.loaderId ||
        before.url !== after.url || before.urlFragment !== after.urlFragment) {
      return incomplete(targetId, "The main document navigated during inspection.");
    }
    return { targetId, documentId: before.loaderId, active: active ?? "unknown", blockers: [...blockers].sort(), unknown };
  };

  try {
    const deadline = new Promise<Inspection>((resolve) => {
      timer = setTimeout(() => resolve(incomplete(targetId, "The inspection deadline elapsed.")), INSPECTION_MS);
    });
    return await Promise.race([inspect(), deadline]);
  } catch (error) {
    if (error instanceof LeaseConflictError) throw error;
    return incomplete(targetId, targetId
      ? "Chromium did not return a verifiable main document."
      : "The page target could not be resolved or its debugger connection could not be opened.");
  } finally {
    abort.abort();
    clearTimeout(timer);
    for (const conn of connections) conn.close();
  }
}

/* CDP: Page.enable/getFrameTree/createIsolatedWorld, Page.frameNavigated/navigatedWithinDocument;
 * DOM.getDocument; Runtime.evaluate; DOMDebugger.getEventListeners.
 * Browser tab activation: chrome.debugger.getTargets and chrome.tabs.get on the live helper. */
