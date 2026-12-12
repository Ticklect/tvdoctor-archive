import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1,
  type TVDoctorIssue, type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { parseJourney } from "../src/journey.js";
import { inspectReport } from "../src/node-triage.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";
import { runProjectCheck, type ProjectCheckExecution } from "../src/project-check.js";
import { runProjectAccept, type ProjectAcceptOptions } from "../src/project-accept.js";

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { force: true, recursive: true });
});
const manifest = {
  schemaVersion: "tvdoctor.project/v1", baseUrl: "http://127.0.0.1:4173",
  mode: "quick", failOn: "any", interactions: true,
  routes: [{ id: "home", path: "/" }, { id: "billing", path: "/billing" }],
};
const protectedReady = { role: "heading" as const, name: "Authenticated billing screen" };
const transition = { fromElement: "dialog", action: "TAB" as const,
  expectedElement: "dialog", observedElement: "outside" };
function issue(id: string, rule = "keyboard.modal-focus-escape", review = false): TVDoctorIssue {
  return { id, rule, title: "Focus outside dialog", description: "Focus left an open dialog",
    severity: "high", confidence: review ? "heuristic" : "deterministic",
    pack: "navigation", screen: "Route", expected: "dialog", observed: "outside", transition,
    evidence: [{ kind: review ? "heuristic-warning" : "deterministic-failure",
      summary: "Focus observation", source: null, artifact: null }],
    reproduction: review ? { status: "unavailable", reason: "review-only" }
      : { status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
        confidence: "deterministic", artifact: null } };
}
function report(location: string, runId: string, issues: TVDoctorIssue[], partial = false,
  journeyHash?: string, authReadyHash?: string): TVDoctorReportV1 {
  return { schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: runId, tvdoctorVersion: "0.1.0", mode: "quick",
      status: partial ? "partial" : "completed", startedAt: "2026-11-01T11:00:00.000Z",
      completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: "Test", platform: "web", location,
      environment: { inputMode: "keyboard", browser: "chromium", keyboardInteractions: "enabled",
        ...(journeyHash === undefined ? {} : { journeyConfigSha256: journeyHash }),
        ...(authReadyHash === undefined ? {} : { authReadySha256: authReadyHash }) } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1,
      actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: partial ? "partial" : "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000,
        maxRepetitiveItems: null, exhausted: partial ? ["actions"] : [] } },
    issues, artifacts: [], replays: issues.filter((item) => item.reproduction.status === "available")
      .map((item) => ({ schemaVersion: REPLAY_SCHEMA_VERSION, id: `replay-${item.id}`,
        issueId: item.id, reset: { strategy: "reload" as const },
        steps: [{ key: "TAB" as const, repeat: 1 }],
        assertion: { type: "transition" as const, ...transition } })) };
}
interface Fixture {
  readonly root: string;
  readonly manifestPath: string;
  readonly originalSummaryPath: string;
  readonly originalRoot: string;
  readonly outputRoot: string;
  readonly journey?: { path: string; hash: string };
}
async function fixture(options: { readonly clean?: boolean; readonly journey?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-project-accept-test-"));
  roots.push(root);
  const manifestPath = join(root, "manifest.json");
  const originalRoot = join(root, "original");
  await mkdir(originalRoot);
  let journey: Fixture["journey"];
  if (options.journey === true) {
    const path = join(root, "journey-secret.json");
    const body = { schemaVersion: "tvdoctor.journey/v1", name: "Private login",
      steps: [{ action: "type-from-env", env: "TVDOCTOR_JOURNEY_LOGIN_SECRET" }] };
    await writeFile(path, JSON.stringify(body));
    journey = { path, hash: parseJourney(body).sha256 };
  }
  const chosenManifest = { ...manifest, routes: manifest.routes.map((route) => route.id === "billing" && journey
    ? { ...route, journeyEnv: "TVDOCTOR_JOURNEY_BILLING_FILE", authReady: protectedReady } : route) };
  await writeFile(manifestPath, JSON.stringify(chosenManifest));
  const originalRoutes = [];
  for (const route of manifest.routes) {
    const destination = join(originalRoot, route.id);
    await mkdir(destination);
    const issues = options.clean === true ? [] : [issue(`TVDOCTOR-${route.id.toUpperCase()}-1`)];
    await writeFile(join(destination, "report.json"), JSON.stringify(report(
      new URL(route.path, manifest.baseUrl).href, `original-${route.id}`, issues, false,
      route.id === "billing" ? journey?.hash : undefined,
      route.id === "billing" && journey ? projectAuthReadyDigest(protectedReady) : undefined)));
    originalRoutes.push({ id: route.id, status: issues.length ? "FINDINGS" : "PASS",
      exitCode: issues.length ? 1 : 0, verified: issues.length, review: 0, untested: 0,
      reportRelativePath: `${route.id}/report.json`, reason: null });
  }
  const originalSummaryPath = join(originalRoot, "summary.json");
  await writeFile(originalSummaryPath, JSON.stringify({ schemaVersion: "tvdoctor.project-check/v1",
    status: options.clean ? "PASS" : "FINDINGS", exitCode: options.clean ? 0 : 1,
    shouldFail: !options.clean, reason: null, summaryPath: originalSummaryPath,
    summary: { routes: 2, verified: options.clean ? 0 : 2, review: 0, untested: 0, partial: 0 },
    routes: originalRoutes, caveat: "Bounded original project check" }));
  return { root, manifestPath, originalRoot, originalSummaryPath,
    outputRoot: join(root, `accept-${randomUUID()}`), ...(journey ? { journey } : {}) };
}

type Verdict = "FIXED" | "REPRODUCED" | "INCONCLUSIVE";
function verifyResponse(args: readonly string[], verdict: Verdict): { readonly exitCode: number; readonly stdout: string } {
  const at = (key: string) => args[args.indexOf(key) + 1] ?? "";
  const bytes = readFileSync(at("--report"));
  const original = JSON.parse(bytes.toString("utf8")) as TVDoctorReportV1;
  return { exitCode: verdict === "FIXED" ? 0 : verdict === "REPRODUCED" ? 1 : 3,
    stdout: JSON.stringify({ schemaVersion: "tvdoctor.verify-workflow/v1",
      classification: verdict, fixed: verdict === "INCONCLUSIVE" ? null : verdict === "FIXED",
      shouldFail: verdict !== "FIXED", reason: verdict === "INCONCLUSIVE" ? "not-repeatable" : null,
      original: { issueId: args[1], rule: original.issues.find((item) => item.id === args[1])?.rule,
        runId: original.run.id, reportSha256: at("--sha256"), reportByteLength: bytes.length,
        inputMode: "keyboard", targetOverridden: true },
      replay: { status: verdict === "FIXED" ? "fixed" : verdict === "REPRODUCED" ? "reproduced" : null,
        stableFixConfirmationRequested: verdict !== "INCONCLUSIVE",
        originalSequenceReused: verdict !== "INCONCLUSIVE" } }) };
}

function publicProject(options: { readonly newVerified?: boolean; readonly review?: boolean;
  readonly partial?: boolean; readonly partialRoute?: "home" | "billing";
  readonly forged?: boolean; readonly wrongOrigin?: boolean;
  readonly wrongJourney?: boolean; readonly mutateOriginal?: () => Promise<void>;
  readonly childFailure?: boolean } = {}) {
  const received: string[][] = [];
  return { received, executeProject: async (args: readonly string[]) => {
    received.push([...args]);
    if (options.childFailure) throw new Error("PRIVATE_APP_TOKEN_MUST_NOT_LEAK");
    expect(args[0]).toBe("project");
    expect(args).toContain("--authorized");
    expect(args).toContain("--json");
    const config = args[args.indexOf("--config") + 1] ?? "";
    const outputRoot = args[args.indexOf("--output") + 1] ?? "";
    const manifestData = JSON.parse(await readFile(config, "utf8")) as typeof manifest;
    const result = await runProjectCheck({ manifestPath: config, outputRoot,
      executeCheck: async (checkArgs): Promise<ProjectCheckExecution> => {
        const target = checkArgs[1] ?? "";
        const routeOutput = checkArgs[checkArgs.indexOf("--output") + 1] ?? "";
        await mkdir(routeOutput);
        const route = manifestData.routes.find((item) => new URL(item.path, manifest.baseUrl).href === target);
        const newIssues: TVDoctorIssue[] = route?.id === "billing" && options.newVerified
          ? [{ ...issue("TVDOCTOR-NEW-BILLING-1"),
            severity: manifestData.failOn === "high" ? "low" as const : "high" as const }] : [];
        if (route?.id === "billing" && options.review) newIssues.push(issue("TVDOCTOR-REVIEW-1", "web.heuristic", true));
        const journeyHash = route?.id === "billing" && route && "journeyEnv" in route
          ? process.env["TVDOCTOR_ACCEPT_TEST_JOURNEY_HASH"] : undefined;
        const incomplete = options.partial === true && route?.id === (options.partialRoute ?? "billing");
        await writeFile(join(routeOutput, "report.json"), JSON.stringify(report(
          options.wrongOrigin && route?.id === "billing" ? "https://wrong.test/billing" : target,
          `fresh-${route?.id ?? "none"}`, newIssues, incomplete,
          options.wrongJourney && route?.id === "billing" ? "a".repeat(64) : journeyHash,
          journeyHash === undefined ? undefined : projectAuthReadyDigest(protectedReady))));
        const reportPath = join(routeOutput, "report.json");
        const triage = await inspectReport(reportPath);
        const { VERIFIED: verified, REVIEW: review } = triage.summary;
        const thresholdFails = verified > 0 && manifestData.failOn === "any";
        const status = incomplete ? "INCONCLUSIVE" : thresholdFails ? "FINDINGS"
          : review ? "REVIEW_REQUIRED" : "NO_VERIFIED_FAILURES_AT_THRESHOLD";
        return { exitCode: incomplete ? 3 : thresholdFails ? 1 : 0,
          stdout: JSON.stringify({ schemaVersion: "tvdoctor.developer-check/v1",
            status, shouldFail: !!incomplete || thresholdFails,
            scan: { status: incomplete ? "partial" : "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
            triage }) };
      } });
    await options.mutateOriginal?.();
    return { exitCode: result.exitCode,
      stdout: JSON.stringify(options.forged ? { ...result, summary: { ...result.summary, verified: 123 } } : result) };
  } };
}

async function accept(setup: Fixture, overrides: Partial<ProjectAcceptOptions> = {},
  verdict: Verdict = "FIXED", projectOptions: Parameters<typeof publicProject>[0] = {}) {
  const fresh = publicProject(projectOptions);
  const visits: string[] = [];
  const result = await runProjectAccept({ manifestPath: setup.manifestPath,
    originalSummaryPath: setup.originalSummaryPath, outputRoot: setup.outputRoot,
    authorized: true, env: setup.journey ? { TVDOCTOR_JOURNEY_BILLING_FILE: setup.journey.path } : {},
    executeVerify: async (args) => { visits.push(args[1] ?? ""); return verifyResponse(args, verdict); },
    executeProject: fresh.executeProject, ...overrides });
  return { result, visits, projectCalls: fresh.received };
}

describe("post-repair multi-route project acceptance", () => {
  it("independently verifies every original issue and scans every configured route before PASS", async () => {
    const setup = await fixture();
    const before = await readFile(setup.originalSummaryPath);
    const { result, visits, projectCalls } = await accept(setup);
    expect(result).toMatchObject({ schemaVersion: "tvdoctor.project-accept/v1", status: "PASS",
      exitCode: 0, shouldFail: false, reason: null,
      original: { routes: 2, verified: 2 },
      verification: { status: "PASS", fixed: 2, reproduced: 0, inconclusive: 0 },
      regression: { status: "COMPLETED", verified: 0, review: 0, routes: [{ id: "home" }, { id: "billing" }] },
      acceptancePath: "project-accept.json" });
    expect(visits).toEqual(["TVDOCTOR-HOME-1", "TVDOCTOR-BILLING-1"]);
    expect(projectCalls).toHaveLength(1);
    expect(projectCalls[0]).toContain(setup.manifestPath);
    expect(await readFile(setup.originalSummaryPath)).toEqual(before);
    expect(JSON.parse(await readFile(join(setup.outputRoot, "project-accept.json"), "utf8"))).toEqual(result);
  });

  it("prioritizes reproduced original failures and still runs a fresh project-wide scan", async () => {
    const setup = await fixture();
    const { result, projectCalls } = await accept(setup, {}, "REPRODUCED", { newVerified: true });
    expect(result).toMatchObject({ status: "REPRODUCED", exitCode: 1,
      verification: { reproduced: 2 }, regression: { verified: 1 } });
    expect(projectCalls).toHaveLength(1);
  });

  it("reports NEW_VERIFIED for observed fresh issues without claiming they were caused by repairs", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {}, "FIXED", { newVerified: true });
    expect(result).toMatchObject({ status: "NEW_VERIFIED", exitCode: 1,
      verification: { fixed: 2 }, regression: { verified: 1, routes: [{ verified: 0 },
        { verified: 1, verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
    expect(result.caveat).toContain("not proof");
  });

  it("keeps inconclusive original verification inconclusive despite fresh VERIFIED findings", async () => {
    const setup = await fixture();
    const { result, projectCalls } = await accept(setup, {}, "INCONCLUSIVE", { newVerified: true });
    expect(projectCalls).toHaveLength(1);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      reason: "verification-or-coverage-incomplete-with-observed-verified",
      verification: { status: "INCONCLUSIVE", fixed: 0, reproduced: 0, inconclusive: 2 },
      regression: { status: "COMPLETED", verified: 1,
        routes: [{ verified: 0 }, { verified: 1, verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
    expect(result.caveat).toContain("not proof");
    expect(JSON.parse(await readFile(join(setup.outputRoot, "project-accept.json"), "utf8")))
      .toEqual(result);
  });

  it("does not promote fresh VERIFIED findings if even one original independently verified issue is inconclusive", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {
      executeVerify: async (args) => verifyResponse(args,
        args[1] === "TVDOCTOR-HOME-1" ? "FIXED" : "INCONCLUSIVE"),
    }, "FIXED", { newVerified: true });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      verification: { fixed: 1, reproduced: 0, inconclusive: 1 },
      regression: { verified: 1, routes: [{ verified: 0 },
        { verified: 1, verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
  });

  it("prioritizes a positively REPRODUCED original despite other inconclusive replay and fresh VERIFIED", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {
      executeVerify: async (args) => verifyResponse(args,
        args[1] === "TVDOCTOR-HOME-1" ? "REPRODUCED" : "INCONCLUSIVE"),
    }, "FIXED", { newVerified: true });
    expect(result).toMatchObject({ status: "REPRODUCED", exitCode: 1,
      reason: "original-failures-reproduced",
      verification: { reproduced: 1, inconclusive: 1 },
      regression: { status: "COMPLETED", verified: 1,
        routes: [{ verified: 0 }, { verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
  });

  it("does not promote fresh findings when a project scan has incomplete coverage", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {}, "FIXED", { newVerified: true, partial: true });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      verification: { fixed: 2 }, regression: { status: "INCOMPLETE" } });
  });

  it("retains observed VERIFIED counts on completed routes even if another fresh route is incomplete", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {}, "FIXED", {
      newVerified: true, partial: true, partialRoute: "home",
    });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "verification-or-coverage-incomplete-with-observed-verified",
      verification: { fixed: 2, reproduced: 0 },
      regression: { status: "INCOMPLETE", verified: 1,
        routes: [{ id: "home", status: "INCONCLUSIVE" },
          { id: "billing", verified: 1, verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
  });

  it("keeps REVIEW leads below VERIFIED and permits fully completed bounded PASS", async () => {
    const setup = await fixture();
    const { result } = await accept(setup, {}, "FIXED", { review: true });
    expect(result).toMatchObject({ status: "PASS", exitCode: 0,
      regression: { status: "COMPLETED", verified: 0, review: 1 } });
  });

  it("remains INCONCLUSIVE on partial scans and unsupported original replay", async () => {
    const partial = await fixture();
    expect((await accept(partial, {}, "FIXED", { partial: true })).result)
      .toMatchObject({ status: "INCONCLUSIVE", exitCode: 3 });
    const unsupported = await fixture();
    expect((await accept(unsupported, {}, "INCONCLUSIVE")).result)
      .toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
        verification: { inconclusive: 2 }, regression: { status: "COMPLETED" } });
  });

  it("rejects forged printed summary, route target drift and child exceptions", async () => {
    for (const scenario of [{ forged: true }, { wrongOrigin: true }, { childFailure: true }]) {
      const setup = await fixture();
      const { result } = await accept(setup, {}, "FIXED", scenario);
      expect(result.shouldFail).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_APP_TOKEN_MUST_NOT_LEAK");
    }
  });

  it("refuses modifications to an original report or original manifest during either pass", async () => {
    const setup = await fixture();
    const { result, projectCalls } = await accept(setup, { executeVerify: async (args) => {
      const file = join(setup.originalRoot, "billing", "report.json");
      await writeFile(file, (await readFile(file, "utf8")).replace("original-billing", "tampered-billing"));
      return verifyResponse(args, "FIXED");
    } });
    expect(result).toMatchObject({ exitCode: 3, reason: "original-or-journey-changed" });
    expect(projectCalls).toHaveLength(0);

    const later = await fixture();
    const second = await accept(later, {}, "FIXED", { mutateOriginal: async () => {
      await writeFile(later.manifestPath, JSON.stringify({ ...manifest, mode: "deep" }));
    } });
    expect(second.result).toMatchObject({ exitCode: 3, reason: "original-or-journey-changed" });
  });

  it("refuses overlap, reused output and symlinked source before browser operations", async () => {
    const setup = await fixture();
    let called = false;
    const noBrowser = async () => { called = true; throw new Error("browser-called"); };
    const overlap = await accept(setup, { outputRoot: join(setup.originalRoot, "new"),
      executeVerify: noBrowser, executeProject: noBrowser });
    expect(overlap.result.exitCode).toBe(2);
    expect(called).toBe(false);
    await mkdir(setup.outputRoot);
    const exists = await accept(setup, { executeVerify: noBrowser, executeProject: noBrowser });
    expect(exists.result.exitCode).toBe(4);
    expect(called).toBe(false);

    const other = await fixture();
    const target = join(other.originalRoot, "home", "report.json");
    const copy = join(other.root, "copy.json");
    await writeFile(copy, await readFile(target));
    await rm(target);
    try { await symlink(copy, target, "file"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
    const symlinked = await accept(other, { executeVerify: noBrowser, executeProject: noBrowser });
    expect(symlinked.result.exitCode).toBe(3);
    expect(called).toBe(false);
  });

  it("rejects no eligible original independently verified issues", async () => {
    const setup = await fixture({ clean: true });
    const { result } = await accept(setup);
    expect(result.exitCode).toBe(3);
    expect(result.status).toBe("INCONCLUSIVE");
  });

  it("does not claim a new regression gate conclusion without eligible original verification", async () => {
    const setup = await fixture({ clean: true });
    const { result } = await accept(setup, {}, "FIXED", { newVerified: true });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      verification: { status: "NO_ELIGIBLE", fixed: 0, reproduced: 0, inconclusive: 0 },
      regression: { status: "COMPLETED", verified: 1,
        routes: [{ verified: 0 }, { verifiedIssueIds: ["TVDOCTOR-NEW-BILLING-1"] }] } });
  });

  it("safely accepts a relocated historical summary only with canonical current route evidence", async () => {
    const setup = await fixture();
    const previousRun = JSON.parse(await readFile(setup.originalSummaryPath, "utf8")) as {
      summaryPath: string;
    };
    previousRun.summaryPath = "C:\\old-run\\retained-artifacts\\summary.json";
    await writeFile(setup.originalSummaryPath, JSON.stringify(previousRun));
    expect((await accept(setup)).result).toMatchObject({ status: "PASS", exitCode: 0 });

    const malicious = await fixture();
    const forged = JSON.parse(await readFile(malicious.originalSummaryPath, "utf8")) as {
      summaryPath: string;
    };
    forged.summaryPath = "C:\\old-run\\..\\unknown\\summary.json";
    await writeFile(malicious.originalSummaryPath, JSON.stringify(forged));
    const { result, visits } = await accept(malicious);
    expect(result.exitCode).toBe(3);
    expect(visits).toHaveLength(0);
  });

  it("pins journey hash and private file, without exposing its path or contents", async () => {
    const setup = await fixture({ journey: true });
    if (!setup.journey) throw new Error("Fixture missing journey");
    const wrong = await accept(setup, { env: {} });
    expect(wrong.result.exitCode).toBe(3);
    expect(wrong.visits).toEqual([]);

    const actual = await fixture({ journey: true });
    if (!actual.journey) throw new Error("Fixture missing journey");
    process.env["TVDOCTOR_ACCEPT_TEST_JOURNEY_HASH"] = actual.journey.hash;
    process.env["TVDOCTOR_JOURNEY_BILLING_FILE"] = actual.journey.path;
    try {
      const { result } = await accept(actual);
      expect(result.exitCode).toBe(0);
      expect(JSON.stringify(result)).not.toContain(actual.journey.path);
      const stats = await lstat(actual.journey.path);
      expect(stats.isFile()).toBe(true);
    } finally {
      delete process.env["TVDOCTOR_ACCEPT_TEST_JOURNEY_HASH"];
      delete process.env["TVDOCTOR_JOURNEY_BILLING_FILE"];
    }
  });

  it("rejects a changed private journey or replaced environment pointer during a public child pass", async () => {
    const setup = await fixture({ journey: true });
    if (!setup.journey) throw new Error("Fixture missing journey");
    const environment = { TVDOCTOR_JOURNEY_BILLING_FILE: setup.journey.path };
    process.env["TVDOCTOR_ACCEPT_TEST_JOURNEY_HASH"] = setup.journey.hash;
    process.env["TVDOCTOR_JOURNEY_BILLING_FILE"] = setup.journey.path;
    try {
      const { result } = await accept(setup, { env: environment }, "FIXED", {
        mutateOriginal: async () => { environment.TVDOCTOR_JOURNEY_BILLING_FILE = join(setup.root, "changed.json"); },
      });
      expect(result).toMatchObject({ exitCode: 3, reason: "original-or-journey-changed" });
    } finally {
      delete process.env["TVDOCTOR_ACCEPT_TEST_JOURNEY_HASH"];
      delete process.env["TVDOCTOR_JOURNEY_BILLING_FILE"];
    }
  });

  it("catches post-repair VERIFIED below a high CI threshold even when project child exits zero", async () => {
    const setup = await fixture();
    const high = { ...manifest, failOn: "high" };
    await writeFile(setup.manifestPath, JSON.stringify(high));
    const summary = JSON.parse(await readFile(setup.originalSummaryPath, "utf8")) as {
      status: string; exitCode: number; shouldFail: boolean;
      routes: { status: string; exitCode: number }[];
    };
    summary.status = "PASS";
    summary.exitCode = 0;
    summary.shouldFail = false;
    for (const route of summary.routes) { route.status = "PASS"; route.exitCode = 0; }
    await writeFile(setup.originalSummaryPath, JSON.stringify(summary));
    for (const route of manifest.routes) {
      const path = join(setup.originalRoot, route.id, "report.json");
      const original = JSON.parse(await readFile(path, "utf8")) as TVDoctorReportV1;
      await writeFile(path, JSON.stringify({ ...original,
        issues: original.issues.map((item) => ({ ...item, severity: "low" })) }));
    }
    const { result } = await accept(setup, {}, "FIXED", { newVerified: true });
    expect(result).toMatchObject({ exitCode: 1, status: "NEW_VERIFIED",
      verification: { fixed: 2 }, regression: { verified: 1, status: "COMPLETED" } });
  });
});
