import { openPage, TargetSelectionError, type PageConnection } from "../client.ts";
import { currentToolName, withToolName } from "../agent-grid/activity.ts";
import { LeaseConflictError } from "../leases.ts";
import { liveTabGroupsHelper } from "./tab-groups.ts";

const INSPECTION_MS = 2_500;
const COMMAND_MS = 1_000;

type Blocker = "author-closed-shadow" | "embedded-document" | "editor" | "unload-listener" | "scripted-page" | "changed-form-control" | "playing-media";
const CHECKS = ["documentId", "active", "dom", "unloadListeners", "formState", "media"] as const;
const NOT_OBSERVED = Object.freeze([
  "script-history", "workers", "timers", "transfers", "downloads", "isolated-world-unload-listeners",
  "off-dom-media", "web-audio", "edit-context", "form-associated-custom-elements",
] as const);
type Unknown = { field: typeof CHECKS[number]; reason: string };

interface Inspection {
  targetId: string | null;
  documentId: string | null;
  active: boolean | "unknown";
  blockers: Blocker[];
  unknown: Unknown[];
  notObserved: typeof NOT_OBSERVED;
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
  localName?: string;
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
    unknown: CHECKS.map((field) => ({ field, reason })), notObserved: NOT_OBSERVED,
  };
}

function inspectDom(root: DocumentNode, blockers: Set<Blocker>): void {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    // Native form controls often have a user-agent root. It is not author content.
    if (node.shadowRootType === "user-agent") continue;
    if (node.shadowRootType === "closed") blockers.add("author-closed-shadow");
    const tagName = (node.localName || node.nodeName.split(":").at(-1)!).toUpperCase();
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

// Serialized into an isolated Chromium world. Only booleans leave that world.
export function readPageState() {
  let editor = false;
  let changed = false;
  let playing = false;
  let hasText = false;
  let formUnreadable = false;
  let mediaUnreadable = false;
  let inertDocument: Document | undefined;
  const roots: (Document | ShadowRoot)[] = [document];
  for (const root of roots) {
    const defaultRadios = new Map<Document | ShadowRoot | HTMLFormElement, Map<string, HTMLInputElement>>();
    const elements = Array.from(root.querySelectorAll("*"));
    for (const element of elements) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element instanceof HTMLInputElement && element.type === "radio" && element.defaultChecked && element.name) {
        const owner = element.form ?? root;
        const defaults = defaultRadios.get(owner) ?? new Map<string, HTMLInputElement>();
        defaultRadios.set(owner, defaults);
        defaults.set(element.name, element);
      }
    }
    for (const element of elements) {
      if (!editor && element instanceof HTMLElement) {
        editor = Boolean(element.isContentEditable);
        // Native inputs can have an editable UA style. Their state is checked below.
        if (!editor && !(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          const mode = getComputedStyle(element).getPropertyValue("-webkit-user-modify");
          editor = mode === "read-write" || mode === "read-write-plaintext-only";
        }
      }
      try {
        if (element instanceof HTMLMediaElement) playing ||= !element.paused && !element.ended;
      } catch {
        mediaUnreadable = true;
      }
      try {
        if (element instanceof HTMLTextAreaElement) hasText ||= element.value !== "";
        else if (element instanceof HTMLInputElement &&
            !/^(hidden|checkbox|radio|button|submit|reset|image|range|color|file)$/.test(element.type)) hasText ||= element.value !== "";
        if (element instanceof HTMLInputElement) {
          if (element.type === "file") {
            if (!element.files) formUnreadable = true;
            else changed ||= element.files.length > 0;
          } else if (element.type === "checkbox") {
            changed ||= element.checked !== element.defaultChecked;
          } else if (element.type === "radio") {
            const expected = element.name
              ? defaultRadios.get(element.form ?? root)?.get(element.name) === element
              : element.defaultChecked;
            changed ||= element.checked !== expected;
          } else if (element.validity.badInput) {
            changed = true;
          } else if (element.value !== element.defaultValue) {
            // Chromium sanitizes defaults for types such as date, color, range and number.
            // Derive that default in a detached document with no page custom elements.
            inertDocument ??= document.implementation.createHTMLDocument();
            const pristine = inertDocument.createElement("input");
            for (const name of ["type", "min", "max", "step", "multiple", "value"]) {
              const value = element.getAttribute(name);
              if (value !== null) pristine.setAttribute(name, value);
            }
            changed ||= element.value !== pristine.value;
          }
        } else if (element instanceof HTMLTextAreaElement) {
          changed ||= element.value !== element.defaultValue.replace(/\r\n?/g, "\n");
        } else if (element instanceof HTMLSelectElement) {
          const options = Array.from(element.options);
          const selected = options.findLast((option) => option.defaultSelected) ??
            (element.size <= 1 ? options.find((option) => !option.disabled && !option.closest("optgroup[disabled]")) : undefined);
          changed ||= options.some((option) => option.selected !==
            (element.multiple ? option.defaultSelected : option === selected));
        }
      } catch {
        formUnreadable = true;
      }
    }
  }
  // Undefined when the browser lacks one of these, which close_page {ifUntouched} treats as unknown.
  let used: boolean | undefined;
  try {
    const { eventCounts } = performance as Performance & { eventCounts: Map<string, number> };
    used = navigator.userActivation.hasBeenActive || document.visibilityState !== "hidden" ||
      Array.from(eventCounts.values()).some((count) => count > 0);
    const shown = performance.getEntriesByType("visibility-state");
    if (!shown.length) used ||= undefined;
    else used ||= shown.some((entry) => entry.name !== "hidden");
  } catch {
    used = undefined;
  }
  return { used, hasText, editor: editor || document.designMode.toLowerCase() === "on", changed, playing, formUnreadable, mediaUnreadable };
}

export type PageState = ReturnType<typeof readPageState>;

async function mainFrame(conn: PageConnection): Promise<Frame> {
  const { frameTree } = await conn.send<{ frameTree: { frame: Frame } }>("Page.getFrameTree");
  return frameTree.frame;
}

export async function activeTab(targetId: string, attach: Attach, signal: AbortSignal): Promise<boolean | undefined> {
  const worker = await liveTabGroupsHelper(signal);
  if (!worker) return undefined;
  // The toolkit's own read. Without a name it would count as a tool running in a worker.
  const conn = await withToolName("inspect_page_close_state", () => attach(worker.id));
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

/** A library call has no tool name, and one without a name counts as a page change (pageTouch.ts). */
export async function inspectPageCloseState(args: { target: string; lease?: string }): Promise<Inspection> {
  return (await withToolName(currentToolName() ?? "inspect_page_close_state", () => inspectForClose(args))).inspection;
}

/** Observe one document under the ordinary target lease gate. All attaches and
 * remote handles are scoped to the call. Never install an extension here.
 * `state` is what the page read returned, for close_page {ifUntouched}. */
export async function inspectForClose(args: { target: string; lease?: string }): Promise<{ inspection: Inspection; state?: PageState }> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("inspect_page_close_state expects an object with target and optional lease");
  }
  const unexpected = Object.keys(args).filter((key) => key !== "target" && key !== "lease");
  if (unexpected.length) {
    throw new Error(`inspect_page_close_state unknown argument(s): ${unexpected.join(", ")}. Use target and optional lease.`);
  }
  if (typeof args.target !== "string" || !args.target.trim()) {
    throw new Error("inspect_page_close_state requires an explicit page target");
  }

  const connections = new Set<PageConnection>();
  let targetId: string | null = null;
  let pageState: PageState | undefined;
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

    } catch {
      unknown.push({ field: "dom", reason: "Chromium did not complete the DOM inspection." });
    }

    try {
      // Run the toolkit expression in an isolated world with the native DOM prototypes.
      const { executionContextId } = await conn.send<{ executionContextId: number }>(
        "Page.createIsolatedWorld", { frameId: before.id, worldName: "cdp-toolkit-close-inspection" },
      );
      const { result, exceptionDetails } = await conn.send<{
        result?: { value?: ReturnType<typeof readPageState> }; exceptionDetails?: unknown;
      }>("Runtime.evaluate", {
        expression: `(${readPageState.toString()})()`, contextId: executionContextId, returnByValue: true,
      });
      const state = result?.value;
      pageState = state;
      if (exceptionDetails || !state || [
        state.editor, state.changed, state.playing, state.formUnreadable, state.mediaUnreadable,
      ].some((value) => typeof value !== "boolean")) throw new Error("page state unavailable");
      if (state.editor) blockers.add("editor");
      if (state.changed) blockers.add("changed-form-control");
      if (state.playing) blockers.add("playing-media");
      if (state.formUnreadable) unknown.push({ field: "formState", reason: "Chromium could not read a form control." });
      if (state.mediaUnreadable) unknown.push({ field: "media", reason: "Chromium could not read a media element." });
    } catch {
      if (!unknown.some(({ field }) => field === "dom")) unknown.push({ field: "dom", reason: "Chromium could not verify editor state." });
      unknown.push({ field: "formState", reason: "Chromium did not complete the form inspection." });
      unknown.push({ field: "media", reason: "Chromium did not complete the media inspection." });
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
    return { targetId, documentId: before.loaderId, active: active ?? "unknown", blockers: [...blockers].sort(), unknown, notObserved: NOT_OBSERVED };
  };

  try {
    const deadline = new Promise<Inspection>((resolve) => {
      timer = setTimeout(() => resolve(incomplete(targetId, "The inspection deadline elapsed.")), INSPECTION_MS);
    });
    return { inspection: await Promise.race([inspect(), deadline]), state: pageState };
  } catch (error) {
    if (error instanceof LeaseConflictError) throw error;
    if (error instanceof TargetSelectionError) return { inspection: incomplete(targetId, error.message) };
    return { inspection: incomplete(targetId, targetId
      ? "Chromium did not return a verifiable main document."
      : "The page target could not be resolved or its debugger connection could not be opened.") };
  } finally {
    abort.abort();
    clearTimeout(timer);
    for (const conn of connections) conn.close();
  }
}

/* CDP: Page.enable/getFrameTree/createIsolatedWorld, Page.frameNavigated/navigatedWithinDocument;
 * DOM.getDocument; Runtime.evaluate; DOMDebugger.getEventListeners.
 * Browser tab activation: chrome.debugger.getTargets and chrome.tabs.get on the live helper. */
