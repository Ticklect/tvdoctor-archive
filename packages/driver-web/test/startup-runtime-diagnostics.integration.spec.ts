import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/web-driver.js";
import { captureInitialPageRuntimeFailure } from "../src/startup-runtime-diagnostics.js";

type Variant = "broken" | "healthy" | "late" | "console"
  | "action" | "multiple" | "redirect";

async function createFixture(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const variant = new URL(request.url ?? "/", "http://localhost").pathname.slice(1) as Variant;
    if (variant === "redirect") {
      response.writeHead(302, { Location: "/broken" }).end();
      return;
    }
    const script = variant === "broken"
      ? 'throw new TypeError("SECRET_API_KEY=top-secret startup");'
      : variant === "late"
        ? 'setTimeout(() => { throw new ReferenceError("SECRET_TIMER=not-startup"); }, 65);'
        : variant === "console"
          ? 'console.error("SECRET_CONSOLE=should-not-be-finding");'
          : variant === "action"
            ? 'document.addEventListener("keydown", (e) => { if (e.key === "Tab") throw new Error("SECRET_ACTION=not-startup"); });'
            : variant === "multiple"
              ? 'setTimeout(() => { throw new TypeError("SECRET_STARTUP_ONE"); }, 0); throw new Error("SECRET_STARTUP_TWO");'
              : "";
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(`<!doctype html><html><body><h1>App</h1>
        <button id="source">Explore</button>
        <script>${script}</script>
      </body></html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fixture server did not bind a TCP address");
  }
  return {
    base: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

test("records a real synchronous main-document startup exception without raw app data", async () => {
  const fixture = await createFixture();
  const driver = new PlaywrightWebDriver();
  let launchCount = 0;
  try {
    const observation = await captureInitialPageRuntimeFailure({
      launch: async (app) => { launchCount += 1; await driver.launch(app); },
      getPage: () => driver.getPage(),
      getLogSnapshot: (options) => driver.getLogSnapshot(options),
    }, { id: "startup-crash", launchUri: `${fixture.base}/broken` });
    expect(launchCount).toBe(1);
    expect(observation).toEqual({
      coverage: "initial-document",
      finding: {
        rule: "web.startup-uncaught-page-error",
        classification: "review",
        severity: "high",
        exceptionClass: "UncaughtPageError",
        count: 1,
        phase: "initial-document-bounded-delivery",
        evidence: "playwright-pageerror-in-initial-document-window",
        reproduction: "unavailable",
      },
    });
    const logs = await driver.getLogs();
    expect(logs.some((item) => item.source === "page-error")).toBe(true);
    const payload = JSON.stringify(observation);
    expect(payload).not.toContain("top-secret");
    expect(payload).not.toContain("SECRET_API_KEY");
    expect(payload).not.toContain(fixture.base);
    expect(payload).not.toContain("stack");
  } finally {
    await driver.close();
    await fixture.close();
  }
});

test("healthy, console-only, late timer, and interaction errors do not become startup findings", async () => {
  const fixture = await createFixture();
  const driver = new PlaywrightWebDriver();
  try {
    for (const variant of ["healthy", "console", "late", "action"] as const) {
      const result = await captureInitialPageRuntimeFailure(
        driver, { id: variant, launchUri: `${fixture.base}/${variant}` },
      );
      expect(result.finding, variant).toBeNull();
      expect(result.coverage, variant).toBe("initial-document");
      if (variant === "late") {
        await expect.poll(async () => (await driver.getLogs()).some(
          (item) => item.source === "page-error" && item.message.includes("SECRET_TIMER"),
        )).toBe(true);
      }
      if (variant === "action") {
        await driver.getPage().locator("#source").focus();
        await driver.press("TAB");
        expect((await driver.getLogs()).some(
          (item) => item.source === "page-error" && item.message.includes("SECRET_ACTION"),
        )).toBe(true);
        // The returned original startup result is immutable and cannot change
        // when the page subsequently throws during an unrelated key action.
        expect(result.finding).toBeNull();
      }
    }
  } finally {
    await driver.close();
    await fixture.close();
  }
});

test("redirects, multiple errors and invalid window policy do not fabricate a startup defect", async () => {
  const fixture = await createFixture();
  const driver = new PlaywrightWebDriver();
  try {
    const redirected = await captureInitialPageRuntimeFailure(
      driver, { id: "redirected", launchUri: `${fixture.base}/redirect` },
    );
    expect(redirected.finding).toBeNull();
    expect(redirected.coverage).toBe("inconclusive");

    const multiple = await captureInitialPageRuntimeFailure(
      driver, { id: "multiple", launchUri: `${fixture.base}/multiple` },
    );
    expect(multiple.finding).toBeNull();

    await expect(captureInitialPageRuntimeFailure(
      driver, { id: "invalid-window", launchUri: `${fixture.base}/broken` },
      { maxInitialDocumentMs: 0 },
    )).rejects.toThrow(/maxInitialDocumentMs/u);
  } finally {
    await driver.close();
    await fixture.close();
  }
});

test("forwards cancellation to exactly one existing launch without reporting a finding", async () => {
  const fixture = await createFixture();
  const controller = new AbortController();
  controller.abort(new Error("cancelled before launch"));
  const driver = new PlaywrightWebDriver();
  let launches = 0;
  try {
    await expect(captureInitialPageRuntimeFailure({
      launch: async (app, options) => {
        launches += 1;
        await driver.launch(app, options);
      },
      getPage: () => driver.getPage(),
      getLogSnapshot: (options) => driver.getLogSnapshot(options),
    }, { id: "cancelled", launchUri: `${fixture.base}/broken` }, {
      signal: controller.signal,
    })).rejects.toThrow("cancelled before launch");
    expect(launches).toBe(0);
  } finally {
    await driver.close();
    await fixture.close();
  }
});
