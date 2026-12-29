/**
 * CDP implementation of the browser-neutral Driver contract in ../driver.ts (ADR-001). A thin
 * wrapper: every command goes over client.ts's CdpConnection, so the per-command timeout that
 * prevents a wedged-tab hang applies exactly as in tools/. lifetime is "per-call": page() opens
 * one connection via openPageForCall and holds it for the PageDriver's life; release() closes it. Uid
 * codec (scheme "cdp"): `cdp:<backendDOMNodeId>`, or a bare legacy numeric uid, per THE UID CODEC block in ../driver.ts.
 */
import { CdpConnection, CdpError, listTargets, openBrowser, openPageForCall, resolveTarget, type PageConnection } from "../client.ts";
import { openSession } from "./session.ts";
import { closeRespectingBeforeUnload } from "./guardedClose.ts";
import { takeFirstDocument, watchFirstDocument } from "./firstDocument.ts";
import { whyKept, whyKeptNow } from "./untouchedClose.ts";
import { keepFrontApp } from "../frontApp.ts";
import type { Target, TargetSelector } from "../types.ts";
import { chromeLeaseBackend, isLongLivedProcess, LeaseConflictError } from "../leases.ts";
import { assertUrlOpensIn, crashesHiddenTab, disposeHiddenTabs, existingHiddenTabOwner, hiddenTabOwner, hiddenTabsMode, type HiddenTabOwner } from "./hiddenTabs.ts";
import { detectBrowser } from "./browserKind.ts";
import { disposePopupWatchers, popupWatcher } from "./popupWatch.ts";
import { currentEndpoint } from "../endpoints.ts";
import { BEACON_READ_EXPRESSION, BEACON_SOURCE, BeaconSessions, RENDERER_PROBE_EXPRESSION, RENDERER_PROBE_TIMEOUT_MS, sendInput } from "../activity.ts";
import { resolveUid } from "../tools/snapshot.ts";
import { ContextTracker } from "./contexts.ts";
import { isTabAsleepError, sendWaking } from "./wake.ts";
import { drawHiddenForm, HIDDEN_FORM_PROBE_EXPRESSION, hiddenFormEnabled, hiddenFormRaiseAllowed, type HiddenFormProbe, type HiddenFormReport } from "./hiddenForm.ts";
import { focusDenied } from "../focusPolicy.ts";
import {
  CONTEXT_AUTO_NEEDS_SELECTOR, autoCandidates, describeContext, parseContextSelector, pickExecutionContext, resolveSettle,
  type ContextEvalRow, type ExecutionContextInfo, type SettleOptions,
} from "../contexts.ts";
import { resolveWorkerSelector } from "./workers.ts";
import { buildFulfillParams, effectiveAction, selectRule } from "../tools/network_mock.ts";
import {
  LEGACY_NUMERIC_UID, interpolatePoints, clearViewportRecord, readViewportRecord, renderRestoreFailureNote, writeViewportRecord,
  type BrowserCookie, type BrowserDriver, type GuardedCloseResult, type Capability, type DeleteCookiesFilter, type HandledDialogInfo, type DriverError, type DriverErrorCode, type DriverEvent,
  type SetCookieParams,
  type DragDestination, type DragOptions,
  type DriverUid, type ElementLocator, type EmulationOptions, type InterceptRule, type KeyPress, type LifetimeModel, type MouseButtonOptions,
  type NavigateOptions, type NavigateResult, type PageDriver, type PageInfo, type ScreenshotOptions, type ScrollOptions, type SnapshotNode, type UidStability,
  type BandConsumer, type BandedCapture, type CaptureDelivery, type TiledScreenshotResult, type TextInputPath,
} from "../driver.ts";
/* ------------------------------ error + uid codec ------------------------------ */
function driverError(code: DriverErrorCode, message: string, data?: unknown): DriverError {
  return Object.assign(new Error(message), { code, ...(data !== undefined ? { data } : {}) }) as DriverError;
}
function encodeUid(backendNodeId: number): DriverUid {
  return `cdp:${backendNodeId}`;
}
/** Accepts `cdp:<digits>` and, per the LEGACY rule, a bare numeric uid. */
function decodeUid(uid: DriverUid): number {
  if (LEGACY_NUMERIC_UID.test(uid)) return Number(uid);
  if (!uid.startsWith("cdp:")) throw driverError("foreign-uid", `uid is not owned by the cdp driver: ${uid}`);
  const n = Number(uid.slice(4));
  if (!Number.isSafeInteger(n) || n <= 0) throw driverError("foreign-uid", `malformed cdp uid payload: ${uid}`);
  return n;
}
/* ---------------------------------- cookies ---------------------------------- */
/** The subset of CDP's `Network.Cookie` this driver reads. */
export interface CdpCookie {
  name: string; value: string; domain: string; path: string; expires: number; size: number;
  httpOnly: boolean; secure: boolean; session: boolean; sameSite?: string;
}

/**
 * CDP's cookie shape to the neutral one. Two mappings carry the difference:
 * `sameSite` is capitalized by CDP and absent when the cookie never set the
 * attribute, so it lowercases and falls back to "default" (BiDi's word for the
 * same state); `expires` is already CDP's Unix seconds with -1 for a session
 * cookie, so it passes through, with `session` kept as the browser's own flag
 * rather than re-derived from the timestamp.
 */
export function normalizeCdpCookie(c: CdpCookie): BrowserCookie {
  const same = (c.sameSite ?? "").toLowerCase();
  const sameSite: BrowserCookie["sameSite"] =
    same === "strict" || same === "lax" || same === "none" ? same : "default";
  return {
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    expires: typeof c.expires === "number" ? c.expires : -1,
    size: typeof c.size === "number" ? c.size : Buffer.byteLength(`${c.name}${c.value}`, "utf8"),
    httpOnly: c.httpOnly === true, secure: c.secure === true, sameSite, session: c.session === true,
  };
}

/**
 * The neutral lowercase `sameSite` back to CDP's own vocabulary.
 *
 * The inverse of normalizeCdpCookie's mapping, and it has to be the inverse:
 * CDP capitalizes the three real values and has NO word for "default", which
 * is BiDi's name for a cookie that never set the attribute. So "default"
 * returns undefined and the caller omits the field, which is exactly the state
 * it describes.
 */
export function cdpSameSite(sameSite?: "strict" | "lax" | "none" | "default"): "Strict" | "Lax" | "None" | undefined {
  if (sameSite === "strict") return "Strict";
  if (sameSite === "lax") return "Lax";
  if (sameSite === "none") return "None";
  return undefined;
}

/* ---------------------- copied helpers, see attributions below ---------------------- */
// Copied verbatim from src/tools/input.ts `centerOf`: scroll into view, read viewport-space center.
//
// ONE ADDITION (issue #12): an element inside a NESTED same-process frame. getBoundingClientRect is
// relative to that frame's own viewport, but Input.dispatchMouseEvent takes the target's root
// viewport, so the old point missed by the frame's offset (measured: 79px/110px off for a frame
// with margin and border). For such an element only (`nested`: its window has a frameElement,
// which is null at the target's top, including an OOPIF's top, whose parent is cross-origin), the
// point comes from DOM.getContentQuads, which is root-relative. Top-frame elements keep the exact
// pre-#12 point, and a quads failure falls back to it.
async function centerOf(conn: PageConnection, objectId: string): Promise<{ x: number; y: number }> {
  const fn = "function(){this.scrollIntoView({block:'center',inline:'center'});const r=this.getBoundingClientRect();if(r.width===0&&r.height===0)return null;var w=this.ownerDocument&&this.ownerDocument.defaultView;var nested=false;try{nested=!!(w&&w.frameElement);}catch(e){}return {x:r.left+r.width/2,y:r.top+r.height/2,nested:nested};}";
  const { result, exceptionDetails } = await conn.send<{ result: { value?: { x: number; y: number; nested?: boolean } | null }; exceptionDetails?: { text?: string } }>(
    "Runtime.callFunctionOn", { objectId, functionDeclaration: fn, returnByValue: true },
  );
  if (exceptionDetails) throw driverError("page-error", `could not measure element: ${exceptionDetails.text ?? "error"}`);
  if (!result.value) throw driverError("page-error", "element has zero size / is not visible; cannot compute a click point");
  const { x, y, nested } = result.value;
  if (nested) {
    const quads = await conn.send<{ quads?: number[][] }>("DOM.getContentQuads", { objectId }).catch(() => undefined);
    const q = quads?.quads?.[0];
    if (q && q.length >= 8) {
      const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
      const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
      return { x: xs.reduce((a, b) => a + b, 0) / 4, y: ys.reduce((a, b) => a + b, 0) / 4 };
    }
  }
  return { x, y };
}
/**
 * Keyboard input on a BACKGROUND tab. Measured on Vivaldi (Chromium 156) with one page connection
 * held open: on a tab that never had a trusted click, Input.insertText and Input.dispatchKeyEvent
 * (keyDown with text, and type:"char") changed nothing in an input, a textarea or a
 * contenteditable, and no keydown event fired at all. Emulation.setFocusEmulationEnabled made
 * document.hasFocus() true and visibilityState "visible" but did not change that, and element
 * focus() did not either. A trusted click did (hasFocus() true, then insertText landed), and
 * document.execCommand('insertText') landed every time.
 *
 * So the trusted commit stays first, is VERIFIED, and an in-page commit runs only when it did not
 * land. "Landed" means the element's text changed from a snapshot taken just before the commit,
 * or a beforeinput/input event fired on it: never "equals the requested text", or an input mask
 * or maxlength would read as a miss and insert twice.
 */
const SNAPSHOT_TEXT_FN =
  "function(){var e=this;e.__cdpSawInput=false;var f=function(){e.__cdpSawInput=true;};" +
  "e.addEventListener('beforeinput',f,{capture:true,once:true});e.addEventListener('input',f,{capture:true,once:true});" +
  "return e.isContentEditable?e.textContent:('value' in e?String(e.value):null);}";
// Re-checked once after a short wait before calling it a miss: a false miss would double-insert.
const LANDED_TEXT_FN =
  "function(before){var e=this;var now=function(){return e.isContentEditable?e.textContent:('value' in e?String(e.value):null);};" +
  "var hit=function(){return e.__cdpSawInput===true||now()!==before;};" +
  "if(hit())return true;return new Promise(function(r){setTimeout(function(){r(hit());},50);});}";
const FALLBACK_TEXT_FN =
  "function(t){var e=this;if(e.disabled||e.readOnly)return 'skipped';var ce=e.isContentEditable===true;" +
  "var ta=e instanceof HTMLTextAreaElement;var inp=e instanceof HTMLInputElement&&!/^(checkbox|radio|file|button|submit|reset|image|hidden|range|color)$/i.test(e.type);" +
  "if(!ce&&!ta&&!inp)return 'skipped';e.focus();" +
  "if(ce){var r=document.createRange();r.selectNodeContents(e);r.collapse(false);var s=window.getSelection();s.removeAllRanges();s.addRange(r);}" +
  "else{try{var n=e.value.length;e.setSelectionRange(n,n);}catch(x){}}" +
  "var read=function(){return ce?e.textContent:e.value;};var before=read();" +
  "if(document.execCommand('insertText',false,t)&&read()!==before){e.dispatchEvent(new Event('change',{bubbles:true}));return 'execCommand';}" +
  "if(ce)return 'failed';var proto=ta?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;" +
  "Object.getOwnPropertyDescriptor(proto,'value').set.call(e,before+t);" +
  "e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:t}));" +
  "e.dispatchEvent(new Event('change',{bubbles:true}));return 'setter';}";

/** Commit `text` at the element's caret: trusted Input.insertText, verified, else in-page. */
export async function insertTextVerified(
  conn: Pick<PageConnection, "send">,
  objectId: string,
  text: string,
  sendInput: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<TextInputPath> {
  const call = async (fn: string, args: unknown[] = [], awaitPromise = false): Promise<unknown> => {
    const { result, exceptionDetails } = await conn.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.callFunctionOn", {
      objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise,
    });
    if (exceptionDetails) throw driverError("page-error", `text input check failed: ${exceptionDetails.text ?? "error"}`);
    return result?.value;
  };
  const before = await call(SNAPSHOT_TEXT_FN);
  await sendInput("Input.insertText", { text });
  if ((await call(LANDED_TEXT_FN, [before], true)) === true) return "trusted";
  const via = await call(FALLBACK_TEXT_FN, [text]);
  if (via === "execCommand" || via === "setter" || via === "skipped") return via;
  throw driverError(
    "page-error",
    "text did not land: trusted Input.insertText was not delivered (a background tab gets no trusted keyboard input) and document.execCommand('insertText') changed nothing on this element",
  );
}
/**
 * Run a trusted key press and report whether the page saw it. A background tab that never had a
 * trusted click gets no keydown at all (measured, see insertTextVerified), and an untrusted
 * synthetic key could not submit a form or move focus, so nothing is faked: the caller is told
 * { delivered:false } instead. A one-shot capture keydown listener on window is the witness.
 * Unknown is reported as nothing (void), never false: a probe that fails, or a key that
 * navigated the page away, says nothing about delivery. A key handled inside a cross-origin
 * iframe is invisible to the witness, so false is a strong hint, not proof.
 */
const ARM_KEY_WITNESS =
  "(function(){window.__cdpKeySeen=false;window.addEventListener('keydown',function(){window.__cdpKeySeen=true;},{capture:true,once:true});return true;})()";
const READ_KEY_WITNESS =
  "(function(){if(window.__cdpKeySeen===true)return true;return new Promise(function(r){setTimeout(function(){r(window.__cdpKeySeen===true);},50);});})()";
export async function pressKeyObserved(conn: Pick<PageConnection, "send">, dispatch: () => Promise<void>): Promise<{ delivered: boolean } | void> {
  const eval_ = (expression: string, awaitPromise = false) =>
    conn.send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }).then((r) => r.result?.value, () => undefined);
  const armed = (await eval_(ARM_KEY_WITNESS)) === true;
  await dispatch();
  if (!armed) return;
  const seen = await eval_(READ_KEY_WITNESS, true);
  if (seen === false) return { delivered: false };
  if (seen === true) return { delivered: true };
}
async function focusElement(conn: PageConnection, objectId: string): Promise<void> {
  await conn.send("Runtime.callFunctionOn", { objectId, functionDeclaration: "function(){this.focus&&this.focus();}", returnByValue: true });
}
/**
 * Chrome smooth-scrolls wheel-triggered scrolling by default (a genuine UX feature, not something
 * a plain `--headless=new` launch turns off): Input.dispatchMouseEvent's mouseWheel command
 * resolves once the event is QUEUED, not once the resulting scroll animation has settled, so a
 * caller reading scrollTop immediately after dispatch can observe the PRE-scroll value. Verified
 * empirically against real headless Chrome 151 (not inferred): reading scrollTop in the same tick
 * after the command resolved showed 0; a fixed 300ms wait showed the expected value.
 *
 * Rather than a blind sleep (wrong for a large delta's longer animation, wasteful for a small
 * one), arm a CAPTURE-phase 'scroll' listener on window BEFORE dispatching the wheel event.
 * Capture-phase listeners on window see scroll events targeted at ANY descendant scrollable
 * element, even though 'scroll' itself does not bubble — the standard scroll-event-delegation
 * technique. The promise resolves once 60ms pass with no further scroll event (debounced, so a
 * multi-frame animation is waited out rather than caught mid-flight), capped at 500ms so a wheel
 * event that scrolls nothing (delta too small, target already at its scroll limit) cannot hang.
 */
const ARM_SCROLL_SETTLE_WATCH =
  "(function(){window.__cdpScrollSettle=new Promise((resolve)=>{let t;const done=()=>{window.removeEventListener('scroll',on,true);resolve(true);};" +
  "const on=()=>{clearTimeout(t);t=setTimeout(done,60);};window.addEventListener('scroll',on,true);t=setTimeout(done,60);setTimeout(done,500);});})()";
async function armScrollSettleWatch(conn: PageConnection): Promise<void> {
  await conn.send("Runtime.evaluate", { expression: ARM_SCROLL_SETTLE_WATCH, returnByValue: true });
}
async function awaitScrollSettle(conn: PageConnection): Promise<void> {
  // Best-effort: a navigation racing the wheel event could tear down window.__cdpScrollSettle
  // before this reads it, and that is not a scroll failure worth surfacing as one.
  await conn.send("Runtime.evaluate", { expression: "window.__cdpScrollSettle", awaitPromise: true, returnByValue: true }).catch(() => undefined);
}
// Copied verbatim (behaviorally) from src/tools/input.ts `setValue`. CRITICAL: must stay
// byte-identical to input.ts; see the side-by-side quote in the driver report.
//
// `sendInput` is the ONE addition, and it changes no command, no parameter and no ordering:
// the Input.* leg is routed through the caller's input choke point instead of the raw
// connection, so this function's dispatch is logged like every other (see ../activity.ts).
// It is a parameter rather than a `conn.send` here because the choke point is per-PAGE
// (it knows the target id) and this helper only has a connection.
export async function setValueOnObject(
  conn: PageConnection,
  objectId: string,
  value: string,
  sendInput: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<TextInputPath> {
  await focusElement(conn, objectId);
  // A disabled or read-only field is refused BEFORE the clear: clearing it would destroy a value
  // the user could not have changed either, and reporting filled:true for it would be a lie.
  const fn = "function(){if(this.disabled||this.readOnly)return this.disabled?'disabled':'readonly';if('value'in this){this.value='';this.dispatchEvent(new Event('input',{bubbles:true}));}else if(this.isContentEditable){this.textContent='';}return 'ok';}";
  const { result } = await conn.send<{ result?: { value?: unknown } }>("Runtime.callFunctionOn", { objectId, functionDeclaration: fn, returnByValue: true });
  if (result?.value === "disabled" || result?.value === "readonly") {
    throw driverError("page-error", `cannot fill a ${result.value} field: it was left unchanged`);
  }
  // The one behavioral departure from input.ts: the commit is verified, with an in-page fallback
  // for a background tab (see insertTextVerified).
  return value.length ? insertTextVerified(conn, objectId, value, sendInput) : "trusted";
}
interface KeySpec { key: string; code: string; keyCode: number; text?: string }
// Copied verbatim from src/tools/input.ts `NAMED_KEYS`.
const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" }, return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 }, escape: { key: "Escape", code: "Escape", keyCode: 27 }, esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 }, delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 }, arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 }, down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 }, end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 }, pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};
const MODIFIER_BITS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// The closed click/dispatch_mouse modifiers enum (exact casing, no aliases): CDP bits Alt=1,
// Control=2, Meta=4, Shift=8, per driver.ts's MouseButtonOptions doc. Exported for the unit tests
// and for src/tools/dispatch-mouse.ts, which needs the identical bit math for its raw primitive.
const CLICK_MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
export function inputModifierBits(mods?: readonly string[]): number {
  let bits = 0;
  for (const m of mods ?? []) {
    const bit = CLICK_MODIFIER_BITS[m];
    if (bit === undefined) throw driverError("page-error", `unknown modifier '${m}' (use Alt, Control, Meta, or Shift)`);
    bits |= bit;
  }
  return bits;
}
/** How long drag mode:"html5" waits for Chrome's Input.dragIntercepted before declaring the source
 *  element undraggable. Deliberately well under the 15s default command timeout: a page that is
 *  going to start a drag does so on the first move, so a longer wait only delays a clear error. */
const HTML5_DRAG_INTERCEPT_TIMEOUT_MS = 5_000;

// Copied verbatim from src/tools/input.ts `resolveKey`.
function resolveKey(key: string): KeySpec {
  const named = NAMED_KEYS[key.toLowerCase()];
  if (named) return named;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = upper >= "A" && upper <= "Z";
    const isDigit = key >= "0" && key <= "9";
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${key}` : `Key${upper}`;
    return { key, code, keyCode: upper.charCodeAt(0), text: key };
  }
  throw driverError("page-error", `unknown key '${key}' (use a named key like Enter/Tab/ArrowDown or a single character)`);
}
interface RemoteObject { type: string; value?: unknown; unserializableValue?: string; description?: string }
interface ExceptionDetails { text?: string; exception?: RemoteObject }
function unwrap(obj: RemoteObject): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, "value")) return obj.value;
  if (obj.unserializableValue !== undefined) return obj.unserializableValue;
  return obj.type === "undefined" ? undefined : (obj.description ?? null);
}
function exceptionMessage(details: ExceptionDetails): string {
  const ex = details.exception;
  const fromObject = ex?.description ?? (typeof ex?.value === "string" ? ex.value : ex?.value !== undefined ? JSON.stringify(ex.value) : undefined);
  return fromObject ?? details.text ?? "evaluation threw";
}
/* -------------------------- AX-tree walk (snapshot) -------------------------- */
interface AxValue { type?: string; value?: unknown }
interface AxProperty { name: string; value?: AxValue }
interface AxNode {
  nodeId: string; ignored?: boolean; role?: AxValue; name?: AxValue; value?: AxValue;
  properties?: AxProperty[]; childIds?: string[]; backendDOMNodeId?: number; parentId?: string;
}
const INTERACTIVE_ROLES = new Set<string>([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
  "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio",
  "tab", "switch", "slider", "spinbutton", "textfield",
]);
function axString(v: AxValue | undefined): string | undefined {
  if (!v || v.value === undefined || v.value === null) return undefined;
  const s = String(v.value).trim();
  return s.length ? s : undefined;
}
function propValue(node: AxNode, name: string): string | undefined {
  return axString(node.properties?.find((p) => p.name === name)?.value);
}
function isInteractive(role: string | undefined): boolean {
  return !!role && (INTERACTIVE_ROLES.has(role) || INTERACTIVE_ROLES.has(role.toLowerCase()));
}
/**
 * Copied verbatim (semantics, not just shape) from src/tools/snapshot.ts's `formatNode` extras
 * block, key order and all: value(quoted)/checked(unquoted, excluded only when literally
 * "false")/expanded(unquoted, included whenever the property is present AT ALL, INCLUDING the
 * literal string "false" - a legacy quirk, not a bug this migration is allowed to fix)/
 * disabled(bare token)/url(unquoted)/focused(bare token). The render step (shared-tools.ts)
 * reproduces the exact quoting per key; this function only decides which keys are present and
 * with what value, in this order (a Record preserves string-key insertion order).
 */
function axExtras(node: AxNode): Record<string, string> {
  const extras: Record<string, string> = {};
  const value = axString(node.value);
  if (value) extras.value = value;
  const checked = propValue(node, "checked");
  if (checked && checked !== "false") extras.checked = checked;
  const expanded = propValue(node, "expanded");
  if (expanded) extras.expanded = expanded;
  if (propValue(node, "disabled") === "true") extras.disabled = "true";
  const url = propValue(node, "url");
  if (url) extras.url = url;
  if (propValue(node, "focused") === "true") extras.focused = "true";
  return extras;
}
/* ------------------------------- locator helpers ------------------------------- */
// css branch copied from src/tools/input.ts `resolveElement`; uid/text/xpath branches are new.
// `contextId` (issue #12) scopes the css branch to one execution context; uid/text/xpath are
// frame-agnostic already (DOM.resolveNode / DOM.performSearch work across same-process frames).
async function resolveElementLocator(conn: PageConnection, loc: ElementLocator, contextId?: number): Promise<{ objectId: string }> {
  if ("uid" in loc) {
    return resolveUid(conn, decodeUid(loc.uid)).catch(() => {
      throw driverError("stale-uid", `uid does not resolve: ${loc.uid}`);
    });
  }
  if ("css" in loc) {
    const { result, exceptionDetails } = await conn.send<{ result: { objectId?: string; subtype?: string }; exceptionDetails?: { text?: string } }>(
      "Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(loc.css)})`, returnByValue: false, ...(contextId !== undefined ? { contextId } : {}) },
    );
    if (exceptionDetails) throw driverError("page-error", `css '${loc.css}' evaluation failed: ${exceptionDetails.text ?? "error"}`);
    if (!result.objectId || result.subtype === "null") throw driverError("no-such-element", `css '${loc.css}' matched no element`);
    return { objectId: result.objectId };
  }
  const backendNodeId = await searchLocate(conn, "xpath" in loc ? loc.xpath : loc.text);
  return resolveUid(conn, backendNodeId).catch(() => {
    throw driverError("stale-uid", "text/xpath match no longer resolves");
  });
}

/**
 * locate.text / locate.xpath: DOM.performSearch accepts plain text, a CSS selector, or an
 * XPath expression and disambiguates them itself. Not copied from any tools/ module (none
 * implement this); built only on the client primitives per CONTRACT.md rule 2.
 */
async function searchLocate(conn: PageConnection, query: string): Promise<number> {
  await conn.send("DOM.getDocument", { depth: 0 }).catch(() => undefined);
  const { searchId, resultCount } = await conn.send<{ searchId: string; resultCount: number }>("DOM.performSearch", { query });
  try {
    if (!resultCount) throw driverError("no-such-element", `locator matched nothing: ${query}`);
    const { nodeIds } = await conn.send<{ nodeIds: number[] }>("DOM.getSearchResults", { searchId, fromIndex: 0, toIndex: 1 });
    const nodeId = nodeIds[0];
    if (nodeId === undefined) throw driverError("no-such-element", `locator matched nothing: ${query}`);
    const { node } = await conn.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { nodeId });
    return node.backendNodeId;
  } finally {
    await conn.send("DOM.discardSearchResults", { searchId }).catch(() => undefined);
  }
}

async function backendNodeIdOf(conn: PageConnection, loc: ElementLocator, contextId?: number): Promise<number> {
  if ("uid" in loc) return decodeUid(loc.uid);
  if ("css" in loc) {
    const { objectId } = await resolveElementLocator(conn, loc, contextId);
    const { node } = await conn.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId });
    return node.backendNodeId;
  }
  return searchLocate(conn, "xpath" in loc ? loc.xpath : loc.text);
}
/**
 * The Page.getLayoutMetrics reply, read off a live browser rather than guessed. Measured shape,
 * Chrome/151.0.7922.76 on a deviceScaleFactor-2 display (2026-08-10):
 *   layoutViewport   {pageX:0,pageY:0,clientWidth:2780,clientHeight:2128}
 *   visualViewport   {offsetX,offsetY,pageX,pageY,clientWidth:2780,clientHeight:2128,scale:1,zoom:1}
 *   contentSize      {x,y,width:2780,height:2128}
 *   cssLayoutViewport{pageX:0,pageY:0,clientWidth:1390,clientHeight:1064}
 *   cssVisualViewport{offsetX,offsetY,pageX,pageY,clientWidth:1390,clientHeight:1064,scale:1,zoom:1}
 *   cssContentSize   {x,y,width:1390,height:1064}
 * The css-prefixed rects are CSS px and the legacy twins carry the SAME rect in device px, so their
 * clientWidth ratio is the live device-pixel multiplier (2 here). Every field is optional on this
 * type because the css-prefixed family is the newer half of the reply and an older Chrome answers
 * with only the legacy names.
 *
 * THE UNIT RULE HAS ONE MEASURED EXCEPTION, and it is a live footgun rather than trivia: on a
 * scrolled page `visualViewport.pageX`/`pageY` come back in CSS px, not device px, while
 * `clientWidth`/`clientHeight` on that very same rect stay device px. Scrolled to 700/4593 above:
 * cssVisualViewport 700/4593, cssLayoutViewport 700/4593, visualViewport 700/4593 (CSS!),
 * layoutViewport 1400/9186 (device). scrollOffsetCssPx below is the one reader of those offsets and
 * spells out which fields it trusts and why.
 */
interface LayoutMetrics {
  layoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  visualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  contentSize?: { width: number; height: number };
  cssLayoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  cssContentSize?: { width: number; height: number };
}
async function layoutMetrics(conn: PageConnection): Promise<LayoutMetrics> {
  return conn.send<LayoutMetrics>("Page.getLayoutMetrics");
}
/**
 * The rect a capture with no element clip covers — for `fullPage`, and ALSO for the plain
 * no-clip-no-fullPage call, because on this driver those two are the same picture. Measured, not
 * assumed: captureBeyondViewport is hardcoded true just below, so a no-clip capture of a 1390x3250
 * css-px document at scroll y=1200 returned 2780x6500 device px from the document ORIGIN — the
 * same 72490 bytes, sha256 ab46801c…, as the same page captured with fullPage:true.
 *
 * That is why a scaled plain capture synthesizes THIS clip and not cssVisualViewport (which the
 * metrics reply also carries: pageX/pageY = the scroll offset, clientWidth/clientHeight = the
 * VISIBLE 1390x1064). Clipping to the visual viewport would make `scale` do two things at once —
 * multiply the resolution AND silently crop 3250 css px of document down to 1064 — so `--scale 3`
 * would return a different picture than `--scale 1`, not a bigger one. Here scale only ever
 * multiplies: 2780x6500 at scale 1 -> 5560x13000 at scale 2, same framing.
 */
function contentClip(m: LayoutMetrics): { x: number; y: number; width: number; height: number } {
  const size = m.cssContentSize ?? m.contentSize;
  if (!size) throw driverError("page-error", "Page.getLayoutMetrics returned no content size");
  return { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height) };
}
/**
 * How many output pixels one CSS px of clip becomes BEFORE `scale` is applied — the display's (or
 * emulation override's) device-pixel multiplier, read as the ratio between the device-px and CSS-px
 * copies of the same viewport rect rather than from window.devicePixelRatio (no extra round trip,
 * same source of truth as the capture itself). Measured: clip {100x100, scale:1} on a ratio-2
 * display returns a 200x200 PNG, so this factor really does multiply into the encoded size.
 * Falls back to 1 when a metrics reply carries only one of the two rects.
 */
function devicePixelsPerCssPx(m: LayoutMetrics): number {
  const css = m.cssVisualViewport?.clientWidth ?? m.cssLayoutViewport?.clientWidth;
  const dev = m.visualViewport?.clientWidth ?? m.layoutViewport?.clientWidth;
  if (!css || !dev) return 1;
  const ratio = dev / css;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}
/**
 * The page's scroll offset in CSS px — what has to be ADDED to a viewport-relative rect to make it
 * document-absolute, which is the frame `Page.captureScreenshot` reads its clip in whenever
 * captureBeyondViewport is true (hardcoded true below).
 *
 * WHICH FIELD, MEASURED rather than inferred from the "css" prefix, because that prefix is NOT a
 * clean CSS-px/device-px split for the offsets. Same reply, same instant, page scrolled to
 * window.scrollX/scrollY = 700/4593 on a deviceScaleFactor-2 display (Chrome/151.0.7922.76,
 * 2026-08-10):
 *   cssVisualViewport  pageX/pageY = 700 / 4593   <- CSS px  (what this returns)
 *   cssLayoutViewport  pageX/pageY = 700 / 4593   <- CSS px, identical
 *   visualViewport     pageX/pageY = 700 / 4593   <- CSS px TOO, despite clientWidth/clientHeight
 *                                                    on that same rect reading 2780x2128 (device px)
 *   layoutViewport     pageX/pageY = 1400 / 9186  <- device px, exactly 2x
 * So `visualViewport` mixes units WITHIN one rect, and is the one field a "no css prefix means
 * device px" assumption would silently double. It is never read here.
 *
 * The legacy fallback rides `layoutViewport` over the measured ratio (9186/2 = 4593 exactly) and is
 * only reachable on a Chrome old enough to answer with no css-prefixed rects at all — where
 * devicePixelsPerCssPx above has already fallen back to 1 and contentClip is already handing Chrome
 * the DEVICE-px contentSize as a clip. The division is what keeps this offset in whatever frame the
 * rest of the reply put the file in, rather than correcting into a frame nothing else is using.
 */
function scrollOffsetCssPx(m: LayoutMetrics, devicePx: number): { x: number; y: number } {
  const css = m.cssVisualViewport ?? m.cssLayoutViewport;
  if (css) return { x: css.pageX ?? 0, y: css.pageY ?? 0 };
  const legacy = m.layoutViewport;
  if (legacy) return { x: (legacy.pageX ?? 0) / devicePx, y: (legacy.pageY ?? 0) / devicePx };
  return { x: 0, y: 0 };
}
/**
 * Chrome's per-side encode limit. MEASURED against Chrome/151.0.7922.76, clip width x height in
 * CSS px at the given scale on a device-pixel-ratio-2 display, so the encoded size is
 * ceil(css * scale * ratio):
 *   1024x100 @8  -> 16384x1600 encoded: OK in ~1s
 *   1025x100 @8  -> 16400x1600 encoded: Page.captureScreenshot NEVER ANSWERS (killed at 45s, and
 *                   again at 180s on a fresh tab) — 16 px over the cap and the command just hangs
 *   100x1024 @8  -> 1600x16384 encoded: OK in ~1s     (same cap on the other axis)
 *   100x1025 @8  -> 1600x16400 encoded: hangs the same way
 *   100x1064 @16 -> 3200x34048 encoded: fails fast with the opaque CDP error
 *                   "Page.captureScreenshot: Unable to capture screenshot"
 * So the failure is not a silent clamp — but it is either a wedged command or an error naming no
 * dimension, which is why this is refused BEFORE the capture, with the numbers spelled out.
 *
 * And the cost of just letting Chrome try is worse than a failed call: captureBeyondViewport
 * (hardcoded true below) RESIZES the page to the clip for the duration of the capture, and a
 * capture that never returns never puts it back. After the 1025x100 @8 hang above, that tab was
 * left reporting window.innerWidth/innerHeight of 8200x800 — the clip's own css size — and every
 * later screenshot on it timed out too. A refusal here is what keeps a caller's tab intact.
 */
const MAX_ENCODED_SIDE_PX = 16384;
/**
 * `renderSize` is only for the message. It is named separately because it changes what the caller
 * should DO about the refusal: past the cap because of `scale`, the fix is a smaller scale, but past
 * it because a narrow render size made the document reflow taller, the fix is a different render
 * size (or dropping fullPage) and a "largest scale that fits" hint would be useless advice.
 */
function assertClipEncodable(
  clip: { width: number; height: number },
  scale: number,
  devicePx: number,
  renderSize?: { width: number; height: number },
): void {
  const outWidth = Math.ceil(clip.width * scale * devicePx);
  const outHeight = Math.ceil(clip.height * scale * devicePx);
  if (outWidth <= MAX_ENCODED_SIDE_PX && outHeight <= MAX_ENCODED_SIDE_PX) return;
  const at = renderSize ? ` at render size ${renderSize.width}x${renderSize.height}` : "";
  const projection =
    `(clip ${clip.width}x${clip.height} css px${at} x scale ${scale} x device pixel ratio ${devicePx}), ` +
    `past Chrome's ${MAX_ENCODED_SIDE_PX} px per-side limit; `;
  if (scale !== 1) {
    // Floor to 2dp: a rounded-UP suggestion would be a scale that fails the same way.
    const fits = Math.floor((MAX_ENCODED_SIDE_PX / (Math.max(clip.width, clip.height) * devicePx)) * 100) / 100;
    throw driverError(
      "page-error",
      `screenshot scale ${scale} would encode ${outWidth}x${outHeight} px ${projection}` +
        (fits >= 0.01
          ? `the largest scale that fits this clip is ${fits}.`
          : `this clip is already past the limit at scale 1 — capture a smaller region.`),
    );
  }
  const maxCssSide = Math.floor(MAX_ENCODED_SIDE_PX / devicePx);
  throw driverError(
    "page-error",
    `this capture would encode ${outWidth}x${outHeight} px ${projection}` +
      `at device pixel ratio ${devicePx} the clip may be at most ${maxCssSide} css px per side` +
      (renderSize
        ? ` — a narrow renderWidth reflows the document TALLER, so widen it, shorten the page, or drop fullPage.`
        : ` — capture a smaller region or drop fullPage.`),
  );
}
/** The encoded size a clip projects to, the one number every guard and every band decision is made
 *  on. `scale` and the device pixel ratio BOTH multiply — measured, see devicePixelsPerCssPx. */
function projectedSide(cssLength: number, scale: number, devicePx: number): number {
  return Math.ceil(cssLength * scale * devicePx);
}

/**
 * How the capture is split, decided before a single Page.captureScreenshot is sent. Pure and
 * exported so the arithmetic is unit-testable without a browser: getting it wrong is invisible in
 * a small test and catastrophic on a 140,000 px page.
 *
 * BAND HEIGHT IS IN CSS PX AND SO IS clip.y, and that is MEASURED, not assumed. A ruler page with
 * a marker at CSS y=4000-4008, clipped {y:3980,height:40}, put the marker at the same CSS position
 * at scale 1 and at scale 2 — the output was simply twice the resolution. So a band advances by
 * bandHeightCss regardless of scale or device pixel ratio; multiplying the offset by either would
 * skip or repeat that factor's worth of page on every seam.
 *
 * WHY `tile:true` ON A FITTING REGION STILL SPLITS IN TWO. The flag exists so the banded path can
 * be exercised on an ordinary page. A band height derived only from the cap would return ONE band
 * for any page small enough to be convenient to test, i.e. `tile:true` would be a no-op on exactly
 * the pages someone would use it to check seams with. So an explicit `true` also halves a region
 * that already fits. It stays lossless either way (the stitcher is byte-exact; a seam is not a
 * resample), and the result reports the band count honestly.
 */
export interface TilePlan {
  tiled: boolean;
  /** How many Page.captureScreenshot calls. 1 when not tiled. */
  bandCount: number;
  /** CSS-px height of every band but the last; the last is the remainder. */
  bandHeightCss: number;
}
export function planTiledCapture(
  clip: { width: number; height: number },
  scale: number,
  devicePx: number,
  tile: boolean | undefined,
): TilePlan {
  const untiled: TilePlan = { tiled: false, bandCount: 1, bandHeightCss: clip.height };
  if (tile === false) return untiled;
  const fits =
    projectedSide(clip.width, scale, devicePx) <= MAX_ENCODED_SIDE_PX &&
    projectedSide(clip.height, scale, devicePx) <= MAX_ENCODED_SIDE_PX;
  if (fits && tile !== true) return untiled;
  // WIDTH CANNOT BE TILED, and this refusal is the deliberate edge of the feature's scope. The
  // stitcher concatenates PNG scanlines, so it can only grow the image downward; a too-wide
  // capture would need a grid and a horizontal join it cannot do. Refusing names the two knobs
  // that actually shrink a width — the alternative, silently capturing 16384 px of a wider page,
  // would hand back a truncated picture indistinguishable from a complete one.
  const outWidth = projectedSide(clip.width, scale, devicePx);
  if (outWidth > MAX_ENCODED_SIDE_PX) {
    const maxCssWidth = Math.floor(MAX_ENCODED_SIDE_PX / (scale * devicePx));
    throw driverError(
      "page-error",
      `this capture is ${outWidth} px WIDE (clip ${clip.width} css px x scale ${scale} x device pixel ratio ${devicePx}), ` +
        `past Chrome's ${MAX_ENCODED_SIDE_PX} px per-side limit, and width cannot be tiled: bands are stitched ` +
        `vertically only. Lower scale (at most ${Math.floor((MAX_ENCODED_SIDE_PX / (clip.width * devicePx)) * 100) / 100}), ` +
        `or set renderWidth at most ${maxCssWidth} css px, or clip to a narrower element.`,
    );
  }
  // The largest band whose PROJECTION still fits: ceil(h x scale x devicePx) <= cap. The loop is a
  // floating-point backstop — floor() alone is right for every integer ratio, but a fractional
  // scale x ratio can land a hair above the cap after ceil(), and a band one pixel over is not an
  // off-by-one, it is the hang this whole feature exists to avoid. Measured by mutation: dropping
  // devicePx from the floor() alone changes NOTHING, because the loop walks the value back down to
  // the same answer (slowly, one px at a time). The loop is the correctness; the floor is the speed.
  let bandHeightCss = Math.floor(MAX_ENCODED_SIDE_PX / (scale * devicePx));
  while (bandHeightCss > 1 && projectedSide(bandHeightCss, scale, devicePx) > MAX_ENCODED_SIDE_PX) bandHeightCss -= 1;
  // UNREACHABLE AS THINGS STAND, and said so rather than presented as a live branch: a band height
  // below 1 needs scale x devicePx past the cap, and every clip is at least 1 css px wide (both
  // clip builders ceil, and a zero-area element is refused before this), so the width check above
  // has already thrown. Kept because it is the invariant the loop depends on — a zero band height
  // would make bandCount infinite — not because a caller can get here today.
  if (bandHeightCss < 1) {
    throw driverError(
      "page-error",
      `scale ${scale} at device pixel ratio ${devicePx} projects a single css pixel to ${scale * devicePx} device px, ` +
        `past the ${MAX_ENCODED_SIDE_PX} px limit — no band height can fit. Lower scale.`,
    );
  }
  // An explicit `true` on a region that already fits: split it for real (see the header).
  if (tile === true && clip.height <= bandHeightCss) bandHeightCss = Math.max(1, Math.ceil(clip.height / 2));
  return { tiled: true, bandCount: Math.max(1, Math.ceil(clip.height / bandHeightCss)), bandHeightCss };
}

/**
 * The element's content box, in CSS px and VIEWPORT-RELATIVE — which is the frame
 * `DOM.getBoxModel` answers in, measured rather than assumed: on a 10,000 css px document scrolled
 * to y=4593, the quad for an element whose real document position is y=5000 came back at y=407,
 * matching `getBoundingClientRect().top` to the pixel. NOT a capture clip; see documentClip below
 * for the frame conversion that has to happen before this can be one.
 *
 * THE SCROLL IS DELIBERATE, AND IT IS NOT WHAT MAKES THE CLIP CORRECT. With captureBeyondViewport
 * (hardcoded true in capture()) Chrome renders the whole document, so nothing here has to be on
 * screen to be captured, and the REJECTED ALTERNATIVE was to drop this call entirely and read the
 * box model where the page already sat. Measured consequence of dropping it, on a fixture whose
 * target only fills itself from an IntersectionObserver: with the scroll, the capture reads
 * "LAZY CONTENT LOADED"; without it, the same capture returns the element's "NOT LOADED
 * (placeholder)" state in the right region — because captureBeyondViewport renders what the DOM
 * currently IS (the tab still reported the placeholder text afterwards, scrollY 0), and never
 * triggers a viewport-driven load. So the scroll buys lazy content, costs one round trip, and the
 * document-frame correction below is what buys correctness. Keeping it also means the offset this
 * scroll CREATES must be read after it settles — see capture()'s ordering.
 */
async function elementBox(conn: PageConnection, loc: ElementLocator): Promise<{ x: number; y: number; width: number; height: number }> {
  const backendNodeId = await backendNodeIdOf(conn, loc);
  await conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
  const box = await conn.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId });
  const q = box.model.content;
  const xs = [q[0], q[2], q[4], q[6]].filter((n): n is number => n != null);
  const ys = [q[1], q[3], q[5], q[7]].filter((n): n is number => n != null);
  if (!xs.length || !ys.length) throw driverError("page-error", "DOM.getBoxModel returned an empty content quad");
  const minX = Math.min(...xs), minY = Math.min(...ys);
  const width = Math.ceil(Math.max(...xs) - minX), height = Math.ceil(Math.max(...ys) - minY);
  if (width <= 0 || height <= 0) throw driverError("page-error", "resolved element has zero area");
  return { x: minX, y: minY, width, height };
}
/**
 * A viewport-relative element box -> the document-absolute clip `Page.captureScreenshot` actually
 * wants. THE BUG THIS FIXES, measured on Chrome/151.0.7922.76: the box model's own x/y used to be
 * handed straight to the capture, so a `--selector` clip returned the wrong region of the page
 * whenever bringing the element into view required a scroll. On a 10,000 css px document with the
 * target at y=5000, `DOM.scrollIntoViewIfNeeded` left the page at scrollY 4593 and the element at
 * viewport y=407 — and the capture came back as document[407..657], a flat slab of page background,
 * with no part of the element in it. Starting the same call from scrollY 4950 instead, where the
 * element already sat at viewport y=50 and the scroll was a no-op, produced document[50..300]: the
 * document's own top banner for the first 100 css px, background below, boundary on the predicted
 * pixel. Both are the same arithmetic — a viewport-relative number read in the document frame —
 * and the pair is also why the old behaviour depended on where the CALLER had left the page.
 *
 * Adding the scroll offset is the whole correction, and it is added in CSS px because `clip` is in
 * CSS px (a clip of {1390 x 1064} on a ratio-2 display encodes 2780x2128, i.e. the multiplier is
 * applied by Chrome AFTER the clip, not expected in it). Mixing in the device-px twin of the offset
 * would be the same class of bug wearing different units.
 *
 * `scale`, `renderWidth`/`renderHeight` and `tile` all ride this same corrected rect and needed no
 * changes of their own: scale only ever rides clip.scale, a render size reflows the document before
 * anything here is measured, and the band walker starts from clip.y and walks in CSS px.
 */
function documentClip(
  box: { x: number; y: number; width: number; height: number },
  m: LayoutMetrics,
  devicePx: number,
): { x: number; y: number; width: number; height: number } {
  const scroll = scrollOffsetCssPx(m, devicePx);
  return { x: box.x + scroll.x, y: box.y + scroll.y, width: box.width, height: box.height };
}
/**
 * Chrome capabilities. network.responseBodyPostHoc is deliberately NOT declared: the Network
 * domain is enabled lazily (only by startBodyCapture/intercept), so a body is only readable for
 * a request that occurred after something armed capture first. That is arming by another name,
 * not "not armed in advance", so an honest capability set omits it rather than reading true by
 * construction. locate.text/locate.xpath both ride DOM.performSearch (see searchLocate above),
 * which is a real Chrome capability, not a line-budget artifact, so both ARE declared.
 * capture.screencast rides Page.startScreencast / Page.screencastFrame / Page.screencastFrameAck,
 * the streamed-repaint primitive behind start_screen_recording and stop_screen_recording.
 * input.raw rides Input.dispatchMouseEvent dispatched one event at a time with no scroll-into-view
 * or hover prefix (src/tools/dispatch-mouse.ts), the primitive behind dispatch_mouse; declared
 * chrome-only per ADR-001 rather than attempted over BiDi's per-call performActions device-state
 * model (see dispatch-mouse.ts's header for why that combination was not attempted this pass).
 * input.html5Drag rides Input.setInterceptDrags + Input.dragIntercepted + Input.dispatchDragEvent
 * (drag's mode:"html5", see CdpPageDriver.html5Drag). It is a PARAM-level capability, not a
 * whole-tool one: `drag` itself stays universal because mouse mode works on both backends, so
 * input.html5Drag is deliberately absent from driver.ts's REQUIRED_CAPABILITIES and is instead
 * checked by shared-tools.ts's drag() when mode:"html5" is asked for. ADR-001 governs whole tools;
 * a param gap surfaces as a clear validation error named in the manifest description, exactly like
 * click's modifiers-on-Firefox (Track P1). WebDriver BiDi has no drag-interception primitive at
 * all — no equivalent of setInterceptDrags, no drag event to subscribe to — so this is a genuine
 * protocol gap, not an unattempted port.
 * browser.downloads (wait_for_download) rides Browser.setDownloadBehavior + Browser.downloadWillBegin
 * + Browser.downloadProgress, and browser.permissions (grant_permissions) rides
 * Browser.grantPermissions + Browser.resetPermissions. Both are BROWSER-endpoint commands whose
 * effect is bound to the CDP client that issued them and is REVERTED when that client disconnects
 * (measured, both of them — see src/tools/browser-session.ts's header for the experiment), so both
 * tools run on the standing connection that module holds rather than on a per-call socket. Neither
 * is declared for BiDi: Firefox's browsingContext.downloadWillBegin/downloadEnd exist but there is
 * no BiDi command to redirect a download to a chosen directory, and BiDi has no permission-granting
 * command at all outside the optional `permissions` module this driver does not negotiate.
 * screenshot.scale rides Page.captureScreenshot's clip.scale, a per-CALL output multiplier that
 * leaves page emulation untouched (the deviceScaleFactor workaround does not: it re-lays-out the
 * page and persists until cleared). It is a PARAM-level capability like input.html5Drag, so
 * take_screenshot stays universal and only the `scale` argument is gated; WebDriver BiDi's
 * browsingContext.captureScreenshot has no scale parameter at all, so it is honestly Chrome-only.
 * screenshot.renderSize rides Emulation.setDeviceMetricsOverride applied for the length of one
 * capture and undone in a finally. Unlike screenshot.scale this is NOT a Chrome-only gap: BiDi's
 * browsingContext.setViewport is a real equivalent and the Firefox driver declares it too. Both
 * drivers already declare emulate.deviceMetrics on the very same primitive, so a backend that could
 * not honour this would be a backend that cannot emulate a viewport at all.
 * screenshot.tile rides the SAME clip.scale primitive as screenshot.scale, sent once per band with
 * clip.y walked down the document, plus ../png.ts's stitcher. It is declared here and NOT for BiDi,
 * for the honest reason rather than a protocol one: band tiling was measured against a real Chrome
 * (fixed and sticky elements do not repeat per band, seams are pixel-exact, clipped bands are
 * scroll-independent, and clip.y/clip.height stay CSS px while scale only changes resolution), and
 * no Firefox was driven to measure the same for browsingContext.captureScreenshot's clip:{type:"box"}.
 * Declaring an unmeasured tiling would be claiming a capability on the strength of a spec reading.
 */
const CDP_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "trace.performance", "heap.snapshot", "audit.lighthouse", "emulate.cpuThrottling",
  "emulate.mediaFeatures", "emulate.deviceMetrics", "emulate.networkConditions",
  "screenshot.fullPage", "screenshot.element", "screenshot.scale", "screenshot.renderSize", "screenshot.tile", "network.intercept",
  "snapshot.accessibilityTree", "input.insertTextAtomic", "locate.text", "locate.xpath",
  "capture.screencast", "input.raw", "input.modifierClick", "input.html5Drag", "emulate.focus",
  "browser.downloads", "browser.permissions", "browser.tabGroups", "worker.targets", "frame.targets",
  "runtime.contexts", "page.closeInspection",
]);
/* ---------------------------------- PageDriver ---------------------------------- */
class CdpPageDriver implements PageDriver {
  readonly info: PageInfo;
  // Deliberately empty: page() does NOT eagerly enable Page/Runtime. Every domain is turned on
  // lazily, by the same method and with the same catch/no-catch nuance as the legacy tools/*.ts
  // module it replaces, so no tool call gets an extra CDP round-trip (or extra domain-enabled
  // side effect) it did not have before this migration. See the per-method comments below.
  private readonly enabledDomains = new Set<string>();
  private released = false;
  /** Issue #12: the context tracker, created on first need, and the context this call is pinned to. */
  private tracker?: ContextTracker;
  private pinned?: ExecutionContextInfo;
  constructor(private readonly conn: PageConnection, private readonly target: Target, readonly browser: BrowserDriver) {
    this.info = { id: target.id, url: target.url, title: target.title, type: target.type };
  }
  private async ensureDomain(name: string): Promise<void> {
    if (this.enabledDomains.has(name)) return;
    this.enabledDomains.add(name);
    // sendWaking (./wake.ts): a frozen tab is woken without focus, a discarded one fails in ~1s
    // instead of the 15s timeout. A failed enable is un-marked so the next call tries again.
    try {
      await sendWaking(this.conn, `${name}.enable`);
    } catch (e) {
      this.enabledDomains.delete(name);
      throw e;
    }
  }
  /**
   * THE INPUT DISPATCH CHOKE POINT for Chrome. Every synthesized-input command
   * this driver sends goes through here, and nothing else does.
   *
   * WHY IT IS A WRAPPER AND NOT A CALL AT THE TOP OF EACH METHOD. The
   * bookkeeping (../activity.ts's dispatch log) is what keeps the toolkit's own
   * clicks from reading as a human's, and a version of it that each new input
   * method had to REMEMBER to call would be silently wrong for the first tool
   * whose author did not know it existed — and the whole point of the log is
   * that it is complete. Wrapping the send makes the coupling structural: an
   * `Input.*` command cannot be sent from this class without being logged,
   * because `this.conn.send` is not what sends it.
   *
   * IF YOU ARE ADDING AN INPUT TOOL (scroll, dispatch_mouse, a drag mode, ...):
   * send through `this.dispatchInput(...)`, never `this.conn.send(...)`. That is
   * the entire integration. 1.8.0's scroll and html5 drag arrived on a branch
   * written before this method existed and did exactly that at merge time.
   *
   * The actual write lives in ../activity.ts's `sendInput`, which this delegates
   * to, because one chrome-only tool (tools/dispatch-mouse.ts) dispatches input
   * with a bare connection and no PageDriver to route through. Both callers share
   * that one writer, so `conn.send("Input.` appears nowhere in src/ and the
   * completeness of the log is a grep, not a convention.
   *
   * Deliberately NOT routed through here: DOM.setFileInputFiles (upload_file).
   * It attaches files to an input element and fires the page's change handler;
   * it synthesizes none of the beacon's events (pointerdown/mousedown/keydown/
   * wheel/touchstart), so logging it could only suppress a genuine human input
   * that happened to land within the attribution window, never prevent a false
   * one.
   */
  private async dispatchInput<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return sendInput<T>(this.conn, chromeLeaseBackend(), this.info.id, method, params);
  }
  /** Same as ensureDomain but tolerates the enable call itself failing (matches a legacy
   *  `.catch(() => undefined)` site); a failed enable is NOT re-attempted on the next call. */
  private async ensureDomainSoft(name: string): Promise<void> {
    if (this.enabledDomains.has(name)) return;
    this.enabledDomains.add(name);
    await sendWaking(this.conn, `${name}.enable`).catch((e: unknown) => {
      // A discarded tab is not a soft failure: everything after the enable would hang too.
      if (isTabAsleepError(e)) {
        this.enabledDomains.delete(name);
        throw e;
      }
    });
  }
  /**
   * The history entry exactly one step `direction` from the current one. Throws when there is
   * none, naming the direction: NavigateOptions.history's contract forbids a silent no-op, and
   * Page.navigateToHistoryEntry with a bad id would fail with a protocol message that never
   * mentions "back" or "forward", which is not an answer a caller can act on.
   */
  private async historyEntry(direction: "back" | "forward"): Promise<{ id: number; url: string }> {
    const h = await this.conn.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>("Page.getNavigationHistory");
    const entries = h.entries ?? [];
    const entry = entries[h.currentIndex + (direction === "back" ? -1 : 1)];
    if (!entry) {
      throw driverError(
        "page-error",
        `navigate: no history entry to go ${direction} to (at entry ${h.currentIndex + 1} of ${entries.length})`,
      );
    }
    return entry;
  }
  /**
   * Reload a discarded tab (issue #25). Page.enable is still queued, so the load events cannot be
   * awaited the usual way: send Page.reload, which does not activate the tab, then wait for the
   * renderer to answer Page.enable, which it does once the reload has committed.
   */
  private async reloadDiscarded(opts: NavigateOptions): Promise<NavigateResult> {
    const timeoutMs = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {};
    await this.conn.send("Page.reload", { ignoreCache: opts.ignoreCache === true }, timeoutMs);
    await this.conn.send("Page.enable", {}, timeoutMs);
    this.enabledDomains.add("Page");
    const tree = await this.conn.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>("Page.getFrameTree").catch(() => undefined);
    return {
      url: tree?.frameTree?.frame?.url ?? opts.url ?? "",
      contextId: tree?.frameTree?.frame?.id ?? "",
      reloaded: true,
      woke: "discarded",
      waitedFor: "committed",
    };
  }
  async navigate(opts: NavigateOptions): Promise<NavigateResult> {
    const reload = opts.reload === true;
    if (!reload && !opts.history && opts.url) assertUrlOpensIn(this.target, opts.url);
    try {
      await this.ensureDomain("Page");
    } catch (e) {
      // A discarded tab answers Page.reload (browser-side) but not Page.enable: reload is the
      // documented way back (issue #25), so it must not fail on the enable it is there to fix.
      if (!reload || !isTabAsleepError(e)) throw e;
      return this.reloadDiscarded(opts);
    }
    const history = opts.history;
    if (!reload && !history && !opts.url) throw driverError("page-error", "navigate: 'url' is required unless reload:true");
    // Resolved BEFORE the milestone waiters are armed: a refused traversal must throw without
    // leaving two armed waitFor timers behind holding the event loop open for timeoutMs.
    const entry = history ? await this.historyEntry(history) : undefined;
    if (entry) assertUrlOpensIn(this.target, entry.url);
    const waitUntil = opts.waitUntil ?? "load";
    const milestoneMethod = waitUntil === "load" ? "Page.loadEventFired" : "Page.domContentEventFired";
    const milestone = this.conn.waitFor(milestoneMethod, undefined, opts.timeoutMs).then(() => waitUntil as NavigateResult["waitedFor"]).catch(() => undefined);
    const stopped = this.conn.waitFor("Page.frameStoppedLoading", undefined, opts.timeoutMs).then(() => "committed" as NavigateResult["waitedFor"]).catch(() => undefined);
    let url: string, contextId: string, reloaded: boolean | undefined;
    if (reload) {
      await this.conn.send("Page.reload", { ignoreCache: opts.ignoreCache === true }, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {});
      const tree = await this.conn.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>("Page.getFrameTree").catch(() => undefined);
      contextId = tree?.frameTree?.frame?.id ?? "";
      url = tree?.frameTree?.frame?.url ?? opts.url ?? "";
      reloaded = true;
    } else if (entry) {
      await this.conn.send("Page.navigateToHistoryEntry", { entryId: entry.id }, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {});
      // Provisional: the entry we asked for. The authoritative post-traversal url is read from the
      // frame tree AFTER the milestone race below — navigateToHistoryEntry resolves the moment the
      // traversal is dispatched, so reading the frame tree here would still report the OUTGOING
      // document (measured: the reload branch gets away with an immediate read only because a
      // reload's url cannot change).
      contextId = "";
      url = entry.url;
    } else {
      const nav = await this.conn.send<{ frameId: string; errorText?: string }>("Page.navigate", { url: opts.url }, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {});
      if (nav.errorText) throw driverError("page-error", `navigate: ${nav.errorText} (${opts.url})`);
      contextId = nav.frameId;
      url = opts.url as string;
    }
    const settled = await Promise.race([milestone, stopped]);
    if (entry) {
      const tree = await this.conn.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>("Page.getFrameTree").catch(() => undefined);
      contextId = tree?.frameTree?.frame?.id ?? contextId;
      url = tree?.frameTree?.frame?.url ?? url;
    }
    // "timeout" here means the navigation already committed (Page.navigate/reload resolved) but
    // no load/domcontentloaded milestone arrived before opts.timeoutMs; it is NOT the navigate
    // call itself timing out. NavigateResult.waitedFor's vocabulary is BiDi-shaped (BiDi's
    // navigate takes an explicit readiness state) rather than CDP-native, so this is the
    // closest honest mapping onto CDP's milestone events.
    return {
      url, contextId,
      ...(reloaded ? { reloaded } : {}),
      ...(history ? { traversed: history } : {}),
      waitedFor: settled ?? "timeout",
    };
  }
  async waitForText(text: string, timeoutMs = 15_000, pollMs = 250): Promise<{ found: true; elapsedMs: number }> {
    await this.ensureDomain("Runtime");
    const start = Date.now();
    const expr = `(() => { const b = document.body; return !!b && typeof b.innerText === 'string' && b.innerText.includes(${JSON.stringify(text)}); })()`;
    for (;;) {
      const { result } = await this.conn.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: expr, returnByValue: true });
      if (result?.value === true) return { found: true, elapsedMs: Date.now() - start };
      if (Date.now() - start >= timeoutMs) throw driverError("timeout", `waitForText: '${text}' not found within ${timeoutMs}ms`);
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, timeoutMs - (Date.now() - start)))));
    }
  }
  private async callFn(objectId: string, functionDeclaration: string, args: readonly unknown[], awaitPromise: boolean): Promise<unknown> {
    const res = await this.conn.send<{ result: RemoteObject; exceptionDetails?: ExceptionDetails }>(
      "Runtime.callFunctionOn", { objectId, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise },
    );
    if (res.exceptionDetails) throw driverError("page-error", exceptionMessage(res.exceptionDetails));
    return unwrap(res.result);
  }
  /**
   * A hidden, blank sign-in page (./hiddenForm.ts): probe the main document, emulate focus on this
   * page so it draws, and only when allowed raise an ordinary tab for a moment and put the
   * previously visible tab back. Every command is bounded, so a wedged page costs seconds.
   */
  async drawHiddenForm(opts?: { strict?: boolean }): Promise<HiddenFormReport | undefined> {
    if (!hiddenFormEnabled()) return undefined;
    const isHiddenTarget = this.target.hidden === true || this.target.type === "other";
    const raiseOk = !isHiddenTarget && hiddenFormRaiseAllowed() && !focusDenied();
    const raiseSkipped = isHiddenTarget
      ? "a CDP_HIDDEN_TABS hidden tab cannot be raised in place"
      : focusDenied() ? "CDP_DENY_FOCUS is on" : !hiddenFormRaiseAllowed() ? "CDP_HIDDEN_FORM_RAISE=1 is not set" : undefined;
    const targetId = this.target.id;
    return drawHiddenForm({
      probe: async () => {
        const res = await this.conn.send<{ result?: { value?: HiddenFormProbe } }>(
          "Runtime.evaluate", { expression: HIDDEN_FORM_PROBE_EXPRESSION, returnByValue: true }, { timeoutMs: 2_000 },
        );
        return res.result?.value;
      },
      setFocusEmulation: async (enabled) => {
        await this.conn.send("Emulation.setFocusEmulationEnabled", { enabled }, { timeoutMs: 2_000 });
      },
      ...(raiseOk ? { raise: () => raiseBriefly(targetId) } : {}),
      ...(raiseSkipped ? { raiseSkipped } : {}),
      ...(opts?.strict ? { strict: true } : {}),
    });
  }
  async evaluate(expression: string, opts?: { args?: readonly unknown[]; awaitPromise?: boolean }): Promise<unknown> {
    // Uncaught, matching tools/evaluate.ts's evaluateScript. resize_page's legacy Runtime.enable is
    // soft-caught instead; since Runtime.enable does not fail against a live connected page, the two
    // call sites converging on one hard enable here is not expected to be observable in practice.
    await this.ensureDomain("Runtime");
    const awaitPromise = opts?.awaitPromise ?? true;
    return this.evaluateIn(this.pinned?.id, expression, opts?.args, awaitPromise);
  }
  /** evaluate()'s body, in one execution context (undefined = the target's default one). */
  private async evaluateIn(contextId: number | undefined, expression: string, args: readonly unknown[] | undefined, awaitPromise: boolean): Promise<unknown> {
    const ctx = contextId !== undefined ? { contextId } : {};
    if (args && args.length > 0) {
      const globalObj = await this.conn.send<{ result: { objectId?: string } }>("Runtime.evaluate", { expression: "globalThis", returnByValue: false, ...ctx });
      const objectId = globalObj.result.objectId;
      if (!objectId) throw driverError("page-error", "could not resolve global object for function call");
      return this.callFn(objectId, expression, args, awaitPromise);
    }
    const res = await this.conn.send<{ result: RemoteObject; exceptionDetails?: ExceptionDetails }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise, ...ctx });
    if (res.exceptionDetails) throw driverError("page-error", exceptionMessage(res.exceptionDetails));
    return unwrap(res.result);
  }
  /* ----------------------------- execution contexts (issue #12) ----------------------------- */
  private async contextTracker(): Promise<ContextTracker> {
    if (!this.tracker) {
      const tracker = new ContextTracker(this.conn);
      this.tracker = tracker;
      await tracker.start(this.enabledDomains.has("Runtime"));
      this.enabledDomains.add("Runtime");
    }
    return this.tracker;
  }
  async listContexts(opts?: SettleOptions): Promise<ExecutionContextInfo[]> {
    const settle = resolveSettle(opts);
    const tracker = await this.contextTracker();
    await tracker.settle(settle);
    return tracker.contexts();
  }
  async useContext(context: unknown, opts?: { css?: string; settle?: SettleOptions }): Promise<ExecutionContextInfo> {
    const sel = parseContextSelector(context);
    const settle = resolveSettle(opts?.settle);
    const tracker = await this.contextTracker();
    if (sel.kind === "auto") {
      const css = opts?.css;
      if (!css) throw driverError("page-error", CONTEXT_AUTO_NEEDS_SELECTOR);
      let found: ExecutionContextInfo | undefined;
      const probe = `document.querySelector(${JSON.stringify(css)}) !== null`;
      // Wait for the selector itself, not for quiet: a late frame's context can appear, and its
      // document fill in, well after the existing ones went quiet. Every round re-tests every
      // candidate, because a context is created before its document has parsed.
      await tracker.settle(settle, async () => {
        for (const c of autoCandidates(await tracker.contexts())) {
          const r = await this.conn
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: probe, returnByValue: true, contextId: c.id })
            .catch(() => undefined);
          if (r?.result?.value === true) {
            found = c;
            return true;
          }
        }
        return false;
      }, true);
      if (!found) {
        const live = await tracker.contexts();
        throw driverError(
          "no-such-element",
          `css '${css}' matched no element in any frame of this target within ${settle.capMs}ms ` +
            `(searched ${autoCandidates(live).length} frame context(s): ${autoCandidates(live).map(describeContext).join("; ") || "none"}). ` +
            "Raise settleCapMs if the frame loads late; a frame inside an out-of-process iframe is a separate target (frame:<url-substring>).",
        );
      }
      this.pinned = found;
      return found;
    }
    // A named context: return as soon as it is there, else settle and decide.
    let pick = pickExecutionContext(await tracker.contexts(), sel);
    if (!pick.hit) {
      // Quiet is ignored here: the caller NAMED a context, so "nothing new for quietMs" is no
      // reason to give up on it. It waits for that context up to the cap, then reports the miss.
      await tracker.settle(settle, async () => !!pickExecutionContext(await tracker.contexts(), sel).hit, true);
      pick = pickExecutionContext(await tracker.contexts(), sel);
    }
    if (!pick.hit) throw driverError("page-error", pick.error ?? "no such execution context");
    this.pinned = pick.hit;
    return pick.hit;
  }
  async evaluateAllContexts(
    expression: string,
    opts?: { args?: readonly unknown[]; awaitPromise?: boolean; settle?: SettleOptions },
  ): Promise<ContextEvalRow[]> {
    const list = await this.listContexts(opts?.settle);
    const rows: ContextEvalRow[] = [];
    for (const c of list) {
      const row: ContextEvalRow = {
        contextId: c.id,
        ...(c.frameId ? { frameId: c.frameId } : {}),
        origin: c.origin,
        name: c.name,
        isDefault: c.isDefault,
        type: c.type,
        ...(c.frameUrl ? { frameUrl: c.frameUrl } : {}),
        ...(c.frameName ? { frameName: c.frameName } : {}),
      };
      try {
        row.value = await this.evaluateIn(c.id, expression, opts?.args, opts?.awaitPromise ?? true);
      } catch (e) {
        // Per-context failures are data: one frame throwing (or vanishing mid-call) never sinks the rest.
        row.error = e instanceof Error ? e.message : String(e);
      }
      rows.push(row);
    }
    return rows;
  }
  async callOnElement(loc: ElementLocator, functionDeclaration: string, args: readonly unknown[] = []): Promise<unknown> {
    const { objectId } = await resolveElementLocator(this.conn, loc, this.pinned?.id);
    return this.callFn(objectId, functionDeclaration, args, true);
  }
  /**
 * OOPIF MARKERS (issue #7 fix 1): which emitted snapshot nodes own an out-of-process iframe.
 *
 * Chrome's Accessibility.getFullAXTree includes the <iframe> ELEMENT's AX node (role "Iframe",
 * with a backendDOMNodeId) but not the subtree of an out-of-process iframe (OOPIF): that subtree
 * lives in a separate renderer/AX tree, so its contents are simply absent and a caller reading
 * the snapshot has no signal that an entire interactable document ends at that line. Same-origin
 * iframes ARE merged into the one response, so they need no marker — only process-isolated
 * frames do, and process isolation is decided by Chrome, not by any origin heuristic here.
 *
 * Truth source: the browser's target list (`/json/list`) names every OOPIF as its own target of
 * type "iframe", and an OOPIF's target id IS its frame id. `Page.getFrameTree` is deliberately
 * NOT used here: on a page-level websocket attachment it omits out-of-process child frames
 * (observed Chrome 153: same DOM with the <iframe>, frame tree with no childFrames), which is
 * exactly the set this marker exists for. DOM.getFrameOwner maps each candidate frame id to the
 * backendNodeId of the owning <iframe> element — the node snapshot() is about to emit; it throws
 * for frame ids this page doesn't own, which is the filter.
 *
 * The marker rides the node's existing `extras` map ("frame" = frame/target id, "frameUrl" when
 * the frame tree reported one) because SnapshotNode is owned by ../driver.ts and shared with the
 * BiDi driver; renderSnapshotLine renders unknown extras keys quoted, which is the desired shape
 * (`[frame="A1B2..."]`). Everything here is failure-soft by design: a snapshot must never fail
 * because marker detection did, so any error returns an empty map and the snapshot degrades to
 * exactly its pre-marker output.
 */
  async snapshot(opts?: { interactiveOnly?: boolean }): Promise<SnapshotNode[]> {
    const interactiveOnly = opts?.interactiveOnly ?? false;
    await this.ensureDomain("Accessibility");
    // Issue #12: a nested same-process frame's subtree is NOT in the top frame's AX tree (measured,
    // Chromium 158: the Iframe node comes back with no children), so a pinned context asks for its
    // own frame's tree. Unpinned, the request is byte-identical to before.
    const frameId = this.pinned?.frameId;
    const { nodes } = await this.conn.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", frameId ? { frameId } : undefined);
    const oopifFrames = await this.detectOopifFrames();
    const byId = new Map<string, AxNode>();
    for (const n of nodes) byId.set(n.nodeId, n);
    const roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
    const out: SnapshotNode[] = [];
    // Depth propagation copied verbatim from src/tools/snapshot.ts's `walk`: a node that was NOT
    // emitted (ignored, or a structurally-empty full-mode container) does not consume an indent
    // level, so its children render as if it were never there. In interactiveOnly mode nothing
    // increments, matching the legacy flat (unindented) rendering. This must stay exact: it is a
    // real difference from "always depth+1", and getting it wrong changes indentation on any real
    // page with generic wrapper elements.
    const walk = (node: AxNode, depth: number): void => {
      const role = axString(node.role);
      const name = axString(node.name);
      const backendDOMNodeId = node.backendDOMNodeId;
      const marker = backendDOMNodeId !== undefined ? oopifFrames.get(backendDOMNodeId) : undefined;
      // interactiveOnly drops "Iframe" (not in INTERACTIVE_ROLES), but an iframe carrying an
      // OOPIF marker is itself the accessibility boundary of an entire process, so it is
      // emitted anyway: the default view must surface that the boundary exists. Everything
      // else about the emit rule is unchanged, and the depth rule below is untouched.
      const emitted = !node.ignored && backendDOMNodeId !== undefined && (interactiveOnly ? isInteractive(role) || marker !== undefined : !!(role || name));
      if (emitted) {
        const extras = axExtras(node);
        if (marker) {
          extras.frame = marker.frameId;
          if (marker.frameUrl) extras.frameUrl = marker.frameUrl;
        }
        out.push({ uid: encodeUid(backendDOMNodeId as number), role: role ?? "generic", depth, ...(name ? { name } : {}), ...(Object.keys(extras).length ? { extras } : {}) });
      }
      const childDepth = emitted && !interactiveOnly ? depth + 1 : depth;
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (child) walk(child, childDepth);
      }
    };
    for (const root of roots) walk(root, 0);
    return out;
  }
  /**
   * The marker map behind snapshot()'s OOPIF annotations (see snapshot()'s OOPIF MARKERS block):
   * backendNodeId of the owning <iframe> element -> { frameId (= CDP target id), frameUrl }.
   * Failure-soft end to end: any error anywhere in the round-trip yields an EMPTY map, never a
   * failed snapshot. DOM.getFrameOwner throws for the main frame, which is why only non-main
   * frames are visited; ensureDomainSoft covers the DOM.enable it requires without making a
   * failed enable break anything else (getFrameOwner would simply throw into the same catch).
   */
  private async detectOopifFrames(): Promise<Map<number, { frameId: string; frameUrl?: string }>> {
    const markers = new Map<number, { frameId: string; frameUrl?: string }>();
    try {
      await this.ensureDomainSoft("DOM");
      // Process-isolation truth, not an origin heuristic: every OOPIF has its own iframe-type
      // CDP target whose id IS its frame id (listTargets is client.ts's /json/list). This page
      // owns only some of them — DOM.getFrameOwner throws for any frame id the page doesn't own
      // (notably iframe targets inside OTHER tabs), and that throw is the ownership filter.
      const iframeTargets = (await listTargets()).filter((t) => t.type === "iframe");
      for (const target of iframeTargets) {
        const owner = await this.conn
          .send<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId: target.id })
          .catch(() => ({ backendNodeId: undefined }));
        if (typeof owner.backendNodeId === "number") {
          markers.set(owner.backendNodeId, { frameId: target.id, ...(target.url ? { frameUrl: target.url } : {}) });
        }
      }
    } catch {
      // Deliberately empty: see the doc comment. Markers are an annotation, not a guarantee.
    }
    return markers;
  }
  async locate(loc: ElementLocator): Promise<DriverUid> {
    return encodeUid(await backendNodeIdOf(this.conn, loc, this.pinned?.id));
  }
  async resolve(uid: DriverUid): Promise<void> {
    await resolveUid(this.conn, decodeUid(uid)).catch(() => {
      throw driverError("stale-uid", `uid does not resolve: ${uid}`);
    });
  }
  // Copied verbatim from src/tools/input.ts `hover`.
  async hover(loc: ElementLocator): Promise<{ x: number; y: number }> {
    const { objectId } = await resolveElementLocator(this.conn, loc, this.pinned?.id);
    const { x, y } = await centerOf(this.conn, objectId);
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    return { x, y };
  }
  // Copied dispatch sequence verbatim from src/tools/input.ts `click` (its resolve+centerOf+mouseMoved prefix IS hover, reused here).
  // modifiers is new in 1.8.0 (Track P1): held for both press and release, same as a real chord.
  async click(loc: ElementLocator, opts?: MouseButtonOptions): Promise<{ x: number; y: number }> {
    const button = opts?.button ?? "left";
    const clickCount = opts?.clickCount ?? 1;
    const modifiers = inputModifierBits(opts?.modifiers);
    const { x, y } = await this.hover(loc);
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount, modifiers });
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount, modifiers });
    return { x, y };
  }
  // 1.8.0 Track P1: scroll into view (same as click/hover) when an element anchor is given; an
  // {x,y} anchor is already a viewport point, and no anchor scrolls at the viewport center.
  async scroll(anchor: ElementLocator | { x: number; y: number } | undefined, opts: ScrollOptions): Promise<{ x: number; y: number }> {
    await this.ensureDomain("Runtime");
    const { x, y } = await this.resolveScrollPoint(anchor);
    // Arm the settle watch BEFORE dispatching: the wheel event's resulting scroll can start (and,
    // for a small delta, finish) before this command's own response comes back, so arming after
    // dispatch could miss it and wait out the full 500ms cap needlessly. See armScrollSettleWatch's
    // doc comment for why a listener is used instead of a fixed sleep.
    await armScrollSettleWatch(this.conn);
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: opts.deltaX ?? 0, deltaY: opts.deltaY ?? 0 });
    await awaitScrollSettle(this.conn);
    return { x, y };
  }
  private async resolveScrollPoint(anchor: ElementLocator | { x: number; y: number } | undefined): Promise<{ x: number; y: number }> {
    if (anchor === undefined) {
      await this.ensureDomain("Runtime");
      const { result, exceptionDetails } = await this.conn.send<{ result: { value?: { x: number; y: number } }; exceptionDetails?: { text?: string } }>(
        "Runtime.evaluate", { expression: "({x: window.innerWidth / 2, y: window.innerHeight / 2})", returnByValue: true },
      );
      if (exceptionDetails || !result.value) throw driverError("page-error", `could not measure viewport for scroll center: ${exceptionDetails?.text ?? "no value"}`);
      return result.value;
    }
    if ("x" in anchor) return anchor;
    const { objectId } = await resolveElementLocator(this.conn, anchor);
    return centerOf(this.conn, objectId);
  }
  // Dispatch sequence originally copied verbatim from src/tools/input.ts `drag` (its "from" prefix
  // IS hover, reused here). 1.8.0 Track P2 generalised it: `to` may be an element, a viewport
  // point, or an offset; `steps` sets the interpolation count; `mode:"html5"` swaps the tail of
  // the sequence for real drag events. steps:2 reproduces the original midpoint+destination moves
  // exactly, so the default path is byte-for-byte the pre-1.8.0 dispatch.
  async drag(from: ElementLocator, to: DragDestination, opts?: DragOptions): Promise<{ from: { x: number; y: number }; to: { x: number; y: number } }> {
    const fromPt = await this.hover(from);
    const toPt = await this.resolveDragDestination(to, fromPt);
    const steps = Math.max(1, Math.trunc(opts?.steps ?? 2));
    if ((opts?.mode ?? "mouse") === "html5") {
      await this.html5Drag(fromPt, toPt, steps);
      return { from: fromPt, to: toPt };
    }
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mousePressed", x: fromPt.x, y: fromPt.y, button: "left", clickCount: 1 });
    for (const pt of interpolatePoints(fromPt, toPt, steps)) {
      await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "left" });
    }
    await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: toPt.x, y: toPt.y, button: "left", clickCount: 1 });
    return { from: fromPt, to: toPt };
  }
  private async resolveDragDestination(to: DragDestination, fromPt: { x: number; y: number }): Promise<{ x: number; y: number }> {
    if ("dx" in to) return { x: fromPt.x + to.dx, y: fromPt.y + to.dy };
    if ("x" in to) return to;
    const { objectId } = await resolveElementLocator(this.conn, to);
    return centerOf(this.conn, objectId);
  }
  /**
   * The real HTML5 drag (capability "input.html5Drag").
   *
   * WHY THIS EXISTS — MEASURED, NOT ASSUMED (Chrome 151.0.7922.109, macOS, --headless=new and
   * headed alike; see test/input-smoke.ts's P2 section). The common claim that synthetic mouse
   * events cannot drive HTML5 drag-and-drop is FALSE on modern Chrome: a plain mouse-mode drag
   * does start a real drag and did fire dragstart and drop on a draggable source. What mouse mode
   * cannot control is WHICH drag events the page gets, because they follow the interpolated
   * pointer path. On the same page, the default steps:2 produced dragstart + drop but ZERO
   * dragover, while steps:1 and steps:8 produced dragover — and a drop zone written the standard
   * way (preventDefault inside dragover, the HTML spec's way to mark a valid drop target) refuses
   * the drop when no dragover arrives. So mouse mode is a coin flip decided by geometry, and
   * html5 mode is the deterministic path: dragEnter -> dragOver -> drop, dispatched explicitly at
   * the destination, every time.
   *
   * Input.setInterceptDrags tells Chrome to hand the gesture BACK to the client instead of running
   * it natively: the moment the drag would start, Chrome emits Input.dragIntercepted carrying the
   * real DragData (items, mimeTypes, dragOperationsMask) it built from the page's own dragstart,
   * and the client plays that data at the destination with Input.dispatchDragEvent. The data must
   * be Chrome's — a hand-rolled DragData would drop whatever the page's dragstart handler put in
   * the dataTransfer, which is exactly what a real DnD implementation reads in its drop handler.
   *
   * The event subscription is armed BEFORE the press for the same reason armScrollSettleWatch is
   * armed before the wheel dispatch: dragIntercepted can arrive before the mouseMoved command's
   * own ack, so subscribing afterwards is a race that loses the event and then waits out the full
   * timeout. Sequence and the trailing mouseReleased mirror Puppeteer's Mouse.dragAndDrop.
   *
   * Interception is disabled in a `finally` unconditionally. Leaving it enabled would break real
   * user dragging in that tab for as long as the browser lives — the tab would look fine and
   * simply refuse to drag anything — and the tab may well be a human's (claim_page takeover), so
   * this is not a tidiness nicety.
   */
  private async html5Drag(fromPt: { x: number; y: number }, toPt: { x: number; y: number }, steps: number): Promise<void> {
    await this.dispatchInput("Input.setInterceptDrags", { enabled: true });
    try {
      const intercepted = this.conn
        .waitFor<{ data: Record<string, unknown> }>("Input.dragIntercepted", undefined, HTML5_DRAG_INTERCEPT_TIMEOUT_MS)
        .catch(() => undefined);
      await this.dispatchInput("Input.dispatchMouseEvent", { type: "mousePressed", x: fromPt.x, y: fromPt.y, button: "left", clickCount: 1 });
      for (const pt of interpolatePoints(fromPt, toPt, steps)) {
        await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "left" });
      }
      const event = await intercepted;
      if (!event?.data) {
        throw driverError(
          "page-error",
          `drag mode:"html5": the page never started a drag (no Input.dragIntercepted within ${HTML5_DRAG_INTERCEPT_TIMEOUT_MS}ms). ` +
            "The source element is probably not draggable — HTML5 drag-and-drop needs draggable=\"true\" (or a native draggable element) " +
            "plus a dragstart handler. Use the default mode:\"mouse\" for widgets built on raw pointer events.",
        );
      }
      const data = event.data;
      for (const type of ["dragEnter", "dragOver", "drop"] as const) {
        await this.dispatchInput("Input.dispatchDragEvent", { type, x: toPt.x, y: toPt.y, data });
      }
      await this.dispatchInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: toPt.x, y: toPt.y, button: "left", clickCount: 1 });
    } finally {
      // Never let a throw above leave this tab unable to drag. Swallowed on failure: the original
      // error is the one worth reporting, and a dead connection cannot be un-intercepted anyway.
      await this.dispatchInput("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
    }
  }
  async setValue(loc: ElementLocator, value: string): Promise<TextInputPath> {
    const { objectId } = await resolveElementLocator(this.conn, loc, this.pinned?.id);
    return setValueOnObject(this.conn, objectId, value, (method, params) => this.dispatchInput(method, params));
  }
  async typeText(loc: ElementLocator, text: string): Promise<TextInputPath> {
    const { objectId } = await resolveElementLocator(this.conn, loc, this.pinned?.id);
    await focusElement(this.conn, objectId);
    return text.length ? insertTextVerified(this.conn, objectId, text, (method, params) => this.dispatchInput(method, params)) : "trusted";
  }
  // Copied dispatch logic verbatim from src/tools/input.ts `pressKey`.
  async pressKey(press: KeyPress): Promise<{ delivered: boolean } | void> {
    const spec = resolveKey(press.key);
    let modBits = 0;
    for (const m of press.modifiers ?? []) {
      const bit = MODIFIER_BITS[m.toLowerCase()];
      if (bit === undefined) throw driverError("page-error", `unknown modifier '${m}'`);
      modBits |= bit;
    }
    const suppressText = (modBits & ~(MODIFIER_BITS.shift as number)) !== 0;
    const down: Record<string, unknown> = { type: "keyDown", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: modBits };
    if (spec.text && !suppressText) down.text = spec.text;
    return pressKeyObserved(this.conn, async () => {
      await this.dispatchInput("Input.dispatchKeyEvent", down);
      await this.dispatchInput("Input.dispatchKeyEvent", { type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: modBits });
    });
  }
  async setFiles(loc: ElementLocator, files: readonly string[]): Promise<void> {
    const { objectId } = await resolveElementLocator(this.conn, loc, this.pinned?.id);
    await this.conn.send("DOM.setFileInputFiles", { files: [...files], objectId });
  }
  /**
   * A capture, optionally rendered at an emulated viewport that is put back afterwards.
   *
   * ORDERING IS THE WHOLE CORRECTNESS ARGUMENT. The override goes on FIRST, before anything is
   * measured, because narrowing the viewport reflows the document: capture() reads
   * Page.getLayoutMetrics for fullPage's content rect and for the device-pixel projection, and
   * elementClip reads a box model, and all three answer differently at 1920 wide than at 390. That
   * also puts assertClipEncodable on the POST-override numbers, so a 1920-wide render at scale 4 is
   * refused on the size it would really encode rather than on the tab's old size.
   *
   * NO REFLOW WAIT, and that is measured rather than assumed. Emulation.setDeviceMetricsOverride
   * resolves only once layout has settled: on a page with a `@media (max-width:900px)` rule, an
   * IMMEDIATE getLayoutMetrics + captureScreenshot after the override matched one taken after a
   * double-requestAnimationFrame round-trip on every field — content rect, computed background
   * colour (the media query had already flipped), a grid child's height (236.47 vs 444.46 px across
   * the breakpoint), and the PNG's own sha256. Three transitions, 1920x1080 -> 420x900 -> 1920x1080,
   * byte-identical each time. So there is deliberately no sleep here; adding a speculative one would
   * be untestable latency on every capture.
   *
   * RESTORE RUNS ON EVERY EXIT. A thrown guard (assertClipEncodable), a per-command timeout, a
   * page-side failure — the capture's error is held, the viewport is put back, and only then does
   * the error propagate. Leaving it unrestored is the exact failure this feature exists to avoid:
   * an aborted capture that strands a device-metrics override poisons every later measurement on
   * that tab (innerHeight stuck at the content height) and is expensive to even diagnose. When the
   * restore ITSELF fails there is no result to carry the bad news, so the fact is appended to the
   * error message instead — the caller's page really is still emulated and silence would be a lie.
   *
   * A BANDED CAPTURE HOLDS THE OVERRIDE FOR ITS WHOLE LENGTH, deliberately. capture() awaits the
   * band consumer, so this method does not reach its restore until the last band has been captured
   * AND written. That is the only correct ordering: every band has to be rendered at the same
   * emulated viewport, and putting the viewport back halfway would reflow the document under the
   * remaining bands and stitch two different layouts into one image.
   */
  async screenshot<T>(opts?: ScreenshotOptions, consumeBands?: BandConsumer<T>): Promise<CaptureDelivery<T>> {
    const renderSize =
      opts?.renderWidth !== undefined && opts?.renderHeight !== undefined
        ? { width: opts.renderWidth, height: opts.renderHeight }
        : undefined;
    if (!renderSize) return this.capture(opts, consumeBands);
    // Read BEFORE applying ours: our own setDeviceMetricsOverride overwrites the browser's state
    // and there is no CDP command that reads a device-metrics override back out.
    const previous = await readViewportRecord(this.browser.scheme, this.info.id);
    await this.conn.send("Emulation.setDeviceMetricsOverride", {
      width: renderSize.width,
      height: renderSize.height,
      // Inherited, not reset: the caller asked to change the render SIZE. Dropping a
      // deviceScaleFactor or mobile flag they set with emulate would be a second, silent change.
      deviceScaleFactor: previous?.deviceScaleFactor ?? 0,
      mobile: previous?.mobile ?? false,
    });
    let shot: CaptureDelivery<T> | undefined;
    let captureError: unknown;
    try {
      shot = await this.capture(opts, consumeBands);
    } catch (e) {
      captureError = e;
    }
    let restoreError: string | undefined;
    try {
      // Re-apply, never clear, when we know what was there: clearDeviceMetricsOverride resets to the
      // REAL device (measured — see ViewportRecord's header), so clearing here would silently
      // destroy an override the caller set with emulate earlier and believes is still in force.
      if (previous) {
        await this.conn.send("Emulation.setDeviceMetricsOverride", {
          width: previous.width,
          height: previous.height,
          deviceScaleFactor: previous.deviceScaleFactor ?? 0,
          mobile: previous.mobile ?? false,
        });
      } else {
        await this.conn.send("Emulation.clearDeviceMetricsOverride");
      }
    } catch (e) {
      restoreError = e instanceof Error ? e.message : String(e);
    }
    if (!shot) {
      // Mutate rather than re-wrap: a DriverError's `code` ("timeout", "page-error", ...) is what
      // callers branch on, and a fresh error would throw that away to add one sentence.
      if (restoreError !== undefined && captureError instanceof Error) {
        captureError.message = `${captureError.message} ${renderRestoreFailureNote(renderSize, restoreError)}`;
      }
      throw captureError;
    }
    // Object.assign onto the result we just built, rather than a spread: `shot` is a union
    // (bytes or bands) and mutating it keeps whichever arm it is, discriminant and all.
    const result = Object.assign(shot, { renderSize, renderRestored: restoreError === undefined });
    if (restoreError !== undefined) result.renderRestoreError = restoreError;
    return result;
  }
  /** The capture itself, with no viewport emulation of its own. Split out so screenshot()'s restore
   *  wraps EVERY way this can fail, the throwing paths included. */
  private async capture<T>(opts?: ScreenshotOptions, consumeBands?: BandConsumer<T>): Promise<CaptureDelivery<T>> {
    await this.ensureDomain("Page");
    const format = opts?.format ?? "png";
    const quality = format === "jpeg" ? (opts?.quality ?? 80) : undefined;
    // scale absent (or exactly 1) must leave this call byte-for-byte what it was: clip.scale stays
    // 1 on the element/fullPage paths and the plain no-clip path still sends NO clip at all.
    const scale = opts?.scale ?? 1;
    const renderSize =
      opts?.renderWidth !== undefined && opts?.renderHeight !== undefined
        ? { width: opts.renderWidth, height: opts.renderHeight }
        : undefined;
    // ONE Page.getLayoutMetrics, now fetched on EVERY capture, and the plain path's round trip is
    // bought deliberately. It used to be skipped when nothing needed a clip — which meant the guard
    // below never ran there, and that path is NOT the viewport capture it reads as:
    // captureBeyondViewport is hardcoded true, so a plain take_screenshot already captures the whole
    // document. MEASURED consequence of the old skip: a plain capture of any page past ~8192 css px
    // (on a ratio-2 display) hangs Page.captureScreenshot and leaves the tab stuck at the content
    // size, no flags required. Auto-tiling has to know the projection anyway, so one round trip now
    // decides all three outcomes — one shot, bands, or a refusal — instead of none of them.
    //
    // AND THE ELEMENT BOX IS READ FIRST, BEFORE THE METRICS. That ordering is load-bearing, not
    // style: elementBox calls DOM.scrollIntoViewIfNeeded, which MOVES the scroll offset that
    // documentClip then has to add. Metrics read before the scroll carry the OLD offset (measured:
    // 0 on a freshly navigated tab where the scroll then lands at 4593), and correcting by a stale
    // offset is the same bug with a smaller error. Read after, and one round trip still serves both
    // the projection and the correction — no second Page.getLayoutMetrics for the element path.
    const box = opts?.clip ? await elementBox(this.conn, opts.clip) : undefined;
    const metrics = await layoutMetrics(this.conn);
    const devicePx = devicePixelsPerCssPx(metrics);
    // The rect this capture covers, ALWAYS computed even when it is not sent. For the plain path
    // this is the clip Chrome infers for itself (measured byte-identical to fullPage, see
    // contentClip), so projecting it is projecting what Chrome is really about to encode.
    const clip = box ? documentClip(box, metrics, devicePx) : contentClip(metrics);
    // Which calls put a clip ON THE WIRE is unchanged, and that is what keeps a fitting capture
    // byte-for-byte what it was: the plain no-clip call still sends no clip at all, and only the
    // element / fullPage / scale / render-size paths synthesize one (clip.scale being the only
    // place scale can ride).
    const sendsClip = opts?.clip !== undefined || opts?.fullPage === true || scale !== 1 || renderSize !== undefined;
    // A caller with nowhere to put bands cannot be given any: it gets the encode guard's refusal
    // instead, which is the pre-tiling behaviour and still keeps the tab alive.
    if (opts?.tile === true && !consumeBands) {
      throw driverError("unsupported", "screenshot tile:true needs a caller that can consume bands; this one passed no band consumer");
    }
    const plan = planTiledCapture(clip, scale, devicePx, consumeBands ? opts?.tile : false);
    if (plan.tiled) return this.captureTiled(clip, plan, scale, format, consumeBands!);
    // Guarded here, not in the tool layer: the clip is only known once it has been measured.
    //
    // DELIBERATELY NOT CONDITIONED ON scale !== 1, NOR ON A CLIP BEING SENT, and both were live-fire
    // bugs rather than tidy-ups. `--fullPage --renderWidth 420 --renderHeight 900` at scale 1 on a
    // 4-column grid page reflowed the document from 2880 to 10800 css px tall, projected to
    // 840x21600 device px, sailed past this guard because the scale was 1, and WEDGED the tab. The
    // no-clip default path wedged it the same way for the same reason: no clip sent, so no guard.
    // Guard the PROJECTION, never the knob that happened to motivate the guard.
    //
    // And the restore could not save it. Measured with CDP_TIMEOUT_MS=8000: the capture timed out
    // client-side, the restore ran and SUCCEEDED (the error carried no restore-failure note), and
    // the page was still 420x10800 afterwards — because the timeout is only local, Chrome's capture
    // is still running, and it re-resizes the page after the restore lands. A finally cannot beat a
    // command that is still executing, so this pre-flight refusal is the only real protection.
    assertClipEncodable(clip, scale, devicePx, renderSize);
    const params: Record<string, unknown> = { format, captureBeyondViewport: true };
    if (quality != null) params.quality = quality;
    if (sendsClip) params.clip = { ...clip, scale };
    const { data } = await this.conn.send<{ data: string }>("Page.captureScreenshot", params);
    return { data: new Uint8Array(Buffer.from(data, "base64")), format };
  }
  /** Hand the consumer a lazy band sequence and wait for it to finish with it. */
  private async captureTiled<T>(
    clip: { x: number; y: number; width: number; height: number },
    plan: TilePlan,
    scale: number,
    format: "png" | "jpeg",
    consumeBands: BandConsumer<T>,
  ): Promise<TiledScreenshotResult<T>> {
    const capture: BandedCapture = {
      bands: this.bands(clip, plan, scale, format),
      bandCount: plan.bandCount,
      bandHeightCss: plan.bandHeightCss,
      clip,
      format: "png",
    };
    const consumed = await consumeBands(capture);
    return { tiled: true, format: "png", bandCount: plan.bandCount, bandHeightCss: plan.bandHeightCss, consumed };
  }
  /**
   * The bands themselves, one Page.captureScreenshot at a time and only when pulled.
   *
   * clip.y advances in CSS px and the last band is the REMAINDER, not a full band: asking for a
   * full-height last band would extend the clip past the document, and the sum of the band heights
   * has to be the region's height exactly or the stitched image is taller than the page.
   *
   * No scroll management, deliberately: measured on this Chrome, the identical clip captured at
   * three different real scroll positions produced three byte-identical PNGs, so a band is a pure
   * function of its clip. Nothing here has to move, restore, or even read the page's scroll.
   */
  private async *bands(
    clip: { x: number; y: number; width: number; height: number },
    plan: TilePlan,
    scale: number,
    format: "png" | "jpeg",
  ): AsyncGenerator<Uint8Array> {
    // Backstop, and it lives INSIDE the generator on purpose: shared-tools.ts refuses format:"jpeg"
    // with a message naming the fix, from the band consumer, which runs before the first band is
    // pulled. Checking earlier than this made the driver's terse message win over the tool layer's
    // useful one (live-fired: `--format jpeg` on a 140,982 px page reported "got format jpeg" and
    // nothing about what to do). Here it only fires for a consumer that ACCEPTED a jpeg banded
    // capture, which no shipping caller does — it exists so a future one cannot get a sequence of
    // JPEGs that the PNG stitcher would reject with a confusing parse error instead.
    if (format !== "png") {
      throw driverError("unsupported", `a tiled capture is PNG-only (bands are stitched as PNG scanlines); got format "${format}"`);
    }
    const bottom = clip.y + clip.height;
    for (let i = 0; i < plan.bandCount; i++) {
      const y = clip.y + i * plan.bandHeightCss;
      const height = Math.min(plan.bandHeightCss, bottom - y);
      const { data } = await this.conn.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: clip.x, y, width: clip.width, height, scale },
      });
      yield new Uint8Array(Buffer.from(data, "base64"));
    }
  }
  // Adapted from src/tools/emulation.ts `emulate`.
  async emulate(opts: EmulationOptions): Promise<{ applied: string[] }> {
    if (opts.clearOverrides) {
      const c = () => undefined;
      // MEASURED BUG, now fixed: a bare Emulation.clearDeviceMetricsOverride on a FRESH connection
      // is a no-op — it resolves with {} (success) while a stale override some OTHER, now-
      // disconnected process set stays fully in force (see ViewportRecord's header comment in
      // ../driver.ts for the two-process proof). Under this toolkit's per-call driver lifetime, the
      // connection that runs clearOverrides is essentially NEVER the connection that ran the
      // original emulate, so this was the COMMON case, not an edge case — `emulate` was the
      // documented wedged-tab recovery procedure, and it was silently doing nothing.
      //
      // Remedy, measured to work every time (../driver.ts's ViewportRecord header, the A/B/C/D/E/F
      // trace): "set an override, then clear it" — clearDeviceMetricsOverride only reverts to the
      // REAL device when the clearing connection is ALSO the one that set the override, so setting
      // one first on THIS connection makes it the override's owner and turns the clear that follows
      // into a real one. The numbers used to "set" do not matter for correctness (clearing always
      // lands on the real device once this connection owns an override) — but they matter for being
      // side-effect-free, so read the layout's CURRENT size first and re-apply exactly that: the
      // page never visibly moves, only this connection's ownership of the override changes.
      let metricsClearError: string | undefined;
      try {
        await this.ensureDomain("Page");
        const metrics = await layoutMetrics(this.conn);
        const width =
          metrics.cssVisualViewport?.clientWidth ?? metrics.cssLayoutViewport?.clientWidth ??
          metrics.visualViewport?.clientWidth ?? metrics.layoutViewport?.clientWidth ?? 1;
        const height =
          metrics.cssVisualViewport?.clientHeight ?? metrics.cssLayoutViewport?.clientHeight ??
          metrics.visualViewport?.clientHeight ?? metrics.layoutViewport?.clientHeight ?? 1;
        await this.conn.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
        await this.conn.send("Emulation.clearDeviceMetricsOverride");
      } catch (e) {
        metricsClearError = e instanceof Error ? e.message : String(e);
      }
      await this.conn.send("Emulation.setUserAgentOverride", { userAgent: "" }).catch(c);
      await this.conn.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(c);
      await this.conn.send("Emulation.setEmulatedMedia", { media: "", features: [] }).catch(c);
      await this.ensureDomainSoft("Network");
      await this.conn.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(c);
      if (metricsClearError !== undefined) {
        // Honest failure, not a lie wearing success's shape: `cleared: true` must mean the page
        // really is back at the real device, and CONTRACT.md #65 says throw on failure rather than
        // return an error sentinel. The record is deliberately LEFT IN PLACE: we could not confirm
        // the browser-side override is gone, so it remains the best available description of what
        // the page may still be showing.
        throw driverError("page-error", `emulate: could not verify the device-metrics override was cleared (${metricsClearError})`);
      }
      // Only forget the recorded override once the clear that supersedes it is confirmed to have
      // actually run — a record dropped before that point could make a later render-size capture
      // "restore" an override that never left.
      await clearViewportRecord(this.browser.scheme, this.info.id);
      return { applied: [] };
    }
    const applied: string[] = [];
    // Copied verbatim from src/tools/emulation.ts `emulate`: width/height are required TOGETHER,
    // not silently skipped when only one is given.
    if (opts.width != null || opts.height != null) {
      if (opts.width == null || opts.height == null) {
        throw driverError("page-error", "emulate device metrics require both width and height");
      }
      await this.conn.send("Emulation.setDeviceMetricsOverride", {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: opts.deviceScaleFactor ?? 0,
        mobile: opts.mobile ?? false,
      });
      // Recorded so a later render-size capture puts THIS back instead of clearing to the real
      // device. Written after the command succeeds, so a rejected override leaves no record
      // claiming an override that is not there. See ViewportRecord in ../driver.ts.
      await writeViewportRecord(this.browser.scheme, this.info.id, {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: opts.deviceScaleFactor ?? 0,
        mobile: opts.mobile ?? false,
      });
      applied.push("deviceMetrics");
    }
    if (opts.userAgent != null) {
      await this.conn.send("Emulation.setUserAgentOverride", { userAgent: opts.userAgent });
      applied.push("userAgent");
    }
    if (opts.cpuThrottlingRate != null) {
      if (opts.cpuThrottlingRate < 1) throw driverError("page-error", "cpuThrottlingRate must be >= 1");
      await this.conn.send("Emulation.setCPUThrottlingRate", { rate: opts.cpuThrottlingRate });
      applied.push("cpuThrottlingRate");
    }
    if (opts.media != null || opts.mediaFeatures != null) {
      await this.conn.send("Emulation.setEmulatedMedia", { media: opts.media ?? "", features: opts.mediaFeatures ?? [] });
      // Legacy string is "emulatedMedia", NOT "mediaFeatures" - a real applied[] value, not a label.
      applied.push("emulatedMedia");
    }
    if (opts.networkConditions != null) {
      const n = opts.networkConditions;
      // Network.enable is soft-caught here, matching legacy exactly; the following
      // emulateNetworkConditions call is NOT caught, so a genuine failure still propagates.
      await this.ensureDomainSoft("Network");
      await this.conn.send("Network.emulateNetworkConditions", {
        offline: n.offline ?? false,
        latency: n.latency ?? 0,
        downloadThroughput: n.downloadThroughput ?? -1,
        uploadThroughput: n.uploadThroughput ?? -1,
        ...(n.connectionType ? { connectionType: n.connectionType } : {}),
      });
      applied.push("networkConditions");
    }
    return { applied };
  }
  private static readonly EVENT_MAP: Record<DriverEvent, { method: string; domain?: string }> = {
    navigated: { method: "Page.frameNavigated" }, console: { method: "Runtime.consoleAPICalled" },
    "network.request": { method: "Network.requestWillBeSent", domain: "Network" },
    "network.response": { method: "Network.responseReceived", domain: "Network" },
    dialog: { method: "Page.javascriptDialogOpening" }, "page.closed": { method: "Inspector.detached", domain: "Inspector" },
  };
  on(event: DriverEvent, handler: (payload: Record<string, unknown>) => void): () => void {
    const spec = CdpPageDriver.EVENT_MAP[event];
    if (spec.domain && !this.enabledDomains.has(spec.domain)) {
      this.enabledDomains.add(spec.domain);
      void this.conn.send(`${spec.domain}.enable`);
    }
    return this.conn.on(spec.method, (params) => handler(params));
  }
  async waitForEvent(event: DriverEvent, predicate?: (p: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>> {
    const spec = CdpPageDriver.EVENT_MAP[event];
    if (spec.domain) await this.ensureDomain(spec.domain);
    return this.conn.waitFor<Record<string, unknown>>(spec.method, predicate, timeoutMs);
  }
  // Copied verbatim (behaviorally) from src/tools/dialogs.ts `armDialogHandler` / `handleDialog`:
  // one persistent Page.javascriptDialogOpening listener, answered as each dialog opens (not a
  // poll loop), so timing/ordering under rapid-succession dialogs matches legacy exactly.
  private armDialog(accept: boolean, promptText: string | undefined, onHandled: (d: HandledDialogInfo) => void): () => void {
    return this.conn.on("Page.javascriptDialogOpening", (params) => {
      const p = params as { type: string; message: string; url: string; defaultPrompt?: string };
      void this.conn.send("Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) })
        .then(() => onHandled({
          type: p.type, message: p.message, url: p.url,
          ...(p.defaultPrompt !== undefined ? { defaultPrompt: p.defaultPrompt } : {}),
          accept, ...(promptText !== undefined ? { promptText } : {}), handled: true,
        }))
        .catch(() => undefined); // connection may have raced closed; the awaiter times out
    });
  }
  async handleDialog(
    accept: boolean,
    promptText?: string,
    opts?: { timeoutMs?: number; autoMs?: number },
  ): Promise<HandledDialogInfo | { handled: HandledDialogInfo[]; count: number }> {
    await this.ensureDomain("Page");
    if (opts?.autoMs !== undefined) {
      const handled: HandledDialogInfo[] = [];
      const off = this.armDialog(accept, promptText, (d) => handled.push(d));
      await new Promise<void>((resolve) => setTimeout(resolve, opts.autoMs));
      off();
      return { handled, count: handled.length };
    }
    const timeoutMs = opts?.timeoutMs ?? 15_000;
    return new Promise<HandledDialogInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(driverError("timeout", `handleDialog: no dialog opened within ${timeoutMs}ms`));
      }, timeoutMs);
      const off = this.armDialog(accept, promptText, (d) => {
        clearTimeout(timer);
        off();
        resolve(d);
      });
    });
  }
  /**
   * `Network.getCookies` over `Storage.getCookies`, deliberately.
   *
   * The two differ in SCOPE, not in detail: `Storage.getCookies` returns the
   * whole browser jar (every cookie for every site the profile has), while
   * `Network.getCookies`, called with no `urls`, returns the cookies of the
   * page this connection is attached to and its subframes. This driver is
   * always attached to one resolved target, so the page-scoped call is the one
   * that answers the question the caller asked. It also keeps unrelated sites'
   * session credentials out of a result that only named one tab.
   *
   * The Network domain is enabled with the same lazy ensureDomain the rest of
   * the class uses. httpOnly cookies come back either way: this is a protocol
   * read of the cookie store, not a `document.cookie` evaluation, which is the
   * entire reason a tool is better here than a script.
   */
  async getCookies(): Promise<BrowserCookie[]> {
    await this.ensureDomain("Network");
    const { cookies } = await this.conn.send<{ cookies: CdpCookie[] }>("Network.getCookies");
    return (cookies ?? []).map(normalizeCdpCookie);
  }
  /**
   * `Network.setCookie`, which answers `{success: boolean}` rather than an
   * error when it declines a cookie.
   *
   * That return is the whole reason this method is more than one line. Chrome
   * refuses a cookie for plenty of ordinary reasons (a domain the url does not
   * belong to, `secure` on an insecure origin, an oversized value) and reports
   * the refusal as `success:false` with a perfectly successful protocol reply.
   * Resolving on that would hand the caller a "cookie set" that is not set, so
   * a false is turned into a thrown error naming the cookie.
   *
   * `path` is passed through as given, not defaulted: with a `url` CDP derives
   * the path from it, and inventing "/" here would silently widen the scope of
   * a cookie the caller asked to scope narrowly.
   */
  async setCookie(params: SetCookieParams): Promise<void> {
    await this.ensureDomain("Network");
    const sameSite = cdpSameSite(params.sameSite);
    const { success } = await this.conn.send<{ success: boolean }>("Network.setCookie", {
      name: params.name,
      value: params.value,
      ...(params.url !== undefined ? { url: params.url } : {}),
      ...(params.domain !== undefined ? { domain: params.domain } : {}),
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.expires !== undefined ? { expires: params.expires } : {}),
      ...(params.httpOnly !== undefined ? { httpOnly: params.httpOnly } : {}),
      ...(params.secure !== undefined ? { secure: params.secure } : {}),
      ...(sameSite !== undefined ? { sameSite } : {}),
    });
    if (success !== true) {
      // "page-error" is this file's code for a browser-side refusal of an
      // operation that reached the browser intact, which is precisely this.
      throw driverError(
        "page-error",
        `Network.setCookie declined the cookie '${params.name}'. Chrome rejects a cookie whose domain does not match the url, a secure cookie on an insecure origin, and an oversized name or value.`,
      );
    }
  }
  /**
   * `Network.deleteCookies`. Unlike setCookie it reports nothing at all, not
   * even a count, so this resolves on the protocol acknowledgement and the tool
   * above it returns a boolean ack instead of a fabricated number.
   */
  async deleteCookies(filter: DeleteCookiesFilter): Promise<void> {
    await this.ensureDomain("Network");
    await this.conn.send("Network.deleteCookies", {
      name: filter.name,
      ...(filter.url !== undefined ? { url: filter.url } : {}),
      ...(filter.domain !== undefined ? { domain: filter.domain } : {}),
      ...(filter.path !== undefined ? { path: filter.path } : {}),
    });
  }
  async startBodyCapture(): Promise<() => Promise<void>> {
    await this.ensureDomain("Network");
    return async () => {
      await this.conn.send("Network.disable").catch(() => undefined);
      this.enabledDomains.delete("Network");
    };
  }
  async getResponseBody(requestId: string): Promise<{ body: string; base64Encoded: boolean }> {
    return this.conn.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId });
  }
  // Adapted from src/tools/network_mock.ts `registerHandler`, reusing its exported pure-logic layer.
  async intercept(rules: readonly InterceptRule[]): Promise<() => Promise<void>> {
    await this.conn.send("Fetch.enable", { patterns: rules.map((r) => ({ urlPattern: r.urlPattern })) });
    let chain = Promise.resolve();
    const off = this.conn.on("Fetch.requestPaused", (params) => {
      const p = params as { requestId: string; request: { url: string; method: string } };
      chain = chain
        .then(async () => {
          const rule = selectRule(rules as Array<InterceptRule & { urlPattern: string }>, p.request.url, p.request.method);
          if (!rule) {
            await this.conn.send("Fetch.continueRequest", { requestId: p.requestId });
            return;
          }
          if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
          const act = effectiveAction(rule, Math.random());
          if (act === "fulfill") await this.conn.send("Fetch.fulfillRequest", { ...buildFulfillParams(p.requestId, rule) });
          else if (act === "fail") await this.conn.send("Fetch.failRequest", { requestId: p.requestId, errorReason: rule.errorReason ?? "Failed" });
          else await this.conn.send("Fetch.continueRequest", { requestId: p.requestId });
        })
        .catch(() => undefined);
    });
    return async () => {
      off();
      await this.conn.send("Fetch.disable").catch(() => undefined);
    };
  }
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.tracker?.dispose();
    this.conn.close();
  }
}
/* ------------------------------- activity beacon ------------------------------- */

/**
 * The held connections that keep each beaconed tab's init script armed.
 *
 * MODULE SCOPE, matching recorder.ts / network_mock.ts, which hold long-lived
 * page connections the same way and for the same reason: the state belongs to
 * the PROCESS, not to a driver instance, and index.ts constructs exactly one
 * driver anyway. Under the CLI (one process per invocation) these die with the
 * process, which degrades the beacon to current-document-only — correct, since
 * a CLI process cannot hold anything across calls by construction.
 */
const beaconSessions = new BeaconSessions<PageConnection>((conn) => conn.close());

/** Beacon sessions are keyed by endpoint plus target id: a target id only means
 *  something inside one browser, and named endpoints are separate browsers. The
 *  default endpoint keeps the bare id. */
function beaconKey(targetId: string): string {
  const backend = chromeLeaseBackend(currentEndpoint());
  return backend === "chrome" ? targetId : `${backend}\u0000${targetId}`;
}

/**
 * A connection to one target by id, or undefined if the browser no longer has
 * it. The beacon paths' counterpart of client.ts's `openPage`, and deliberately
 * NOT that function: these three callers are gate-free by contract (see
 * ../driver.ts) and must not go through the lease gate `resolveTarget` applies.
 *
 * Transport-routed like `openPage`, for the same reason: on a browser-ws
 * endpoint the listing carries no per-target URL to dial.
 */
async function openTargetConn(targetId: string, opts: { timeoutMs?: number } = {}): Promise<PageConnection | undefined> {
  const hit = (await listTargets()).find((t) => t.id === targetId);
  if (!hit) return undefined;
  // Same marker openPage reads: no per-target URL means this endpoint serves
  // none, so the target is reached by session instead.
  if (!hit.webSocketDebuggerUrl) return openSession(targetId, opts).catch(() => undefined);
  return new CdpConnection(hit.webSocketDebuggerUrl, opts).connect().catch(() => undefined);
}

/**
 * Read the beacon over an existing connection.
 *
 * THREE-VALUED ON PURPOSE, because the caller has to tell two failures apart:
 * `null` is "the connection worked and the page has no beacon", `undefined` is
 * "this connection is dead". Collapsing them would make a socket that died with
 * its tab look exactly like a live tab nobody has touched, and the held session
 * would never be dropped or retried.
 */
async function readBeaconOver(conn: PageConnection): Promise<number | null | undefined> {
  try {
    const res = await conn.send<{ result: { value?: unknown } }>("Runtime.evaluate", {
      expression: BEACON_READ_EXPRESSION,
      returnByValue: true,
    });
    const value = res.result?.value;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return undefined;
  }
}

/**
 * Evaluate the renderer probe over an existing connection, bounded to
 * `timeoutMs`.
 *
 * NOT three-valued like readBeaconOver: a probe's whole job is "did it answer
 * in time", so a dead socket and a genuinely wedged renderer both collapse to
 * the same {responsive:false} — that IS the correct answer for both, since the
 * caller cannot drive either tab any faster than this already told it.
 */
async function probeOver(conn: PageConnection, timeoutMs: number): Promise<{ responsive: boolean; beaconTs: number | null }> {
  try {
    const res = await conn.send<{ result: { value?: unknown } }>(
      "Runtime.evaluate",
      { expression: RENDERER_PROBE_EXPRESSION, returnByValue: true },
      { timeoutMs },
    );
    const value = res.result?.value;
    if (Array.isArray(value) && value[0] === 1) {
      const ts = value[1];
      return { responsive: true, beaconTs: typeof ts === "number" && Number.isFinite(ts) ? ts : null };
    }
    return { responsive: false, beaconTs: null };
  } catch {
    return { responsive: false, beaconTs: null };
  }
}

/** The page targets (other than `exceptId`) whose document reads "visible" right now: the tab the
 *  user is looking at, per window. Each probe is bounded and failures count as not visible. */
async function visiblePageIds(conn: CdpConnection, exceptId: string): Promise<string[]> {
  const pages = (await listTargets()).filter((t) => t.type === "page" && t.id !== exceptId && !t.hidden).slice(0, 40);
  const seen = await Promise.all(pages.map(async (t) => {
    try {
      const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: t.id, flatten: true }, { timeoutMs: 1_000 });
      try {
        const r = await conn.send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true }, { timeoutMs: 500, sessionId });
        return r.result?.value === "visible" ? t.id : undefined;
      } finally {
        await conn.send("Target.detachFromTarget", { sessionId }, { timeoutMs: 1_000 }).catch(() => undefined);
      }
    } catch {
      return undefined;
    }
  }));
  return seen.filter((id): id is string => typeof id === "string");
}

/**
 * Raise `targetId` for a moment (CDP_HIDDEN_FORM_RAISE=1, ./hiddenForm.ts step 2). Records the tabs
 * that were visible first, and the returned restore activates them again; both moves run under
 * keepFrontApp, so on macOS the user's frontmost app is put back too.
 */
async function raiseBriefly(targetId: string): Promise<() => Promise<void>> {
  const conn = await openBrowser();
  try {
    const before = await visiblePageIds(conn, targetId);
    await keepFrontApp(() => conn.send("Target.activateTarget", { targetId }, { timeoutMs: 2_000 }));
    return async () => {
      try {
        await keepFrontApp(async () => {
          for (const id of before) await conn.send("Target.activateTarget", { targetId: id }, { timeoutMs: 2_000 }).catch(() => undefined);
        });
      } finally {
        conn.close();
      }
    };
  } catch (e) {
    conn.close();
    throw e;
  }
}

/* --------------------------------- BrowserDriver --------------------------------- */
// Runs fn on a throwaway browser-endpoint connection, always closing it.
async function withBrowserConn<T>(fn: (conn: CdpConnection) => Promise<T>): Promise<T> {
  const conn = await openBrowser();
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}
/**
 * Relabel a target-resolution failure as `no-such-target`, but ONLY when the
 * failure carries no type of its own.
 *
 * This used to relabel everything, and that was wrong in a way no unit test
 * caught, because the message text survived and the MCP surface reads message
 * text. resolveTarget is where the Chrome lease gate lives, so a
 * LeaseConflictError raised by assertLeaseOk came through here and lost its
 * class, its targetId and its holder, and came out coded `no-such-target`,
 * which tells a caller the selector matched nothing and it should stop. A lease
 * conflict is the one case where retrying, or going to fetch the token, is the
 * right move. readLease's deliberate rethrow on an UNREADABLE lease file was
 * mislabeled the same way, which is precisely the confusion that throw exists
 * to prevent. BiDi never had a blanket catch, so the two backends disagreed.
 *
 * The pass-through is by TYPE, not by an enumerated list of errors, so a typed
 * error added anywhere below this frame is protected without anyone having to
 * remember to come back here:
 *   - LeaseConflictError, named because it is the one the caller acts on;
 *   - anything carrying a STRING `code`, which covers every DriverError and
 *     every fs errno (an EACCES out of readLease reaches this frame).
 * CdpError's `code` is a NUMBER (a CDP protocol error code), so a genuine
 * "that target does not exist" from pickTarget still relabels, as it must.
 */
function noSuchTarget(e: unknown): never {
  if (e instanceof LeaseConflictError) throw e;
  if (typeof (e as { code?: unknown } | null | undefined)?.code === "string") throw e;
  throw driverError("no-such-target", e instanceof CdpError ? e.message : String(e));
}
/** Upper bound on waiting for a new tab to settle; see createSettledTarget. */
export const NEW_TARGET_SETTLE_MS = 2000;
const FIRST_COMMIT_POLL_MS = 100;

/**
 * Create a tab and return only once the browser has finished adopting it.
 *
 * Vivaldi wedges a tab that anything attaches to in the first few milliseconds
 * after Target.createTarget: the tab keeps an empty URL, its renderer never
 * answers again (Page.enable, Runtime.evaluate and runIfWaitingForDebugger all
 * time out), and only a manual reload recovers it. new_page{claim:true} hit this
 * every time, because the activity beacon attaches straight after creation.
 * Measured on Vivaldi 8.2 (Chromium 152): an attach at ~0ms wedged 5/5 tabs
 * (https and about:blank alike, page socket or flattened session alike); an
 * attach after the tab's first Target.targetInfoChanged loaded 5/5.
 *
 * So: discover targets, create, and wait for that first targetInfoChanged for
 * this id, capped at NEW_TARGET_SETTLE_MS. The listener is registered BEFORE
 * createTarget because the event can beat the command's response. A browser
 * that never sends the event costs at most the cap, never a failure.
 *
 * The tab opens with background:true unless opts.focus is true: a tab the
 * toolkit opens must not switch the user's visible tab or take keyboard focus.
 * Without the flag Chromium (Vivaldi included) foregrounds every new tab.
 *
 * opts.hidden (the CDP_HIDDEN_TABS path, see ./hiddenTabs.ts) sends {background:true,
 * hidden:true} instead and skips keepFrontApp: a hidden target activates nothing, so there is no
 * front app to put back. A hidden target emits its first targetInfoChanged like any other
 * (measured ~46ms on Vivaldi 156), so the settle wait is unchanged. Without opts.hidden the
 * params are exactly what they were before hidden tabs existed.
 *
 * opts.onCreated runs as soon as the id is known, before the front app is put back. Its `ready`
 * resolves at the first targetInfoChanged, when attaching is safe, and rejects without one. Its
 * `ageMs` is an upper bound on how long ago the tab's first document can have been committed: the
 * browser sends that event at the first commit, and messages arrive in order, so a command answered
 * before the event proves that nothing was committed when the command was sent.
 */
export async function createSettledTarget(
  conn: Pick<CdpConnection, "send" | "on">,
  url: string,
  settleMs = NEW_TARGET_SETTLE_MS,
  opts: { focus?: boolean; hidden?: boolean; onCreated?: (id: string, ready: Promise<void>, ageMs: () => number) => void } = {},
): Promise<string> {
  const changed = new Set<string>();
  let id = "";
  let wake: (() => void) | undefined;
  let asking: ReturnType<typeof setInterval> | undefined;
  const ready = Promise.withResolvers<void>();
  ready.promise.catch(() => undefined); // nobody may be waiting for it
  const off = conn.on("Target.targetInfoChanged", (params) => {
    const t = (params as { targetInfo?: { targetId?: string } }).targetInfo?.targetId;
    if (!t) return;
    changed.add(t);
    if (t === id) {
      ready.resolve();
      clearInterval(asking);
      wake?.();
    }
  });
  try {
    await conn.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
    const hidden = opts.hidden === true;
    const params = hidden ? { url, background: true, hidden: true } : { url, background: opts.focus !== true };
    const create = async () => {
      const now = () => ({ mono: performance.now(), wall: Date.now() });
      let empty = now();
      // The larger of the two: the monotonic clock can stand still while the machine sleeps.
      const ageMs = () => Math.max(performance.now() - empty.mono, Math.abs(Date.now() - empty.wall));
      const res = await conn.send<{ targetId: string }>("Target.createTarget", params);
      id = res.targetId;
      if (id) {
        if (changed.has(id)) ready.resolve();
        if (opts.onCreated) {
          opts.onCreated(id, ready.promise, ageMs);
          asking = setInterval(() => {
            const sent = now();
            void conn.send("Target.getTargetInfo", { targetId: id })
              .then(() => { if (!changed.has(id)) empty = sent; }, () => undefined);
          }, FIRST_COMMIT_POLL_MS);
          if (changed.has(id)) clearInterval(asking);
        }
      }
      return res;
    };
    // A background createTarget still brings the browser app forward on macOS: put the user's app back.
    // A hidden one does not, and a foreground one is meant to.
    const { targetId } = opts.focus === true || hidden ? await create() : await keepFrontApp(create);
    if (!targetId) throw driverError("page-error", "Target.createTarget returned no targetId");
    if (!changed.has(targetId)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, settleMs);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    return targetId;
  } finally {
    clearInterval(asking);
    ready.reject(new Error("the tab did not settle"));
    off();
  }
}
/**
 * Hidden tabs are on: this is the long-lived MCP server AND either CDP_HIDDEN_TABS=always, or it is
 * unset (auto) and the browser's quirks call for them (Vivaldi, ./browserKind.ts, #38). Under the
 * one-shot CLI a hidden tab would die with the process that created it at exit, so the CLI keeps
 * the visible path whatever the env says, the same carve-out requireLease makes (../leases.ts).
 * A failed detection means no hidden tabs, the behavior before detection existed.
 */
export async function hiddenTabsEnabled(): Promise<boolean> {
  if (!isLongLivedProcess()) return false;
  const mode = hiddenTabsMode();
  if (mode !== "auto") return mode === "always";
  return (await detectBrowser())?.quirks.hiddenTabs === true;
}

/** The current endpoint's hidden-tab owner, created on first use. */
function currentHiddenOwner(): HiddenTabOwner {
  return hiddenTabOwner(currentEndpoint().base, () => ({
    connect: () => openBrowser(),
    createSettled: (conn, url, opts) => createSettledTarget(conn, url, NEW_TARGET_SETTLE_MS, { ...opts, onCreated: watchFirstDocument }),
  }));
}

/** The current endpoint's owner when `id` is one of its live hidden tabs. Never creates one. */
function hiddenOwnerOf(id: string): HiddenTabOwner | undefined {
  const owner = existingHiddenTabOwner(currentEndpoint().base);
  return owner?.has(id) ? owner : undefined;
}

class CdpBrowserDriver implements BrowserDriver {
  readonly scheme = "cdp";
  readonly lifetime: LifetimeModel = "per-call";
  readonly capabilities = CDP_CAPABILITIES;
  readonly uidStability: UidStability = "browser-node";
  readonly snapshotFidelity = "accessibility-tree" as const;
  // Copied verbatim from src/tools/pages.ts `listPages`: "all" toggles the type filter, and
  // "type" rides on every returned entry (both were dropped by the earlier generic mapping).
  async listPages(opts?: { all?: boolean }): Promise<PageInfo[]> {
    const targets = await listTargets();
    const filtered = opts?.all ? targets : targets.filter((t) => t.type === "page");
    // `hidden` is set by listTargets on this process's hidden tabs only (./hiddenTabs.ts).
    return filtered.map((t) => ({ id: t.id, url: t.url, title: t.title, type: t.type, ...(t.hidden ? { hidden: true } : {}) }));
  }
  async newPage(url?: string, opts?: { focus?: boolean }): Promise<PageInfo> {
    // Hidden tabs (MCP server only; Vivaldi by detection, or CDP_HIDDEN_TABS=always): a hidden target
    // on the held owner connection, which never brings the browser app forward. focus:true keeps the
    // visible path below, and so does a chrome:// page, which can crash the browser in a hidden
    // target (#29). Both are checked first, so they never pay for detection.
    if (opts?.focus !== true && !crashesHiddenTab(url ?? "") && await hiddenTabsEnabled()) {
      const id = await currentHiddenOwner().create(url ?? "about:blank");
      return { id, url: url ?? "about:blank", title: "", hidden: true };
    }
    return withBrowserConn(async (conn) => {
      const targetId = await createSettledTarget(conn, url ?? "about:blank", NEW_TARGET_SETTLE_MS, {
        focus: opts?.focus === true,
        ...(opts?.focus === true ? {} : { onCreated: watchFirstDocument }),
      });
      return { id: targetId, url: url ?? "about:blank", title: "" };
    });
  }
  firstDocument(id: string): Promise<string | undefined> {
    return takeFirstDocument(id);
  }
  /** Copied verbatim from src/tools/pages.ts `closePage`: the actual `success` field is
   *  propagated (defaulting true only when the response omits it, matching newer Chromium
   *  builds), never hardcoded. */
  async closePage(id: string): Promise<{ success: boolean }> {
    // A hidden tab is closed over its owner (closing it raises nothing, so no keepFrontApp).
    // Checked regardless of the env, so a tab opened before the env changed still closes cleanly.
    const owner = hiddenOwnerOf(id);
    if (owner) {
      const res = await owner.close(id);
      if (res.success) beaconSessions.drop(beaconKey(id));
      return res;
    }
    return withBrowserConn(async (conn) => {
      // Closing a tab also brings the browser app forward on macOS (measured): put the user's app back.
      const res = await keepFrontApp(() => conn.send<{ success?: boolean }>("Target.closeTarget", { targetId: id }));
      // Opportunistic, not load-bearing: the beacon socket dies with the tab
      // anyway, and readBeaconOver's dead-connection branch would drop it on the
      // next read. Dropping it here just avoids holding a corpse until then.
      if (res.success !== false) beaconSessions.drop(beaconKey(id));
      return { success: res.success ?? true };
    });
  }
  async closePageRespectingBeforeUnload(id: string): Promise<GuardedCloseResult> {
    return this.guardedClose(id, () => closeRespectingBeforeUnload(id));
  }
  async closePageIfUntouched(id: string, documentId: string): Promise<GuardedCloseResult> {
    const why = await whyKept(id, documentId);
    if (why) return { success: false, status: "kept", reason: why };
    return this.guardedClose(id, () => closeRespectingBeforeUnload(id, (send) => whyKeptNow(send, id, documentId)));
  }
  private async guardedClose(id: string, close: () => Promise<GuardedCloseResult>): Promise<GuardedCloseResult> {
    const result = await (hiddenOwnerOf(id) ? close() : keepFrontApp(close));
    if (result.success) beaconSessions.drop(beaconKey(id));
    return result;
  }
  /**
   * On a hidden tab this REVEALS rather than activates: Target.activateTarget and
   * Page.bringToFront return ok on a hidden target and show nothing (measured), so it cannot be
   * brought forward in place. Instead its current URL opens in a new VISIBLE, foreground tab (the
   * flash is the point: the caller asked to show it), then the hidden tab is closed, and the new
   * tab's id is returned with `revealedFrom` naming the old one. In-page state that a URL does
   * not carry (form input, scroll, sessionStorage, a POST result) does not survive the move.
   */
  async activatePage(id: string): Promise<PageInfo> {
    const target = await resolveTarget(id).catch(noSuchTarget);
    const owner = hiddenOwnerOf(target.id);
    if (owner) {
      const url = target.url || "about:blank";
      const newId = await withBrowserConn((conn) => createSettledTarget(conn, url, NEW_TARGET_SETTLE_MS, { focus: true }));
      await owner.close(target.id).catch(() => undefined);
      beaconSessions.drop(beaconKey(target.id));
      return { id: newId, url, title: target.title, revealedFrom: target.id };
    }
    await withBrowserConn((conn) => conn.send("Target.activateTarget", { targetId: target.id }));
    return { id: target.id, url: target.url, title: target.title };
  }
  /**
   * Capability "worker.targets". Resolution and the wake live in ./workers.ts;
   * this is the driver-shaped door onto them.
   *
   * The catch is noSuchTarget for the same reason page() uses it: a genuine
   * "nothing matched" is a CdpError (numeric code) and must surface as a
   * `no-such-target` DriverError, while a typed error from underneath — a lease
   * conflict, an fs errno — passes through with its class intact. The teaching
   * text in the miss message is the CdpError's message and survives relabeling.
   */
  async resolveWorkerTarget(selector: string, opts: { wake: boolean }): Promise<PageInfo> {
    const target = await resolveWorkerSelector(selector, opts).catch(noSuchTarget);
    return { id: target.id, url: target.url, title: target.title, type: target.type };
  }
  async page(selector: TargetSelector): Promise<PageDriver> {
    const { conn, target } = await openPageForCall(selector).catch(noSuchTarget);
    // Deliberately NOT enabling ANY domain here (previously eagerly enabled Page+Runtime on every
    // acquisition, which is exactly the "no eager domain enabling" policy violation this migration
    // fixed: click/hover/drag/fill/etc never enabled any domain under the legacy tools/input.ts,
    // so a Chrome click through this driver must not either). Every domain is enabled lazily by
    // the PageDriver method that actually needs it, matching each legacy tool's own timing.
    return new CdpPageDriver(conn, target, this);
  }

  /**
   * Install the activity beacon, and HOLD the connection that keeps it armed.
   *
   * The held socket is the whole mechanism, not an optimization. Chrome clears
   * Page.addScriptToEvaluateOnNewDocument registrations when the client that
   * made them disconnects (verified against Chrome 151.0.7922.109: install,
   * disconnect, reconnect, navigate, and the script does not run). This driver's
   * lifetime is "per-call", so without a held connection the beacon would cover
   * the current document and vanish on the person's next navigation — the
   * single most common thing they do. See BeaconSessions in ../activity.ts for
   * the bound on how many are held and what is lost when one is evicted.
   *
   * Both legs are needed and neither is redundant:
   * addScriptToEvaluateOnNewDocument arms every FUTURE document, and the
   * Runtime.evaluate arms the one already loaded, which the former never
   * retroactively touches. The script itself is idempotent, so re-installing
   * into a document that already has it adds no second set of listeners.
   */
  async installActivityBeacon(targetId: string): Promise<boolean> {
    const key = beaconKey(targetId);
    const held = beaconSessions.get(key);
    if (held) {
      const rearmed = await held
        .send("Runtime.evaluate", { expression: BEACON_SOURCE, returnByValue: true })
        .then(() => true)
        .catch(() => false);
      if (rearmed) return true;
      // The socket is gone (tab closed, browser restarted): fall through and
      // build a fresh one rather than reporting a beacon that is not there.
      beaconSessions.drop(key);
    }
    const conn = await openTargetConn(targetId).catch(() => undefined);
    if (!conn) return false;
    try {
      await conn.send("Page.enable");
      await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: BEACON_SOURCE });
      await conn.send("Runtime.evaluate", { expression: BEACON_SOURCE, returnByValue: true });
    } catch {
      conn.close();
      return false;
    }
    beaconSessions.set(key, conn);
    return true;
  }

  /**
   * Read the beacon, gate-free (see the declaration in ../driver.ts for why that
   * is required rather than convenient).
   *
   * Prefers the held session, which costs no new socket, and falls back to a
   * throwaway connection so a tab whose beacon session was EVICTED — or one
   * beaconed by a previous server process and never re-claimed by this one —
   * still answers. That fallback is what makes the read work at all under the
   * CLI, which holds nothing.
   */
  async readActivityBeacon(targetId: string): Promise<number | null> {
    const key = beaconKey(targetId);
    const held = beaconSessions.get(key);
    if (held) {
      const value = await readBeaconOver(held);
      if (value !== undefined) return value;
      beaconSessions.drop(key);
    }
    const conn = await openTargetConn(targetId).catch(() => undefined);
    if (!conn) return null;
    try {
      return (await readBeaconOver(conn)) ?? null;
    } finally {
      conn.close();
    }
  }

  /**
   * Bounded liveness probe, gate-free like readActivityBeacon (see ../driver.ts).
   *
   * PREFERS THE HELD BEACON SESSION when one exists — no new socket, and it is
   * exactly the connection the beacon's init script is already registered on.
   * Falls back to a FRESH, throwaway connection, itself capped at `timeoutMs`,
   * for a tab this process never beaconed.
   *
   * Deliberately ONE attempt, never held-then-retry the way
   * installActivityBeacon/readActivityBeacon are: those retry because losing a
   * held socket is a correctness problem worth routing around, but a probe
   * that failed already IS the answer this call exists to produce — retrying
   * would let one wedged tab cost the listing two timeouts instead of one.
   */
  async probeRenderer(targetId: string, timeoutMs: number = RENDERER_PROBE_TIMEOUT_MS): Promise<{ responsive: boolean; beaconTs: number | null }> {
    const held = beaconSessions.get(beaconKey(targetId));
    if (held) return probeOver(held, timeoutMs);
    const conn = await openTargetConn(targetId, { timeoutMs }).catch(() => undefined);
    if (!conn) return { responsive: false, beaconTs: null };
    try {
      return await probeOver(conn, timeoutMs);
    } finally {
      conn.close();
    }
  }

  /** One held browser socket per endpoint reporting popups (./popupWatch.ts), closed by dispose(). */
  async watchPopups(onPopup: (childId: string, openerId: string) => void): Promise<void> {
    await popupWatcher(currentEndpoint().base, () => ({ connect: () => openBrowser() })).start(onPopup);
  }
  /** Closes every held beacon connection. dispose() is the MCP server's shutdown
   *  path and the CLI's exit path; a tool must never call it (see ../driver.ts). */
  async dispose(): Promise<void> {
    beaconSessions.clear();
    disposePopupWatchers();
    // Hidden tabs die with their owner anyway; closing them first is explicit and bounded.
    await disposeHiddenTabs();
  }
}
/** Construct the CDP implementation of the frozen Driver contract. */
export function createCdpDriver(): BrowserDriver { return new CdpBrowserDriver(); }
export { CdpBrowserDriver, CdpPageDriver };
/* ------------------------------------------------------------------------------
 * CDP methods/domains used: Target.createTarget/closeTarget/activateTarget, plus
 * Target.attachToTarget, targetDestroyed and Emulation.setDeviceMetricsOverride on the hidden-tab
 * owner (./hiddenTabs.ts); Page.enable/
 * navigate/reload/getFrameTree/loadEventFired/domContentEventFired/frameStoppedLoading/
 * captureScreenshot/getLayoutMetrics/javascriptDialogOpening/handleJavaScriptDialog/
 * addScriptToEvaluateOnNewDocument (the activity beacon, see ../activity.ts);
 * Runtime.enable/evaluate/callFunctionOn/consoleAPICalled; Accessibility.enable/getFullAXTree;
 * DOM.resolveNode (via resolveUid)/describeNode/performSearch/getSearchResults/
 * discardSearchResults/scrollIntoViewIfNeeded/getBoxModel/setFileInputFiles/getDocument;
 * Input.dispatchMouseEvent/dispatchKeyEvent/insertText; Emulation.setDeviceMetricsOverride/
 * clearDeviceMetricsOverride/setUserAgentOverride/setCPUThrottlingRate/setEmulatedMedia;
 * Network.enable/disable/emulateNetworkConditions/getResponseBody/requestWillBeSent/
 * responseReceived; Fetch.enable/disable/requestPaused/fulfillRequest/failRequest/
 * continueRequest; Inspector.detached.
 * Parity/behavior notes:
 *   - locate.text/locate.xpath ARE implemented (searchLocate, via DOM.performSearch) and ARE
 *     declared in CDP_CAPABILITIES.
 *   - network.responseBodyPostHoc is NOT declared: Network is enabled lazily (only by
 *     startBodyCapture / emulate's networkConditions branch), never eagerly by page(), so a
 *     body is only readable for a request that occurred after something armed capture first.
 *     That is arming by another name, not "not armed in advance".
 *   - screenshot.scale rides clip.scale, so a scaled no-clip capture has to synthesize the clip
 *     Page.captureScreenshot otherwise infers (contentClip, off Page.getLayoutMetrics — measured
 *     to be the same picture as fullPage, because captureBeyondViewport is always true here).
 *     Output px is ceil(cssPx * scale * devicePixelRatio) — the ratio multiplies in, measured —
 *     and anything past 16384 px a side is refused BEFORE the call, because Chrome's own answer
 *     there is either a hang or an error naming no dimension (see MAX_ENCODED_SIDE_PX).
 *   - screenshot.renderSize rides Emulation.setDeviceMetricsOverride, applied before ANYTHING is
 *     measured (a narrower viewport reflows the document, so the content rect, the element box and
 *     the encode guard must all be read after it) and undone on every exit path. Restore re-applies
 *     the record ../driver.ts's writeViewportRecord kept, never a bare clear: measured,
 *     Emulation.clearDeviceMetricsOverride is a NO-OP for an override another session set, and once
 *     this session sets one it reverts to the REAL device — so clearing would silently destroy a
 *     caller's earlier emulate. NOT a Chrome-only capability: the BiDi driver declares it too.
 *   - The encode guard is deliberately NOT conditioned on scale, since 1.9.2: a scale-1 fullPage at
 *     a narrow render size reflowed a page from 2880 to 10800 css px tall and wedged the tab. And a
 *     wedge is not recoverable by the restore — the per-command timeout is client-side only, so
 *     Chrome's capture is still running and re-resizes the page after the restore lands (measured
 *     with CDP_TIMEOUT_MS=8000: the restore SUCCEEDED and the tab was still 420x10800). The
 *     pre-flight refusal is the only real protection; an already-wedged tab is recovered by an
 *     explicit emulate{width,height}, verified.
 *   - screenshot.tile rides the same clip primitive, sent once per band with clip.y walked down the
 *     document in CSS px (measured: clip.y/clip.height are CSS px at every scale), the bands piped
 *     into ../png.ts's streaming stitcher by the tool layer. Page.getLayoutMetrics is now fetched on
 *     EVERY capture, including the plain default one, because the projection is what decides one
 *     shot vs bands vs refusal — and because the plain path was the one place the encode guard could
 *     not run, which made a plain take_screenshot of a long page a tab-wedger with no flags set.
 *     Vertical only: a projection too WIDE is refused by name, since PNG scanline concatenation
 *     cannot join columns.
 * ---------------------------------------------------------------------------- */
