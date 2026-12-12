import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT_CODES, runCli, type CliContext, type TestCommandRequest } from "../src/cli.js";
import { createNodeAuditOperation } from "../src/node-audit.js";
import { parseSiteArguments, renderSiteReport, scanSite, staticSafeLinks, SITE_SCAN_LIMITS, type SiteScanIndex } from "../src/site-scan.js";
import type { SpaJourneyRequest, SpaJourneyResult } from "../src/spa-journey.js";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function output(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-site-scan-"));
  roots.push(root);
  return join(root, "bundle");
}

async function serve(pages: Record<string, string>, requests: string[], statuses: Record<string, number> = {}): Promise<string> {
  const server = createServer((req, res) => {
    const target = req.url ?? "/";
    requests.push(`${req.method ?? "?"} ${target}`);
    if (target === "/redirect") {
      res.writeHead(302, { Location: "https://example.org/external" }).end();
      return;
    }
    const body = pages[target];
    if (body === undefined) { res.writeHead(404).end("not found"); return; }
    res.writeHead(statuses[target] ?? 200, { "Content-Type": "text/html; charset=utf-8" }).end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing fixture address");
  return `http://127.0.0.1:${String(address.port)}`;
}

function cliHarness(scans: TestCommandRequest[], issueByRoute: Readonly<Record<string, number>> = {}) {
  let stdout = "";
  let stderr = "";
  const testTarget = vi.fn(async (request: TestCommandRequest) => {
    scans.push(request);
    await mkdir(request.outputPath, { recursive: true });
    const issues = issueByRoute[new URL(request.target).pathname] ?? 0;
    await writeFile(join(request.outputPath, "report.json"), JSON.stringify({ issues }), "utf8");
    return {
      status: "completed" as const,
      issueCount: issues,
      highestSeverity: issues > 0 ? "high" as const : null,
      reportPath: join(request.outputPath, "report.json"),
      details: [],
    };
  });
  const context: CliContext = {
    environment: { nodeVersion: "v24.13.0", platform: "win32", architecture: "x64" },
    io: { writeStdout: (text) => { stdout += text; }, writeStderr: (text) => { stderr += text; } },
    operations: { replayIssue: async () => ({ status: "fixed", details: [] }), testTarget },
  };
  return { context, stdout: () => stdout, stderr: () => stderr, testTarget };
}

function html(body: string): string {
  return `<!doctype html><html lang="en"><head><title>Test site</title></head><body>${body}</body></html>`;
}

describe("site scan static link safety", () => {
  it("accepts only same-origin static anchors and ignores markup in inert elements", () => {
    const root = "https://example.test/start";
    const links = staticSafeLinks(html(`
      <a href="/broken">Broken page</a><a href='/fixed#details'>Fixed page</a>
      <a href="./docs">Docs</a><a href="/escaped&amp;safe">Escaped route</a>
      <a href="/api/delete">Delete</a><a href="/docs?user=123">Query</a>
      <a href="https://elsewhere.test">External</a><a href="javascript:alert(1)">Script</a>
      <a href="/profile">Buy now</a><a href="/logout">Logout</a>
      <script>const html = '<a href="/faked-script">bad</a>';</script>
      <style>/* <a href="/faked-style"> */</style>
      <template><a href="/faked-template">not mounted</a></template>
      <!-- <a href="/faked-comment">comment</a> -->
    `), root);
    expect(links).toEqual([
      "https://example.test/broken", "https://example.test/fixed", "https://example.test/docs",
      "https://example.test/escaped&safe",
    ]);
  });

  it("rejects unsafe schemes, credentials, ambiguous roots and malformed argument limits", () => {
    for (const args of [
      ["https://user:pass@example.test", "--input", "keyboard"],
      ["file:///tmp/test", "--input", "keyboard"],
      ["https://example.test/delete/1", "--input", "keyboard"],
      ["https://example.test/?token=x", "--input", "keyboard"],
      ["https://example.test", "--input", "remote"],
      ["https://example.test"],
      ["https://example.test", "--input", "keyboard", "--max-pages", "0"],
      ["https://example.test", "--input", "keyboard", "--max-pages", "21"],
      ["https://example.test", "--input", "keyboard", "--max-pages", "1.5"],
      ["https://example.test", "--input", "keyboard", "--max-pages"],
      ["https://example.test", "--input", "keyboard", "--input", "keyboard"],
      ["https://example.test", "--input", "keyboard", "--apk", "file.apk"],
      ["https://example.test", "--input", "keyboard", "--no-spa-screenshots"],
      ["https://example.test", "--input", "keyboard", "--spa-verify-issues"],
      ["https://example.test", "--input", "keyboard", "--spa-allow-dynamic-resources"],
      ["https://example.test", "--input", "keyboard", "--spa", "--spa-verify-issues", "--spa-verify-issues"],
      ["https://example.test", "--input", "keyboard", "--spa", "--no-spa-screenshots", "--no-spa-screenshots"],
    ]) {
      expect(typeof parseSiteArguments(args), args.join(" ")).toBe("string");
    }
    const valid = parseSiteArguments(["https://example.test", "--input", "keyboard"]);
    expect(valid).toMatchObject({ mode: "quick", maxPages: SITE_SCAN_LIMITS.defaultPages });
    const spa = parseSiteArguments(["https://example.test", "--input", "keyboard", "--spa"]);
    expect(spa).toMatchObject({ spa: true });
    const privateSpa = parseSiteArguments(["https://example.test", "--input", "keyboard", "--spa", "--no-spa-screenshots"]);
    expect(privateSpa).toMatchObject({ spa: true, spaScreenshots: false });
    const verifiedSpa = parseSiteArguments(["https://example.test", "--input", "keyboard", "--spa", "--spa-verify-issues"]);
    expect(verifiedSpa).toMatchObject({ spa: true, spaVerifyIssues: true });
    const templateSpa = parseSiteArguments(["https://example.test", "--input", "keyboard", "--spa", "--spa-allow-dynamic-resources"]);
    expect(templateSpa).toMatchObject({ spa: true, spaDynamicResources: true });
    expect(typeof parseSiteArguments(["https://example.test", "--input", "keyboard", "--spa", "--spa"]))
      .toBe("string");
  });

  it("follows static broken/fixed routes through real HTTP discovery and bounded scan calls", async () => {
    const requests: string[] = [];
    const origin = await serve({
      "/": html(`<nav><a href="/broken">Broken widget</a><a href="/fixed">Fixed widget</a>
        <a href="/redirect">External redirect</a><a href="/api/delete">Dangerous action</a>
        <a href="/purchase">Buy something</a><a href="/fixed?checkout=true">Mutation query</a>
        <a href="https://another.test/offsite">Offsite</a></nav>`),
      "/broken": html(`<main><h1>Broken modal</h1><button>Open</button><a href="/fixed">Working version</a></main>`),
      "/fixed": html(`<main><h1>Fixed modal</h1><button>Open</button></main>`),
    }, requests);
    const scanned: TestCommandRequest[] = [];
    const cli = cliHarness(scanned, { "/broken": 1 });
    const dest = await output();
    const exit = await runCli(["site", `${origin}/`, "--input", "keyboard", "--mode", "quick",
      "--max-pages", "4", "--output", dest], cli.context);
    expect(exit).toBe(EXIT_CODES.inconclusive);
    expect(scanned.map((request) => new URL(request.target).pathname)).toEqual(["/", "/broken", "/fixed"]);
    expect(scanned.every((request) => request.inputMode === "keyboard" && request.packs.join() === "navigation")).toBe(true);
    expect(scanned.every((request) => (request.navigationBudgets?.maxActions ?? Infinity) <= 300)).toBe(true);
    expect(requests).not.toContain("GET /api/delete");
    expect(requests).not.toContain("GET /purchase");
    expect(requests).not.toContain("GET /fixed?checkout=true");
    expect(requests).toContain("GET /redirect");
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index).toMatchObject({ status: "partial", pagesDiscovered: 4, pagesScanned: 3, issueCount: 1 });
    expect(index.termination).toContain("discovery-unavailable");
    expect(index.routes.find((route) => new URL(route.url).pathname === "/broken"))
      .toMatchObject({ status: "completed", issueCount: 1, reportPath: "pages/002/report.json" });
    expect(index.routes.find((route) => new URL(route.url).pathname === "/fixed"))
      .toMatchObject({ status: "completed", issueCount: 0, reportPath: "pages/003/report.json" });
    expect(cli.stdout()).toContain("Site status: PARTIAL");
    expect(cli.stderr()).toBe("");
  });

  it("attributes observed broken-link responses to their safe source without reporting auth failures as defects", async () => {
    const requests: string[] = [];
    const origin = await serve({
      "/": html('<a href="/missing">Missing</a><a href="/down">Down</a><a href="/private">Private</a><a href="/ok">OK</a>'),
      "/down": html("Temporarily down"), "/private": html("Not authorized"), "/ok": html("OK"),
    }, requests, { "/down": 503, "/private": 403 });
    const dest = await output();
    const scans: TestCommandRequest[] = [];
    const cli = cliHarness(scans);
    expect(await runCli(["site", `${origin}/`, "--input", "keyboard", "--max-pages", "5", "--output", dest], cli.context))
      .toBe(EXIT_CODES.inconclusive);
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index.status).toBe("partial");
    expect(index.issueCount).toBe(0);
    expect(index.linkResponseLeads).toEqual([
      { from: `${origin}/`, to: `${origin}/missing`, statusCode: 404,
        evidence: "observed-http-get", reviewRequired: true },
      { from: `${origin}/`, to: `${origin}/down`, statusCode: 503,
        evidence: "observed-http-get", reviewRequired: true },
    ]);
    expect(index.routes.find((route) => route.url === `${origin}/private`))
      .toMatchObject({ status: "skipped", reason: "http-403" });
    expect(scans.map((entry) => new URL(entry.target).pathname)).toEqual(["/", "/ok"]);
    expect(requests).toEqual(["GET /", "GET /missing", "GET /down", "GET /private", "GET /ok"]);
    expect(cli.stdout()).toContain("HTTP link review leads 2");
    expect(await readFile(join(dest, "site-index.md"), "utf8")).toContain(`${origin}/missing`);
    const shareable = await readFile(join(dest, "site-index.html"), "utf8");
    expect(shareable).toContain("HTTP link response leads");
    expect(shareable).toContain("503");
    expect(shareable).not.toContain(origin);
    expect(shareable).not.toContain("/missing");
  });

  it("stops at max-pages and records exact remaining reachable routes without fetching them", async () => {
    const requests: string[] = [];
    const origin = await serve({
      "/": html('<a href="/alpha">Alpha</a><a href="/beta">Beta</a><a href="/gamma">Gamma</a>'),
      "/alpha": html("<h1>Alpha</h1>"),
      "/beta": html("<h1>Beta</h1>"),
      "/gamma": html("<h1>Gamma</h1>"),
    }, requests);
    const scans: TestCommandRequest[] = [];
    const context = cliHarness(scans).context;
    const dest = await output();
    expect(await runCli(["site", `${origin}/`, "--input", "keyboard", "--max-pages", "2", "--output", dest], context))
      .toBe(EXIT_CODES.inconclusive);
    expect(scans.map((request) => new URL(request.target).pathname)).toEqual(["/", "/alpha"]);
    expect(requests).not.toContain("GET /beta");
    expect(requests).not.toContain("GET /gamma");
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index).toMatchObject({ status: "partial", pagesDiscovered: 4, pagesScanned: 2 });
    expect(index.termination).toContain("max-pages");
    expect(index.pendingRoutes).toEqual([`${origin}/beta`, `${origin}/gamma`]);
    expect(await readFile(join(dest, "site-index.md"), "utf8")).toContain("Known unscanned routes");
    const htmlReport = await readFile(join(dest, "site-index.html"), "utf8");
    expect(htmlReport).toContain("Route and state coverage");
    expect(htmlReport).toContain("Routes left unvisited");
    expect(htmlReport).not.toContain(`${origin}/alpha`);
  });

  it("renders safe offline route links and optional SPA counts without embedding URL secrets", () => {
    const htmlReport = renderSiteReport({
      schemaVersion: "tvdoctor.site-index/v1",
      discoveryScope: "static-html-anchors+bounded-spa",
      target: "http://example.test/private/secret?token=PASSWORD",
      inputMode: "keyboard", mode: "quick", maxPages: 2,
      status: "partial", termination: ["max-pages"], pagesScanned: 1,
      pagesDiscovered: 2, issueCount: 1, omittedLinks: 0,
      routes: [{ url: "http://example.test/private/secret?token=PASSWORD", status: "completed",
        reportPath: "pages/001/report.json", issueCount: 1, discoveredLinks: 1,
        discovery: "complete", reason: null }],
      pendingRoutes: ["http://example.test/private/other?token=PASSWORD"],
      spaJourney: { status: "partial", statesObserved: 4, transitionsTested: 3,
        deferredStates: 2, reviewLeads: 1, reportPath: "spa/spa-journey.json", graphPath: "spa/graph.html", reason: "max-actions" },
    });
    expect(htmlReport).toContain('href="pages/001/report.html"');
    expect(htmlReport).toContain('href="spa/spa-journey.json"');
    expect(htmlReport).toContain('href="spa/graph.html"');
    expect(htmlReport).toContain("Deferred branches");
    expect(htmlReport).not.toContain("PASSWORD");
    expect(htmlReport).not.toContain("private/secret");
    expect(htmlReport).not.toContain("http://example.test");
  });

  it("integrates bounded opt-in SPA result into the existing site index without claiming unfinished branches clean", async () => {
    const dest = await output();
    const scanned: TestCommandRequest[] = [];
    const siteRunner = cliHarness(scanned).testTarget;
    const spa = vi.fn(async (request: SpaJourneyRequest): Promise<SpaJourneyResult> => {
      expect(request.maxActions).toBeLessThanOrEqual(240);
      expect(request.maxStates).toBeLessThanOrEqual(40);
      expect(request.maxDepth).toBeLessThanOrEqual(8);
      await mkdir(request.outputDirectory, { recursive: true });
      const result: SpaJourneyResult = {
        schemaVersion: "tvdoctor.spa-journey/v1", status: "partial", targetIdentity: "opaque-route",
        states: [{ id: "state-a", routeIdentity: "route-a", depth: 0, replay: [], candidatesObserved: 2 }],
        edges: [{ from: "state-a", to: null, kind: "anchor", targetFingerprint: "link-a",
          targetIndex: 0, status: "deferred", reason: "max-actions", replay: [] }],
        deferred: [{ from: "state-a", targetFingerprint: null, reason: "max-actions" }],
        issues: [], terminationReasons: ["max-actions"], actionsUsed: 80, replayActions: 40,
        driftCount: 0, unsafeRequestsBlocked: 0, unsafeCandidatesSkipped: 0, candidatesTruncated: false,
        budgets: { maxStates: request.maxStates ?? 8, maxActions: request.maxActions ?? 80,
          maxDepth: request.maxDepth ?? 4, maxDurationMs: request.maxDurationMs ?? 15_000 },
      };
      await writeFile(join(request.outputDirectory, "spa-journey.json"), JSON.stringify(result), "utf8");
      return result;
    });
    const index = await scanSite({ target: "https://example.test/", mode: "deep", maxPages: 20,
      outputPath: dest, keyboardInteractions: false, spa: true }, siteRunner, undefined,
    async () => ({ links: [], omitted: 0, truncated: false, redirected: false }), spa);
    expect(scanned).toHaveLength(1);
    expect(spa).toHaveBeenCalledTimes(1);
    expect(index.status).toBe("partial");
    expect(index.termination).toContain("spa-partial");
    expect(index.spaJourney).toMatchObject({
      status: "partial", statesObserved: 1, transitionsTested: 0, deferredStates: 1,
      reportPath: "spa/spa-journey.json", graphPath: "spa/graph.html",
    });
    expect((await readFile(join(dest, "site-index.html"), "utf8"))).toContain("Experimental SPA journey discovery");
    expect((await readFile(join(dest, "spa", "graph.html"), "utf8"))).toContain("UI state journey graph");
    const persisted = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(persisted.spaJourney).toEqual(index.spaJourney);
  });

  it("retains the original static route report when experimental SPA launch fails", async () => {
    const dest = await output();
    const index = await scanSite({ target: "https://example.test/", mode: "quick", maxPages: 1,
      outputPath: dest, keyboardInteractions: false, spa: true }, cliHarness([]).testTarget, undefined,
    async () => ({ links: [], omitted: 0, truncated: false, redirected: false }),
    async () => { throw new Error("browser-unavailable"); });
    expect(index.pagesScanned).toBe(1);
    expect(index.status).toBe("partial");
    expect(index.termination).toContain("spa-failed");
    expect(index.spaJourney).toMatchObject({ status: "failed", reportPath: null });
    expect(index.routes[0]?.reportPath).toBe("pages/001/report.json");
  });

  it("surfaces source-derived blank-route REVIEW count and repair guidance without exposing private route text", async () => {
    const dest = await output();
    const source = "a".repeat(20);
    const destination = "b".repeat(20);
    const transition: SpaJourneyResult["edges"][number] = {
      from: source, to: destination, kind: "anchor", targetFingerprint: "c".repeat(20),
      targetIndex: 0, status: "observed", reason: null,
      replay: [{ kind: "anchor", index: 0, targetFingerprint: "c".repeat(20), checkpoint: destination }],
    };
    const scan = vi.fn(async (request: SpaJourneyRequest): Promise<SpaJourneyResult> => {
      await mkdir(request.outputDirectory, { recursive: true });
      const result: SpaJourneyResult = {
        schemaVersion: "tvdoctor.spa-journey/v1", targetIdentity: "d".repeat(20), status: "completed",
        states: [{ id: source, routeIdentity: "e".repeat(20), depth: 0, replay: [], candidatesObserved: 1 },
          { id: destination, routeIdentity: "f".repeat(20), depth: 1,
            replay: transition.replay, candidatesObserved: 0 }],
        edges: [transition], deferred: [],
        issues: [{ rule: "spa.route-content-missing", stateId: destination, edgeIndex: 0,
          confidence: "heuristic", reviewRequired: true, evidence: "observed-dom-after-action" }],
        terminationReasons: [], actionsUsed: 1, replayActions: 0, driftCount: 0,
        unsafeRequestsBlocked: 0, unsafeCandidatesSkipped: 0, candidatesTruncated: false,
        budgets: { maxStates: 3, maxActions: 8, maxDepth: 1, maxDurationMs: 5000 },
      };
      await writeFile(join(request.outputDirectory, "spa-journey.json"), JSON.stringify(result));
      return result;
    });
    const index = await scanSite({ target: "https://private.example/", mode: "quick", maxPages: 1,
      outputPath: dest, keyboardInteractions: false, spa: true }, cliHarness([]).testTarget,
    undefined, async () => ({ links: [], truncated: false, omitted: 0, redirected: false }), scan);
    expect(index.spaJourney).toMatchObject({ reviewLeads: 1, routeContentReviewLeads: 1 });
    const overview = await readFile(join(dest, "site-index.html"), "utf8");
    expect(overview).toContain("possible blank client-side route(s) (REVIEW, not confirmed defects)");
    expect(overview).toContain("HTTP 200 alone cannot prove a fix");
    expect(overview).not.toContain("private.example");
    const privateSummary = await readFile(join(dest, "site-index.md"), "utf8");
    expect(privateSummary).toContain("Possible blank client-side routes (REVIEW only): 1");
    expect(privateSummary).toContain("does not prove FIXED");
  });

  it("runs real Chromium SPA traversal from the source site CLI and links review evidence", async () => {
    const requests: string[] = [];
    const origin = await serve({
      "/": html(`<h1>Home</h1>
      <button id="menu" type="button" aria-controls="primary-nav" aria-expanded="false">Open menu</button>
      <nav id="primary-nav" hidden><a href="#details">Details</a></nav>
      <script>
      const menu=document.getElementById('menu');
      const nav=document.getElementById('primary-nav');
      menu.addEventListener('click',()=>{nav.hidden=!nav.hidden});
      document.querySelector('a').addEventListener('click',event=>{
        event.preventDefault(); history.pushState({},'', '#details');
        document.querySelector('h1').textContent='Details view';
      });
      </script>`),
    }, requests);
    const dest = await output();
    const harness = cliHarness([]);
    const code = await runCli(["site", `${origin}/`, "--input", "keyboard", "--max-pages", "1",
      "--spa", "--mode", "quick", "--output", dest], harness.context);
    expect([EXIT_CODES.success, EXIT_CODES.inconclusive]).toContain(code);
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index.pagesScanned).toBe(1);
    expect(index.spaJourney?.statesObserved).toBeGreaterThanOrEqual(2);
    expect(index.spaJourney?.transitionsTested).toBeGreaterThan(0);
    expect(index.spaJourney?.reviewLeads).toBeGreaterThan(0);
    expect(index.spaJourney?.graphPath).toBe("spa/graph.html");
    const overview = await readFile(join(dest, "site-index.html"), "utf8");
    expect(overview).toContain('href="spa/graph.html"');
    expect(harness.stdout()).toContain("experimental SPA exploration");
    expect(requests.every((request) => request === "GET /")).toBe(true);
  }, 65_000);

  it("limits broad navigation menus to 64 queued routes and records omitted static links", async () => {
    const requests: string[] = [];
    const links = Array.from({ length: 100 }, (_, index) => `<a href="/guide-${String(index)}">Guide ${String(index)}</a>`).join("");
    const origin = await serve({ "/": html(links) }, requests);
    const scans: TestCommandRequest[] = [];
    const dest = await output();
    const code = await runCli(["site", `${origin}/`, "--input", "keyboard", "--max-pages", "1", "--output", dest], cliHarness(scans).context);
    expect(code).toBe(EXIT_CODES.inconclusive);
    expect(scans).toHaveLength(1);
    expect(requests).toEqual(["GET /"]);
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index.pagesScanned).toBe(1);
    expect(index.pendingRoutes).toHaveLength(SITE_SCAN_LIMITS.maxLinksPerPage);
    expect(index.omittedLinks).toBe(100 - SITE_SCAN_LIMITS.maxLinksPerPage);
    expect(index.termination).toContain("html-discovery-truncated");
    expect(index.termination).toContain("max-pages");
  });

  it("caps HTML response bytes and leaves links past the cap unvisited", async () => {
    const requests: string[] = [];
    const origin = await serve({
      "/": html(`<a href="/first">First</a>${"x".repeat(SITE_SCAN_LIMITS.maxHtmlBytes)}<a href="/hidden">Hidden</a>`),
      "/first": html("First"),
      "/hidden": html("Hidden"),
    }, requests);
    const scans: TestCommandRequest[] = [];
    const dest = await output();
    const code = await runCli(["site", `${origin}/`, "--input", "keyboard", "--max-pages", "1", "--output", dest], cliHarness(scans).context);
    expect(code).toBe(EXIT_CODES.inconclusive);
    expect(scans).toHaveLength(1);
    expect(requests).toEqual(["GET /"]);
    const index = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(index.pendingRoutes).toEqual([`${origin}/first`]);
    expect(index.pendingRoutes).not.toContain(`${origin}/hidden`);
    expect(index.termination).toContain("html-discovery-truncated");
    expect(index.omittedLinks).toBeGreaterThan(0);
  });

  it("preserves the known frontier after aborting a running scan", async () => {
    const requests: string[] = [];
    const origin = await serve({ "/": html('<a href="/next">Next</a>'), "/next": html("Next") }, requests);
    const dest = await output();
    const controller = new AbortController();
    const scanned: string[] = [];
    const result = await scanSite({
      target: `${origin}/`, mode: "quick", maxPages: 2, outputPath: dest, keyboardInteractions: false,
    }, async (request) => {
      scanned.push(request.target);
      await mkdir(request.outputPath, { recursive: true });
      await writeFile(join(request.outputPath, "report.json"), "{}", "utf8");
      controller.abort();
      return { status: "partial", issueCount: 0, highestSeverity: null,
        reportPath: join(request.outputPath, "report.json"), details: [] };
    }, controller.signal);
    expect(scanned).toEqual([`${origin}/`]);
    expect(result.termination).toContain("interrupted");
    expect(result.pendingRoutes).toEqual([`${origin}/next`]);
    expect(result.pagesScanned).toBe(1);
    const persisted = JSON.parse(await readFile(join(dest, "site-index.json"), "utf8")) as SiteScanIndex;
    expect(persisted.status).toBe("partial");
    expect(persisted.pendingRoutes).toEqual(result.pendingRoutes);
  });

  it("does not overwrite an existing output, scan unreachable origins, or dispatch for invalid arguments", async () => {
    const scans: TestCommandRequest[] = [];
    const harness = cliHarness(scans);
    const dest = await output();
    await mkdir(dest);
    await writeFile(join(dest, "keep.txt"), "preserved", "utf8");
    const code = await runCli(["site", "http://127.0.0.1:9/", "--input", "keyboard", "--output", dest], harness.context);
    expect(code).toBe(EXIT_CODES.executionError);
    expect(scans).toHaveLength(0);
    expect(await readFile(join(dest, "keep.txt"), "utf8")).toBe("preserved");
    expect(await runCli(["site", "javascript:alert(1)", "--input", "keyboard"], harness.context))
      .toBe(EXIT_CODES.usageError);
    expect(scans).toHaveLength(0);
  });

  it("retains partial per-page scan evidence rather than claiming complete site coverage", async () => {
    const requests: string[] = [];
    const origin = await serve({ "/": html('<a href="/broken">Broken</a>'), "/broken": html("Broken") }, requests);
    const dest = await output();
    const scanned: string[] = [];
    const index = await scanSite({ target: `${origin}/`, mode: "quick", maxPages: 2, outputPath: dest, keyboardInteractions: true },
      async (request) => {
        scanned.push(request.target);
        expect(request.keyboardInteractions).toBe(true);
        await mkdir(request.outputPath, { recursive: true });
        await writeFile(join(request.outputPath, "report.json"), "{}", "utf8");
        return { status: request.target.endsWith("/broken") ? "partial" : "completed",
          issueCount: 1, highestSeverity: "medium", reportPath: join(request.outputPath, "report.json"), details: [] };
      });
    expect(scanned).toHaveLength(2);
    expect(index.status).toBe("partial");
    expect(index.termination).toContain("page-partial");
    expect(index.issueCount).toBe(2);
    expect(index.pendingRoutes).toEqual([]);
  });

  it("fails closed when a page runner claims a report that was never written", async () => {
    const requests: string[] = [];
    const origin = await serve({ "/": html("<h1>One page</h1>") }, requests);
    const dest = await output();
    const result = await scanSite({
      target: `${origin}/`, mode: "quick", maxPages: 1, outputPath: dest, keyboardInteractions: false,
    }, async (request) => ({
      status: "completed", issueCount: 0, highestSeverity: null,
      reportPath: join(request.outputPath, "report.json"), details: [],
    }));
    expect(result.status).toBe("partial");
    expect(result.termination).toContain("missing-page-report");
    expect(result.routes[0]).toMatchObject({
      status: "partial", reportPath: null, reason: "page-report-unavailable",
    });
  });

  it("finds a real modal focus escape on a broken page but not on its corrected sibling", async () => {
    const requests: string[] = [];
    const dialog = `<main><div role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <h1 id="modal-title">Choose an option</h1><button id="modal-confirm" type="button">Confirm</button>
      </div><button id="page-action" type="button">Background action</button></main>`;
    const origin = await serve({
      "/broken": html(`${dialog}<script>document.getElementById('modal-confirm').focus()</script>`),
      "/fixed": html(`${dialog}<script>
        const button = document.getElementById('modal-confirm');
        button.focus();
        document.addEventListener('keydown', event => {
          if (event.key === 'Tab') { event.preventDefault(); button.focus(); }
        });
      </script>`),
    }, requests);
    const audit = createNodeAuditOperation();
    const issuesFor = async (route: string): Promise<readonly string[]> => {
      const dest = await output();
      const site = await scanSite({
        target: `${origin}${route}`,
        mode: "quick",
        maxPages: 1,
        outputPath: dest,
        keyboardInteractions: false,
      }, audit);
      expect(site.pagesScanned).toBe(1);
      const pageReport = JSON.parse(await readFile(join(dest, "pages", "001", "report.json"), "utf8")) as {
        issues: readonly { rule: string }[];
      };
      return pageReport.issues.map((issue) => issue.rule);
    };
    const broken = await issuesFor("/broken");
    const fixed = await issuesFor("/fixed");
    expect(broken).toContain("keyboard.modal-focus-escape");
    expect(fixed).not.toContain("keyboard.modal-focus-escape");
  }, 120_000);
});
