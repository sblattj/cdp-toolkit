/**
 * A sign-in page that draws nothing while its tab is hidden.
 *
 * THE FAILURE. Some identity-provider login pages render their form only once the page is
 * visible: they wait for `visibilitychange` to "visible", or draw from requestAnimationFrame,
 * which a hidden page never runs. In a background tab (new_page's default) or a hidden target
 * (CDP_HIDDEN_TABS=always) such a page loads and stays blank: take_snapshot sees no textbox and
 * fill fails on a selector that will never match, with nothing saying why.
 *
 * WHAT WAS MEASURED (headless Helium, Chromium 158; a fake page that draws its form from a rAF
 * scheduled only while document.visibilityState is "visible"):
 *   - background tab: visibilityState "hidden", no form. Emulation.setFocusEmulationEnabled
 *     {enabled:true} on the page session made it "visible" and the form drew in ~5ms. Turning
 *     the emulation off again put it back to "hidden" and the form STAYED drawn.
 *   - hidden target: the same, ~4ms. Target.activateTarget and Page.bringToFront did nothing
 *     there (still "hidden", no form), as ./hiddenTabs.ts already notes.
 *   - background tab, Target.activateTarget: "visible" and the form drew, but that raises the tab.
 *
 * THE FLOW (drawHiddenForm). Probe: the main document is "hidden", has no form control and next to no
 * text (BLANK_TEXT_MAX; a content page is left alone). Then
 *   1. emulate focus on this page only (no tab or window moves), wait for a control to appear,
 *      switch the emulation back off;
 *   2. still nothing, and the caller allowed it (CDP_HIDDEN_FORM_RAISE=1, not CDP_DENY_FOCUS, an
 *      ordinary tab, not a hidden target): raise the tab for a moment, wait, then put back the tab
 *      that was visible before (the driver's raise() does both, under keepFrontApp).
 * A report with a plain hint comes back either way, so the tool result names the cause and the fix.
 * A visible page, or a hidden page that already has controls, returns undefined: nothing happens.
 */

/** One probe of the main document. */
export interface HiddenFormProbe {
  visibility: string;
  /** Form controls in the document: inputs (not type=hidden), textareas, selects, buttons, editables. */
  controls: number;
  /** Length of the body's text (trimmed, capped): a page still waiting to draw has next to none. */
  textLength?: number;
}

/** A hidden page with more text than this is a content page, not a sign-in page waiting to draw:
 *  it is left alone, so snapshots of ordinary background pages cost one probe and nothing more. */
export const BLANK_TEXT_MAX = 300;

export type HiddenFormVia = "focus-emulation" | "bring-to-front" | "none";

/** Rides a tool result as `hiddenForm` when the page was hidden and blank. */
export interface HiddenFormReport {
  /** The form controls showed up (and were still there at the end). */
  drawn: boolean;
  /** What made them show up; "none" when nothing did. */
  via: HiddenFormVia;
  elapsedMs: number;
  hint: string;
}

/** The in-page probe. Counts controls in open shadow roots too, as many sign-in widgets use them. */
export const HIDDEN_FORM_PROBE_EXPRESSION =
  "(function(){var Q='input:not([type=hidden]),textarea,select,button,[contenteditable]:not([contenteditable=false])';" +
  "var n=0;var walk=function(root){n+=root.querySelectorAll(Q).length;var all=root.querySelectorAll('*');" +
  "for(var i=0;i<all.length&&i<5000;i++){if(all[i].shadowRoot)walk(all[i].shadowRoot);}};" +
  "try{walk(document);}catch(e){}" +
  "var t=0;try{t=(document.body?document.body.innerText||'':'').replace(/\\s+/g,' ').trim().length;}catch(e){}" +
  "return {visibility:document.visibilityState,controls:n,textLength:Math.min(t,100000)};})()";

const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** CDP_HIDDEN_FORM=0 turns the whole thing off (no probe, no emulation, no hint). Default on. */
export function hiddenFormEnabled(): boolean {
  const v = (process.env.CDP_HIDDEN_FORM ?? "").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(v);
}

/** CDP_HIDDEN_FORM_RAISE=1 allows step 2 (a brief raise). Default off: since 3.4.0 nothing raises a
 *  tab unless asked, and step 1 covers every case measured so far. */
export function hiddenFormRaiseAllowed(): boolean {
  return TRUTHY.has((process.env.CDP_HIDDEN_FORM_RAISE ?? "").trim().toLowerCase());
}

/** How long each step waits for a control to appear. CDP_HIDDEN_FORM_WAIT_MS, default 1500 (the
 *  measured draw took ~5ms; the rest is room for a page that fetches once it is visible). */
export function hiddenFormWaitMs(): number {
  const raw = Number(process.env.CDP_HIDDEN_FORM_WAIT_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 1_500;
}

/** Snapshot roles that mean "the page has a form control": a snapshot with any skips the probe. */
export const FORM_CONTROL_ROLES = new Set([
  "textbox", "searchbox", "combobox", "listbox", "button", "checkbox", "radio", "spinbutton", "slider", "switch",
]);

export interface DrawHiddenFormDeps {
  probe(): Promise<HiddenFormProbe | undefined>;
  setFocusEmulation(enabled: boolean): Promise<void>;
  /** Raise the tab; resolves to a function that puts the previous tab back. Absent when step 2 is
   *  not allowed (env off, CDP_DENY_FOCUS, a hidden target). */
  raise?: () => Promise<() => Promise<void>>;
  /** Why step 2 was skipped, for the hint ("CDP_HIDDEN_FORM_RAISE is off", "a hidden target"...). */
  raiseSkipped?: string;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const CAUSE =
  "This tab is hidden (document.visibilityState \"hidden\") and its page had drawn no form controls: " +
  "some sign-in pages (identity-provider login pages) only draw while the tab is visible.";

const SHOW_IT =
  "show the tab and retry: select_page {focus:true} (a hidden CDP_HIDDEN_TABS tab is reopened visible), " +
  "or open it with new_page {focus:true}";

export async function drawHiddenForm(deps: DrawHiddenFormDeps): Promise<HiddenFormReport | undefined> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = deps.waitMs ?? hiddenFormWaitMs();
  const pollMs = deps.pollMs ?? 50;
  const first = await deps.probe().catch(() => undefined);
  if (!first || first.visibility !== "hidden" || first.controls > 0 || (first.textLength ?? 0) > BLANK_TEXT_MAX) return undefined;
  const start = now();
  const waitForControls = async (): Promise<boolean> => {
    const until = now() + waitMs;
    for (;;) {
      const p = await deps.probe().catch(() => undefined);
      if (p && p.controls > 0) return true;
      if (now() >= until) return false;
      await sleep(pollMs);
    }
  };
  const stillThere = async (): Promise<boolean> => {
    const p = await deps.probe().catch(() => undefined);
    return !!p && p.controls > 0;
  };

  // Step 1: emulate focus on this page only.
  let drew = false;
  let emulated = false;
  try {
    await deps.setFocusEmulation(true);
    emulated = true;
    drew = await waitForControls();
  } catch {
    drew = false;
  } finally {
    if (emulated) await deps.setFocusEmulation(false).catch(() => undefined);
  }
  if (drew && (await stillThere())) {
    const ms = now() - start;
    return {
      drawn: true, via: "focus-emulation", elapsedMs: ms,
      hint: `${CAUSE} cdp-toolkit emulated focus on this page for a moment (Emulation.setFocusEmulationEnabled; ` +
        `no tab or window was raised) and the form drew in ${ms}ms; it stays drawn.`,
    };
  }
  const vanished = drew; // it drew while emulated, then went away once hidden again

  // Step 2: raise the tab briefly, then put the previous one back.
  if (deps.raise) {
    let restore: (() => Promise<void>) | undefined;
    let raised = false;
    try {
      restore = await deps.raise();
      raised = await waitForControls();
    } catch {
      raised = false;
    } finally {
      if (restore) await restore().catch(() => undefined);
    }
    if (raised && (await stillThere())) {
      const ms = now() - start;
      return {
        drawn: true, via: "bring-to-front", elapsedMs: ms,
        hint: `${CAUSE} Focus emulation did not draw it, so cdp-toolkit raised the tab for a moment ` +
          `(CDP_HIDDEN_FORM_RAISE=1), the form drew, and the tab that was visible before was put back (${ms}ms).`,
      };
    }
  }
  const ms = now() - start;
  const tried = vanished
    ? "cdp-toolkit emulated focus and the form drew, but it was gone again once the tab was hidden"
    : `cdp-toolkit emulated focus for ${waitMs}ms and it still drew nothing`;
  const raiseNote = deps.raise
    ? "; raising the tab briefly did not help either"
    : deps.raiseSkipped ? ` (no brief raise: ${deps.raiseSkipped})` : "";
  return { drawn: false, via: "none", elapsedMs: ms, hint: `${CAUSE} ${tried}${raiseNote}. To fix it, ${SHOW_IT}.` };
}
