import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPORT_SCHEMA_VERSION_V1, type TVDoctorReportV1 } from "@tvdoctor/protocol";
import {
  inspectProtectedContentUnproven, inspectProtectedRouteRedirect,
  loadProjectManifest, parseProjectManifest, preflightProjectJourneys, runProjectCheck,
  type ProjectCheckExecution,
} from "../src/project-check.js";
import { inspectReport } from "../src/node-triage.js";
import { parseJourney } from "../src/journey.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";

const origin = "http://127.0.0.1:4173";
const envName = "TVDOCTOR_JOURNEY_ACCOUNT_PATH";
const auth = { role: "heading" as const, name: "Account dashboard" };
const base = {
  schemaVersion: "tvdoctor.project/v1", baseUrl: origin,
  mode: "quick", failOn: "any", interactions: false,
  routes: [{ id: "public", path: "/" },
    { id: "account", path: "/account", journeyEnv: envName, authReady: auth }],
};
const temporary: string[] = [];
afterEach(async () => {
  for (const file of temporary.splice(0)) await rm(file, { recursive: true, force: true });
});
async function fixture(): Promise<{ root: string; manifestPath: string; journeyPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-auth-ready-manifest-"));
  temporary.push(root);
  const manifestPath = join(root, "project.json");
  const journeyPath = join(root, "secret-journey.json");
  await writeFile(manifestPath, JSON.stringify(base));
  await writeFile(journeyPath, JSON.stringify({
    schemaVersion: "tvdoctor.journey/v1", name: "Authorized setup",
    maxDurationMs: 30_000, steps: [{ action: "press", key: "TAB" }],
  }));
  return { root, manifestPath, journeyPath };
}
async function check(args: readonly string[]): Promise<ProjectCheckExecution> {
  const output = args[args.indexOf("--output") + 1];
  if (output === undefined) throw new Error("missing child output");
  await mkdir(output);
  const reportPath = join(output, "report.json");
  const journeyPath = args.includes("--journey") ? args[args.indexOf("--journey") + 1] : undefined;
  const source: TVDoctorReportV1 = { schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: randomUUID(), tvdoctorVersion: "0.1.0", mode: "quick", status: "completed",
      startedAt: "2026-11-01T11:00:00.000Z", completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: "Test", platform: "web", location: args[1] ?? "", environment: {
      browser: "chromium", inputMode: "keyboard", keyboardInteractions: args.includes("--interactions") ? "enabled" : "disabled",
      ...(journeyPath === undefined ? {} : { journeyConfigSha256: parseJourney(JSON.parse(await readFile(journeyPath, "utf8")) as unknown).sha256,
        authReadySha256: projectAuthReadyDigest(auth) }) } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1, actionsSent: 1,
      capabilitiesObserved: ["remote-input"], packs: [{ pack: "navigation", status: "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000, maxRepetitiveItems: null, exhausted: [] } },
    issues: [], artifacts: [], replays: [] };
  await writeFile(reportPath, JSON.stringify(source));
  const triage = await inspectReport(reportPath);
  return { exitCode: 0, stdout: JSON.stringify({
    schemaVersion: "tvdoctor.developer-check/v1",
    status: "NO_VERIFIED_FAILURES_AT_THRESHOLD",
    shouldFail: false, scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
    triage,
  }) };
}

describe("project manifest protected-route content declaration", () => {
  it("normalizes optional exact role/name while preserving legacy v1 manifests for parsing", async () => {
    const parsed = parseProjectManifest(base);
    expect(parsed.routes[1]).toEqual({ id: "account", path: "/account",
      journeyEnv: envName, authReady: auth });
    expect(parseProjectManifest({ ...base,
      routes: [{ id: "account", path: "/account", journeyEnv: envName }] })
      .routes[0]).toEqual({ id: "account", path: "/account", journeyEnv: envName });
    for (const role of ["heading", "region", "button"] as const) {
      const changed = parseProjectManifest({ ...base,
        routes: [{ id: "account", path: "/account", journeyEnv: envName,
          authReady: { role, name: "Safe displayed marker" } }] });
      expect(changed.routes[0]?.authReady?.role).toBe(role);
    }
    const { manifestPath } = await fixture();
    expect((await loadProjectManifest(manifestPath)).routes[1]?.authReady).toEqual(auth);
  });

  it.each([
    { role: "textbox", name: "Account dashboard" },
    { role: "heading", name: "" },
    { role: "heading", name: " Account dashboard" },
    { role: "heading", name: "Account dashboard " },
    { role: "heading", name: "A".repeat(129) },
    { role: "heading", name: "Account\nPRIVATE_SECRET" },
    { role: "heading", name: "Account\tPRIVATE_SECRET" },
    { role: "heading", name: "Account\u202eSECRET" },
    { role: "heading", name: "Account\u200bhidden" },
    { role: "heading", name: 1 },
    { role: 3, name: "Account dashboard" },
    { name: "Account dashboard" },
    { role: "heading" },
    { role: "heading", name: "Account dashboard", selector: "input[name=PRIVATE_PASSWORD]" },
    { role: "heading", name: "Account dashboard", token: "PRIVATE_PASSWORD" },
    null,
    {},
    [],
    "Account dashboard",
  ])("rejects unsupported authReady input without reflecting private values: %j", (value) => {
    let thrown = "";
    try {
      parseProjectManifest({ ...base, routes: [{
        id: "account", path: "/account", journeyEnv: envName, authReady: value,
      }] });
    } catch (error) {
      thrown = error instanceof Error ? error.message : "not-a-standard-error";
    }
    expect(thrown).toMatch(/^(invalid-auth-ready-assertion|invalid-auth-ready|unknown-auth-ready-property)$/u);
    expect(thrown).not.toContain("PRIVATE_");
    expect(thrown).not.toContain("Account dashboard");
  });

  it("rejects authReady with no journey and rejects unknown route-level fields", () => {
    expect(() => parseProjectManifest({ ...base,
      routes: [{ id: "public", path: "/", authReady: auth }] }))
      .toThrow("auth-ready-requires-journey");
    expect(() => parseProjectManifest({ ...base,
      routes: [{ id: "account", path: "/account", journeyEnv: envName,
        authReady: auth, secret: "PRIVATE_KEY" }] }))
      .toThrow("unknown-route-property");
  });

  it("forwards exact paired child flags only for a configured authenticated route", async () => {
    const { root, manifestPath, journeyPath } = await fixture();
    const outputRoot = join(root, "new-run-" + randomUUID());
    const mutableCalls: string[][] = [];
    const result = await runProjectCheck({
      manifestPath, outputRoot, env: { [envName]: journeyPath },
      executeCheck: async (args) => {
        mutableCalls.push([...args]);
        if (args.includes("--journey")) {
          const staged = args[args.indexOf("--journey") + 1] ?? "";
          expect(staged).not.toBe(journeyPath);
          expect(JSON.parse(await readFile(staged, "utf8"))).toMatchObject({ name: "Authorized setup" });
        }
        return await check(args);
      },
    });
    expect(result).toMatchObject({ status: "PASS", exitCode: 0, summary: { routes: 2, partial: 0 } });
    expect(mutableCalls).toHaveLength(2);
    const publicCall = mutableCalls[0] ?? [];
    expect(publicCall).toContain("--require-target-route");
    expect(publicCall).not.toContain("--auth-ready-role");
    expect(publicCall).not.toContain("--auth-ready-name");
    expect(publicCall).not.toContain("--journey");
    const protectedCall = mutableCalls[1] ?? [];
    expect(protectedCall).toContain("--require-target-route");
    expect(protectedCall).toContain("--journey");
    expect(protectedCall.slice(protectedCall.indexOf("--auth-ready-role"),
      protectedCall.indexOf("--auth-ready-role") + 4)).toEqual([
      "--auth-ready-role", "heading", "--auth-ready-name", "Account dashboard",
    ]);
    expect(protectedCall).not.toContain("--auth-ready");
    const summary = await readFile(join(outputRoot, "summary.json"), "utf8");
    const serialized = JSON.stringify(result) + summary;
    expect(serialized).not.toContain("Account dashboard");
    expect(serialized).not.toContain(envName);
    expect(serialized).not.toContain(journeyPath);
    expect(serialized).not.toContain("--auth-ready-name");
  });

  it("fails closed BEFORE browser for legacy protected-route captures without declared content proof", async () => {
    const { root, manifestPath, journeyPath } = await fixture();
    const legacy = { ...base, routes: [
      { id: "public", path: "/" },
      { id: "account", path: "/account", journeyEnv: envName },
    ] };
    await writeFile(manifestPath, JSON.stringify(legacy));
    const calls: string[] = [];
    const outputRoot = join(root, "legacy-run-" + randomUUID());
    const result = await runProjectCheck({ manifestPath, outputRoot,
      env: { [envName]: journeyPath },
      executeCheck: async (args) => { calls.push(args[1] ?? ""); return await check(args); } });
    expect(calls).toEqual([origin + "/"]);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      summary: { routes: 2, verified: 0, review: 0, partial: 1 },
      routes: [
        { id: "public", status: "PASS" },
        { id: "account", status: "INCONCLUSIVE", exitCode: 3,
          verified: 0, review: 0, untested: 0, reportRelativePath: null,
          reason: "missing-auth-ready-assertion" },
      ] });
    await expect(lstat(join(outputRoot, "account"))).rejects.toThrow();
    const saved = await readFile(join(outputRoot, "summary.json"), "utf8");
    expect(saved).not.toContain(envName);
    expect(saved).not.toContain(journeyPath);
  });

  it("provides optional strict preflight reason for UI while retaining old read/verify preflight behavior", async () => {
    const { manifestPath, journeyPath } = await fixture();
    await writeFile(manifestPath, JSON.stringify({
      ...base, routes: [{ id: "account", path: "/account", journeyEnv: envName }],
    }));
    const env = { [envName]: journeyPath };
    const relaxed = await preflightProjectJourneys({ manifestPath, env });
    expect(relaxed).toMatchObject({ status: "READY",
      routes: [{ id: "account", status: "READY", reason: null }] });
    const strict = await preflightProjectJourneys({ manifestPath, env, requireAuthReady: true });
    expect(strict).toMatchObject({ schemaVersion: "tvdoctor.project-preflight/v1", status: "BLOCKED",
      routes: [{ id: "account", status: "BLOCKED", reason: "missing-auth-ready-assertion" }] });
    expect(JSON.stringify(strict)).not.toContain(envName);
    expect(JSON.stringify(strict)).not.toContain(journeyPath);
  });
});

function incompleteProjectReport(target: string,
  kind: "project-route-inconclusive" | "project-content-inconclusive" | "fabricated",
  mode: "quick" | "standard" = "quick"): TVDoctorReportV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: "protected-" + randomUUID(), tvdoctorVersion: "0.1.0",
      mode, status: "partial", startedAt: "2026-11-01T11:00:00.000Z",
      completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: "Protected route", platform: "web", location: target,
      environment: { browser: "chromium", inputMode: "keyboard",
        outcome: kind === "fabricated" ? "other-claim" : kind } },
    coverage: { screenStatesDiscovered: 0, focusStatesDiscovered: 0,
      transitionsTested: 0, actionsSent: 0, capabilitiesObserved: [],
      packs: [{ pack: "navigation", status: "partial" }],
      budget: { maxActions: null, maxStates: null, maxDepth: null,
        maxDurationMs: null, maxRepetitiveItems: null, exhausted: [] } },
    issues: [], artifacts: [], replays: [],
  };
}

describe("auth content failure requires independently matched saved source evidence", () => {
  it.each([
    [1, 10, [], true],
    [10, 10, ["actions"], true],
    [11, 10, [], false],
    [1, null, [], false],
    [1, 10, ["states"], false],
  ] as const)("checks preparation ledger with %s actions, budget %s and exhaustion %j", async (actionsSent, maxActions, exhausted, valid) => {
    const { root } = await fixture();
    const reportPath = join(root, "report.json");
    const source = incompleteProjectReport(origin + "/account", "project-content-inconclusive");
    await writeFile(reportPath, JSON.stringify({ ...source, coverage: { ...source.coverage,
      actionsSent, budget: { ...source.coverage.budget, maxActions, exhausted } } }));
    expect(await inspectProtectedContentUnproven(reportPath, origin + "/account", "quick")).toBe(valid);
  });

  it.each([
    ["project-content-inconclusive", "protected-content-unproven"],
    ["project-route-inconclusive", "protected-route-redirected"],
    ["fabricated", "check-inconclusive"],
  ] as const)("classifies real partial source marker %s as %s", async (kind, expected) => {
    const { root, manifestPath, journeyPath } = await fixture();
    const outputRoot = join(root, "partial-" + randomUUID());
    const childReason = "protected-content-unproven";
    const result = await runProjectCheck({ manifestPath, outputRoot,
      env: { [envName]: journeyPath },
      executeCheck: async (args) => {
        const path = args[args.indexOf("--output") + 1] ?? "";
        const target = args[1] ?? "";
        if (target === origin + "/") return await check(args);
        await mkdir(path);
        await writeFile(join(path, "report.json"), JSON.stringify(incompleteProjectReport(target, kind)));
        return { exitCode: 3, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1",
          status: "INCONCLUSIVE", shouldFail: true,
          scan: { status: "partial", reportPath: join(path, "report.json") },
          triage: { summary: { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 },
            coverage: { incomplete: true }, integrity: { report: "validated", evidence: "none" } },
          reason: childReason, privateUrl: target + "?accessToken=SECRET",
        }) };
      },
    });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      summary: { routes: 2, verified: 0, partial: 1 },
      routes: [{ id: "public", status: "PASS" }, { id: "account", status: "INCONCLUSIVE",
        verified: 0, review: 0, untested: 0, reportRelativePath: null, reason: expected }] });
    const summary = await readFile(join(outputRoot, "summary.json"), "utf8");
    expect(summary).not.toContain("?accessToken=SECRET");
    expect(summary).not.toContain("Account dashboard");
    const reportPath = join(outputRoot, "account", "report.json");
    expect(await inspectProtectedRouteRedirect(reportPath, origin + "/account", "quick"))
      .toBe(kind === "project-route-inconclusive");
    expect(await inspectProtectedContentUnproven(reportPath, origin + "/account", "quick"))
      .toBe(kind === "project-content-inconclusive");
    expect(await inspectProtectedContentUnproven(reportPath, origin + "/wrong", "quick")).toBe(false);
    expect(await inspectProtectedContentUnproven(reportPath, origin + "/account", "standard")).toBe(false);
  });

  it.each([
    ["wrong protected route", origin + "/other", "quick"],
    ["wrong scan mode", origin + "/account", "standard"],
  ] as const)("never promotes a child claim from a saved report with %s", async (_case, target, mode) => {
    const { root, manifestPath, journeyPath } = await fixture();
    const outputRoot = join(root, "forged-" + randomUUID());
    const result = await runProjectCheck({ manifestPath, outputRoot,
      env: { [envName]: journeyPath },
      executeCheck: async (args) => {
        const path = args[args.indexOf("--output") + 1] ?? "";
        if (args[1] === origin + "/") return await check(args);
        await mkdir(path);
        await writeFile(join(path, "report.json"),
          JSON.stringify(incompleteProjectReport(target, "project-content-inconclusive", mode)));
        return { exitCode: 3, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1", status: "INCONCLUSIVE",
          shouldFail: true, reason: "protected-content-unproven",
          scan: { status: "partial", reportPath: join(path, "report.json") },
          triage: { summary: { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 },
            coverage: { incomplete: true }, integrity: { report: "validated", evidence: "none" } },
        }) };
      },
    });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      routes: [{ id: "public", status: "PASS" },
        { id: "account", status: "INCONCLUSIVE", reason: "check-inconclusive" }] });
  });
});
