/**
 * Live smoke for a sign-in page that draws nothing while its tab is hidden (src/cdp/hiddenForm.ts).
 *
 * THE FIXTURE stands in for a visibility-gated identity-provider login page: it draws its form
 * from a requestAnimationFrame scheduled only while document.visibilityState is "visible", so in
 * a background tab it stays blank. Four checks, each printing one labeled verdict:
 *   1. take_snapshot on that page in a background tab lists the username textbox and reports
 *      hiddenForm {drawn:true}            (fails before the fix: no textbox, no hint)
 *   2. fill {selector:"#username"} on a fresh blank background copy succeeds  (fails before: not found)
 *   3. control: the same page in a VISIBLE tab snapshots with its textbox and NO hiddenForm field
 *   4. control: a hidden page that never draws a form gets hiddenForm {drawn:false} with a hint
 *
 * SAFETY: run through test/hidden-form-smoke.sh, which starts a THROWAWAY headless browser (its own
 * --user-data-dir and port, --use-mock-keychain --password-store=basic) and stops it in an EXIT
 * trap. Never the everyday browser. CDP_BASE is read at import time, hence the dynamic import.
 */
declare const Bun: {
  serve(opts: { port: number; fetch(req: Request): Response | Promise<Response> }): { port: number; stop(closeActiveConnections?: boolean): void };
};

const LOGIN_PAGE = `<!doctype html><title>Sign in</title><body><main id="root"></main><script>
  function draw() {
    if (document.visibilityState !== "visible" || document.getElementById("username")) return;
    requestAnimationFrame(function () {
      document.getElementById("root").innerHTML =
        '<form><label for="username">Username</label><input id="username" name="username" autocomplete="username">' +
        '<label for="password">Password</label><input id="password" type="password"><button type="submit">Next</button></form>';
    });
  }
  document.addEventListener("visibilitychange", draw);
  draw();
</script>`;

const NO_FORM_PAGE = `<!doctype html><title>Plain</title><body><p>Nothing to fill here.</p>`;
const ARTICLE_PAGE = `<!doctype html><title>Article</title><body><article>${"A long read with plenty of text and no form at all. ".repeat(20)}</article>`;

let failures = 0;
function verdict(label: string, pass: boolean, detail: unknown): void {
  console.log(`${pass ? "PASS" : "FAIL"} ${label}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  if (!pass) failures++;
}

async function main(): Promise<void> {
  if (!process.env.CDP_BASE) throw new Error("CDP_BASE is not set: run test/hidden-form-smoke.sh");
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const body = path === "/plain" ? NO_FORM_PAGE : path === "/article" ? ARTICLE_PAGE : LOGIN_PAGE;
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const { TOOLS } = await import("../src/index.ts");
    type Fn = (a: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const newPage = TOOLS.new_page as unknown as Fn;
    const snapshot = TOOLS.take_snapshot as unknown as Fn;
    const fill = TOOLS.fill as unknown as Fn;
    const evaluate = TOOLS.evaluate_script as unknown as Fn;
    const idOf = (r: Record<string, unknown>) => String(r.targetId ?? r.id);
    const open = async (path: string, focus: boolean) => {
      const id = idOf(await newPage({ url: `${origin}${path}`, ...(focus ? { focus: true } : {}) }));
      for (let i = 0; i < 100; i++) {
        const r = await evaluate({ target: id, expression: "location.pathname + ' ' + document.readyState" }).catch(() => ({}));
        if (r === `${path} complete`) return id;
        await new Promise((res) => setTimeout(res, 50));
      }
      const last = await evaluate({ target: id, expression: "location.href + ' ' + document.readyState" }).catch((e) => String(e));
      throw new Error(`${path} never loaded in ${id}: ${JSON.stringify(last)}`);
    };
    const visibility = async (id: string) => {
      const r = await evaluate({ target: id, expression: "document.visibilityState" });
      return String(r);
    };

    // 1. snapshot on a blank background sign-in page
    const a = await open("/login", false);
    const visA = await visibility(a);
    const s1 = await snapshot({ target: a });
    const text1 = String(s1.snapshot);
    const hf1 = s1.hiddenForm as { drawn?: boolean; via?: string; hint?: string } | undefined;
    verdict("1 background tab really hidden before the call", visA === "hidden", visA);
    verdict("1 snapshot lists the username textbox", /textbox "Username"/.test(text1), text1.split("\n").slice(0, 8).join(" | "));
    verdict("1 snapshot reports hiddenForm drawn:true with a hint", hf1?.drawn === true && typeof hf1?.hint === "string", hf1 ?? "no hiddenForm field");

    // 2. fill on a fresh blank background copy, by selector, no snapshot first
    const b = await open("/login", false);
    let fillOut: unknown;
    let fillOk = false;
    try {
      fillOut = await fill({ target: b, selector: "#username", value: "test-user" });
      const v = await evaluate({ target: b, expression: "document.getElementById('username').value" });
      fillOk = (v as unknown) === "test-user";
    } catch (e) {
      fillOut = (e as Error).message;
    }
    verdict("2 fill #username lands on a blank background page", fillOk, fillOut);

    // 3. control: a visible tab draws on its own, and no hiddenForm field appears
    const c = await open("/login", true);
    const visC = await visibility(c);
    // A visible page draws on its next frame without any help; give it that frame before the snapshot.
    for (let i = 0; i < 40 && (await evaluate({ target: c, expression: "!!document.getElementById('username')" })) as unknown !== true; i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    const s3 = await snapshot({ target: c });
    verdict("3 control: visible tab reads visible", visC === "visible", visC);
    verdict("3 control: visible tab snapshot has the textbox and no hiddenForm",
      /textbox "Username"/.test(String(s3.snapshot)) && !("hiddenForm" in s3), { hiddenForm: s3.hiddenForm ?? null });

    // 4. control: a hidden page with no form at all is reported, not wedged
    const d = await open("/plain", false);
    const t0 = Date.now();
    const s4 = await snapshot({ target: d });
    const hf4 = s4.hiddenForm as { drawn?: boolean; hint?: string } | undefined;
    verdict("4 control: never-drawing hidden page gets drawn:false and a hint naming the fix",
      hf4?.drawn === false && /select_page/.test(hf4?.hint ?? ""), { ms: Date.now() - t0, hiddenForm: hf4 ?? null });

    // 5. control: a hidden content page (plenty of text, no form) is left alone and costs no wait
    const e = await open("/article", false);
    const t1 = Date.now();
    const s5 = await snapshot({ target: e });
    const ms5 = Date.now() - t1;
    verdict("5 control: hidden content page gets no hiddenForm and no wait", !("hiddenForm" in s5) && ms5 < 1000, { ms: ms5, hiddenForm: s5.hiddenForm ?? null });
  } finally {
    server.stop(true);
  }
  console.log(failures === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("SMOKE ERROR", e);
  process.exit(2);
});
