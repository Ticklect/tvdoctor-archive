import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import {
  inspectLocalBootHealthAcceptance, inspectLocalBootHealthCapture,
  LocalBootHealthRequestError, parseLocalBootHealthRequest, prepareLocalBootHealthConfig,
} from "../src/local-ui-boot-health.js";
import { runQaWorkflow } from "../src/qa-workflow.js";

const sha = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
const hash = (value: unknown): string => sha(JSON.stringify(value));
const origin = "http://127.0.0.1:47771/";
const target = `${origin}dashboard`;
const body = { authorized: true, baseUrl: origin, path: "/dashboard", heading: "Project dashboard",
  expectedMainTextSha256: "a".repeat(64) } as const;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function makeRoot(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "tvdoctor-boot-ui-"));
  roots.push(parent);
  return parent;
}

async function captured() {
  const parent = await makeRoot();
  const id = randomUUID();
  const request = parseLocalBootHealthRequest(body);
  const config = await prepareLocalBootHealthConfig(request, parent, id);
  const folder = join(parent, id);
  await mkdir(folder);
  // Isolated synthetic source fixture with exact browser witness format.
  const witness = {
    schemaVersion: "tvdoctor.boot-health-original/v1",
    browserAuthority: "isolated-chromium-exact-public-document-get",
    nonce: randomUUID(),
    configSha256: hash(["boot-config/v1", new URL(origin).origin,
      body.path, body.heading, body.expectedMainTextSha256]),
    routeSha256: hash(["boot-document/v1", new URL(origin).origin, body.path]),
    headingSha256: hash(["boot-heading/v1", body.heading]),
    expectedMainTextSha256: body.expectedMainTextSha256,
    sourceDocumentStatus: 200, sourceDocumentNavigations: 1,
    blankMainObserved: true, settledSamples: 3, hydrationGraceMs: 1800, noRedirects: true,
  };
  const originalPath = join(folder, "original.json");
  const bytes = Buffer.from(JSON.stringify(witness, null, 2) + "\n");
  await writeFile(originalPath, bytes, { flag: "wx" });
  const capture = { schemaVersion: "tvdoctor.boot-health-capture/v1" as const,
    classification: "VERIFIED_ORIGINAL" as const, originalPath,
    originalSha256: sha(bytes), reason: null };
  return { parent, id, request, config, folder, witness, originalPath, capture };
}

async function makeQaReport(folder: string, incomplete = false): Promise<void> {
  const store = await createArtifactStore(folder);
  const sample = sampleReportInput();
  await writeReportBundle(store, buildTVDoctorReportV1({
    ...sample, run: { ...sample.run, mode: "quick", status: incomplete ? "partial" : "completed" },
    target: { ...sample.target, platform: "web", location: target,
      environment: { browser: "chromium", inputMode: "keyboard",
        keyboardInteractions: "disabled", safeLinkNavigation: "disabled" } },
    coverage: { ...sample.coverage,
      packs: [{ pack: "navigation", status: incomplete ? "partial" : "completed" }],
      budget: { ...sample.coverage.budget, exhausted: [] } },
    issues: [], replays: [], artifacts: [],
  }));
}

async function acceptance(incomplete = false) {
  const fixture = await captured();
  const id = randomUUID();
  const folder = join(fixture.parent, id);
  await mkdir(folder);
  const first = { schemaVersion: "tvdoctor.boot-health-verification/v1",
    classification: "PAGE_CONTENT_RESTORED", originalSha256: fixture.capture.originalSha256,
    regressionChecked: false, reason: null };
  await mkdir(join(folder, "verification"));
  await writeFile(join(folder, "verification", "verification.json"), JSON.stringify(first), { flag: "wx" });
  const qa = await runQaWorkflow({
    source: "url", target, outputRoot: join(folder, "regression"),
    mode: "quick", failOn: "any", safeInteractions: false, safeLinks: false,
    renderBrief: renderAgentRepairBrief,
    execute: async () => {
      const source = join(folder, "regression", "original");
      await makeQaReport(source, incomplete);
      return { exitCode: incomplete ? 3 : 0, stdout: JSON.stringify({
        schemaVersion: "tvdoctor.developer-check/v1",
        status: incomplete ? "INCONCLUSIVE" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
        shouldFail: incomplete,
        scan: { status: incomplete ? "partial" : "completed", reportPath: join(source, "report.json") },
      }) };
    },
  });
  if (!incomplete) {
    await mkdir(join(folder, "post-regression-verification"));
    await writeFile(join(folder, "post-regression-verification", "verification.json"),
      JSON.stringify(first), { flag: "wx" });
  }
  const reportSha256 = qa.originalPath === null ? null : sha(await readFile(qa.originalPath));
  const result = {
    schemaVersion: "tvdoctor.boot-health-accept/v1" as const,
    status: incomplete ? "INCONCLUSIVE" as const : "PAGE_CONTENT_RESTORED" as const,
    exitCode: incomplete ? 3 as const : 0 as const,
    shouldFail: incomplete,
    originalSha256: fixture.capture.originalSha256,
    reason: incomplete ? "fresh-qa-evidence-incomplete" : null,
    verification: { status: "PAGE_CONTENT_RESTORED" as const,
      artifact: "verification/verification.json" },
    regression: {
      status: incomplete ? "INCOMPLETE" as const : "COMPLETED" as const,
      verified: 0, review: 0, untested: 0,
      reportSha256, artifact: "regression/qa-summary.json",
    },
    postRegressionVerification: incomplete
      ? { status: "NOT_RUN" as const, artifact: null }
      : { status: "PAGE_CONTENT_RESTORED" as const,
        artifact: "post-regression-verification/verification.json" },
    caveat: "REVIEW and UNTESTED remain unverified. Original blank content may be intentionally empty."
      + " Complete separate Chromium verification plus fresh QA required.",
  };
  await writeFile(join(folder, "boot-health-accept.json"), JSON.stringify(result), { flag: "wx" });
  return { fixture, folder, id, result, qa };
}

describe("local Boot Health exact safe POST and private configuration", () => {
  it("creates a private, SHA-pinned, immutable authored configuration", async () => {
    const parent = await makeRoot();
    const id = randomUUID();
    const request = parseLocalBootHealthRequest(body);
    expect(request).toEqual(body);
    const config = await prepareLocalBootHealthConfig(request, parent, id);
    const bytes = await readFile(config.configPath);
    expect(config.configPath).toBe(join(parent, ".boot-health-configs", `${id}.json`));
    expect(config.configSha256).toBe(sha(bytes));
    expect(JSON.parse(bytes.toString())).toEqual({ schemaVersion: "tvdoctor.boot-health-config/v1",
      baseUrl: body.baseUrl, path: body.path, heading: body.heading,
      expectedMainTextSha256: body.expectedMainTextSha256 });
    await expect(prepareLocalBootHealthConfig(request, parent, id)).rejects.toThrow();
    await expect(prepareLocalBootHealthConfig(request, parent, "bad-id")).rejects.toThrow();
  });

  it.each([
    [null, 400], [[], 400], [{ ...body, authorized: false }, 403],
    [{ ...body, authorized: undefined }, 403],
    [{ ...body, unknown: "private" }, 400],
    [{ ...body, baseUrl: "http://user:pass@127.0.0.1:47771/" }, 400],
    [{ ...body, baseUrl: `${origin}dashboard` }, 400],
    [{ ...body, baseUrl: `${origin}?secret=1` }, 400],
    [{ ...body, baseUrl: `${origin}#fragment` }, 400],
    [{ ...body, baseUrl: "javascript:alert(1)" }, 400],
    [{ ...body, path: "//external/route" }, 400],
    [{ ...body, path: "/..//dashboard" }, 400],
    [{ ...body, path: "/dashboard?token=private" }, 400],
    [{ ...body, path: "/dashboard#fragment" }, 400],
    [{ ...body, path: "/%2e%2e/admin" }, 400],
    [{ ...body, path: "/api/delete" }, 400],
    [{ ...body, path: "/users" }, 400],
    [{ ...body, path: "/login" }, 400],
    [{ ...body, heading: "\u202eAdmin" }, 400],
    [{ ...body, heading: "password reset" }, 400],
    [{ ...body, heading: "https://private.example" }, 400],
    [{ ...body, heading: "Hello\nWorld" }, 400],
    [{ ...body, expectedMainTextSha256: "A".repeat(64) }, 400],
    [{ ...body, expectedMainTextSha256: "bad" }, 400],
  ] as const)("refuses invalid or unauthorized source request %#", (input, statusCode) => {
    try { parseLocalBootHealthRequest(input); throw new Error("unsafe POST accepted"); }
    catch (error) {
      expect(error).toBeInstanceOf(LocalBootHealthRequestError);
      expect((error as LocalBootHealthRequestError).statusCode).toBe(statusCode);
    }
  });
});

describe("source-bound Boot Health inspection", () => {
  it("requires a real pinned HTTP200 blank-MAIN browser witness before accept can start", async () => {
    const f = await captured();
    const check = () => inspectLocalBootHealthCapture(f.folder, f.id, f.capture,
      f.request, f.config.configSha256);
    const found = await check();
    expect(found).toEqual({ status: "VERIFIED_ORIGINAL",
      originalSha256: f.capture.originalSha256, acceptReady: true,
      links: { original: `/reports/${f.id}/original.json` } });
    expect(JSON.stringify(found)).not.toContain(origin);
    expect(JSON.stringify(found)).not.toContain(f.request.heading);
    const command = { schemaVersion: "tvdoctor.boot-health-command/v1" as const,
      status: "VERIFIED_ORIGINAL" as const, exitCode: 1, shouldFail: true,
      regressionChecked: false, originalSha256: f.capture.originalSha256, reason: null };
    expect(await inspectLocalBootHealthCapture(f.folder, f.id, command,
      f.request, f.config.configSha256)).toEqual(found);
    expect(await inspectLocalBootHealthCapture(f.folder, f.id,
      { ...command, regressionChecked: true }, f.request, f.config.configSha256)).toBeNull();
    expect(await inspectLocalBootHealthCapture(f.folder, f.id,
      { ...command, exitCode: 0 }, f.request, f.config.configSha256)).toBeNull();
    expect(await inspectLocalBootHealthCapture(f.folder, f.id, command,
      f.request, "b".repeat(64))).toBeNull();
    await writeFile(f.originalPath, JSON.stringify({ ...f.witness, settledSamples: 2 }));
    expect(await check()).toBeNull();
  });

  it("rejects changed or symlinked private configuration and invalid source claims", async () => {
    const f = await captured();
    const check = () => inspectLocalBootHealthCapture(f.folder, f.id, f.capture,
      f.request, f.config.configSha256);
    expect(await check()).not.toBeNull();
    const other = join(f.parent, "other-config.json");
    await writeFile(other, await readFile(f.config.configPath));
    await rm(f.config.configPath);
    try { await symlink(other, f.config.configPath, "file"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    expect(await check()).toBeNull();
  });

  it("publishes restored page only from exact original, two saved positives and complete fresh QA", async () => {
    const f = await acceptance();
    expect(f.qa.status).toBe("NO_VERIFIED_FAILURES_IN_COVERAGE");
    const check = () => inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256);
    const result = await check();
    expect(result).toMatchObject({ status: "PAGE_CONTENT_RESTORED",
      regression: { status: "COMPLETED", verified: 0 },
      links: { summary: `/reports/${f.id}/boot-health-accept.json`,
        verification: `/reports/${f.id}/verification/verification.json`,
        postRegressionVerification: `/reports/${f.id}/post-regression-verification/verification.json`,
        regression: `/reports/${f.id}/regression/qa-summary.json` } });
    const publicText = JSON.stringify(result);
    for (const privateText of [origin, target, body.heading, f.folder]) {
      expect(publicText).not.toContain(privateText);
    }
    await rm(join(f.folder, "post-regression-verification", "verification.json"));
    expect(await check()).toBeNull();
  });

  it("rejects fabricated positive results, wrong root and altered browser verification", async () => {
    const f = await acceptance();
    const check = (result = f.result) => inspectLocalBootHealthAcceptance(f.folder, f.id,
      result, f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    expect(await inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
    expect(await inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, "0".repeat(64), f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
    expect(await check({ ...f.result, regression: { ...f.result.regression, verified: 1 } })).toBeNull();
    const verificationFile = join(f.folder, "verification", "verification.json");
    await writeFile(verificationFile, JSON.stringify({
      schemaVersion: "tvdoctor.boot-health-verification/v1", classification: "REPRODUCED",
      originalSha256: f.fixture.capture.originalSha256, regressionChecked: false, reason: null,
    }));
    expect(await check()).toBeNull();
  });

  it("rejects QA summary status spoofing, source route drift and altered report SHA", async () => {
    const f = await acceptance();
    const check = () => inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256);
    expect(await check()).not.toBeNull();
    const summary = join(f.folder, "regression", "qa-summary.json");
    const saved = JSON.parse(await readFile(summary, "utf8")) as Record<string, unknown>;
    (saved["summary"] as Record<string, unknown>)["incompleteRoutes"] = 1;
    await writeFile(summary, JSON.stringify(saved));
    expect(await check()).toBeNull();
  });

  it("rejects a re-pinned QA report for the wrong public route even if all reported SHAs agree", async () => {
    const f = await acceptance();
    const reportPath = join(f.folder, "regression", "original", "report.json");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as Record<string, unknown>;
    (report["target"] as Record<string, unknown>)["location"] = `${origin}another-page`;
    const changed = Buffer.from(JSON.stringify(report));
    await writeFile(reportPath, changed);
    const changedSha = sha(changed);
    const qaPath = join(f.folder, "regression", "qa-summary.json");
    const qa = JSON.parse(await readFile(qaPath, "utf8")) as Record<string, unknown>;
    (qa["scanPolicy"] as Record<string, unknown>)["reportSha256"] = changedSha;
    await writeFile(qaPath, JSON.stringify(qa));
    const forged = { ...f.result, regression: { ...f.result.regression,
      reportSha256: changedSha } };
    await writeFile(join(f.folder, "boot-health-accept.json"), JSON.stringify(forged));
    expect(await inspectLocalBootHealthAcceptance(f.folder, f.id, forged,
      f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
  });

  it("does not turn a status-only or missing-source assertion into a repaired page", async () => {
    const f = await acceptance();
    const forged = { ...f.result, status: "REPRODUCED" as const, exitCode: 1 as const,
      shouldFail: true, reason: "blank-main-observed-after-regression" };
    await writeFile(join(f.folder, "boot-health-accept.json"), JSON.stringify(forged));
    expect(await inspectLocalBootHealthAcceptance(f.folder, f.id, forged,
      f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
    const original = await readFile(f.fixture.originalPath);
    await rm(f.fixture.originalPath);
    expect(await inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, sha(original), f.fixture.request,
      f.fixture.config.configSha256)).toBeNull();
  });

  it("retains legitimate incomplete scan evidence as INCONCLUSIVE, never repaired", async () => {
    const f = await acceptance(true);
    expect(f.qa.status).toBe("INCONCLUSIVE");
    const result = await inspectLocalBootHealthAcceptance(f.folder, f.id, f.result,
      f.fixture.folder, f.fixture.capture.originalSha256, f.fixture.request,
      f.fixture.config.configSha256);
    expect(result).toMatchObject({ status: "INCONCLUSIVE",
      regression: { status: "INCOMPLETE", verified: 0 },
      postRegressionVerification: { status: "NOT_RUN" } });
    expect(result?.links).not.toHaveProperty("postRegressionVerification");
  });
});
