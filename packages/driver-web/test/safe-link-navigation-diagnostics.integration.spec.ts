import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/web-driver.js";
import { observeSafeFocusedLinkDocumentFailure } from "../src/safe-link-navigation-diagnostics.js";

type LinkFixture = "missing" | "gone" | "server" | "ok" | "forbidden" | "redirect" | "xhr"
  | "unsafe" | "cross" | "query" | "hidden" | "download" | "wrong-target"
  | "form" | "new-window" | "unsafe-source" | "encoded-query"
  | "role-button" | "menu-trigger" | "transparent" | "offscreen";

async function fixtureServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const state = (status: number, html: string) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    };
    if (path === "/missing") { state(404, "<h1>Not Found</h1>"); return; }
    if (path === "/gone") { state(410, "<h1>Gone</h1>"); return; }
    if (path === "/server") { state(503, "<h1>Unavailable</h1>"); return; }
    if (path === "/ok") { state(200, "<h1>Available</h1>"); return; }
    if (path === "/forbidden") { state(403, "<h1>Forbidden</h1>"); return; }
    if (path === "/redirect") {
      res.writeHead(302, { Location: "/missing" }); res.end(); return;
    }
    if (!path.startsWith("/start/") && path !== "/account/delete") {
      state(404, "<h1>Unknown fixture</h1>"); return;
    }
    const variant = (path === "/account/delete" ? "unsafe-source"
      : path.slice("/start/".length)) as LinkFixture;
    let href = variant === "gone" ? "/gone" : variant === "server" ? "/server"
      : variant === "forbidden" ? "/forbidden"
      : variant === "ok" || variant === "xhr" || variant === "wrong-target" ? "/ok"
      : variant === "redirect" ? "/redirect"
      : variant === "unsafe" ? "/account/delete"
      : variant === "cross" ? "https://example.com/missing"
      : variant === "query" ? "/missing?secret=token"
      : variant === "encoded-query" ? "/missing%3Ftoken"
      : "/missing";
    if (!href.startsWith("/")) href = href.replaceAll("&", "&amp;");
    const attrs = variant === "hidden" ? 'style="display:none"'
      : variant === "download" ? "download"
      : variant === "new-window" ? 'target="_blank"'
      : variant === "role-button" ? 'role="button"'
      : variant === "menu-trigger" ? 'aria-haspopup="menu"'
      : variant === "transparent" ? 'style="opacity:0"'
      : variant === "offscreen" ? 'style="position:absolute; left:-9999px"' : "";
    const opening = variant === "form" ? "<form>" : "";
    const closing = variant === "form" ? "</form>" : "";
    const script = variant === "xhr"
      ? 'source.addEventListener("keydown", e => { if(e.key==="Enter") { e.preventDefault(); fetch("/server"); } });'
      : variant === "wrong-target"
        ? 'source.addEventListener("keydown", e => { if(e.key==="Enter") { e.preventDefault(); location.href="/missing"; } });'
        : "";
    state(200, `<!doctype html><html><body>
      ${opening}<a id="source" href="${href}" ${attrs}>Read details</a>${closing}
      <script>
        const source = document.getElementById("source");
        source.focus();
        ${script}
      </script></body></html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing bound fixture port");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: async () => { server.close(); await once(server, "close"); },
  };
}

async function runLinkFixture(
  origin: string, variant: LinkFixture,
) {
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 50, quietWindowMs: 30, timeoutMs: 700 },
  });
  await driver.launch({
    id: `link-${variant}`,
    launchUri: variant === "unsafe-source" ? `${origin}/account/delete` : `${origin}/start/${variant}`,
  });
  try {
    const observer = await observeSafeFocusedLinkDocumentFailure(driver.getPage());
    if (observer === null) return { eligible: false, outcome: null, finding: null };
    try {
      const outcome = (await driver.press("SELECT")).outcome;
      const finding = observer.finish({ key: "SELECT", outcome });
      expect(observer.finish({ key: "SELECT", outcome })).toBeNull();
      return { eligible: true, outcome, finding };
    } finally {
      observer.dispose();
    }
  } finally {
    await driver.close();
  }
}

test("real Chromium keyboard navigation captures main-document 404, 410 and 5xx only", async () => {
  const fixture = await fixtureServer();
  try {
    for (const [variant, status] of [
      ["missing", 404], ["gone", 410], ["server", 503],
    ] as const) {
      const result = await runLinkFixture(fixture.origin, variant);
      expect(result.eligible).toBe(true);
      expect(result.outcome).toBe("applied");
      expect(result.finding).toEqual({
        rule: "web.safe-link-document-failure",
        classification: "review", severity: "high",
        sourceStableId: "source", action: "SELECT", status,
        evidence: "main-frame-get-document-http-error", reproduction: "unavailable",
      });
      expect(JSON.stringify(result.finding)).not.toContain(fixture.origin);
    }
  } finally {
    await fixture.close();
  }
});

test("real Chromium declines healthy/redirected links and background failed fetch", async () => {
  const fixture = await fixtureServer();
  try {
    for (const variant of ["ok", "forbidden", "redirect", "xhr", "wrong-target"] as const) {
      const result = await runLinkFixture(fixture.origin, variant);
      expect(result.eligible).toBe(true);
      expect(result.finding).toBeNull();
    }
  } finally {
    await fixture.close();
  }
});

test("real Chromium never arms unsafe link destinations or hidden/download links", async () => {
  const fixture = await fixtureServer();
  try {
    for (const variant of ["unsafe", "cross", "query", "encoded-query",
      "hidden", "download", "form", "new-window", "unsafe-source",
      "role-button", "menu-trigger", "transparent", "offscreen"] as const) {
      const result = await runLinkFixture(fixture.origin, variant);
      expect(result.eligible).toBe(false);
      expect(result.finding).toBeNull();
    }
  } finally {
    await fixture.close();
  }
});
