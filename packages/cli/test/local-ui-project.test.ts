import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1, type TVDoctorIssue, type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { runProjectCheck, type ProjectCheckExecution, type ProjectCheckResult } from "../src/project-check.js";
import { runProjectAccept } from "../src/project-accept.js";
import { inspectReport } from "../src/node-triage.js";
import { prepareLocalProjectManifest, inspectLocalProjectCapture, inspectLocalProjectAcceptance,
  type PublicProjectCapture } from "../src/local-ui-project.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const base = "http://127.0.0.1:4173";
const config = { baseUrl: base, mode: "quick", failOn: "any", interactions: true,
  routes: [{ id: "home", path: "/" }, { id: "billing", path: "/billing" }] };
const keys = { fromElement: "dialog", expectedElement: "dialog",
  observedElement: "outside", action: "TAB" as const };
function issue(id: string, review = false): TVDoctorIssue {
  return { id, rule: review ? "navigation.heuristic" : "keyboard.modal-focus-escape",
    title: "Focus escaped", description: "Observed keyboard focus",
    severity: "high", confidence: review ? "heuristic" : "deterministic",
    pack: "navigation", screen: "Page", expected: "dialog", observed: "outside",
    transition: keys,
    evidence: [{ kind: review ? "heuristic-warning" : "deterministic-failure",
      summary: "Focus escaped", source: null, artifact: null }],
    reproduction: review ? { status: "unavailable", reason: "review-only" }
      : { status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "TAB", repeat: 1 }],
        minimizedSequence: null, confidence: "deterministic", artifact: null } };
}
function report(url: string, id: string, issues: TVDoctorIssue[]): TVDoctorReportV1 {
  return { schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id, tvdoctorVersion: "0.1.0", mode: "quick", status: "completed",
      startedAt: "2026-11-01T11:00:00.000Z", completedAt: "2026-11-01T11:00:01.000Z",
      durationMs: 1000 },
    target: { name: "Test page", platform: "web", location: url,
      environment: { inputMode: "keyboard", browser: "chromium", keyboardInteractions: "enabled" } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1,
      actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000,
        maxRepetitiveItems: null, exhausted: [] } },
    issues, artifacts: [],
    replays: issues.filter((entry) => entry.reproduction.status === "available")
      .map((entry) => ({ schemaVersion: REPLAY_SCHEMA_VERSION,
        id: `replay-${entry.id}`, issueId: entry.id,
        reset: { strategy: "reload" as const },
        steps: [{ key: "TAB" as const, repeat: 1 }],
        assertion: { type: "transition" as const, ...keys } })) };
}
async function temp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-project-test-"));
  roots.push(root);
  return root;
}
interface Fixture {
  readonly root: string;
  readonly sourceId: string;
  readonly sourceRoot: string;
  readonly manifestPath: string;
  readonly saved: ProjectCheckResult;
  readonly capture: PublicProjectCapture;
}
async function generateProject(manifestPath: string, outputRoot: string,
  options: { readonly newIssue?: boolean; readonly review?: boolean;
    readonly html?: boolean } = {}): Promise<ProjectCheckResult> {
  return await runProjectCheck({ manifestPath, outputRoot,
    executeCheck: async (args): Promise<ProjectCheckExecution> => {
      const target = args[1] ?? "";
      const folder = args[args.indexOf("--output") + 1] ?? "";
      await mkdir(folder);
      const location = new URL(target);
      const isBilling = location.pathname === "/billing";
      const issues = isBilling && options.newIssue ? [issue("TVDOCTOR-NEW-1")]
        : isBilling && options.review ? [issue("TVDOCTOR-REVIEW-1", true)] : [];
      const original = JSON.stringify(report(target, `scan-${randomUUID()}`, issues));
      await writeFile(join(folder, "report.json"), original);
      if (options.html) await writeFile(join(folder, "report.html"), "<html><body>Evidence</body></html>");
      const reportPath = join(folder, "report.json");
      const triage = await inspectReport(reportPath);
      const { VERIFIED: verified, REVIEW: review } = triage.summary;
      return { exitCode: verified > 0 ? 1 : 0,
        stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1",
          status: verified > 0 ? "FINDINGS" : review > 0 ? "REVIEW_REQUIRED"
            : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
          shouldFail: verified > 0,
          scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage,
        }) };
    } });
}
async function fixture(options: { readonly html?: boolean; readonly unsupported?: boolean } = {}): Promise<Fixture> {
  const root = await temp();
  const sourceId = randomUUID();
  const { manifestPath } = await prepareLocalProjectManifest(config, root, sourceId);
  const sourceRoot = join(root, sourceId);
  const verified = "TVDOCTOR-ORIGINAL-1";
  const result = await runProjectCheck({
    manifestPath, outputRoot: sourceRoot,
    executeCheck: async (args) => {
      const target = args[1] ?? "";
      const folder = args[args.indexOf("--output") + 1] ?? "";
      await mkdir(folder);
      const findings = target.endsWith("/billing") ? [] : [
        { ...issue(verified), ...(options.unsupported ? { rule: "unsupported.navigation" } : {}) },
      ];
      await writeFile(join(folder, "report.json"),
        JSON.stringify(report(target, `original-${randomUUID()}`, findings)));
      if (options.html) await writeFile(join(folder, "report.html"), "<html><body>Original report</body></html>");
      const reportPath = join(folder, "report.json");
      const triage = await inspectReport(reportPath);
      const count = triage.summary.VERIFIED;
      return { exitCode: count ? 1 : 0,
        stdout: JSON.stringify({ schemaVersion: "tvdoctor.developer-check/v1",
          status: count ? "FINDINGS" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
          shouldFail: count > 0, scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage }) };
    },
  });
  const capture = await inspectLocalProjectCapture(sourceRoot, sourceId, result);
  if (capture === null) throw new Error("Original test fixture did not validate.");
  return { root, sourceId, sourceRoot, manifestPath, saved: result, capture };
}
function verifyChild(args: readonly string[], classification: "FIXED" | "INCONCLUSIVE" = "FIXED") {
  const at = (name: string) => args[args.indexOf(name) + 1] ?? "";
  const bytes = requireBytes(at("--report"));
  const original = JSON.parse(bytes.toString("utf8")) as TVDoctorReportV1;
  return { exitCode: classification === "FIXED" ? 0 : 3,
    stdout: JSON.stringify({
      schemaVersion: "tvdoctor.verify-workflow/v1", classification,
      fixed: classification === "FIXED" ? true : null,
      shouldFail: classification !== "FIXED",
      reason: classification === "FIXED" ? null : "unsupported-state",
      original: { issueId: args[1], rule: original.issues.find((entry) => entry.id === args[1])?.rule,
        runId: original.run.id, reportSha256: at("--sha256"),
        reportByteLength: bytes.length, inputMode: "keyboard", targetOverridden: true },
      replay: { status: classification === "FIXED" ? "fixed" : null,
        stableFixConfirmationRequested: true, originalSequenceReused: true },
    }) };
}
function requireBytes(path: string): Buffer { return readFileSync(path); }
async function accepted(source: Fixture, options: { readonly newIssue?: boolean;
  readonly review?: boolean; readonly html?: boolean; readonly inconclusive?: boolean } = {}) {
  const id = randomUUID();
  const folder = join(source.root, id);
  const outcome = await runProjectAccept({
    manifestPath: source.manifestPath,
    originalSummaryPath: join(source.sourceRoot, "summary.json"), outputRoot: folder,
    authorized: true, executeVerify: async (args) =>
      verifyChild(args, options.inconclusive ? "INCONCLUSIVE" : "FIXED"),
    executeProject: async (args) => {
      const manifestPath = args[args.indexOf("--config") + 1] ?? "";
      const outputRoot = args[args.indexOf("--output") + 1] ?? "";
      const result = await generateProject(manifestPath, outputRoot, options);
      return { exitCode: result.exitCode, stdout: JSON.stringify(result) };
    },
  });
  const publicValue = await inspectLocalProjectAcceptance(folder, id, outcome, source.capture);
  return { id, folder, outcome, publicValue };
}

describe("local UI private project manifest", () => {
  it("creates a canonical, private, create-only v1 manifest outside the job folder", async () => {
    const root = await temp();
    const id = randomUUID();
    const prepared = await prepareLocalProjectManifest(config, root, id);
    expect(prepared.manifest).toMatchObject({ schemaVersion: "tvdoctor.project/v1", baseUrl: base,
      routes: [{ id: "home" }, { id: "billing" }] });
    expect(prepared.manifestPath).toBe(join(root, ".project-manifests", `${id}.json`));
    expect(await realpath(prepared.manifestPath)).toBe(prepared.manifestPath);
    await expect(prepareLocalProjectManifest(config, root, id))
      .rejects.toThrow("Invalid project configuration");
    expect(await readFile(prepared.manifestPath, "utf8")).not.toContain("PRIVATE_PASSWORD");
  });

  it.each([
    { ...config, routes: [{ id: "../admin", path: "/" }] },
    { ...config, routes: [{ id: "home", path: "https://evil.test/" }] },
    { ...config, baseUrl: "https://secret:password@private.test" },
    { ...config, routes: [{ id: "home", path: "/" }, { id: "home", path: "/foo" }] },
    { ...config, unknown: "field" },
    { ...config, schemaVersion: "tvdoctor.project/v2" },
  ])("rejects invalid manifest data without returning private input", async (input) => {
    const root = await temp();
    await expect(prepareLocalProjectManifest(input, root, randomUUID()))
      .rejects.toThrow("Invalid project configuration");
  });

  it("rejects a symlinked private directory", async () => {
    const root = await temp();
    const external = await temp();
    try { await symlink(external, join(root, ".project-manifests"), "junction"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    await expect(prepareLocalProjectManifest(config, root, randomUUID()))
      .rejects.toThrow("Invalid project configuration");
  });
});

describe("independent local UI project capture", () => {
  it("exposes only validated route counts, safe HTML links and eligibility", async () => {
    const run = await fixture({ html: true });
    expect(run.capture).toMatchObject({ status: "FINDINGS", acceptReady: true,
      summary: { routes: 2, verified: 1, review: 0, untested: 0, partial: 0 },
      routes: [
        { id: "home", verified: 1, reportUrl: `/reports/${run.sourceId}/home/report.html` },
        { id: "billing", verified: 0, reportUrl: `/reports/${run.sourceId}/billing/report.html` },
      ], summaryUrl: `/reports/${run.sourceId}/summary.json` });
    expect(JSON.stringify(run.capture)).not.toContain(base);
    expect(JSON.stringify(run.capture)).not.toContain(run.sourceRoot);
  });

  it("keeps valid evidence when optional HTML is absent, but refuses unsupported acceptance", async () => {
    const supported = await fixture();
    expect(supported.capture.routes[0]?.reportUrl).toBeUndefined();
    expect(supported.capture.acceptReady).toBe(true);
    const unsupported = await fixture({ unsupported: true });
    expect(unsupported.capture.acceptReady).toBe(false);
  });

  it("retains complete-route VERIFIED counts when a different route is incomplete", async () => {
    const root = await temp();
    const id = randomUUID();
    const { manifestPath } = await prepareLocalProjectManifest(config, root, id);
    const result = await runProjectCheck({ manifestPath, outputRoot: join(root, id),
      executeCheck: async (args) => {
        const path = args[args.indexOf("--output") + 1] ?? "";
        const target = args[1] ?? "";
        await mkdir(path);
        if (target.endsWith("/billing")) {
          // Public project-check can mark this route inconclusive without a
          // complete report, while the home route still has trusted evidence.
          return { exitCode: 3, stdout: JSON.stringify({
            schemaVersion: "tvdoctor.developer-check/v1", status: "INCONCLUSIVE",
            shouldFail: true, scan: { status: "partial", reportPath: join(path, "report.json") },
            triage: { summary: { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 },
              coverage: { incomplete: true }, integrity: { report: "validated", evidence: "none" } },
          }) };
        }
        await writeFile(join(path, "report.json"), JSON.stringify(report(target, "partial-home",
          [issue("TVDOCTOR-ORIGINAL-HOME-1")])));
        await writeFile(join(path, "report.html"), "<html>Verified evidence</html>");
        const reportPath = join(path, "report.json");
        const triage = await inspectReport(reportPath);
        return { exitCode: 1, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1", status: "FINDINGS",
          shouldFail: true, scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage,
        }) };
      } });
    const captured = await inspectLocalProjectCapture(join(root, id), id, result);
    expect(captured).toMatchObject({ status: "INCONCLUSIVE", acceptReady: false,
      summary: { routes: 2, verified: 1, partial: 1 },
      routes: [
        { id: "home", status: "FINDINGS", verified: 1,
          reportUrl: `/reports/${id}/home/report.html` },
        { id: "billing", status: "INCONCLUSIVE", verified: 0 },
      ] });
    expect(captured?.routes[1]?.reportUrl).toBeUndefined();
  });

  it("keeps zero-verified partial routes visible without asserting PASS", async () => {
    const root = await temp();
    const id = randomUUID();
    const { manifestPath } = await prepareLocalProjectManifest(config, root, id);
    const result = await runProjectCheck({ manifestPath, outputRoot: join(root, id),
      executeCheck: async (args) => {
        const path = args[args.indexOf("--output") + 1] ?? "";
        await mkdir(path);
        return { exitCode: 3, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1", status: "INCONCLUSIVE",
          shouldFail: true, scan: { status: "partial", reportPath: join(path, "report.json") },
          triage: { summary: { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 },
            coverage: { incomplete: true }, integrity: { report: "validated", evidence: "none" } },
        }) };
      } });
    const captured = await inspectLocalProjectCapture(join(root, id), id, result);
    expect(captured).toMatchObject({ status: "INCONCLUSIVE", acceptReady: false,
      summary: { routes: 2, verified: 0, partial: 2 } });
    expect(captured?.routes.every((route) => route.status === "INCONCLUSIVE")).toBe(true);
    expect(captured?.routes.every((route) => route.reportUrl === undefined)).toBe(true);
  });

  it("rejects forged summary counts, altered route provenance, and report replacement", async () => {
    const forged = await fixture();
    const fake = { ...forged.saved,
      summary: { ...forged.saved.summary, verified: 0 } };
    expect(await inspectLocalProjectCapture(forged.sourceRoot, forged.sourceId, fake)).toBeNull();
    const changed = await fixture();
    const reportPath = join(changed.sourceRoot, "home", "report.json");
    const original = JSON.parse(await readFile(reportPath, "utf8")) as TVDoctorReportV1;
    await writeFile(reportPath, JSON.stringify({ ...original,
      target: { ...original.target, location: "https://not-owner.test/" } }));
    expect(await inspectLocalProjectCapture(changed.sourceRoot, changed.sourceId, changed.saved)).toBeNull();
  });
});

describe("independent local UI project acceptance", () => {
  it("validates both stages and exposes only safe links and bounded issue detail", async () => {
    const source = await fixture({ html: true });
    const { publicValue } = await accepted(source, { html: true });
    expect(publicValue).toMatchObject({ status: "PASS",
      verification: { status: "PASS", fixed: 1, reproduced: 0, inconclusive: 0 },
      regression: { status: "COMPLETED", verified: 0, routes: [
        { id: "home", reportUrl: expect.stringContaining("/regression/home/report.html") },
        { id: "billing", reportUrl: expect.stringContaining("/regression/billing/report.html") },
      ] },
      originalLinks: { summary: source.capture.summaryUrl },
    });
    expect(publicValue?.links.verification).toMatch(/\/verification\/summary\.json$/u);
    expect(JSON.stringify(publicValue)).not.toContain(base);
    expect(JSON.stringify(publicValue)).not.toContain(source.root);
  });

  it("keeps fresh VERIFIED observations and original independent INCONCLUSIVE", async () => {
    const source = await fixture();
    const { outcome, publicValue } = await accepted(source, { newIssue: true, inconclusive: true });
    expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      verification: { inconclusive: 1 }, regression: { verified: 1 } });
    expect(publicValue).toMatchObject({ status: "INCONCLUSIVE",
      verification: { inconclusive: 1 },
      regression: { verified: 1, routes: [
        { id: "home", verified: 0 }, { id: "billing", verifiedIssueIds: ["TVDOCTOR-NEW-1"] },
      ] } });
  });

  it("refuses fake PASS, changed acceptance bytes, and modified original summary", async () => {
    const source = await fixture();
    const { folder, id, outcome, publicValue } = await accepted(source, { newIssue: true });
    expect(publicValue).toMatchObject({ status: "NEW_VERIFIED" });
    const fake = { ...outcome, status: "PASS" as const, exitCode: 0 as const, shouldFail: false };
    expect(await inspectLocalProjectAcceptance(folder, id, fake, source.capture)).toBeNull();
    const path = join(folder, "project-accept.json");
    await writeFile(path, JSON.stringify({ ...outcome, reason: "forged-pass" }));
    expect(await inspectLocalProjectAcceptance(folder, id, outcome, source.capture)).toBeNull();

    const other = await fixture();
    const run = await accepted(other);
    const pathOriginal = join(other.sourceRoot, "summary.json");
    const content = JSON.parse(await readFile(pathOriginal, "utf8")) as Record<string, unknown>;
    await writeFile(pathOriginal, JSON.stringify({ ...content, caveat: "tampered after acceptance" }));
    expect(await inspectLocalProjectAcceptance(run.folder, run.id, run.outcome, other.capture)).toBeNull();
  });

  it("refuses a tampered fresh route report and a tampered verifier stage", async () => {
    const source = await fixture();
    const run = await accepted(source, { newIssue: true });
    const routeFile = join(run.folder, "regression", "billing", "report.json");
    const content = JSON.parse(await readFile(routeFile, "utf8")) as TVDoctorReportV1;
    await writeFile(routeFile, JSON.stringify({ ...content,
      target: { ...content.target, location: "https://wrong.test/" } }));
    expect(await inspectLocalProjectAcceptance(run.folder, run.id, run.outcome, source.capture)).toBeNull();

    const another = await fixture();
    const outcome = await accepted(another);
    const stage = join(outcome.folder, "verification", "summary.json");
    const verified = JSON.parse(await readFile(stage, "utf8")) as Record<string, unknown>;
    await writeFile(stage, JSON.stringify({ ...verified,
      status: "PASS", reason: "spoof" }));
    expect(await inspectLocalProjectAcceptance(outcome.folder, outcome.id,
      outcome.outcome, another.capture)).toBeNull();
  });
});
