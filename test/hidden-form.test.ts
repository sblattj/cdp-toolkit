// A sign-in page that draws nothing while its tab is hidden (src/cdp/hiddenForm.ts): the flow,
// with fake probes. The live proof is test/hidden-form-smoke.sh.
import { afterEach, expect, test } from "bun:test";
import { drawHiddenForm, hiddenFormEnabled, hiddenFormRaiseAllowed, hiddenFormWaitMs, type HiddenFormProbe } from "../src/cdp/hiddenForm.ts";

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
