import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import {
  inspectLocalRouteHealthAcceptance, inspectLocalRouteHealthCapture,
  parseLocalRouteHealthRequest, prepareLocalRouteHealthConfig,
  type LocalRouteHealthRequestError,
} from "../src/local-ui-route-health.js";
import {
  capturePublicRouteHealthOriginal,
  hashExpectedPublicMainText,
  type PublicRouteHealthBrowserFactory,
  type PublicRouteHealthCaptureResult,
} from "../src/public-route-health.js";
import { runPublicRouteHealthAcceptance } from "../src/public-route-health-accept.js";
import { runQaWorkflow } from "../src/qa-workflow.js";

const url = "http://127.0.0.1:47321/help";
const expected = "Product support These publicly available setup instructions show how to install safely.";
const input = {
  baseUrl: "http://127.0.0.1:47321/", path: "/help", heading: "Product support",
  expectedMainTextSha256: hashExpectedPublicMainText(expected), authorized: true,
} as const;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function temp() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-route-health-"));
  roots.push(root);
  return root;
}
function fakeBrowser(status: number): PublicRouteHealthBrowserFactory {
  return async () => ({
    navigate: async (asked) => {
      expect(asked).toBe(url);
      return { requestUrl: url, responseUrl: url, finalUrl: url, status,
        method: "GET", mainFrameDocument: true, redirectCount: 0,
        navigationCount: 1, contentType: "text/html; charset=UTF-8" };
    },
    inspect: async () => ({
      finalUrl: url, navigationCount: 1,
      headingCount: 1, headingVisible: true, mainCount: 1,
      headingInMainCount: 1, headingInMainVisible: true,
      headingContextSha256: "a".repeat(64), sameHeadingNode: true,
      mainTextSha256: input.expectedMainTextSha256,
      mainTextLength: expected.length, errorOrLoginShell: false,
    }),
    close: async () => { /* isolated fake context */ },
  });
}
async function capture() {
  const parent = await temp();
  const id = randomUUID();
  const request = parseLocalRouteHealthRequest(input);
  const config = await prepareLocalRouteHealthConfig(request, parent, id);
  const root = join(parent, id);
  const result = await capturePublicRouteHealthOriginal({
    authorized: true, route: config.route, outputRoot: root,
    createBrowser: fakeBrowser(404),
  });
  return { parent, id, request, config, root, result };
}
async function sourceQaReport(folder: string) {
  const store = await createArtifactStore(folder);
  const source = sampleReportInput();
  await writeReportBundle(store, buildTVDoctorReportV1({
    ...source,
    run: { ...source.run, mode: "quick", status: "completed" },
    target: { ...source.target, platform: "web", location: url,
      environment: { browser: "chromium", inputMode: "keyboard",
        keyboardInteractions: "disabled", safeLinkNavigation: "disabled" } },
    coverage: { ...source.coverage,
      packs: [{ pack: "navigation", status: "completed" }],
      budget: { ...source.coverage.budget, exhausted: [] } },
    issues: [], replays: [], artifacts: [],
  }));
}
async function acceptance() {
  const source = await capture();
  const jobId = randomUUID();
  const config = await prepareLocalRouteHealthConfig(source.request, source.parent, jobId);
  const root = join(source.parent, jobId);
  const result = await runPublicRouteHealthAcceptance({
    authorized: true, route: config.route,
    originalPath: source.result.originalPath ?? "",
    expectedOriginalSha256: source.result.originalSha256 ?? "",
    outputRoot: root, createBrowser: fakeBrowser(200),
    executeQa: async (args) => {
      const outputRoot = args[3] ?? "";
      const qa = await runQaWorkflow({
        source: "url", target: url, outputRoot, mode: "quick", failOn: "any",
        safeInteractions: false, safeLinks: false, renderBrief: renderAgentRepairBrief,
        execute: async () => {
          await sourceQaReport(join(outputRoot, "original"));
          return { exitCode: 0, stdout: JSON.stringify({
            schemaVersion: "tvdoctor.developer-check/v1",
            status: "NO_VERIFIED_FAILURES_AT_THRESHOLD", shouldFail: false,
            scan: { status: "completed",
              reportPath: join(outputRoot, "original", "report.json") },
          }) };
        },
      });
      return { exitCode: qa.exitCode, stdout: JSON.stringify(qa) };
    },
  });
  return { ...source, acceptance: { jobId, config, root, result } };
}

describe("local-only public route health POST and source-bound privacy boundary", () => {
  it("parses exactly the safe public route-health request and returns the original values", () => {
    expect(parseLocalRouteHealthRequest(input)).toEqual(input);
    expect(parseLocalRouteHealthRequest({ ...input, baseUrl: "http://127.0.0.1:47321" }))
      .toMatchObject({ baseUrl: "http://127.0.0.1:47321" });
  });

  it.each([
    null, {}, [], { ...input, authorized: false },
    { ...input, authorized: "true" }, { ...input, foo: "canary" },
    { ...input, baseUrl: "http://other.test/public" },
    { ...input, baseUrl: "http://user:pass@127.0.0.1:47321/" },
    { ...input, baseUrl: "http://127.0.0.1:47321/?private=1" },
    { ...input, path: "//evil.test/path" },
    { ...input, path: "/help?token=1" },
    { ...input, path: "/help#target" },
    { ...input, path: "/../admin" },
    { ...input, path: "/help/../admin" },
    { ...input, heading: "<img src=x onerror=alert(1)>" },
    { ...input, heading: "javascript:alert(1)" },
    { ...input, heading: "Product\u202e support" },
    { ...input, heading: "https://private.example/test" },
    { ...input, heading: " Product support" },
    { ...input, expectedMainTextSha256: "A".repeat(64) },
    { ...input, expectedMainTextSha256: "abc" },
  ])("rejects malformed, unauthorized, unsafe or extra-field POST data", (value) => {
    try {
      parseLocalRouteHealthRequest(value);
      throw new Error("unexpected accepted input");
    } catch (error) {
      const typed = error as LocalRouteHealthRequestError;
      expect([400, 403]).toContain(typed.statusCode);
      expect(typed.message).toMatch(/^(?:invalid-route-health-request|route-health-authorization-required)$/u);
      expect(JSON.stringify(typed)).not.toContain("private.example");
    }
  });

  it("creates a private create-only authored config with digest pin and rejects duplicates", async () => {
    const root = await temp();
    const request = parseLocalRouteHealthRequest(input);
    const id = randomUUID();
    const config = await prepareLocalRouteHealthConfig(request, root, id);
    const text = await readFile(config.configPath, "utf8");
    expect(text).toContain("tvdoctor.public-route-health-config/v1");
    expect(text).toContain(input.heading);
    expect(config.configPath).toContain(".route-health-configs");
    expect(config.configSha256).toMatch(/^[0-9a-f]{64}$/u);
    await expect(prepareLocalRouteHealthConfig(request, root, id)).rejects.toThrow();
    expect(await readFile(config.configPath, "utf8")).toBe(text);
  });

  it("independently confirms original 404 evidence from private config and versioned original.json", async () => {
    const fixture = await capture();
    const captureResult = await inspectLocalRouteHealthCapture(fixture.root, fixture.id,
      fixture.result, fixture.request, fixture.config.configSha256);
    expect(captureResult).toEqual({
      status: "VERIFIED_ORIGINAL", acceptReady: true,
      originalSha256: fixture.result.originalSha256,
      links: { original: `/reports/${fixture.id}/original.json` },
    });
    expect(JSON.stringify(captureResult)).not.toContain(input.heading);
    expect(JSON.stringify(captureResult)).not.toContain(url);
    const publicCliResult = await inspectLocalRouteHealthCapture(fixture.root, fixture.id, {
      schemaVersion: "tvdoctor.public-route-health-command/v1",
      status: "VERIFIED_ORIGINAL", originalSha256: fixture.result.originalSha256,
      exitCode: 1, shouldFail: true, regressionChecked: false, reason: null,
    }, fixture.request, fixture.config.configSha256);
    expect(publicCliResult).toEqual(captureResult);
    const falseSuccess = await inspectLocalRouteHealthCapture(fixture.root, fixture.id, {
      schemaVersion: "tvdoctor.public-route-health-command/v1",
      status: "VERIFIED_ORIGINAL", originalSha256: fixture.result.originalSha256,
      exitCode: 0, shouldFail: false, regressionChecked: false, reason: null,
    }, fixture.request, fixture.config.configSha256);
    expect(falseSuccess).toBeNull();
  });

  it("fails closed on forged original result, replaced source SHA or altered private authored config", async () => {
    const fixture = await capture();
    const check = async (result: PublicRouteHealthCaptureResult = fixture.result,
      configSha = fixture.config.configSha256) =>
      await inspectLocalRouteHealthCapture(fixture.root, fixture.id, result, fixture.request, configSha);
    expect(await check({ ...fixture.result, originalSha256: "a".repeat(64) })).toBeNull();
    expect(await check({ ...fixture.result, originalPath: join(fixture.parent, "different.json") })).toBeNull();
    expect(await check(fixture.result, "0".repeat(64))).toBeNull();
    expect(await check({ ...fixture.result, classification: "INCONCLUSIVE" })).toBeNull();
    await writeFile(fixture.config.configPath, "CHANGED BY ADVERSARY");
    expect(await check()).toBeNull();
  });

  it("rejects symlinked private config and symlinked original source", async () => {
    const fixture = await capture();
    const outside = join(fixture.parent, "elsewhere.json");
    await writeFile(outside, await readFile(fixture.config.configPath));
    await rm(fixture.config.configPath);
    try {
      await symlink(outside, fixture.config.configPath, "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Windows without Developer Mode cannot create symlinks. The now-missing
      // original private file must still reject the capture.
    }
    expect(await inspectLocalRouteHealthCapture(fixture.root, fixture.id, fixture.result,
      fixture.request, fixture.config.configSha256)).toBeNull();
  });

  it("validates a genuine fully composed mocked acceptance against saved browser and QA source artifacts", async () => {
    const fixture = await acceptance();
    const { jobId, config, root, result } = fixture.acceptance;
    expect(result.status).toBe("ROUTE_RESTORED");
    const publicResult = await inspectLocalRouteHealthAcceptance(root, jobId, result,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request, config.configSha256);
    expect(publicResult).toMatchObject({
      status: "ROUTE_RESTORED", verification: { status: "FIXED" },
      postRegressionVerification: { status: "FIXED" },
      regression: { status: "COMPLETED", verified: 0 },
      links: { summary: `/reports/${jobId}/route-health-accept.json` },
    });
    expect(JSON.stringify(publicResult)).not.toContain(input.heading);
    expect(JSON.stringify(publicResult)).not.toContain(url);
    expect(JSON.stringify(publicResult)).not.toContain(fixture.parent);
  });

  it("rejects forged, altered or missing acceptance components despite caller's ROUTE_RESTORED claim", async () => {
    const fixture = await acceptance();
    const { root, jobId, config, result } = fixture.acceptance;
    const check = async () => await inspectLocalRouteHealthAcceptance(root, jobId, result,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request, config.configSha256);
    expect(await check()).not.toBeNull();
    await writeFile(join(root, "verification", "verification.json"), JSON.stringify({
      schemaVersion: "tvdoctor.public-route-health-verification/v1",
      classification: "INCONCLUSIVE", originalSha256: fixture.result.originalSha256,
      regressionChecked: false, reason: "forged",
    }));
    expect(await check()).toBeNull();
  });

  it("never trusts acceptance JSON alone or a clean QA without a validated original", async () => {
    const fixture = await acceptance();
    const { root, jobId, config, result } = fixture.acceptance;
    const check = async (sha: string) => await inspectLocalRouteHealthAcceptance(root, jobId,
      result, fixture.root, sha, fixture.request, config.configSha256);
    expect(await check("0".repeat(64))).toBeNull();
    await writeFile(join(fixture.root, "original.json"), "{}");
    expect(await check(fixture.result.originalSha256 ?? "")).toBeNull();
  });

  it("rejects forged clean QA counts even if saved acceptance claims ROUTE_RESTORED", async () => {
    const fixture = await acceptance();
    const { root, jobId, result } = fixture.acceptance;
    const reportPath = join(root, "regression", "qa-summary.json");
    const qa = JSON.parse(await readFile(reportPath, "utf8")) as Record<string, unknown>;
    const summary = qa["summary"] as Record<string, unknown>;
    summary["verified"] = 9;
    await writeFile(reportPath, JSON.stringify(qa));
    const checked = await inspectLocalRouteHealthAcceptance(root, jobId, result,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request,
      fixture.config.configSha256);
    expect(checked).toBeNull();
  });

  it("rejects a wrong-route fresh QA report even when its SHA and acceptance JSON are rebaselined", async () => {
    const fixture = await acceptance();
    const { root, jobId, result } = fixture.acceptance;
    const path = join(root, "regression", "original", "report.json");
    const qaPath = join(root, "regression", "qa-summary.json");
    const report = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const reportTarget = report["target"] as Record<string, unknown>;
    reportTarget["location"] = "http://127.0.0.1:47321/different";
    const bytes = Buffer.from(JSON.stringify(report));
    await writeFile(path, bytes);
    const { createHash } = await import("node:crypto");
    const newSha = createHash("sha256").update(bytes).digest("hex");
    const qa = JSON.parse(await readFile(qaPath, "utf8")) as Record<string, unknown>;
    (qa["scanPolicy"] as Record<string, unknown>)["reportSha256"] = newSha;
    await writeFile(qaPath, JSON.stringify(qa));
    const altered = { ...result, regression: { ...result.regression, reportSha256: newSha } };
    await writeFile(join(root, "route-health-accept.json"), JSON.stringify(altered));
    const checked = await inspectLocalRouteHealthAcceptance(root, jobId, altered,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request,
      fixture.config.configSha256);
    expect(checked).toBeNull();
  });

  it("blocks a substituted original config during acceptance rather than silently rebaseline", async () => {
    const fixture = await acceptance();
    const { root, jobId, result } = fixture.acceptance;
    expect(await inspectLocalRouteHealthAcceptance(root, jobId, result,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request,
      fixture.config.configSha256)).not.toBeNull();
    await writeFile(fixture.config.configPath, JSON.stringify({
      schemaVersion: "tvdoctor.public-route-health-config/v1",
      baseUrl: input.baseUrl, path: "/different", heading: input.heading,
      expectedMainTextSha256: input.expectedMainTextSha256,
    }));
    expect(await inspectLocalRouteHealthAcceptance(root, jobId, result,
      fixture.root, fixture.result.originalSha256 ?? "", fixture.request,
      fixture.config.configSha256)).toBeNull();
  });
});
