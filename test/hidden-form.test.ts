// A sign-in page that draws nothing while its tab is hidden (src/cdp/hiddenForm.ts): the flow,
// with fake probes. The live proof is test/hidden-form-smoke.sh.
import { afterEach, expect, test } from "bun:test";
import { drawHiddenForm, hiddenFormEnabled, hiddenFormRaiseAllowed, hiddenFormWaitMs, isDrawn, isVisibilityGated, type HiddenFormProbe } from "../src/cdp/hiddenForm.ts";

/** A fake page: `drawsWhen` decides whether controls exist given the current emulation/raise state. */
function fakePage(o: { visibility?: string; controls?: number; textLength?: number; drawsWhen?: "emulated" | "raised" | "never" | "emulated-only-while-on" }) {
  const calls: string[] = [];
  let emulated = false;
  let raised = false;
  let drawn = (o.controls ?? 0) > 0;
  let clock = 0;
  const deps = {
    calls,
    probe: async (): Promise<HiddenFormProbe> => {
      if (o.drawsWhen === "emulated" && emulated) drawn = true;
      if (o.drawsWhen === "raised" && raised) drawn = true;
      const live = o.drawsWhen === "emulated-only-while-on" ? emulated : drawn;
      return { visibility: o.visibility ?? "hidden", controls: live ? Math.max(1, o.controls ?? 0) : 0, textLength: o.textLength ?? 0 };
    },
    setFocusEmulation: async (on: boolean) => { calls.push(`emulate:${on}`); emulated = on; },
    raise: async () => { calls.push("raise"); raised = true; return async () => { calls.push("restore"); raised = false; }; },
    waitMs: 200,
    pollMs: 50,
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
  };
  return deps;
}

afterEach(() => {
  delete process.env.CDP_HIDDEN_FORM;
  delete process.env.CDP_HIDDEN_FORM_RAISE;
  delete process.env.CDP_HIDDEN_FORM_WAIT_MS;
});

test("a visible page, or a hidden one that has controls or real text, is left alone", async () => {
  for (const o of [{ visibility: "visible" }, { controls: 2 }, { textLength: 5000 }]) {
    const p = fakePage(o);
    expect(await drawHiddenForm(p)).toBeUndefined();
    expect(p.calls).toEqual([]);
  }
});

test("focus emulation draws it: drawn via focus-emulation, emulation switched back off, no raise", async () => {
  const p = fakePage({ drawsWhen: "emulated" });
  const r = await drawHiddenForm(p);
  expect(r?.drawn).toBe(true);
  expect(r?.via).toBe("focus-emulation");
  expect(r?.hint).toContain("only draw while the tab is visible");
  expect(p.calls).toEqual(["emulate:true", "emulate:false"]);
});

test("emulation does not draw it: the opt-in raise does, and the previous tab is put back", async () => {
  const p = fakePage({ drawsWhen: "raised" });
  const r = await drawHiddenForm(p);
  expect(r?.drawn).toBe(true);
  expect(r?.via).toBe("bring-to-front");
  expect(p.calls).toEqual(["emulate:true", "emulate:false", "raise", "restore"]);
});

test("nothing draws it: drawn:false, the restore still ran, the hint names the fix", async () => {
  const p = fakePage({ drawsWhen: "never" });
  const r = await drawHiddenForm(p);
  expect(r).toMatchObject({ drawn: false, via: "none" });
  expect(r?.hint).toContain("select_page {focus:true}");
  expect(r?.hint).toContain("raising the tab briefly did not help");
  expect(p.calls).toEqual(["emulate:true", "emulate:false", "raise", "restore"]);
});

test("without a raise the hint says why it was skipped", async () => {
  const p = fakePage({ drawsWhen: "never" });
  const r = await drawHiddenForm({ ...p, raise: undefined, raiseSkipped: "CDP_HIDDEN_FORM_RAISE=1 is not set" });
  expect(r?.drawn).toBe(false);
  expect(r?.hint).toContain("no brief raise: CDP_HIDDEN_FORM_RAISE=1 is not set");
  expect(p.calls).toEqual(["emulate:true", "emulate:false"]);
});

test("a form that vanishes once hidden again is not reported as drawn", async () => {
  const p = fakePage({ drawsWhen: "emulated-only-while-on" });
  const r = await drawHiddenForm({ ...p, raise: undefined });
  expect(r?.drawn).toBe(false);
  expect(r?.hint).toContain("gone again once the tab was hidden");
});

test("a failing emulation command never strands the page and still reports", async () => {
  const p = fakePage({ drawsWhen: "never" });
  const r = await drawHiddenForm({ ...p, raise: undefined, setFocusEmulation: async () => { throw new Error("boom"); } });
  expect(r?.drawn).toBe(false);
});

test("env switches: on by default, CDP_HIDDEN_FORM=0 off; raise off by default; wait default 1500", () => {
  expect(hiddenFormEnabled()).toBe(true);
  process.env.CDP_HIDDEN_FORM = "0";
  expect(hiddenFormEnabled()).toBe(false);
  expect(hiddenFormRaiseAllowed()).toBe(false);
  process.env.CDP_HIDDEN_FORM_RAISE = "1";
  expect(hiddenFormRaiseAllowed()).toBe(true);
  expect(hiddenFormWaitMs()).toBe(1500);
  process.env.CDP_HIDDEN_FORM_WAIT_MS = "250";
  expect(hiddenFormWaitMs()).toBe(250);
});

/* An empty sign-in container: the page shows its header and footer (text, a language button) at
 * once and fills the sign-in widget only once the tab is visible. */
function containerPage(drawsWhen: "emulated" | "raised" | "never") {
  const calls: string[] = [];
  let emulated = false, raised = false, drawn = false, clock = 0;
  return {
    calls,
    probe: async (): Promise<HiddenFormProbe> => {
      if (drawsWhen === "emulated" && emulated) drawn = true;
      if (drawsWhen === "raised" && raised) drawn = true;
      return drawn
        ? { visibility: "hidden", controls: 3, textLength: 900, textInputs: 1, emptySignIn: false }
        : { visibility: "hidden", controls: 1, textLength: 800, textInputs: 0, emptySignIn: true };
    },
    setFocusEmulation: async (on: boolean) => { calls.push(`emulate:${on}`); emulated = on; },
    raise: async () => { calls.push("raise"); raised = true; return async () => { calls.push("restore"); raised = false; }; },
    waitMs: 200, pollMs: 50, now: () => clock, sleep: async (ms: number) => { clock += ms; },
  };
}

test("gate: a hidden page with header text, a button and an empty sign-in container is a candidate", () => {
  expect(isVisibilityGated({ visibility: "hidden", controls: 1, textLength: 800, textInputs: 0, emptySignIn: true })).toBe(true);
  // At 3.15.1 this page was skipped: it has a control and more than 300 chars of text.
  expect(isVisibilityGated({ visibility: "hidden", controls: 1, textLength: 800, textInputs: 0 })).toBe(false);
});

test("gate controls: visible, a drawn text field, or a long content page with an empty login placeholder are left alone", () => {
  expect(isVisibilityGated({ visibility: "visible", controls: 0, textLength: 0, emptySignIn: true })).toBe(false);
  expect(isVisibilityGated({ visibility: "hidden", controls: 2, textLength: 50, textInputs: 1, emptySignIn: true })).toBe(false);
  expect(isVisibilityGated({ visibility: "hidden", controls: 4, textLength: 12_000, textInputs: 0, emptySignIn: true })).toBe(false);
  expect(isVisibilityGated(undefined)).toBe(false);
});

test("drawn: a header button alone is not a drawn form while the sign-in container is still empty", () => {
  expect(isDrawn({ visibility: "hidden", controls: 1, emptySignIn: true, textInputs: 0 })).toBe(false);
  expect(isDrawn({ visibility: "hidden", controls: 1, emptySignIn: false })).toBe(true);
  expect(isDrawn({ visibility: "hidden", controls: 1, emptySignIn: true, textInputs: 1 })).toBe(true);
});

test("container page: focus emulation fills it, and the hint names the raise opt-in", async () => {
  const p = containerPage("emulated");
  const r = await drawHiddenForm({ ...p, raise: undefined, raiseSkipped: "CDP_HIDDEN_FORM_RAISE=1 is not set" });
  expect(r).toMatchObject({ drawn: true, via: "focus-emulation" });
  expect(r?.hint).toContain("CDP_HIDDEN_FORM_RAISE=1");
  expect(p.calls).toEqual(["emulate:true", "emulate:false"]);
});

test("container page: emulation does not fill it, the opt-in raise does, the previous tab is put back", async () => {
  const p = containerPage("raised");
  const r = await drawHiddenForm(p);
  expect(r).toMatchObject({ drawn: true, via: "bring-to-front" });
  expect(p.calls).toEqual(["emulate:true", "emulate:false", "raise", "restore"]);
});

test("container page without the opt-in: never raised, drawn:false, the hint names CDP_HIDDEN_FORM_RAISE", async () => {
  const p = containerPage("raised");
  const r = await drawHiddenForm({ ...p, raise: undefined, raiseSkipped: "CDP_HIDDEN_FORM_RAISE=1 is not set" });
  expect(r).toMatchObject({ drawn: false, via: "none" });
  expect(r?.hint).toContain("CDP_HIDDEN_FORM_RAISE=1 lets cdp-toolkit raise the tab");
  expect(p.calls).not.toContain("raise");
});

test("strict gate (navigate_page, wait_for): a short page with no form is left alone; an empty body or an empty sign-in container is not", () => {
  const shortPage = { visibility: "hidden", controls: 0, textLength: 2, textInputs: 0, emptySignIn: false };
  expect(isVisibilityGated(shortPage)).toBe(true);
  expect(isVisibilityGated(shortPage, true)).toBe(false);
  expect(isVisibilityGated({ ...shortPage, textLength: 0 }, true)).toBe(true);
  expect(isVisibilityGated({ visibility: "hidden", controls: 1, textLength: 800, textInputs: 0, emptySignIn: true }, true)).toBe(true);
});

test("strict drawHiddenForm on a short form-less page: no probe beyond the first, no emulation", async () => {
  const p = fakePage({ drawsWhen: "never", textLength: 2 });
  expect(await drawHiddenForm({ ...p, strict: true })).toBeUndefined();
  expect(p.calls).toEqual([]);
});
