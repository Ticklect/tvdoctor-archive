import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runSpaJourneyScan } from "../../packages/cli/src/spa-journey.js";
import { renderSpaJourneyGraph } from "../../packages/cli/src/spa-graph.js";
import { readLocalTriage } from "../../packages/cli/src/local-ui-triage.js";

/** Bounded local-only demonstration of an HTTP GET that has side effects. */
let server: Server;
let origin = "";
const outputRoots: string[] = [];
const counters = {
  benignAssetGets: 0,
  mutatedAssetGets: 0,
  unsafePostReachedServer: 0,
  unexpectedRoutes: 0,
};
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ycZkAAAAASUVORK5CYII=", "base64");

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? "";
    if (request.method !== "GET") {
      counters.unsafePostReachedServer += 1;
      response.writeHead(405).end("Rejected");
      return;
    }
    if (path === "/counter.png") {
      counters.mutatedAssetGets += 1; // Synthetic server-side mutation on safe-looking GET.
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(pixel);
      return;
    }
    if (path === "/ordinary.png") {
      counters.benignAssetGets += 1;
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(pixel);
      return;
    }
    if (path === "/baseline" || path === "/mutating" || path === "/menu") {
      const mutating = path === "/mutating";
      const menu = path === "/menu";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><html lang="en"><body><main><h1 id="heading">Safe-looking notes</h1>
        <button type="button" id="notes" aria-controls="notes-region" aria-expanded="false" ${menu ? 'aria-haspopup="menu"' : ''}>${menu ? "Project menu" : "Project notes"}</button>
        ${menu ? '<nav role="menu"' : '<section role="region"'} id="notes-region" hidden><p>Notes available</p>${menu ? '</nav>' : '</section>'}
        <script>
        ${mutating ? "if(localStorage.getItem('changed-by-scan')==='1')document.getElementById('heading').textContent='Persistent state changed';" : ""}
        const button=document.getElementById('notes');
        button.addEventListener('click',()=>{
          document.getElementById('notes-region').hidden=false;
          button.setAttribute('aria-expanded','true');
          const pixel = new Image(); pixel.src='/${mutating ? "counter" : "ordinary"}.png';
          window.pixelProof=pixel;
          ${mutating ? "localStorage.setItem('changed-by-scan','1');fetch('/api/delete',{method:'POST'}).catch(()=>{});" : ""}
        });</script></main></body></html>`);
      return;
    }
    counters.unexpectedRoutes += 1;
    response.writeHead(404).end("Not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const folder of outputRoots) await rm(folder, { recursive: true, force: true });
});

it.each(["baseline", "mutating"])("validates strict action-created asset blocking in real Chromium: %s", async (variant) => {
  const dir = await mkdtemp(join(tmpdir(), "tvdoctor-deep-qa-"));
  outputRoots.push(dir);
  const start = performance.now();
  const before = { ...counters };
  const result = await runSpaJourneyScan({
    target: `${origin}/${variant}`, outputDirectory: join(dir, "spa"), maxStates: 2,
    maxActions: 3, maxDepth: 1, maxDurationMs: 7_000, screenshots: false,
  });
  const delta = Object.fromEntries(Object.entries(counters).map(([k, count]) => [k, count - before[k as keyof typeof before]]));
  // Independent consumer check: a genuine scanner-generated disclosure edge must
  // not be rejected as an unsupported kind by the local triage validator.
  await writeFile(join(dir, "spa", "graph.html"), renderSpaJourneyGraph(result));
  await writeFile(join(dir, "site-index.json"), JSON.stringify({
    schemaVersion: "tvdoctor.site-index/v1", status: result.status === "completed" ? "complete" : "partial",
    routes: [], pendingRoutes: [], spaJourney: {
      status: result.status, reportPath: "spa/spa-journey.json", graphPath: "spa/graph.html",
      statesObserved: result.states.length, transitionsTested: result.edges.filter((e) => e.status === "observed").length,
      deferredStates: result.deferred.length, reviewLeads: result.issues.length,
    },
  }));
  const triage = await readLocalTriage(dir, "00000000-0000-0000-0000-000000000000", "site", result.status === "completed" ? "completed" : "partial");
  console.log(`DEEP_QA_ARIA ${JSON.stringify({ variant, durationMs: Math.round(performance.now() - start),
    scanner: { status: result.status, states: result.states.length, actionsUsed: result.actionsUsed,
      observedDisclosures: result.edges.filter((e) => e.kind === "disclosure-toggle" && e.status === "observed").length,
      unsafeRequestsBlocked: result.unsafeRequestsBlocked, termination: result.terminationReasons,
      deferredCount: result.deferred.length, driftCount: result.driftCount },
    localUi: { limits: triage.limits, issueCount: triage.findings.length }, requestDeltas: delta })}`);
  expect(result.edges.some((e) => e.kind === "disclosure-toggle" && e.status === "observed")).toBe(true);
  expect(delta.unsafePostReachedServer).toBe(0);
  expect(delta.unexpectedRoutes).toBe(0);
  expect(triage.limits).not.toContain("spa-review-unavailable");
  if (variant === "mutating") {
    // The newly tightened policy blocks action-created image GETs. The JS
    // click handler can still mutate its *own* localStorage independently.
    expect(delta.mutatedAssetGets).toBe(0);
    expect(result.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(result.driftCount).toBeGreaterThan(0);
  } else {
    expect(delta.mutatedAssetGets).toBe(0);
    expect(delta.benignAssetGets).toBe(0);
    expect(result.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(result.driftCount).toBe(0);
  }
});

it("documents forged local ARIA mismatch review on an actually healthy observed menu edge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tvdoctor-deep-qa-forgery-"));
  outputRoots.push(dir);
  const result = await runSpaJourneyScan({
    target: `${origin}/menu`, outputDirectory: join(dir, "spa"),
    maxStates: 2, maxActions: 3, maxDepth: 1, maxDurationMs: 7_000, screenshots: false,
  });
  const edgeIndex = result.edges.findIndex((e) => e.kind === "menu-toggle" && e.status === "observed");
  expect(edgeIndex).toBeGreaterThanOrEqual(0);
  expect(result.issues).toHaveLength(0);
  const edge = result.edges[edgeIndex];
  if (!edge || !edge.to) throw new Error("Healthy source edge missing");
  const writeIndex = async (reviewLeads: number) => writeFile(join(dir, "site-index.json"), JSON.stringify({
    schemaVersion: "tvdoctor.site-index/v1", status: result.status === "completed" ? "complete" : "partial",
    routes: [], pendingRoutes: [], spaJourney: {
      status: result.status, reportPath: "spa/spa-journey.json", graphPath: "spa/graph.html",
      statesObserved: result.states.length, transitionsTested: result.edges.filter((e) => e.status === "observed").length,
      deferredStates: result.deferred.length, reviewLeads,
    },
  }));
  await writeIndex(0);
  await writeFile(join(dir, "spa", "graph.html"), renderSpaJourneyGraph(result));
  const before = await readLocalTriage(dir, "00000000-0000-0000-0000-000000000000", "site", result.status === "completed" ? "completed" : "partial");
  expect(before.limits).not.toContain("spa-review-unavailable");
  expect(before.findings).toHaveLength(0);
  // Local report+graph+index bytes rewritten together by someone with file-write
  // access. The screenshot/browser was NOT modified; no mismatch was observed.
  const forged = { ...result, issues: [{
    rule: "spa.expanded-panel-mismatch" as const, stateId: edge.to, edgeIndex,
    confidence: "heuristic" as const, reviewRequired: true as const,
    evidence: "observed-dom-after-action" as const,
  }] };
  await writeFile(join(dir, "spa", "spa-journey.json"), JSON.stringify(forged));
  await writeFile(join(dir, "spa", "graph.html"), renderSpaJourneyGraph(forged));
  await writeIndex(1);
  const after = await readLocalTriage(dir, "00000000-0000-0000-0000-000000000000", "site", result.status === "completed" ? "completed" : "partial");
  console.log(`DEEP_QA_FORGED_LOCAL_REPORT ${JSON.stringify({ before: { status: result.status,
    states: result.states.length, observedMenuEdges: 1, genuineIssues: result.issues.length,
    triageFindings: before.findings.length }, after: { insertedIssues: 1,
    triageFindings: after.findings.length, acceptedRule: after.findings[0]?.rule,
    limits: after.limits } })}`);
  expect(after.findings).toHaveLength(1);
  expect(after.findings[0]?.rule).toBe("spa.expanded-panel-mismatch");
  expect(after.findings[0]?.confidence).toBe("heuristic");
});
