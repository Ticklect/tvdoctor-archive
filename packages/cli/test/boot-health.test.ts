import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runQaWorkflow } from "../src/qa-workflow.js";
import {
  captureBootHealthOriginal, runBootHealthCapture, runBootHealthVerify,
  runBootHealthAccept, type BootHealthConfig,
} from "../src/boot-health.js";
import type {
  PublicRouteHealthBrowserFactory, PublicRouteHealthContent, PublicRouteHealthDocument,
} from "../src/public-route-health.js";

const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const content = "Documentation Introduction. This is the independently authored full expected introduction page with enough substantial content for verification.";
const route: BootHealthConfig = {
  baseUrl: "http://127.0.0.1:43281/", path: "/docs/introduction",
  heading: "Documentation Introduction", expectedMainTextSha256: sha(content),
};
const url = new URL(route.path, route.baseUrl).href;
const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function temp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-boot-health-"));
  roots.push(root);
  return root;
}
type Kind = "blank" | "repaired" | "counterfeit" | "heading-only"
  | "auth-shell" | "hidden-heading" | "replaced-heading" | "loading";
function observation(kind: Kind): PublicRouteHealthContent {
  const seen = kind === "repaired" || kind === "counterfeit" || kind === "heading-only"
    || kind === "hidden-heading" || kind === "replaced-heading";
  const visible = kind !== "hidden-heading";
  const text = kind === "repaired" || kind === "replaced-heading" || kind === "hidden-heading"
    ? content : kind === "counterfeit" ? "Documentation Introduction Please sign in first"
      : kind === "heading-only" ? route.heading : kind === "loading" ? "Loading..." : "";
  return {
    finalUrl: url, navigationCount: 1,
    headingCount: seen ? 1 : 0, headingVisible: seen && visible,
    mainCount: 1, headingInMainCount: seen ? 1 : 0,
    headingInMainVisible: seen && visible,
    headingContextSha256: seen ? "a".repeat(64) : null,
    sameHeadingNode: kind !== "replaced-heading",
    mainTextSha256: text ? sha(text) : null, mainTextLength: text.length,
    errorOrLoginShell: kind === "auth-shell",
  };
}
interface BrowserCounters { launches: number; closes: number; visits: number; observes: number; pauseMs: number[] }
function fakeBrowser(
  queues: readonly (readonly Kind[])[],
  counters: BrowserCounters,
  documentChanges: Partial<PublicRouteHealthDocument> = {},
): PublicRouteHealthBrowserFactory {
  return async () => {
    const stage = queues[counters.launches++] ?? ["loading"];
    let index = 0;
    return {
      async navigate(destination) {
        counters.visits++;
        expect(destination).toBe(url);
        return { requestUrl: url, responseUrl: url, finalUrl: url,
          method: "GET", status: 200, mainFrameDocument: true,
          navigationCount: 1, redirectCount: 0,
          contentType: "text/html; charset=utf-8", ...documentChanges };
      },
      async inspect(name) {
        counters.observes++;
        expect(name).toBe(route.heading);
        const kind = stage[Math.min(index, stage.length - 1)] ?? "loading";
        index++;
        return observation(kind);
      },
      async close() { counters.closes++; },
    };
  };
}
const counts = (): BrowserCounters => ({ launches: 0, closes: 0, visits: 0, observes: 0, pauseMs: [] });
const pause = (c: BrowserCounters) => async (ms: number) => { c.pauseMs.push(ms); };
async function capture() {
  const parent = await temp();
  const root = join(parent, "original");
  const c = counts();
  const result = await runBootHealthCapture({ authorized: true, route, outputRoot: root,
    createBrowser: fakeBrowser([["blank", "blank", "blank"]], c),
    pause: pause(c) });
  expect(result).toMatchObject({ schemaVersion: "tvdoctor.boot-health-capture/v1",
    classification: "VERIFIED_ORIGINAL", reason: null });
  expect(result.originalPath).toBe(join(root, "original.json"));
  return { parent, root, result, c };
}
async function writeReport(originalRoot: string, partial = false): Promise<void> {
  const store = await createArtifactStore(originalRoot);
  const source = sampleReportInput();
  await writeReportBundle(store, buildTVDoctorReportV1({
    ...source,
    run: { ...source.run, mode: "quick", status: partial ? "partial" : "completed" },
    target: { ...source.target, platform: "web", location: url,
      environment: { browser: "chromium", inputMode: "keyboard",
        keyboardInteractions: "disabled", safeLinkNavigation: "disabled" } },
    coverage: { ...source.coverage,
      packs: [{ pack: "navigation", status: partial ? "partial" : "completed" }],
      budget: { ...source.coverage.budget, exhausted: [] } },
    issues: [], replays: [], artifacts: [],
  }));
}
function qaRunner(tracker: { runs: number }, partial = false) {
  return async (args: readonly string[]) => {
    tracker.runs++;
    const outputRoot = args[3] ?? "";
    const qa = await runQaWorkflow({
      source: "url", target: url, outputRoot, mode: "quick",
      failOn: "any", safeInteractions: false, safeLinks: false,
      renderBrief: renderAgentRepairBrief,
      execute: async () => {
        await writeReport(join(outputRoot, "original"), partial);
        return { exitCode: partial ? 3 : 0, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1",
          status: partial ? "INCONCLUSIVE" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
          shouldFail: partial,
          scan: { status: partial ? "partial" : "completed",
            reportPath: join(outputRoot, "original", "report.json") },
        }) };
      },
    });
    return { exitCode: qa.exitCode, stdout: JSON.stringify(qa) };
  };
}

describe("boot-health source-backed initial blank MAIN and authored repair proof", () => {
  it("creates immutable original with hashed route/config, no private URL/text", async () => {
    const f = await capture();
    expect(f.c).toMatchObject({ launches: 1, closes: 1, visits: 1, observes: 3 });
    expect(f.c.pauseMs).toEqual([1800, 180]);
    const bytes = await readFile(f.result.originalPath ?? "");
    expect(sha(bytes)).toBe(f.result.originalSha256);
    const witness = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    expect(witness).toMatchObject({
      schemaVersion: "tvdoctor.boot-health-original/v1",
      browserAuthority: "isolated-chromium-exact-public-document-get",
      sourceDocumentStatus: 200, sourceDocumentNavigations: 1,
      blankMainObserved: true, settledSamples: 3, hydrationGraceMs: 1800,
      noRedirects: true,
    });
    expect(witness["configSha256"]).toBe(sha(JSON.stringify(["boot-config/v1",
      new URL(route.baseUrl).origin, route.path, route.heading, route.expectedMainTextSha256])));
    expect(witness["routeSha256"]).toBe(sha(JSON.stringify([
      "boot-document/v1", new URL(route.baseUrl).origin, route.path])));
    expect(witness["headingSha256"]).toBe(sha(JSON.stringify(["boot-heading/v1", route.heading])));
    for (const secret of [url, route.heading, f.parent]) expect(bytes.toString()).not.toContain(secret);
    await expect(captureBootHealthOriginal({ authorized: true, route, outputRoot: f.root,
      createBrowser: fakeBrowser([["blank", "blank", "blank"]], counts()),
      pause: async () => undefined })).resolves.toMatchObject({ classification: "INCONCLUSIVE" });
  });
  it.each([
    ["late hydration", ["blank", "loading", "repaired"]],
    ["auth shell", ["auth-shell", "auth-shell", "auth-shell"]],
    ["intentional message", ["loading", "loading", "loading"]],
    ["nonblank heading", ["repaired", "repaired", "repaired"]],
    ["transient blank", ["blank", "blank", "loading"]],
  ] as const)("rejects inconclusive boot original: %s", async (_name, states) => {
    const root = join(await temp(), "capture");
    const c = counts();
    const result = await runBootHealthCapture({ authorized: true, route, outputRoot: root,
      createBrowser: fakeBrowser([states], c), pause: pause(c) });
    expect(result.classification).toBe("INCONCLUSIVE");
    expect(result.originalPath).toBeNull();
  });
  it.each([
    ["redirect", { redirectCount: 1 }],
    ["login 401", { status: 401 }],
    ["not html", { contentType: "application/json" }],
    ["different url", { finalUrl: "http://127.0.0.1:43281/login" }],
    ["POST", { method: "POST" }],
    ["two documents", { navigationCount: 2 }],
  ] as const)("refuses initial document drift: %s", async (_name, documentChanges) => {
    const c = counts();
    expect(await runBootHealthCapture({ authorized: true, route,
      outputRoot: join(await temp(), "capture"),
      createBrowser: fakeBrowser([["blank", "blank", "blank"]], c, documentChanges),
      pause: pause(c) })).toMatchObject({ classification: "INCONCLUSIVE" });
  });
  it.each([
    { ...route, baseUrl: "http://user:pw@127.0.0.1:43281/" },
    { ...route, baseUrl: "http://127.0.0.1:43281/?token=secret" },
    { ...route, path: "/api/delete" },
    { ...route, path: "/docs/../login" },
    { ...route, path: "/docs#hidden" },
    { ...route, heading: "<img onerror=alert(1)>" },
    { ...route, expectedMainTextSha256: "A".repeat(64) },
    { ...route, unexpected: "private" },
  ])("rejects unsafe authored origin/path/heading or extra fields before browser", async (invalid) => {
    const c = counts();
    expect(await runBootHealthCapture({ authorized: true,
      route: invalid, outputRoot: join(await temp(), "capture"),
      createBrowser: fakeBrowser([["blank"]], c) })).toMatchObject({
        classification: "INCONCLUSIVE", originalSha256: null,
      });
    expect(c.launches).toBe(0);
  });
  it("requires explicit consent before any browser", async () => {
    const c = counts();
    expect(await runBootHealthCapture({ authorized: false, route,
      outputRoot: join(await temp(), "capture"),
      createBrowser: fakeBrowser([["blank"]], c) })).toMatchObject({
        classification: "INCONCLUSIVE", originalSha256: null,
      });
    expect(c.launches).toBe(0);
  });
  it("independently observes full authored MAIN and same heading DOM node, not just a 200/heading", async () => {
    const source = await capture();
    const c = counts();
    const verified = await runBootHealthVerify({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "verify"),
      createBrowser: fakeBrowser([["repaired", "repaired"]], c), pause: pause(c) });
    expect(verified).toEqual({
      schemaVersion: "tvdoctor.boot-health-verification/v1",
      classification: "PAGE_CONTENT_RESTORED", originalSha256: source.result.originalSha256,
      regressionChecked: false, reason: null,
    });
    expect(c).toMatchObject({ launches: 1, visits: 1, observes: 2, closes: 1 });
    expect(JSON.parse(await readFile(join(source.parent, "verify", "verification.json"), "utf8")))
      .toEqual(verified);
  });
  it.each([
    ["counterfeit", ["counterfeit", "counterfeit"]],
    ["heading alone", ["heading-only", "heading-only"]],
    ["hidden heading", ["hidden-heading", "hidden-heading"]],
    ["replaced heading", ["replaced-heading", "replaced-heading"]],
    ["content swaps", ["repaired", "counterfeit"]],
    ["auth error shell", ["auth-shell", "auth-shell"]],
  ] as const)("fails closed on untrusted repaired content: %s", async (_name, states) => {
    const source = await capture();
    const verdict = await runBootHealthVerify({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "verify"),
      createBrowser: fakeBrowser([states], counts()), pause: async () => undefined });
    expect(verdict.classification).toBe("INCONCLUSIVE");
  });
  it("reproduces only stable blank original in a fresh context", async () => {
    const source = await capture();
    const result = await runBootHealthVerify({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "verify"),
      createBrowser: fakeBrowser([["blank", "blank", "blank"]], counts()),
      pause: async () => undefined });
    expect(result).toMatchObject({ classification: "REPRODUCED", regressionChecked: false });
  });
  it("rejects original SHA/config/source mutation before fresh browser", async () => {
    const source = await capture();
    const c = counts();
    const sourceOptions = { authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: "0".repeat(64),
      outputRoot: join(source.parent, "verify"),
      createBrowser: fakeBrowser([["repaired", "repaired"]], c), pause: async () => undefined };
    expect((await runBootHealthVerify(sourceOptions)).classification).toBe("INCONCLUSIVE");
    expect(c.launches).toBe(0);
    await writeFile(source.result.originalPath ?? "", "{}");
    expect((await runBootHealthVerify({
      ...sourceOptions, expectedOriginalSha256: source.result.originalSha256 ?? "",
    })).classification).toBe("INCONCLUSIVE");
    expect(c.launches).toBe(0);
  });
  it("accepts only dual independent positives around complete fresh QA; writes redacted summary", async () => {
    const source = await capture();
    const c = counts();
    const qa = { runs: 0 };
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], ["repaired", "repaired"]], c),
      pause: pause(c), executeQa: qaRunner(qa),
      checkAuthoredConfig: async () => true });
    expect(result).toMatchObject({
      status: "PAGE_CONTENT_RESTORED", exitCode: 0, shouldFail: false,
      verification: { status: "PAGE_CONTENT_RESTORED", artifact: "verification/verification.json" },
      regression: { status: "COMPLETED", verified: 0, artifact: "regression/qa-summary.json" },
      postRegressionVerification: { status: "PAGE_CONTENT_RESTORED",
        artifact: "post-regression-verification/verification.json" },
    });
    expect(qa.runs).toBe(1);
    expect(c).toMatchObject({ launches: 2, visits: 2, closes: 2 });
    const summary = await readFile(join(source.parent, "accept", "boot-health-accept.json"), "utf8");
    expect(JSON.parse(summary)).toEqual(result);
    for (const privateValue of [url, route.heading, source.parent, route.path]) {
      expect(summary).not.toContain(privateValue);
    }
  });
  it("never calls final browser on incomplete fresh QA or wrong private config", async () => {
    const source = await capture();
    const c = counts();
    const qa = { runs: 0 };
    let configChecks = 0;
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], ["repaired", "repaired"]], c),
      pause: pause(c), executeQa: qaRunner(qa, true),
      checkAuthoredConfig: async () => ++configChecks <= 10 });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.regression.status).toBe("INCOMPLETE");
    expect(result.postRegressionVerification.status).toBe("NOT_RUN");
    expect(c.launches).toBe(1);
    expect(qa.runs).toBe(1);
  });
  it.each([
    ["counterfeit", ["counterfeit", "counterfeit"], "INCONCLUSIVE"],
    ["blank again", ["blank", "blank", "blank"], "REPRODUCED"],
    ["changed main", ["repaired", "counterfeit"], "INCONCLUSIVE"],
    ["login shell", ["auth-shell", "auth-shell"], "INCONCLUSIVE"],
  ] as const)("does not accept a stale first positive after fresh QA: %s", async (_name, final, expected) => {
    const source = await capture();
    const c = counts();
    const qa = { runs: 0 };
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], final], c),
      pause: pause(c), executeQa: qaRunner(qa) });
    expect(result.status).toBe(expected);
    expect(result.status).not.toBe("PAGE_CONTENT_RESTORED");
    expect(result.verification.status).toBe("PAGE_CONTENT_RESTORED");
    expect(result.regression.status).toBe("COMPLETED");
    expect(result.regression.verified).toBe(0);
    expect(result.postRegressionVerification.status).not.toBe("PAGE_CONTENT_RESTORED");
    expect(c.launches).toBe(2);
    expect(qa.runs).toBe(1);
  });
  it("refuses a fake clean QA child without saved source and policy evidence", async () => {
    const source = await capture();
    const c = counts();
    let calls = 0;
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], ["repaired", "repaired"]], c),
      pause: pause(c),
      executeQa: async () => {
        calls++;
        return { exitCode: 0, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.qa/v1", status: "NO_VERIFIED_FAILURES_IN_COVERAGE",
          summary: { verified: 0, review: 0, untested: 0 },
        }) };
      },
    });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.regression.status).toBe("FAILED");
    expect(result.postRegressionVerification.status).toBe("NOT_RUN");
    expect(c.launches).toBe(1);
    expect(calls).toBe(1);
  });
  it("stops before final verification on private configuration drift during QA", async () => {
    const source = await capture();
    const c = counts();
    const qa = { runs: 0 };
    let configChecks = 0;
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], ["repaired", "repaired"]], c),
      pause: pause(c), executeQa: qaRunner(qa),
      checkAuthoredConfig: async () => ++configChecks < 3 });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(c.launches).toBe(1);
    expect(qa.runs).toBe(1);
    expect(configChecks).toBeGreaterThanOrEqual(3);
  });
  it("stops after QA changes the SHA-pinned original, without certifying repaired content", async () => {
    const source = await capture();
    const c = counts();
    const qa = { runs: 0 };
    const trustedQa = qaRunner(qa);
    const result = await runBootHealthAccept({ authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: join(source.parent, "accept"),
      createBrowser: fakeBrowser([["repaired", "repaired"], ["repaired", "repaired"]], c),
      pause: pause(c), executeQa: async (args) => {
        const answer = await trustedQa(args);
        await writeFile(source.result.originalPath ?? "", "{\"tampered\":true}");
        return answer;
      } });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.reason).toMatch(/original|source/u);
    expect(c.launches).toBe(1);
    expect(qa.runs).toBe(1);
  });
  it("refuses reused acceptance output and refuses source/output root overlap", async () => {
    const source = await capture();
    const c = counts();
    const root = join(source.parent, "accept");
    const opts = { authorized: true, route,
      originalPath: source.result.originalPath ?? "",
      expectedOriginalSha256: source.result.originalSha256 ?? "",
      outputRoot: root, createBrowser: fakeBrowser([["repaired", "repaired"]], c),
      pause: pause(c), executeQa: qaRunner({ runs: 0 }) };
    const first = await runBootHealthAccept(opts);
    expect(first.status).not.toBe("ERROR");
    expect((await runBootHealthAccept(opts)).status).toBe("ERROR");
    const overlapping = await runBootHealthAccept({ ...opts, outputRoot: source.root });
    expect(overlapping.status).toBe("INCONCLUSIVE");
  });
});
