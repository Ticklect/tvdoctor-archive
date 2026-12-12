import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPORT_SCHEMA_VERSION_V1, type TVDoctorReportV1 } from "@tvdoctor/protocol";
import {
  preflightProjectJourneys, runProjectCheck, type ProjectCheckExecution,
  type ProjectCheckResult,
} from "../src/project-check.js";
import { prepareLocalProjectManifest, inspectLocalProjectCapture } from "../src/local-ui-project.js";
import { inspectReport } from "../src/node-triage.js";
import { parseJourney } from "../src/journey.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";

const origin = "http://127.0.0.1:4173";
const temporary: string[] = [];
afterEach(async () => {
  for (const folder of temporary.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "tvdoctor-market-auth-"));
  temporary.push(path);
  return path;
}
const input = {
  baseUrl: origin, mode: "quick", failOn: "any", interactions: false,
  routes: [{ id: "public", path: "/" },
    { id: "account", path: "/account", journeyEnv: "TVDOCTOR_JOURNEY_ACCOUNT_PATH",
      authReady: { role: "heading", name: "Authenticated account dashboard" } }],
};

function syntheticReport(target: string, kind: "protected-redirect" | "partial-other" | "healthy",
  options: { readonly differentTarget?: boolean; readonly fabricatedFinding?: boolean } = {}): TVDoctorReportV1 {
  const partial = kind !== "healthy";
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: "auth-evidence-" + randomUUID(), tvdoctorVersion: "0.1.0",
      mode: "quick", status: partial ? "partial" : "completed",
      startedAt: "2026-11-01T12:00:00.000Z", completedAt: "2026-11-01T12:00:01.000Z",
      durationMs: 1000 },
    target: { name: "Authentication test", platform: "web",
      location: options.differentTarget ? origin + "/not-account" : target,
      environment: { inputMode: "keyboard", browser: "chromium",
        ...(kind === "protected-redirect" ? { outcome: "project-route-inconclusive" } : {}),
        ...(target.endsWith("/account") ? { journeyConfigSha256: "a".repeat(64) } : {}) } },
    coverage: { screenStatesDiscovered: partial ? 0 : 2,
      focusStatesDiscovered: partial ? 0 : 2, transitionsTested: partial ? 0 : 1,
      actionsSent: partial ? 0 : 1, capabilitiesObserved: partial ? [] : ["remote-input"],
      packs: [{ pack: "navigation", status: partial ? "partial" : "completed" }],
      budget: { maxActions: partial ? null : 100, maxStates: partial ? null : 100,
        maxDepth: partial ? null : 20, maxDurationMs: partial ? null : 30000,
        maxRepetitiveItems: null, exhausted: [] } },
    issues: options.fabricatedFinding ? [{
      id: "TVDOCTOR-FAKE-1", rule: "keyboard.modal-focus-escape",
      title: "Unproven", description: "Unproven", severity: "high",
      confidence: "deterministic", pack: "navigation", screen: "unknown",
      expected: "dialog", observed: "outside", transition: null, evidence: [],
      reproduction: { status: "unavailable", reason: "unverified" },
    }] : [], artifacts: [], replays: [],
  };
}
type Case = "redirect" | "healthy" | "other-partial" | "spoofed-child"
  | "forged-target" | "fabricated-finding";
async function setup(kind: Case) {
  const dir = await root();
  const jobId = randomUUID();
  const prepared = await prepareLocalProjectManifest(input, dir, jobId);
  const outputRoot = join(dir, jobId);
  const secret = "PRIVATE_AUTH_TOKEN_" + randomUUID();
  const privateJourney = join(dir, "private-" + randomUUID() + ".json");
  const journey = { schemaVersion: "tvdoctor.journey/v1", name: "App setup",
    maxDurationMs: 30000, steps: [{ action: "press", key: "TAB" }] };
  await writeFile(privateJourney, JSON.stringify(journey));
  const calls: string[] = [];
  const executeCheck = async (args: readonly string[]): Promise<ProjectCheckExecution> => {
    const target = args[1] ?? "";
    const routeOutput = args[args.indexOf("--output") + 1] ?? "";
    calls.push(target);
    await mkdir(routeOutput);
    const account = target.endsWith("/account");
    const partial = account && kind !== "healthy";
    const reportPath = join(routeOutput, "report.json");
    let triage: Awaited<ReturnType<typeof inspectReport>> | null = null;
    if (!account || kind !== "spoofed-child") {
      const reportKind = partial
        ? kind === "other-partial" ? "partial-other" : "protected-redirect"
        : "healthy";
      const draft = syntheticReport(target, reportKind, {
          ...(kind === "forged-target" && account ? { differentTarget: true } : {}),
          ...(kind === "fabricated-finding" && account ? { fabricatedFinding: true } : {}),
        });
      const source: TVDoctorReportV1 = { ...draft, target: { ...draft.target,
        environment: { ...draft.target.environment, keyboardInteractions: args.includes("--interactions") ? "enabled" : "disabled",
          ...(account ? { journeyConfigSha256: parseJourney(journey).sha256,
            authReadySha256: projectAuthReadyDigest({ role: "heading", name: "Authenticated account dashboard" }) } : {}) } } };
      await writeFile(reportPath, JSON.stringify(source));
      // Deliberately malformed partial evidence remains a negative fixture.
      if (!partial) triage = await inspectReport(reportPath);
    }
    return {
      exitCode: partial ? 3 : 0,
      stdout: JSON.stringify({
        schemaVersion: "tvdoctor.developer-check/v1",
        status: partial ? "INCONCLUSIVE" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
        shouldFail: partial,
        scan: { status: partial ? "partial" : "completed",
          reportPath, issueCount: triage?.summary.total ?? 0, highestVerifiedSeverity: triage?.highestVerifiedSeverity ?? null },
        triage,
        // This child-authored field is untrusted. It must NEVER become the reason.
        reason: kind === "spoofed-child" ? "protected-route-redirected" : "not-a-public-diagnosis",
        secret,
      }),
    };
  };
  const result = await runProjectCheck({ manifestPath: prepared.manifestPath, outputRoot,
    executeCheck, env: { TVDOCTOR_JOURNEY_ACCOUNT_PATH: privateJourney } });
  return { dir, jobId, prepared, privateJourney, result, calls, outputRoot, secret };
}

describe("safe project authenticated onboarding diagnostics", () => {
  it("uses the source-backed saved PARTIAL route marker for redirects, not child prose", async () => {
    const run = await setup("redirect");
    expect(run.result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      summary: { routes: 2, verified: 0, partial: 1 },
      routes: [{ id: "public", status: "PASS" },
        { id: "account", status: "INCONCLUSIVE", verified: 0, review: 0,
          untested: 0, reportRelativePath: null, reason: "protected-route-redirected" }] });
    const saved = JSON.parse(await readFile(join(run.outputRoot, "summary.json"), "utf8")) as ProjectCheckResult;
    expect(saved).toEqual(run.result);
    const publicValue = await inspectLocalProjectCapture(run.outputRoot, run.jobId, run.result);
    expect(publicValue).toMatchObject({ status: "INCONCLUSIVE", acceptReady: false,
      routes: [{ id: "public", status: "PASS" }, { id: "account",
        reason: "protected-route-redirected", remediation: "configure-auth-journey",
        verified: 0, review: 0, untested: 0 }] });
    expect(publicValue?.routes[1]?.reportUrl).toBeUndefined();
    for (const text of [run.privateJourney, run.secret, origin, "not-a-public-diagnosis",
      "project-route-inconclusive", "TVDOCTOR_JOURNEY_ACCOUNT_PATH"]) {
      expect(JSON.stringify(publicValue)).not.toContain(text);
    }
  });

  it("does not alter a successful protected-route capture or invent a redirect", async () => {
    const run = await setup("healthy");
    expect(run.result).toMatchObject({ status: "PASS", exitCode: 0, summary: { partial: 0 } });
    expect(run.result.routes[1]).toMatchObject({ status: "PASS", reason: null });
    const publicValue = await inspectLocalProjectCapture(run.outputRoot, run.jobId, run.result);
    expect(publicValue).toMatchObject({ status: "PASS", acceptReady: false,
      routes: [{ id: "public", status: "PASS" }, { id: "account", status: "PASS" }] });
    expect(publicValue?.routes[1]?.reason).toBeUndefined();
  });

  it.each(["other-partial", "spoofed-child", "forged-target", "fabricated-finding"] as const)(
    "never promotes an unsupported or child-forged redirect: %s", async (caseName) => {
      const run = await setup(caseName);
      expect(run.result.status).toBe("INCONCLUSIVE");
      expect(run.result.exitCode).toBe(3);
      expect(run.result.routes[1]?.reason).not.toBe("protected-route-redirected");
      expect(JSON.stringify(run.result)).not.toContain(run.secret);
      const safe = await inspectLocalProjectCapture(run.outputRoot, run.jobId, run.result);
      expect(safe?.routes[1]?.reason).not.toBe("protected-route-redirected");
    });

  it("rejects a forged saved redirect reason even with an unrelated partial report", async () => {
    const run = await setup("other-partial");
    const forged: ProjectCheckResult = {
      ...run.result, routes: run.result.routes.map((route) => route.id === "account"
        ? { ...route, reason: "protected-route-redirected" } : route),
    };
    await writeFile(join(run.outputRoot, "summary.json"), JSON.stringify(forged));
    const capture = await inspectLocalProjectCapture(run.outputRoot, run.jobId, forged);
    expect(capture).toBeNull();
  });

  it("invalidates a previously trusted redirect if the saved partial report is replaced", async () => {
    const run = await setup("redirect");
    const routePath = join(run.outputRoot, "account", "report.json");
    const original = JSON.parse(await readFile(routePath, "utf8")) as TVDoctorReportV1;
    await writeFile(routePath, JSON.stringify({
      ...original,
      target: { ...original.target,
        environment: { ...original.target.environment, outcome: "generic-error" } },
    }));
    expect(await inspectLocalProjectCapture(run.outputRoot, run.jobId, run.result)).toBeNull();
  });

  it("offline preflight identifies missing and invalid journey files by safe route ID", async () => {
    const dir = await root();
    const id = randomUUID();
    const { manifestPath } = await prepareLocalProjectManifest(input, dir, id);
    const missing = await preflightProjectJourneys({ manifestPath, env: {} });
    expect(missing).toMatchObject({ schemaVersion: "tvdoctor.project-preflight/v1",
      status: "BLOCKED", routes: [
        { id: "public", status: "READY", reason: null },
        { id: "account", status: "BLOCKED", reason: "missing-journey-environment" },
      ] });
    const bad = join(dir, "bad-journey.json");
    await writeFile(bad, JSON.stringify({ password: "DONT_REPORT_THIS" }));
    const invalid = await preflightProjectJourneys({ manifestPath,
      env: { TVDOCTOR_JOURNEY_ACCOUNT_PATH: bad } });
    expect(invalid.routes[1]).toMatchObject({ status: "BLOCKED", reason: "invalid-journey-file" });
    expect(JSON.stringify(invalid)).not.toContain(bad);
    expect(JSON.stringify(invalid)).not.toContain("DONT_REPORT_THIS");
    expect(JSON.stringify(missing)).not.toContain("TVDOCTOR_JOURNEY_ACCOUNT_PATH");
    await expect(lstat(join(dir, id))).rejects.toThrow();
  });

  it("preflight identifies absent private typed secret without revealing environment keys or values", async () => {
    const dir = await root();
    const id = randomUUID();
    const { manifestPath } = await prepareLocalProjectManifest(input, dir, id);
    const journeyPath = join(dir, "private-login.json");
    await writeFile(journeyPath, JSON.stringify({
      schemaVersion: "tvdoctor.journey/v1", name: "Authenticate",
      steps: [{ action: "type-from-env", env: "TVDOCTOR_JOURNEY_PRIVATE_SECRET" }],
    }));
    const result = await preflightProjectJourneys({ manifestPath,
      env: { TVDOCTOR_JOURNEY_ACCOUNT_PATH: journeyPath } });
    expect(result.routes[1]).toMatchObject({
      id: "account", status: "BLOCKED", reason: "missing-journey-secret",
    });
    const ready = await preflightProjectJourneys({ manifestPath,
      env: { TVDOCTOR_JOURNEY_ACCOUNT_PATH: journeyPath,
        TVDOCTOR_JOURNEY_PRIVATE_SECRET: "VERY_PRIVATE_TOKEN" } });
    expect(ready).toMatchObject({ status: "READY",
      routes: [{ status: "READY", reason: null }, { status: "READY", reason: null }] });
    expect(JSON.stringify(result) + JSON.stringify(ready)).not.toContain("VERY_PRIVATE_TOKEN");
    expect(JSON.stringify(result) + JSON.stringify(ready))
      .not.toContain("TVDOCTOR_JOURNEY_PRIVATE_SECRET");
  });
});
