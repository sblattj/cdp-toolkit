/**
 * Live smoke for navigate_page and wait_for on a visibility-gated sign-in page (src/cdp/hiddenForm.ts).
 *
 * THE FIXTURE (/signin) stands in for an identity-provider sign-in page at sso.example.com: it draws
 * its header, footer and a language button at once, and fills its empty sign-in container only once
 * document.visibilityState is "visible". In a background tab it keeps more than 300 chars of text, a
 * button and an empty container, so the 3.15.1 blank-page probe skipped it.
 * /signin-second draws only the SECOND time it turns visible, so focus emulation (the first) does not
 * draw it and only the opt-in raise can: it proves that path and that the human's tab is put back.
 *
 * Each check prints one labeled verdict:
 *   1. navigate_page to /signin in a background tab: hiddenForm {drawn:true}, a hint naming
 *      CDP_HIDDEN_FORM_RAISE, and the username field is there afterwards
 *   2. wait_for "Username" on /signin opened by new_page (nothing drew it): found, with hiddenForm
 *   3. control: a hidden content page navigates with no hiddenForm
 *   4. control: a hidden long content page with an empty, rendered login placeholder: no hiddenForm
 *  4b. control: a short hidden status page ("OK", no form): no hiddenForm and no wait
 *  4c. control: a drawn button-only sign-in page (no text field) with empty, rendered decorative
 *      elements named login-bg-image / applogin-background: no hiddenForm and no wait
 *   5. without CDP_HIDDEN_FORM_RAISE, /signin-second: drawn:false, the hint names the env var, and
 *      the human's visible tab sees ZERO visibilitychange events (nothing was fronted)
 *   6. wait_for on /signin-second without the env var: the timeout error carries the hint
 *   7. with CDP_HIDDEN_FORM_RAISE=1, /signin-second: drawn via bring-to-front, and the human's tab
 *      went hidden then visible again and reads visible at the end (put back)
 *
 * SAFETY: run through test/visibility-gated-nav-smoke.sh, which starts a THROWAWAY headless browser
 * (its own --user-data-dir and port, --use-mock-keychain --password-store=basic) and stops it in an
 * EXIT trap. Never the everyday browser. CDP_BASE is read at import time, hence the dynamic import.
 */
declare const Bun: {
  serve(opts: { port: number; fetch(req: Request): Response | Promise<Response> }): { port: number; stop(closeActiveConnections?: boolean): void };
};

const HEADER =
  `<header><h1>sso.example.com</h1><p>${"Sign in to your organization account to continue to the requested application. ".repeat(4)}</p>` +
  `<button type="button" id="lang">English</button></header>`;
const FOOTER = `<footer><p>${"Privacy policy. Terms of use. Help and support for sign-in problems. ".repeat(3)}</p></footer>`;
const FORM =
  "'<form><label for=\"username\">Username</label><input id=\"username\" name=\"identifier\" autocomplete=\"username\">" +
  "<button type=\"submit\">Next</button></form>'";

/** draws when visible; `nth` = which visible turn draws it (1 = the first). */
const signinPage = (nth: number) => `<!doctype html><title>Sign in - sso.example.com</title><body>${HEADER}
<main><div id="sign-in-container" class="sign-in-widget"></div></main>${FOOTER}<script>
  var seen = 0;
  function check() {
    if (document.visibilityState !== "visible") return;
    seen++;
    if (seen >= ${nth} && !document.getElementById("username")) document.getElementById("sign-in-container").innerHTML = ${FORM};
  }
  document.addEventListener("visibilitychange", check);
  check();
</script>`;

const ARTICLE_PAGE = `<!doctype html><title>Article</title><body><article>${"A long read with plenty of text and no form at all. ".repeat(20)}</article>`;
const ARTICLE_WITH_LOGIN_PLACEHOLDER =
  `<!doctype html><title>News</title><body><nav><div class="login-slot"></div></nav><article>` +
  `${"A long news article with plenty of text and an unused, empty login slot in its nav bar. ".repeat(40)}</article>`;
/** The human's tab: records every visibilitychange so a front of another tab can be seen. */
const DRAWN_WITH_DECOR =
  "<!doctype html><title>Sign in</title><body>" +
  "<div id='login-bg-image' class='login-bg-image' style='width:100%;height:40px'></div>" +
  "<div class='applogin-background' style='width:100%;height:20px'></div>" +
  "<main><h1>sso.example.com</h1><p>Choose how to verify</p><button>Use a security key</button><button>Get a push</button></main>";

const HUMAN_PAGE = `<!doctype html><title>Human tab</title><body><p>The tab a person is reading.</p><script>
  window.__vc = [];
  document.addEventListener("visibilitychange", function () { window.__vc.push(document.visibilityState); });
</script>`;

let failures = 0;
function verdict(label: string, pass: boolean, detail: unknown): void {
  console.log(`${pass ? "PASS" : "FAIL"} ${label}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  if (!pass) failures++;
}

type HF = { drawn?: boolean; via?: string; hint?: string } | undefined;

async function main(): Promise<void> {
  if (!process.env.CDP_BASE) throw new Error("CDP_BASE is not set: run test/visibility-gated-nav-smoke.sh");
  delete process.env.CDP_HIDDEN_FORM_RAISE;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const body =
        path === "/signin" ? signinPage(1)
        : path === "/signin-second" ? signinPage(2)
        : path === "/article" ? ARTICLE_PAGE
        : path === "/news" ? ARTICLE_WITH_LOGIN_PLACEHOLDER
        : path === "/human" ? HUMAN_PAGE
        : path === "/drawn-bg" ? DRAWN_WITH_DECOR
        : path === "/status" ? "<!doctype html><title>Status</title><body><p>OK</p>"
        : "<!doctype html><title>blank</title>";
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const { TOOLS } = await import("../src/index.ts");
    type Fn = (a: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const newPage = TOOLS.new_page as unknown as Fn;
    const navigate = TOOLS.navigate_page as unknown as Fn;
    const waitFor = TOOLS.wait_for as unknown as Fn;
    const evaluate = TOOLS.evaluate_script as unknown as Fn;
    const idOf = (r: Record<string, unknown>) => String(r.targetId ?? r.id);
    const ev = async (id: string, expression: string): Promise<unknown> => evaluate({ target: id, expression });
    const settle = async (id: string, path: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await ev(id, "location.pathname + ' ' + document.readyState").catch(() => "")) === `${path} complete`) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`${path} never loaded in ${id}`);
    };
    /** A settled background tab on a served blank page, ready for navigate_page. */
    const bg = async () => {
      const id = idOf(await newPage({ url: `${origin}/blank` }));
      await settle(id, "/blank");
      return id;
    };

    // Warm-up: the first navigate_page in a fresh headless profile can come back net::ERR_ABORTED
    // (seen at base too, unrelated to this check), so one throwaway navigation goes first.
    const warm = await bg();
    await navigate({ target: warm, url: `${origin}/article` }).catch(() => navigate({ target: warm, url: `${origin}/article` }));

    const human = idOf(await newPage({ url: `${origin}/human`, focus: true }));
    await settle(human, "/human");
    verdict("0 human tab is the visible one", (await ev(human, "document.visibilityState")) === "visible", await ev(human, "document.visibilityState"));

    // 1. navigate_page to a gated sign-in page in a background tab
    const a = await bg();
    const n1 = await navigate({ target: a, url: `${origin}/signin` });
    const hf1 = n1.hiddenForm as HF;
    const has1 = await ev(a, "!!document.getElementById('username')");
    verdict("1 navigate_page reports hiddenForm drawn:true", hf1?.drawn === true, hf1 ?? "no hiddenForm field");
    verdict("1 the hint names CDP_HIDDEN_FORM_RAISE", /CDP_HIDDEN_FORM_RAISE/.test(hf1?.hint ?? ""), hf1?.hint ?? "");
    verdict("1 the username field is there after navigate_page", has1 === true, has1);
    verdict("1 the tab is still a background tab", (await ev(a, "document.visibilityState")) === "hidden", await ev(a, "document.visibilityState"));

    // 2. wait_for on a gated page nothing has drawn yet
    const b = idOf(await newPage({ url: `${origin}/signin` }));
    await settle(b, "/signin");
    const pre2 = await ev(b, "!!document.getElementById('username')");
    let w2: Record<string, unknown> | string;
    try { w2 = await waitFor({ target: b, text: "Username", timeoutMs: 4000 }); } catch (e) { w2 = (e as Error).message; }
    verdict("2 before wait_for the form is not drawn", pre2 === false, pre2);
    verdict("2 wait_for finds the text and reports hiddenForm", typeof w2 === "object" && w2.found === true && (w2.hiddenForm as HF)?.drawn === true, w2);

    // 3. control: hidden content page
    const c = await bg();
    const t3 = Date.now();
    const n3 = await navigate({ target: c, url: `${origin}/article` });
    verdict("3 control: hidden content page gets no hiddenForm", !("hiddenForm" in n3), { ms: Date.now() - t3, hiddenForm: n3.hiddenForm ?? null });

    // 4. control: long content page with an empty, rendered login placeholder
    const d = await bg();
    const n4 = await navigate({ target: d, url: `${origin}/news` });
    verdict("4 control: content page with an empty login placeholder gets no hiddenForm", !("hiddenForm" in n4), n4.hiddenForm ?? null);

    // 4b. control: a short hidden page with no form and no sign-in container (a status page)
    const d2 = await bg();
    const t4b = Date.now();
    const n4b = await navigate({ target: d2, url: `${origin}/status` });
    const ms4b = Date.now() - t4b;
    verdict("4b control: short status page gets no hiddenForm and no wait", !("hiddenForm" in n4b) && ms4b < 1000, { ms: ms4b, hiddenForm: n4b.hiddenForm ?? null });

    // 4c. control: a drawn button-only sign-in page whose empty decorative divs match the name pattern
    const d3 = await bg();
    const t4c = Date.now();
    const n4c = await navigate({ target: d3, url: `${origin}/drawn-bg` });
    const ms4c = Date.now() - t4c;
    verdict("4c control: drawn page with empty login-bg/background decor gets no hiddenForm and no wait", !("hiddenForm" in n4c) && ms4c < 1000, { ms: ms4c, hiddenForm: n4c.hiddenForm ?? null });

    // 5. no env var: the second-visible page is never fronted
    await ev(human, "window.__vc = [], 0");
    const e = await bg();
    const n5 = await navigate({ target: e, url: `${origin}/signin-second` });
    const hf5 = n5.hiddenForm as HF;
    const vc5 = await ev(human, "window.__vc");
    verdict("5 no env var: drawn:false via none", hf5?.drawn === false && hf5?.via === "none", hf5 ?? null);
    verdict("5 no env var: the hint names CDP_HIDDEN_FORM_RAISE", /CDP_HIDDEN_FORM_RAISE=1/.test(hf5?.hint ?? ""), hf5?.hint ?? "");
    verdict("5 no env var: the human tab saw no visibilitychange (nothing fronted)", Array.isArray(vc5) && vc5.length === 0, vc5);

    // 6. no env var: wait_for times out with the hint
    const f = idOf(await newPage({ url: `${origin}/signin-second` }));
    await settle(f, "/signin-second");
    let msg6 = "";
    try { await waitFor({ target: f, text: "Username", timeoutMs: 1500 }); msg6 = "found (unexpected)"; } catch (err) { msg6 = (err as Error).message; }
    verdict("6 no env var: wait_for timeout carries the hint naming CDP_HIDDEN_FORM_RAISE", /not found within/.test(msg6) && /CDP_HIDDEN_FORM_RAISE=1/.test(msg6), msg6);

    // 7. opt-in: raise briefly, then put the human's tab back
    process.env.CDP_HIDDEN_FORM_RAISE = "1";
    await ev(human, "window.__vc = [], 0");
    const g = await bg();
    const n7 = await navigate({ target: g, url: `${origin}/signin-second` });
    delete process.env.CDP_HIDDEN_FORM_RAISE;
    const hf7 = n7.hiddenForm as HF;
    const vc7 = (await ev(human, "window.__vc")) as string[];
    const humanVis = await ev(human, "document.visibilityState");
    const gVis = await ev(g, "document.visibilityState");
    const has7 = await ev(g, "!!document.getElementById('username')");
    verdict("7 opt-in: drawn via bring-to-front", hf7?.drawn === true && hf7?.via === "bring-to-front", hf7 ?? null);
    verdict("7 opt-in: the form is there", has7 === true, has7);
    verdict("7 opt-in: the human tab went hidden then visible (fronted, then put back)", JSON.stringify(vc7) === JSON.stringify(["hidden", "visible"]), vc7);
    verdict("7 opt-in: the human tab is visible at the end, the sign-in tab hidden", humanVis === "visible" && gVis === "hidden", { humanVis, gVis });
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

export {};
