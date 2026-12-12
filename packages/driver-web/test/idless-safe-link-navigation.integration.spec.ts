import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/web-driver.js";
import { observeSafeFocusedLinkDocumentFailure } from "../src/safe-link-navigation-diagnostics.js";

type Variant = "idless" | "idful" | "duplicate" | "hidden" | "unsafe" | "redirect"
  | "background" | "auth";

async function fixture(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const page = (status: number, content: string) => response.writeHead(status, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    }).end(content);
    if (path === "/guide") { page(404, "<main>Missing</main>"); return; }
    if (path === "/healthy") { page(200, "<main>Guide loaded</main>"); return; }
    if (path === "/auth/login") {
      page(200, '<!doctype html><html><body><a href="/guide">Private guide</a><script>document.querySelector("a").focus()</script></body></html>');
      return;
    }
    if (path === "/go") { response.writeHead(302, { location: "/guide" }).end(); return; }
    const variant = path.slice("/start/".length) as Variant;
    const destination = variant === "unsafe" ? "/auth/login" : variant === "redirect" ? "/go" : "/guide";
    const attrs = variant === "idful" ? 'id="unique-source"'
      : variant === "hidden" ? 'style="display:none"' : "";
    const duplicate = variant === "duplicate"
      ? '<a href="/guide">A second link with the same literal href</a>' : "";
    const xhr = variant === "background"
      ? '<script>fetch("/guide").catch(()=>{});</script>' : "";
    page(200, `<!doctype html><html lang="en"><title>Help</title><body>
      <nav><a ${attrs} href="${destination}">Read our private client guide</a>${duplicate}</nav>
      ${xhr}<script>
        document.querySelector("nav a").focus();
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture not listening");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

test("ordinary idless unique focused safe anchor emits only hashed REVIEW for real HTTP404", async () => {
  const app = await fixture();
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 50, quietWindowMs: 30, timeoutMs: 700 },
  });
  try {
    for (const variant of ["idless", "idful"] as const) {
      await driver.launch({ id: variant, launchUri: `${app.origin}/start/${variant}` });
      const observer = await observeSafeFocusedLinkDocumentFailure(driver.getPage());
      expect(observer, variant).not.toBeNull();
      if (observer === null) continue;
      try {
        const outcome = (await driver.press("SELECT")).outcome;
        expect(outcome).toBe("applied");
        const witness = observer.finish({ key: "SELECT", outcome });
        expect(witness?.classification).toBe("review");
        expect(witness?.status).toBe(404);
        expect(witness?.reproduction).toBe("unavailable");
        expect(witness?.sourceStableId).toEqual(variant === "idful"
          ? "unique-source" : expect.stringMatching(/^link-[a-f0-9]{32}$/u));
        expect(JSON.stringify(witness)).not.toContain(app.origin);
        expect(JSON.stringify(witness)).not.toContain("/guide");
        expect(JSON.stringify(witness)).not.toContain("private client guide");
      } finally { observer.dispose(); }
    }
  } finally {
    await driver.close();
    await app.close();
  }
});

test("idless observer refuses duplicate, hidden, unsafe, redirect and background-only failures", async () => {
  const app = await fixture();
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 50, quietWindowMs: 30, timeoutMs: 700 },
  });
  try {
    for (const variant of ["duplicate", "hidden", "unsafe", "auth"] as const) {
      await driver.launch({ id: variant, launchUri: variant === "auth"
        ? `${app.origin}/auth/login` : `${app.origin}/start/${variant}` });
      expect(await observeSafeFocusedLinkDocumentFailure(driver.getPage()), variant).toBeNull();
    }
    for (const variant of ["redirect", "background"] as const) {
      await driver.launch({ id: variant, launchUri: `${app.origin}/start/${variant}` });
      const observer = await observeSafeFocusedLinkDocumentFailure(driver.getPage());
      expect(observer, variant).not.toBeNull();
      if (observer === null) continue;
      try {
        if (variant === "redirect") {
          const outcome = (await driver.press("SELECT")).outcome;
          expect(observer.finish({ key: "SELECT", outcome })).toBeNull();
        } else {
          expect(observer.finish({ key: "SELECT", outcome: "unsupported" })).toBeNull();
        }
      } finally { observer.dispose(); }
    }
  } finally {
    await driver.close();
    await app.close();
  }
});
