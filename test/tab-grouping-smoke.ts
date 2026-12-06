/**
 * Live smoke for opt-in tab grouping (#30) against a real Chromium. NOT part of `bun test`.
 *
 *   CDP_BASE=http://127.0.0.1:9566 CDP_ARTIFACT_DIR=$(mktemp -d) bun run tab-grouping:smoke
 *
 * Use a scratch browser (its own --user-data-dir): the run installs the helper extension. It opens
 * and closes its own tabs. Prints one labeled verdict per assertion and exits non-zero on any FAIL.
 */
import { createCdpDriver } from "../src/cdp/driver.ts";
import { readOrigin } from "../src/origins.ts";
import { newPage, selectPage } from "../src/shared-tools.ts";
import { groupingSettled, tabsMovedOut } from "../src/tabGrouping.ts";
import { evaluateScript } from "../src/tools/evaluate.ts";
import { HELPER_EXTENSION_ID, listTabGroups, ungroupTabs } from "../src/tools/tab-groups.ts";

process.env.CDP_TAB_GROUPS = "1";
process.env.CDP_TAB_GROUP_PERSON = "Smoke reader";
const lane = `smoke-${Date.now()}`;
const driver = createCdpDriver();
const opened: string[] = [];
let failed = 0;
function verdict(label: string, ok: boolean, detail?: unknown): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
}
const open = async (focus = false) => {
  const r = await newPage(driver, { url: "about:blank", label: lane, focus });
  opened.push(r.targetId);
  return r.targetId;
};
const group = async (id: string) => (await readOrigin("chrome", id))?.group;
const activeTabs = async () => {
  await listTabGroups(); // installs or wakes the helper
  const r = await evaluateScript({
    target: `worker:${HELPER_EXTENSION_ID}`,
    expression: "chrome.tabs.query({active:true}).then((t) => t.map((x) => x.id).sort().join())",
  } as Parameters<typeof evaluateScript>[0]);
  return JSON.stringify(r);
};

try {
  const before = await activeTabs();
  const [a, b] = await Promise.all([open(), open()]);
  await groupingSettled(10_000);
  verdict("two background tabs join the lane's group", (await group(a)) === lane && (await group(b)) === lane);
  const same = (await listTabGroups()).windows.flatMap((w) => w.groups).filter((g) => g.title === lane);
  verdict("and it is one group", same.length === 1 && same[0]!.tabs.length === 2, same.map((g) => g.tabs.length));
  const after = await activeTabs();
  verdict("the active tab did not change", before === after, { before, after });
  await ungroupTabs({ targetIds: [b] });
  const out = await tabsMovedOut([{ targetId: a, group: lane }, { targetId: b, group: lane }]);
  verdict("a tab taken out of the group is told apart", out.has(b) && !out.has(a));
  await selectPage(driver, { target: a, focus: true });
  await groupingSettled(10_000);
  verdict("a shown tab moves to the person's group", (await group(a)) === "Smoke reader");
  verdict("control: showing it does change the active tab", (await activeTabs()) !== after);
} finally {
  for (const id of opened) await driver.closePage(id).catch(() => undefined);
}
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
