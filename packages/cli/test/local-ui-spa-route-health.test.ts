import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import {
  LocalSpaRouteHealthRequestError, inspectLocalSpaRouteHealthAcceptance,
  inspectLocalSpaRouteHealthCapture, parseLocalSpaRouteHealthRequest,
  prepareLocalSpaRouteHealthConfig,
} from "../src/local-ui-spa-route-health.js";
import { runSpaRouteHealthAcceptance } from "../src/spa-route-health-accept.js";
import type { SpaRouteHealthVerifyResult } from "../src/spa-route-health.js";
import { runQaWorkflow } from "../src/qa-workflow.js";

const sha = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
const h = (value: unknown): string => sha(JSON.stringify(value));
const origin = "http://127.0.0.1:47771/";
const sourceUrl = `${origin}workspace`;
const requestBody = {
  authorized: true, baseUrl: origin, sourcePath: "/workspace", destinationPath: "/library",
  linkName: "Open library", heading: "Library documentation", expectedMainTextSha256: "a".repeat(64),
} as const;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function root(): Promise<string> {
  const temp = await mkdtemp(join(tmpdir(), "tvdoctor-spa-local-"));
  roots.push(temp);
  return temp;
}
async function original() {
  const parent = await root();
  const id = randomUUID();
  const request = parseLocalSpaRouteHealthRequest(requestBody);
  const config = await prepareLocalSpaRouteHealthConfig(request, parent, id);
  const folder = join(parent, id);
  await mkdir(folder);
  // Synthetic source-attested test fixture: exact schema and independent
  // SHA pins. Only the browser oracle may create production original.json.
  const witness = {
    schemaVersion: "tvdoctor.spa-route-health-original/v1",
    browserAuthority: "isolated-chromium-source-get-and-history-push", nonce: randomUUID(),
    configSha256: h(["spa-config/v1", new URL(origin).origin,
      request.sourcePath, request.destinationPath, request.linkName,
      request.heading, request.expectedMainTextSha256]),
    sourceRouteSha256: h(["spa-source/v1", new URL(origin).origin, request.sourcePath]),
    destinationRouteSha256: h(["spa-destination/v1", new URL(origin).origin, request.destinationPath]),
    linkNameSha256: h(["spa-link/v1", request.linkName]),
    headingSha256: h(["spa-heading/v1", request.heading]),
    expectedMainTextSha256: request.expectedMainTextSha256,
    sourceDocumentStatus: 200, sourceDocumentNavigations: 1,
    sourceSubstantiveMainObserved: true, destinationBlankMainObserved: true,
    sameDocument: true, exactHistoryPushes: 1, noRedirectsOrBlockedRequests: true,
  };
  const bytes = Buffer.from(JSON.stringify(witness, null, 2) + "\n");
  const originalPath = join(folder, "original.json");
  await writeFile(originalPath, bytes, { flag: "wx" });
  const result = {
    schemaVersion: "tvdoctor.spa-route-health-capture/v1" as const,
    classification: "VERIFIED_ORIGINAL" as const,
    originalPath, originalSha256: sha(bytes), reason: null,
  };
  return { parent, id, request, config, folder, result, witness };
}
async function writeQaSource(folder: string, incomplete = false): Promise<void> {
  const store = await createArtifactStore(folder);
  const sample = sampleReportInput();
  await writeReportBundle(store, buildTVDoctorReportV1({
    ...sample, run: { ...sample.run, mode: "quick", status: incomplete ? "partial" : "completed" },
    target: { ...sample.target, platform: "web", location: sourceUrl,
      environment: { browser: "chromium", inputMode: "keyboard",
        keyboardInteractions: "disabled", safeLinkNavigation: "disabled" } },
    coverage: { ...sample.coverage,
      packs: [{ pack: "navigation", status: incomplete ? "partial" : "completed" }],
      budget: { ...sample.coverage.budget, exhausted: [] } },
    issues: [], replays: [], artifacts: [],
  }));
}
async function accepted(incomplete = false) {
  const fixture = await original();
  const id = randomUUID();
  const folder = join(fixture.parent, id);
  const fakeVerify = async (args: { readonly outputRoot: string }): Promise<SpaRouteHealthVerifyResult> => {
    await mkdir(args.outputRoot);
    const result: SpaRouteHealthVerifyResult = {
      schemaVersion: "tvdoctor.spa-route-health-verification/v1",
      classification: "ROUTE_CONTENT_RESTORED",
      originalSha256: fixture.result.originalSha256, regressionChecked: false, reason: null,
    };
    await writeFile(join(args.outputRoot, "verification.json"), JSON.stringify(result), { flag: "wx" });
    return result;
  };
  const result = await runSpaRouteHealthAcceptance({
    authorized: true, route: fixture.config.route,
    originalPath: fixture.result.originalPath,
    expectedOriginalSha256: fixture.result.originalSha256, outputRoot: folder,
    executeVerify: fakeVerify as typeof import("../src/spa-route-health.js").verifySpaRouteHealth,
    executeQa: async (args) => {
      const outputRoot = args[3] ?? "";
      const qa = await runQaWorkflow({
        source: "url", target: sourceUrl, outputRoot, mode: "quick", failOn: "any",
        safeInteractions: false, safeLinks: false, renderBrief: renderAgentRepairBrief,
        execute: async () => {
          await writeQaSource(join(outputRoot, "original"), incomplete);
          return { exitCode: incomplete ? 3 : 0, stdout: JSON.stringify({
            schemaVersion: "tvdoctor.developer-check/v1",
            status: incomplete ? "INCONCLUSIVE" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
            shouldFail: incomplete,
            scan: { status: incomplete ? "partial" : "completed",
              reportPath: join(outputRoot, "original", "report.json") },
          }) };
        },
      });
      return { exitCode: qa.exitCode, stdout: JSON.stringify(qa) };
    },
  });
  return { fixture, id, folder, result };
}
describe("local SPA route-health strict request boundary", () => {
  it("writes exact create-only private config with digest, not into public job directory", async () => {
    const parent = await root();
    const id = randomUUID();
    const request = parseLocalSpaRouteHealthRequest(requestBody);
    expect(request).toEqual(requestBody);
    const config = await prepareLocalSpaRouteHealthConfig(request, parent, id);
    const bytes = await readFile(config.configPath);
    expect(config.configSha256).toBe(sha(bytes));
    expect(config.configPath).toBe(join(parent, ".spa-route-health-configs", `${id}.json`));
    expect(JSON.parse(bytes.toString())).toEqual({ schemaVersion: "tvdoctor.spa-route-health-config/v1",
      baseUrl: requestBody.baseUrl, sourcePath: requestBody.sourcePath,
      destinationPath: requestBody.destinationPath, linkName: requestBody.linkName,
      heading: requestBody.heading, expectedMainTextSha256: requestBody.expectedMainTextSha256 });
    await expect(prepareLocalSpaRouteHealthConfig(request, parent, id)).rejects.toThrow();
  });

  it.each([
    [null, 400], [[], 400],
    [{ ...requestBody, authorized: false }, 403],
    [{ ...requestBody, authorized: undefined }, 403],
    [{ ...requestBody, unknown: "private" }, 400],
    [{ ...requestBody, baseUrl: "http://user:pass@127.0.0.1:47771/" }, 400],
    [{ ...requestBody, baseUrl: `${origin}workspace` }, 400],
    [{ ...requestBody, baseUrl: `${origin}?password=private` }, 400],
    [{ ...requestBody, baseUrl: `${origin}#private` }, 400],
    [{ ...requestBody, baseUrl: "javascript:alert(1)" }, 400],
    [{ ...requestBody, sourcePath: "//external/path" }, 400],
    [{ ...requestBody, sourcePath: "/..//library" }, 400],
    [{ ...requestBody, destinationPath: "/library?secret=1" }, 400],
    [{ ...requestBody, destinationPath: "/library#token" }, 400],
    [{ ...requestBody, destinationPath: "/../library" }, 400],
    [{ ...requestBody, destinationPath: "/api/delete" }, 400],
    [{ ...requestBody, sourcePath: "/login" }, 400],
    [{ ...requestBody, sourcePath: requestBody.destinationPath }, 400],
    [{ ...requestBody, heading: "https://private.example" }, 400],
    [{ ...requestBody, linkName: "Delete account" }, 400],
    [{ ...requestBody, linkName: "Open http://private.example" }, 400],
    [{ ...requestBody, linkName: "Open\n library" }, 400],
    [{ ...requestBody, expectedMainTextSha256: "A".repeat(64) }, 400],
    [{ ...requestBody, expectedMainTextSha256: "abcd" }, 400],
  ] as const)("rejects hostile or unauthorised POST %#", (raw, expected) => {
    try { parseLocalSpaRouteHealthRequest(raw); throw new Error("invalid request was accepted"); }
    catch (error) {
      expect(error).toBeInstanceOf(LocalSpaRouteHealthRequestError);
      expect((error as LocalSpaRouteHealthRequestError).statusCode).toBe(expected);
    }
  });
});
describe("source-bound SPA capture and acceptance inspection, no browsers", () => {
  it("checks SHA-pinned negative original, not caller status or absent REVIEW finding", async () => {
    const fixture = await original();
    const capture = await inspectLocalSpaRouteHealthCapture(
      fixture.folder, fixture.id, fixture.result, fixture.request, fixture.config.configSha256);
    expect(capture).toEqual({ status: "VERIFIED_ORIGINAL",
      originalSha256: fixture.result.originalSha256, acceptReady: true,
      links: { original: `/reports/${fixture.id}/original.json` } });
    const command = { schemaVersion: "tvdoctor.spa-route-health-command/v1" as const,
      status: "VERIFIED_ORIGINAL" as const, exitCode: 1, shouldFail: true,
      originalSha256: fixture.result.originalSha256, regressionChecked: false, reason: null };
    expect(await inspectLocalSpaRouteHealthCapture(fixture.folder, fixture.id, command,
      fixture.request, fixture.config.configSha256)).toEqual(capture);
    expect(await inspectLocalSpaRouteHealthCapture(fixture.folder, fixture.id,
      { ...command, shouldFail: false }, fixture.request, fixture.config.configSha256)).toBeNull();
    expect(await inspectLocalSpaRouteHealthCapture(fixture.folder, fixture.id,
      { ...command, status: "INCONCLUSIVE", exitCode: 3 },
      fixture.request, fixture.config.configSha256)).toBeNull();
    expect(JSON.stringify(capture)).not.toContain(origin);
    expect(JSON.stringify(capture)).not.toContain(requestBody.linkName);
    expect(JSON.stringify(capture)).not.toContain(fixture.parent);
  });
  it("rejects altered original proof and wrong private config SHA before exposing links", async () => {
    const f = await original();
    const check = () => inspectLocalSpaRouteHealthCapture(f.folder, f.id,
      f.result, f.request, f.config.configSha256);
    expect(await check()).not.toBeNull();
    expect(await inspectLocalSpaRouteHealthCapture(f.folder, f.id, f.result, f.request,
      "0".repeat(64))).toBeNull();
    await writeFile(f.result.originalPath, JSON.stringify({ ...f.witness,
      destinationBlankMainObserved: false }));
    expect(await check()).toBeNull();
  });
  it("rejects symlinked private config file", async () => {
    const f = await original();
    const replacement = join(f.parent, "outside-config.json");
    await writeFile(replacement, await readFile(f.config.configPath));
    await rm(f.config.configPath);
    try { await symlink(replacement, f.config.configPath, "file"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    expect(await inspectLocalSpaRouteHealthCapture(f.folder, f.id, f.result,
      f.request, f.config.configSha256)).toBeNull();
  });
  it("checks actual saved dual positive browser reports and full fresh source-bound QA", async () => {
    const f = await accepted();
    expect(f.result).toMatchObject({ status: "ROUTE_CONTENT_RESTORED", exitCode: 0,
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "ROUTE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0 } });
    const inspected = await inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(inspected).toMatchObject({
      status: "ROUTE_CONTENT_RESTORED",
      links: { summary: `/reports/${f.id}/spa-route-health-accept.json`,
        verification: `/reports/${f.id}/verification/verification.json`,
        postRegressionVerification: `/reports/${f.id}/post-regression-verification/verification.json`,
        regression: `/reports/${f.id}/regression/qa-summary.json` },
    });
    const publicBytes = JSON.stringify(inspected);
    for (const privateString of [origin, sourceUrl, requestBody.linkName,
      requestBody.heading, f.fixture.parent]) expect(publicBytes).not.toContain(privateString);
  });
  it("retains source-proven partial QA as INCONCLUSIVE, never a restored SPA route", async () => {
    const f = await accepted(true);
    expect(f.result).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3,
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      regression: { status: "INCOMPLETE" },
      postRegressionVerification: { status: "NOT_RUN" },
    });
    const check = () => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check()).toMatchObject({
      status: "INCONCLUSIVE", regression: { status: "INCOMPLETE" },
      links: { regression: `/reports/${f.id}/regression/qa-summary.json` },
    });
    const summaryPath = join(f.folder, "regression", "qa-summary.json");
    const qa = JSON.parse(await readFile(summaryPath, "utf8")) as Record<string, unknown>;
    (qa["summary"] as Record<string, unknown>)["incompleteRoutes"] = 0;
    await writeFile(summaryPath, JSON.stringify(qa));
    expect(await check()).toBeNull();
  });
  it("rejects caller-only success, wrong original SHA and tampered browser evidence", async () => {
    const f = await accepted();
    const check = () => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    expect(await inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, "b".repeat(64), f.fixture.request, f.fixture.config.configSha256)).toBeNull();
    await writeFile(join(f.folder, "verification", "verification.json"), JSON.stringify({
      schemaVersion: "tvdoctor.spa-route-health-verification/v1", classification: "INCONCLUSIVE",
      originalSha256: f.fixture.result.originalSha256, regressionChecked: false, reason: "unproven",
    }));
    expect(await check()).toBeNull();
  });
  it("rejects a missing or downgraded final Chromium proof even with completed clean QA", async () => {
    const f = await accepted();
    const check = () => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    const final = join(f.folder, "post-regression-verification", "verification.json");
    await writeFile(final, JSON.stringify({
      schemaVersion: "tvdoctor.spa-route-health-verification/v1",
      classification: "REPRODUCED", originalSha256: f.fixture.result.originalSha256,
      regressionChecked: false, reason: null,
    }));
    expect(await check()).toBeNull();
    await rm(final);
    expect(await check()).toBeNull();
  });
  it("rejects changed original and authored config after positive verification and QA", async () => {
    const f = await accepted();
    const check = () => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    const originalPath = f.fixture.result.originalPath;
    const originalBytes = await readFile(originalPath);
    await writeFile(originalPath, JSON.stringify({ poisoned: true }));
    expect(await check()).toBeNull();
    await writeFile(originalPath, originalBytes);
    await writeFile(f.fixture.config.configPath, JSON.stringify({ schemaVersion: "tvdoctor.spa-route-health-config/v1",
      ...f.fixture.config.route, heading: "Different heading" }));
    expect(await check()).toBeNull();
  });
  it("rejects fabricated acceptance status and missing saved acceptance summary", async () => {
    const f = await accepted();
    const check = (result: typeof f.result) => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check(f.result)).not.toBeNull();
    expect(await check({ ...f.result, regression: { ...f.result.regression, verified: 2 } })).toBeNull();
    await rm(join(f.folder, "spa-route-health-accept.json"));
    expect(await check(f.result)).toBeNull();
  });
  it("refuses forged QA summary verified-count drift even when acceptance status is positive", async () => {
    const f = await accepted();
    const check = () => inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request, f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    const path = join(f.folder, "regression", "qa-summary.json");
    const qa = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    (qa["summary"] as Record<string, unknown>)["verified"] = 5;
    await writeFile(path, JSON.stringify(qa));
    expect(await check()).toBeNull();
  });
  it("refuses re-pinned wrong source target even when saved QA and acceptance are altered coherently", async () => {
    const f = await accepted();
    const reportPath = join(f.folder, "regression", "original", "report.json");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as Record<string, unknown>;
    (report["target"] as Record<string, unknown>)["location"] = `${origin}different`;
    const bytes = Buffer.from(JSON.stringify(report));
    await writeFile(reportPath, bytes);
    const changedSha = sha(bytes);
    const qaPath = join(f.folder, "regression", "qa-summary.json");
    const qa = JSON.parse(await readFile(qaPath, "utf8")) as Record<string, unknown>;
    (qa["scanPolicy"] as Record<string, unknown>)["reportSha256"] = changedSha;
    await writeFile(qaPath, JSON.stringify(qa));
    const spoof = { ...f.result, regression: { ...f.result.regression, reportSha256: changedSha } };
    await writeFile(join(f.folder, "spa-route-health-accept.json"), JSON.stringify(spoof));
    expect(await inspectLocalSpaRouteHealthAcceptance(f.folder, f.id, spoof,
      f.fixture.folder, f.fixture.result.originalSha256, f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
  });
});
