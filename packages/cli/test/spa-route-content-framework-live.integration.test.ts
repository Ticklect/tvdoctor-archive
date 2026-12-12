import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { installedSpaFramework, startSpaFramework, type SpaFramework } from
  "./fixtures/spa-route-content-framework/runner.mjs";
import { renderSpaJourneyGraph } from "../src/spa-graph.js";
import { runSpaJourneyScan, type SpaJourneyResult } from "../src/spa-journey.js";

/** This is separate from TVDOCTOR_FRAMEWORK_MARKET_LIVE to avoid surprise browsers. */
const LIVE = process.env["TVDOCTOR_SPA_ROUTE_CONTENT_FRAMEWORK_LIVE"] === "1";
const SELECTED = process.env["TVDOCTOR_SPA_ROUTE_CONTENT_FRAMEWORK_ONLY"];
const SCENARIOS = ["broken", "healthy", "delayed", "intentional-empty",
  "access-wall", "redirected", "unsafe-get"] as const;
const REVIEW_RULE = "spa.route-content-missing";
const PRIVATE = ["PRIVATE_SPA_SOURCE_MARKER_53c9", "PRIVATE_MUTATION_TOKEN_46e7",
  "A workspace with extensive public product notes", "No results found."];
// Next 15's webpack entry generation requires its project and linked installed
// dependencies to share a Windows volume (D: here). The disposable workspace
// stays inside this worker's exclusive new fixture directory and is removed.
const WORKSPACE = fileURLToPath(new URL("./fixtures/spa-route-content-framework/", import.meta.url));

function contentReview(result: SpaJourneyResult) {
  return result.issues.filter((issue) => issue.rule === REVIEW_RULE);
}

/** Source and persistence assertions use only digest identities, not app URLs or text. */
async function assertPrivateGraph(result: SpaJourneyResult, output: string, origin: string) {
  const json = await readFile(join(output, "spa-journey.json"), "utf8");
  expect(JSON.parse(json) as SpaJourneyResult).toEqual(result);
  const html = renderSpaJourneyGraph(result);
  for (const publicArtifact of [json, html]) {
    for (const forbidden of [...PRIVATE, origin, "/library", "/api/delete", "/login"]) {
      expect(publicArtifact, forbidden).not.toContain(forbidden);
    }
  }
  expect(result.states.every((state) => /^[a-f0-9]{20}$/u.test(state.id)
    && /^[a-f0-9]{20}$/u.test(state.routeIdentity))).toBe(true);
  expect(result.issues.filter((issue) => issue.rule === REVIEW_RULE)
    .every((issue) => issue.confidence === "heuristic" && issue.reviewRequired === true
      && issue.evidence === "observed-dom-after-action")).toBe(true);
}

for (const framework of ["react", "next"] as const satisfies readonly SpaFramework[]) {
  describe.skipIf(!LIVE || !installedSpaFramework(framework)
    || (SELECTED !== undefined && SELECTED !== framework))(
    `real ${framework} SPA content REVIEW classification (opt-in, serial Chromium)`, () => {
      it("distinguishes persistent blank main from hydrated, intentional, auth and unsafe routes", async () => {
        const root = await mkdtemp(join(WORKSPACE, `.runtime-${framework}-`));
        let app: Awaited<ReturnType<typeof startSpaFramework>> | undefined;
        try {
          app = await startSpaFramework(framework, root);
          for (const scenario of SCENARIOS) {
            const target = `${app.origin}/${scenario}`;
            const before = await fetch(target, { redirect: "manual" });
            expect(before.status, `${framework}/${scenario}: source document`).toBe(200);
            expect(before.headers.get("content-type")).toContain("text/html");
            const body = await before.text();
            if (framework === "next") {
              // Next SSR really provided the initial substantive source main.
              expect(body).toContain("Project workspace");
              expect(body).toContain("PRIVATE_SPA_SOURCE_MARKER_53c9");
            } else {
              // A Vite build provides a client-side React entry, not fixture-authored HTML.
              expect(body).toContain("/assets/");
              expect(body).not.toContain("Project workspace");
            }
            if (scenario === "redirected") {
              const loginResponse = await fetch(`${app.origin}/login`, { redirect: "manual" });
              expect([302, 307, 308]).toContain(loginResponse.status);
              const location = loginResponse.headers.get("location");
              expect(location).not.toBeNull();
              expect(new URL(location ?? "", app.origin).pathname).toBe("/signin");
            }

            const output = join(root, `scan-${scenario}`);
            // Each call launches/closes its own Chromium; the loop deliberately awaits
            // every scan before starting the next and Vitest does not use it.concurrent.
            const result = await runSpaJourneyScan({
              target, outputDirectory: output, screenshots: false, verifyIssues: false,
              // Next production hydration may fetch late same-origin .js chunks
              // after DOMContentLoaded. This explicit opt-in is limited to the
              // disposable fixture; action GETs and unsafe paths remain blocked.
              allowDynamicResources: framework === "next",
              maxStates: 3, maxActions: 6, maxDepth: 1, maxDurationMs: 18_000,
            });
            const review = contentReview(result);
            const observed = result.edges.filter((edge) => edge.kind === "anchor"
              && edge.status === "observed" && edge.to !== null && edge.from !== edge.to);
            const evidence = { framework, scenario, status: result.status,
              termination: result.terminationReasons, edges: result.edges.map((edge) =>
                ({ kind: edge.kind, status: edge.status, reason: edge.reason })),
              issues: result.issues.map((issue) => issue.rule) };
            if (scenario !== "redirected") {
              expect(observed.length, JSON.stringify(evidence)).toBeGreaterThanOrEqual(1);
            }
            expect(review, JSON.stringify(evidence)).toHaveLength(scenario === "broken" ? 1 : 0);
            if (scenario === "broken") {
              const routeEdge = observed.find((edge) => edge.to === review[0]?.stateId);
              expect(routeEdge, JSON.stringify(evidence)).toBeDefined();
              expect(review[0]?.edgeIndex).toBe(result.edges.indexOf(routeEdge as typeof result.edges[number]));
              expect(review[0]).toMatchObject({ rule: REVIEW_RULE, confidence: "heuristic",
                reviewRequired: true, evidence: "observed-dom-after-action" });
              // This diagnostic is a REVIEW and must never advertise an acceptance proof.
              expect(review[0]?.verification).toBeUndefined();
            }
            if (scenario === "unsafe-get") {
              expect(result.unsafeRequestsBlocked, JSON.stringify(evidence)).toBeGreaterThan(0);
              expect(result.terminationReasons).toContain("unsafe-network-request-blocked");
            }
            expect((await app.metrics()).unsafeHits, JSON.stringify(evidence)).toBe(0);
            await assertPrivateGraph(result, output, app.origin);
          }
        } finally {
          await app?.close();
          await rm(root, { recursive: true, force: true });
        }
      }, 300_000);
    },
  );
}
