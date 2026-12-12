import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  captureSpaRouteHealthOriginal, hashExpectedSpaMainText, verifySpaRouteHealth,
  type SpaRouteHealthBrowser, type SpaRouteHealthBrowserFactory,
  type SpaRouteHealthConfig, type SpaRouteHealthDocument,
  type SpaRouteHealthObservation,
} from "../src/spa-route-health.js";

const origin = "http://127.0.0.1:46199";
const source = `${origin}/workspace`;
const destination = `${origin}/library`;
const main = "Library records The repaired library includes accessible records, stable navigation and detailed project activity.";
const config: SpaRouteHealthConfig = {
  baseUrl: origin, sourcePath: "/workspace", destinationPath: "/library",
  linkName: "Open library", heading: "Library records",
  expectedMainTextSha256: hashExpectedSpaMainText(main),
};
const folders: string[] = [];
afterEach(async () => {
  for (const root of folders.splice(0)) await rm(root, { recursive: true, force: true });
});
async function sandbox(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-spa-route-health-"));
  folders.push(root);
  return root;
}

function doc(patch: Partial<SpaRouteHealthDocument> = {}): SpaRouteHealthDocument {
  return { requestUrl: source, responseUrl: source, finalUrl: source,
    status: 200, method: "GET", mainFrameDocument: true,
    redirectCount: 0, navigationCount: 1, html: true, ...patch };
}
function sourceObservation(patch: Partial<SpaRouteHealthObservation> = {}): SpaRouteHealthObservation {
  return {
    finalUrl: source, documentToken: "document123", navigationCount: 1,
    historyTransitions: 0, historyPushes: 0, historyReplaces: 0, historyPops: 0,
    blockedRequests: 0, unexpectedPages: 0, mainCount: 1, mainVisible: true,
    mainIdentity: 1, mainTextLength: 130,
    mainTextSha256: hashExpectedSpaMainText("Source workspace has full project details"),
    contentCharacters: 110, contentInspectedCompletely: true, busy: false,
    authOrErrorShell: false, intentionalEmptyState: false, headingCount: 0, headingInMainCount: 0,
    headingVisible: false, linkCount: 1, linkSafe: true, ...patch,
  };
}
function destObservation(patch: Partial<SpaRouteHealthObservation> = {}): SpaRouteHealthObservation {
  return {
    ...sourceObservation(), finalUrl: destination, historyTransitions: 1, historyPushes: 1,
    contentCharacters: 0, mainTextLength: 0, mainTextSha256: null,
    headingCount: 0, headingInMainCount: 0, headingVisible: false,
    linkCount: 0, linkSafe: false, ...patch,
  };
}
function repairedObservation(patch: Partial<SpaRouteHealthObservation> = {}): SpaRouteHealthObservation {
  return destObservation({ contentCharacters: 96, mainTextLength: main.length,
    mainTextSha256: config.expectedMainTextSha256,
    headingCount: 1, headingInMainCount: 1, headingVisible: true, ...patch });
}

interface FakeOptions {
  readonly document?: Partial<SpaRouteHealthDocument>;
  readonly source?: Partial<SpaRouteHealthObservation>;
  readonly destination?: Partial<SpaRouteHealthObservation>;
  readonly healthy?: boolean;
  /** True before proof, then a late hydration event cancels an empty witness. */
  readonly hydrateAfter?: number;
  readonly changeSourceOnSecondSample?: boolean;
  readonly activationAccepted?: boolean;
  readonly onNavigate?: () => void;
  readonly onObserve?: (destination: boolean, ordinal: number) => Partial<SpaRouteHealthObservation>;
}

function fakeBrowser(options: FakeOptions = {}): { createBrowser: SpaRouteHealthBrowserFactory;
  counts: () => { created: number; navigated: number; observed: number; activated: number; closed: number; paused: number } } {
  let created = 0, navigated = 0, observed = 0, activated = 0, closed = 0, paused = 0;
  const createBrowser = async (): Promise<SpaRouteHealthBrowser> => {
    created++;
    let clicked = false, postReads = 0, sourceReads = 0;
    return {
      async navigateSource(url) {
        expect(url).toBe(source);
        navigated++;
        options.onNavigate?.();
        return doc(options.document);
      },
      async observe(input) {
        expect(input).toEqual({ destinationUrl: destination, linkName: config.linkName,
          heading: config.heading });
        observed++;
        if (!clicked) {
          sourceReads++;
          return sourceObservation({ ...options.source,
            ...(options.changeSourceOnSecondSample && sourceReads % 2 === 0
              ? { mainIdentity: 2 } : {}),
            ...options.onObserve?.(false, sourceReads) });
        }
        postReads++;
        const becameHealthy = options.healthy === true
          || options.hydrateAfter !== undefined && postReads >= options.hydrateAfter;
        return (becameHealthy ? repairedObservation : destObservation)({
          ...options.destination, ...options.onObserve?.(true, postReads) });
      },
      async activateLink() {
        activated++;
        clicked = options.activationAccepted !== false;
        return clicked;
      },
      async pause(milliseconds) { expect(milliseconds).toBeGreaterThan(0); paused++; },
      async close() { closed++; },
    };
  };
  return { createBrowser, counts: () => ({ created, navigated, observed, activated, closed, paused }) };
}

async function capture(root: string, fake = fakeBrowser(), cfg = config) {
  const result = await captureSpaRouteHealthOriginal({
    authorized: true, route: cfg, outputRoot: join(root, "original"),
    createBrowser: fake.createBrowser,
  });
  return { result, fake };
}
async function original() {
  const root = await sandbox();
  const taken = await capture(root);
  expect(taken.result.classification).toBe("VERIFIED_ORIGINAL");
  return { root, ...taken };
}
async function verify(fixture: Awaited<ReturnType<typeof original>>, fake: ReturnType<typeof fakeBrowser>,
  changes: Partial<Parameters<typeof verifySpaRouteHealth>[0]> = {}) {
  return verifySpaRouteHealth({
    authorized: true, route: config,
    originalPath: fixture.result.originalPath ?? "",
    expectedOriginalSha256: fixture.result.originalSha256 ?? "",
    outputRoot: join(fixture.root, `verified-${String(folders.length)}-${Math.random().toString(36).slice(2)}`),
    createBrowser: fake.createBrowser, ...changes,
  });
}

describe("standalone SPA source-bound missing-content capture and verification", () => {
  it("creates a private immutable original with source GET, browser/History negative proof and out-of-band SHA", async () => {
    const fixture = await original();
    const path = fixture.result.originalPath ?? "";
    const bytes = await readFile(path);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(fixture.result.originalSha256);
    const saved = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({
      schemaVersion: "tvdoctor.spa-route-health-original/v1",
      browserAuthority: "isolated-chromium-source-get-and-history-push",
      sourceDocumentStatus: 200, sourceDocumentNavigations: 1,
      sourceSubstantiveMainObserved: true, destinationBlankMainObserved: true,
      sameDocument: true, exactHistoryPushes: 1, noRedirectsOrBlockedRequests: true,
      expectedMainTextSha256: config.expectedMainTextSha256,
    });
    expect(saved["configSha256"]).toMatch(/^[0-9a-f]{64}$/u);
    for (const privateString of [origin, source, destination, config.linkName, config.heading,
      "PRIVATE_MAIN", "Source workspace"]) expect(bytes.toString()).not.toContain(privateString);
    expect(fixture.fake.counts()).toMatchObject({ created: 1, navigated: 1, activated: 1, closed: 1 });
    expect(fixture.fake.counts().observed).toBeGreaterThanOrEqual(12);
    const duplicate = await capture(fixture.root);
    expect(duplicate.result.classification).toBe("INCONCLUSIVE");
    expect(await readFile(path)).toEqual(bytes);
  });

  it("verifies a repaired positive heading and authored MAIN SHA in fresh browser while explicitly not doing QA", async () => {
    const fixture = await original();
    const fake = fakeBrowser({ healthy: true });
    const output = join(fixture.root, "verify");
    const result = await verify(fixture, fake, { outputRoot: output });
    expect(result).toEqual({
      schemaVersion: "tvdoctor.spa-route-health-verification/v1",
      classification: "ROUTE_CONTENT_RESTORED",
      originalSha256: fixture.result.originalSha256, regressionChecked: false, reason: null,
    });
    expect(fake.counts()).toMatchObject({ created: 1, navigated: 1, activated: 1, closed: 1 });
    expect(JSON.parse(await readFile(join(output, "verification.json"), "utf8"))).toEqual(result);
    expect(await readFile(fixture.result.originalPath ?? "")).toBeDefined();
    expect((await readFile(join(output, "verification.json"), "utf8"))).not.toContain(origin);
  });

  it("independently reproduces the original blank MAIN without turning it into PASS", async () => {
    const fixture = await original();
    const result = await verify(fixture, fakeBrowser());
    expect(result).toMatchObject({ classification: "REPRODUCED", regressionChecked: false,
      reason: "original-blank-main-still-observed" });
  });

  it.each([
    ["no-authorization", { ...config }, false],
    ["origin-with-path", { ...config, baseUrl: `${origin}/private` }, true],
    ["credentials", { ...config, baseUrl: "http://u:p@127.0.0.1:46199" }, true],
    ["query", { ...config, destinationPath: "/library?secret=value" }, true],
    ["fragment", { ...config, destinationPath: "/library#private" }, true],
    ["external-path", { ...config, destinationPath: "//external.test/" }, true],
    ["path-traversal", { ...config, destinationPath: "/../library" }, true],
    ["same-source-destination", { ...config, destinationPath: "/workspace" }, true],
    ["mutating-destination", { ...config, destinationPath: "/delete" }, true],
    ["mutating-source", { ...config, sourcePath: "/api/items" }, true],
    ["weak-expected-SHA", { ...config, expectedMainTextSha256: "abcd" }, true],
    ["control-character-link", { ...config, linkName: "Open\n library" }, true],
  ] as const)("rejects unsafe private configuration before browser or file writes: %s", async (_name, route, authorized) => {
    const root = await sandbox();
    const fake = fakeBrowser();
    const result = await captureSpaRouteHealthOriginal({
      authorized, route, outputRoot: join(root, "capture"), createBrowser: fake.createBrowser,
    });
    expect(result).toMatchObject({ classification: "INCONCLUSIVE",
      originalPath: null, originalSha256: null });
    expect(fake.counts().created).toBe(0);
  });

  it.each([
    ["wrong-status", { document: { status: 404 } }],
    ["redirect", { document: { redirectCount: 1 } }],
    ["changed-source", { document: { finalUrl: destination } }],
    ["changed-response", { document: { responseUrl: destination } }],
    ["post-request", { document: { method: "POST" } }],
    ["not-html", { document: { html: false } }],
    ["two-documents", { document: { navigationCount: 2 } }],
    ["not-main-frame", { document: { mainFrameDocument: false } }],
  ] as const)("does not claim original from %s", async (_name, changes) => {
    const root = await sandbox();
    const fake = fakeBrowser(changes);
    expect((await capture(root, fake)).result.classification).toBe("INCONCLUSIVE");
    expect(fake.counts()).toMatchObject({ activated: 0, closed: 1 });
  });

  it.each([
    ["ambiguous-accessible-link", { source: { linkCount: 2 } }],
    ["unsafe-onclick-or-ping-link", { source: { linkSafe: false } }],
    ["hidden-main", { source: { mainVisible: false } }],
    ["two-mains", { source: { mainCount: 2 } }],
    ["empty-source", { source: { contentCharacters: 0 } }],
    ["weak-source", { source: { contentCharacters: 20 } }],
    ["source-login", { source: { authOrErrorShell: true } }],
    ["source-busy", { source: { busy: true } }],
    ["intercepted-source-request", { source: { blockedRequests: 1 } }],
    ["source-replacement-during-hydration", { changeSourceOnSecondSample: true }],
    ["unclickable-link", { activationAccepted: false }],
  ] as const)("rejects unproven source/link: %s", async (_name, options) => {
    const root = await sandbox();
    const fake = fakeBrowser(options);
    const result = (await capture(root, fake)).result;
    expect(result.classification).toBe("INCONCLUSIVE");
    expect(result.originalSha256).toBeNull();
    expect(fake.counts().closed).toBe(1);
  });

  it.each([
    ["history-not-advanced", { destination: { historyTransitions: 0, historyPushes: 0 } }],
    ["multi-history-push", { destination: { historyTransitions: 2, historyPushes: 2 } }],
    ["extra-replace", { destination: { historyReplaces: 1 } }],
    ["extra-pop", { destination: { historyPops: 1 } }],
    ["redirected-document", { destination: { navigationCount: 2 } }],
    ["different-target", { destination: { finalUrl: `${origin}/other` } }],
    ["request-intercepted", { destination: { blockedRequests: 1 } }],
    ["popup-attempt", { destination: { unexpectedPages: 1 } }],
    ["destination-busy", { destination: { busy: true } }],
    ["destination-auth-shell", { destination: { authOrErrorShell: true } }],
    ["intentional-empty-state", { destination: { intentionalEmptyState: true } }],
    ["destination-missing-main", { destination: { mainCount: 0, mainVisible: false } }],
    ["destination-nonempty", { destination: { contentCharacters: 10 } }],
    ["destination-uninspected", { destination: { contentInspectedCompletely: false } }],
    ["replacement-main", { destination: { mainIdentity: 2 },
      onObserve: (post: boolean, n: number) => post && n > 1 ? { mainIdentity: 3 } : {} }],
    ["late-hydration", { hydrateAfter: 4 }],
  ] as const)("fails closed on ambiguous or recovered blank-main witness: %s", async (_name, options) => {
    const root = await sandbox();
    const fake = fakeBrowser(options);
    const result = (await capture(root, fake)).result;
    expect(result.classification).toBe("INCONCLUSIVE");
    expect(result.originalSha256).toBeNull();
  });

  it.each([
    ["heading-missing", { headingCount: 0, headingInMainCount: 0 }],
    ["heading-not-in-main", { headingCount: 1, headingInMainCount: 0 }],
    ["heading-duplicated", { headingCount: 2, headingInMainCount: 2 }],
    ["heading-hidden", { headingVisible: false }],
    ["counterfeit-generic-text", { mainTextSha256: hashExpectedSpaMainText("No results"), mainTextLength: 100 }],
    ["login-shell", { authOrErrorShell: true }],
    ["source-redirect-after-repair", { navigationCount: 2 }],
  ] as const)("refuses repaired certification for %s", async (_name, changed) => {
    const fixture = await original();
    const fake = fakeBrowser({ healthy: true, destination: changed });
    const result = await verify(fixture, fake);
    expect(result.classification).toBe("INCONCLUSIVE");
  });

  it("fails to certify a transient repaired state replaced by an empty shell during stable sampling", async () => {
    const fixture = await original();
    const fake = fakeBrowser({ healthy: true,
      onObserve: (post, n) => post && n >= 3
        ? { mainTextSha256: hashExpectedSpaMainText("Wrong content") } : {} });
    expect((await verify(fixture, fake)).classification).toBe("INCONCLUSIVE");
  });

  it("rejects changed route/config, missing SHA pin and tampered original before launching Chromium", async () => {
    const fixture = await original();
    const file = fixture.result.originalPath ?? "";
    const first = fakeBrowser({ healthy: true });
    expect((await verify(fixture, first,
      { route: { ...config, heading: "Different heading" } })).classification).toBe("INCONCLUSIVE");
    expect(first.counts().created).toBe(0);

    const second = fakeBrowser({ healthy: true });
    expect((await verify(fixture, second, { expectedOriginalSha256: "f".repeat(64) }))
      .classification).toBe("INCONCLUSIVE");
    expect(second.counts().created).toBe(0);

    const originalBytes = await readFile(file);
    await writeFile(file, originalBytes.toString().replace("sameDocument", "tamperedField"));
    const third = fakeBrowser({ healthy: true });
    expect((await verify(fixture, third)).classification).toBe("INCONCLUSIVE");
    expect(third.counts().created).toBe(0);
  });

  it("rejects invalid output nesting and unavailable original proof before browser or verification claim", async () => {
    const fixture = await original();
    const fake = fakeBrowser({ healthy: true });
    expect((await verify(fixture, fake, { outputRoot: fixture.result.originalPath ?? "" }))
      .classification).toBe("INCONCLUSIVE");
    expect(fake.counts().created).toBe(0);
  });
});

/** Optional real Chromium fixture; guarded and never run during pure unit tests. */
async function liveSpaFixture(): Promise<{
  origin: string;
  requests: string[];
  setMode(mode: "broken" | "repaired" | "counterfeit" | "intentional"
    | "hydration" | "unsafe-click" | "ping" | "multiple" | "blocked"): void;
  close(): Promise<void>;
}> {
  type Mode = "broken" | "repaired" | "counterfeit" | "intentional"
    | "hydration" | "unsafe-click" | "ping" | "multiple" | "blocked";
  let mode: Mode = "broken";
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url !== "/workspace") {
      response.writeHead(404).end("Unexpected non-source navigation or mutation");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store" });
    response.end(`<!doctype html><html lang="en"><head><title>Workspace</title></head><body>
      <main id="main"><h1>Project workspace</h1>
      <p>Project records are displayed in the workspace before navigation, with complete
      account history and detailed activity covering more than sixty visible characters.</p>
      <a id="open" href="/library" ${mode === "unsafe-click" ? 'onclick="window.unsafeClick=true"'
    : mode === "ping" ? 'ping="/api/delete"' : ""}>Open library</a></main>
      <script>
      document.getElementById('open').addEventListener('click',event=>{
        event.preventDefault();
        ${mode === "multiple" ? "history.pushState({},'', '/intermediate');" : ""}
        history.pushState({},'', '/library');
        const main=document.getElementById('main');
        ${mode === "repaired" ? `main.innerHTML='<h1>Library records</h1><p>The repaired library includes accessible records, stable navigation and detailed project activity.</p>';`
    : mode === "counterfeit" ? `main.innerHTML='<h1>Library records</h1><p>This is a generic counterfeit content page, with different text.</p>';`
      : mode === "intentional" ? `main.innerHTML='<h1>No results</h1>';`
        : mode === "hydration" ? `main.innerHTML='<h1>Loading</h1>';
          setTimeout(()=>{main.innerHTML='<h1>Library records</h1><p>Delayed real library content is now here.</p>';},1400);`
          : `main.innerHTML='<h1>Project workspace</h1><a href="/library">Open library</a>';`}
        ${mode === "blocked" ? "fetch('/api/delete').catch(()=>{});" : ""}
      });
      </script></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("SPA live fixture unavailable");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`, requests,
    setMode(next) { mode = next; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) =>
      error === undefined ? resolve() : reject(error))),
  };
}

describe.skipIf(process.env["TVDOCTOR_SPA_ROUTE_HEALTH_LIVE"] !== "1")(
  "real Chromium isolated SPA original and repaired-state checks", () => {
    it("captures real blank-main source, reproduces, then proves only independently authored healthy main text", async () => {
      const fixture = await liveSpaFixture();
      const root = await sandbox();
      const route = { ...config, baseUrl: fixture.origin };
      try {
        const captured = await captureSpaRouteHealthOriginal({
          authorized: true, route, outputRoot: join(root, "original"),
        });
        expect(captured.classification).toBe("VERIFIED_ORIGINAL");
        const verifyMode = async (mode: "broken" | "repaired" | "counterfeit" | "intentional",
          folder: string) => {
          fixture.setMode(mode);
          return verifySpaRouteHealth({ authorized: true, route,
            originalPath: captured.originalPath ?? "",
            expectedOriginalSha256: captured.originalSha256 ?? "",
            outputRoot: join(root, folder) });
        };
        expect((await verifyMode("broken", "still-broken")).classification).toBe("REPRODUCED");
        expect((await verifyMode("counterfeit", "counterfeit")).classification).toBe("INCONCLUSIVE");
        expect((await verifyMode("intentional", "intentionally-empty")).classification).toBe("INCONCLUSIVE");
        const repaired = await verifyMode("repaired", "repaired");
        expect(repaired).toMatchObject({ classification: "ROUTE_CONTENT_RESTORED",
          originalSha256: captured.originalSha256, regressionChecked: false });
        expect(fixture.requests.every((request) => request === "GET /workspace")).toBe(true);
        const saved = await readFile(captured.originalPath ?? "", "utf8");
        expect(saved).not.toContain(fixture.origin);
        expect(saved).not.toContain("/workspace");
        expect(saved).not.toContain("/library");
      } finally { await fixture.close(); }
    }, 120_000);

    it("refuses false original from intentional empty state, late hydration, unsafe links and blocked requests", async () => {
      const fixture = await liveSpaFixture();
      const root = await sandbox();
      const route = { ...config, baseUrl: fixture.origin };
      try {
        for (const mode of ["intentional", "hydration", "unsafe-click", "ping", "multiple", "blocked"] as const) {
          fixture.setMode(mode);
          const result = await captureSpaRouteHealthOriginal({
            authorized: true, route, outputRoot: join(root, mode),
          });
          expect(result.classification, mode).toBe("INCONCLUSIVE");
          expect(result.originalPath).toBeNull();
        }
        expect(fixture.requests.every((request) => request === "GET /workspace")).toBe(true);
      } finally { await fixture.close(); }
    }, 120_000);
  });
