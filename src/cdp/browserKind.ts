/**
 * Which Chromium browser is on the other end of the endpoint, and the quirks that follow (#38).
 *
 * WHY NOT /json/version. Vivaldi does not name itself there. Measured on Vivaldi 8.3 (macOS,
 * 2026-12-16), headless and headed alike: `Browser` is "Chrome/156.0.8078.151" and the User-Agent
 * has no "Vivaldi" token (headless says HeadlessChrome). Helium 0.22 says "Chrome/159.0.8154.58".
 * The product string tells the two apart only by Chromium version, which proves nothing.
 *
 * WHAT DOES. Vivaldi draws its own window with a built-in extension, and the target list always
 * carries it: `app` targets chrome-extension://mpognobbkildjkofajifpdfhcoklimli/window.html and
 * main.html, plus its service and shared workers. Seen on Vivaldi 8.3 headless (two launches) and on
 * a headed everyday profile; never on Helium (two launches: only `page` and `background_page`).
 *
 * CACHE. One answer per endpoint per browser run, keyed on /json/version's webSocketDebuggerUrl,
 * whose uuid changes on every browser start (measured), so a different browser started on the same
 * port is detected again. A failed detection is not cached and means "no quirks", the behavior
 * before detection existed.
 *
 * CDP_BROWSER=vivaldi|chromium overrides detection, for a browser whose fingerprint changes.
 */
import { browserWsUrl, listTargets } from "../client.ts";
import { currentEndpoint } from "../endpoints.ts";

export type BrowserName = "vivaldi" | "chromium";

export interface BrowserQuirks {
  /** A background Target.createTarget brings the browser app to the front, so the MCP server opens
   *  hidden tabs unless CDP_HIDDEN_TABS says otherwise (./hiddenTabs.ts). */
  hiddenTabs: boolean;
  /** chrome.tabGroups makes real groups. Vivaldi answers with an id but keeps its own tab stacks. */
  tabGroups: boolean;
}

export interface DetectedBrowser {
  name: BrowserName;
  /** How it was decided: the Vivaldi UI extension, the CDP_BROWSER override, or neither. */
  via: "ui-extension" | "env" | "default";
  quirks: BrowserQuirks;
}

/** The extension Vivaldi draws its window with. Its id is fixed across installs. */
export const VIVALDI_UI_EXTENSION_ID = "mpognobbkildjkofajifpdfhcoklimli";
const VIVALDI_UI_PREFIX = `chrome-extension://${VIVALDI_UI_EXTENSION_ID}/`;

const QUIRKS: Record<BrowserName, BrowserQuirks> = {
  vivaldi: { hiddenTabs: true, tabGroups: false },
  chromium: { hiddenTabs: false, tabGroups: true },
};

/** Display name for messages. */
export function browserLabel(name: BrowserName): string {
  return name === "vivaldi" ? "Vivaldi" : "Chromium";
}

/** CDP_BROWSER, when it names a known browser. Anything else (unset, auto, junk) means detect. */
function browserOverride(): BrowserName | undefined {
  const v = (process.env.CDP_BROWSER ?? "").trim().toLowerCase();
  return v === "vivaldi" || v === "chromium" ? v : undefined;
}

/** Pure: name the browser from its target list. */
export function classifyBrowser(targets: ReadonlyArray<{ url?: string }>): DetectedBrowser {
  const vivaldi = targets.some((t) => typeof t.url === "string" && t.url.startsWith(VIVALDI_UI_PREFIX));
  return vivaldi
    ? { name: "vivaldi", via: "ui-extension", quirks: QUIRKS.vivaldi }
    : { name: "chromium", via: "default", quirks: QUIRKS.chromium };
}

export interface DetectDeps {
  /** A key that changes when the browser restarts: /json/version's webSocketDebuggerUrl. */
  runKey(): Promise<string>;
  targets(): Promise<ReadonlyArray<{ url?: string }>>;
  /** Cache scope, the endpoint's base URL. */
  scope(): string;
}

const defaultDeps: DetectDeps = {
  runKey: () => browserWsUrl(),
  targets: () => listTargets(),
  scope: () => currentEndpoint().base,
};

/** scope -> { key, answer } for the browser run last seen on that endpoint. */
const cache = new Map<string, { key: string; answer: DetectedBrowser }>();

/** Forget every cached answer (tests). */
export function resetBrowserDetection(): void {
  cache.clear();
}

/**
 * The browser on the current endpoint. Never throws: a failure answers undefined, which callers read
 * as "no quirks", and is not cached, so the next call tries again.
 */
export async function detectBrowser(deps: DetectDeps = defaultDeps): Promise<DetectedBrowser | undefined> {
  const forced = browserOverride();
  if (forced) return { name: forced, via: "env", quirks: QUIRKS[forced] };
  try {
    const scope = deps.scope();
    const key = await deps.runKey();
    const hit = cache.get(scope);
    if (hit && hit.key === key) return hit.answer;
    const answer = classifyBrowser(await deps.targets());
    cache.set(scope, { key, answer });
    return answer;
  } catch {
    return undefined;
  }
}
