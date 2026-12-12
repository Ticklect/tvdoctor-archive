import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeAuditOperation } from "../src/node-audit.js";
import {
  inspectAuthenticatedJourneyFailure, runProjectCheck, type ProjectCheckExecution,
  type ProjectCheckResult,
} from "../src/project-check.js";

const origin = "http://127.0.0.1:4173";
const target = origin + "/account";
const journeyName = "TVDOCTOR_JOURNEY_ACCOUNT_FILE";
const privateError = "PRIVATE_AUTH_SESSION_TOKEN_DO_NOT_LEAK";
const privateMarker = "Authenticated customer workspace";
const temporary: string[] = [];

afterEach(async () => {
  for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Scenario {
  readonly root: string;
  readonly manifest: string;
  readonly journey: string;
  readonly output: string;
}

async function scenario(protectedRoute = true): Promise<Scenario> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-journey-project-diag-"));
  temporary.push(root);
  const manifest = join(root, "project.json");
  const journey = join(root, "private-approved-journey.json");
  const output = join(root, "result-" + randomUUID());
  await writeFile(journey, JSON.stringify({
    schemaVersion: "tvdoctor.journey/v1",
    name: "Private account setup",
    steps: [{ action: "press", key: "TAB" }],
  }));
  await writeFile(manifest, JSON.stringify({
    schemaVersion: "tvdoctor.project/v1", baseUrl: origin,
    mode: "quick", failOn: "any", interactions: false,
    routes: [protectedRoute
      ? { id: "account", path: "/account", journeyEnv: journeyName,
        authReady: { role: "heading", name: privateMarker } }
      : { id: "account", path: "/account" }],
  }));
  return { root, manifest, journey, output };
}

type Mutation = (reportPath: string, debugPath: string, root: string) => Promise<void>;

async function executeSourceFailedJourney(
  args: readonly string[], root: string, mutation?: Mutation,
  child?: { readonly scanStatus?: string; readonly reportPath?: string; readonly exitCode?: number },
): Promise<ProjectCheckExecution> {
  const output = args[args.indexOf("--output") + 1];
  if (output === undefined) throw new Error("Missing child output");
  const journeyPath = args.includes("--journey") ? args[args.indexOf("--journey") + 1] : undefined;
  const audit = createNodeAuditOperation({
    createDriver: () => ({
      launch: async () => undefined,
      getPage: () => ({ url: () => target }),
      press: async () => { throw new Error(privateError); },
      close: async () => undefined,
    }) as unknown as PlaywrightWebDriver,
  });
  const result = await audit({
    target, outputPath: output,
    mode: "quick", inputMode: "keyboard", packs: ["navigation"], searchQuery: "N",
    // A public route is deliberately injected with a failed private journey
    // report to ensure it cannot claim protected-route diagnostics.
    journeyPath: journeyPath ?? join(root, "private-approved-journey.json"),
  });
  expect(result.status).toBe("failed");
  expect(result.reportPath).toBe(join(output, "report.json"));
  const debugPath = join(output, "failure-debug.json");
  if (mutation !== undefined) await mutation(join(output, "report.json"), debugPath, root);
  const exitCode = child?.exitCode ?? 3;
  return {
    exitCode,
    stdout: JSON.stringify({
      schemaVersion: "tvdoctor.developer-check/v1",
      status: "INCONCLUSIVE", shouldFail: true,
      // This child field is not by itself trusted for the route cause.
      reason: "untrusted-private-page-text",
      scan: {
        status: child?.scanStatus ?? "failed",
        reportPath: child?.reportPath ?? join(output, "report.json"),
        issueCount: 0, highestVerifiedSeverity: null,
      },
      triage: null,
    }),
  };
}

async function runCase(
  input: Scenario, mutation?: Mutation,
  child?: { readonly scanStatus?: string; readonly reportPath?: string; readonly exitCode?: number },
): Promise<ProjectCheckResult> {
  return await runProjectCheck({
    manifestPath: input.manifest, outputRoot: input.output,
    env: { [journeyName]: input.journey },
    executeCheck: async (args) => await executeSourceFailedJourney(args, input.root, mutation, child),
  });
}

async function changeReport(
  reportPath: string, change: (report: Record<string, unknown>) => void,
): Promise<void> {
  const parsed = JSON.parse(await readFile(reportPath, "utf8")) as Record<string, unknown>;
  change(parsed);
  await writeFile(reportPath, JSON.stringify(parsed));
}

describe("source-validated failed authenticated project journey classification", () => {
  it("retains a genuine typed source failure with exit 3, zero findings and no private data", async () => {
    const input = await scenario();
    const result = await runCase(input);
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.project-check/v1",
      status: "INCONCLUSIVE", shouldFail: true, exitCode: 3,
      summary: { routes: 1, verified: 0, review: 0, untested: 0, partial: 1 },
      routes: [{ id: "account", status: "INCONCLUSIVE", exitCode: 3,
        verified: 0, review: 0, untested: 0, reportRelativePath: null,
        reason: "authentication-journey-failed" }],
    });
    expect(await inspectAuthenticatedJourneyFailure(join(input.output, "account", "report.json"),
      target, "quick")).toBe(true);
    const report = JSON.parse(await readFile(join(input.output, "account", "report.json"), "utf8")) as {
      coverage: { actionsSent: number; budget: { maxActions: number } };
    };
    expect(report.coverage.actionsSent).toBe(1);
    expect(report.coverage.budget.maxActions).toBeGreaterThanOrEqual(1);
    const summary = await readFile(join(input.output, "summary.json"), "utf8");
    for (const leaked of [privateError, privateMarker, journeyName, input.journey,
      "untrusted-private-page-text", target]) {
      expect(JSON.stringify(result) + summary).not.toContain(leaked);
    }
  });

  it("never attributes an injected authenticated failure to an unprotected route", async () => {
    const result = await runCase(await scenario(false));
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      routes: [{ status: "INCONCLUSIVE", reason: "check-inconclusive" }] });
  });

  it.each([
    ["wrong target", async (report: string) => await changeReport(report, (source) => {
      const value = source["target"] as Record<string, unknown>;
      value["location"] = origin + "/other";
    })],
    ["wrong mode", async (report: string) => await changeReport(report, (source) => {
      const value = source["run"] as Record<string, unknown>;
      value["mode"] = "deep";
    })],
    ["completed run", async (report: string) => await changeReport(report, (source) => {
      const value = source["run"] as Record<string, unknown>;
      value["status"] = "completed";
    })],
    ["observed state", async (report: string) => await changeReport(report, (source) => {
      const coverage = source["coverage"] as Record<string, unknown>;
      coverage["screenStatesDiscovered"] = 1;
    })],
    ["action count exceeding budget", async (report: string) => await changeReport(report, (source) => {
      const coverage = source["coverage"] as Record<string, unknown>;
      const budget = coverage["budget"] as Record<string, unknown>;
      budget["maxActions"] = 0;
      coverage["actionsSent"] = 1;
    })],
    ["unbounded nonzero action count", async (report: string) => await changeReport(report, (source) => {
      const coverage = source["coverage"] as Record<string, unknown>;
      (coverage["budget"] as Record<string, unknown>)["maxActions"] = null;
      coverage["actionsSent"] = 1;
    })],
    ["wrong original failure category", async (report: string) => await changeReport(report, (source) => {
      const value = (source["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
      value["failure"] = "The browser timed out.";
    })],
    ["contradictory environment", async (report: string) => await changeReport(report, (source) => {
      const value = (source["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
      value["outcome"] = "all-fixed";
    })],
    ["browser mismatch", async (report: string) => await changeReport(report, (source) => {
      const value = (source["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
      value["browser"] = "firefox";
    })],
  ] as const)("rejects %s even when child claims auth journey failure", async (_name, mutate) => {
    const input = await scenario();
    const result = await runCase(input, async (report) => await mutate(report));
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      routes: [{ reason: "check-inconclusive", reportRelativePath: null }] });
    expect(JSON.stringify(result)).not.toContain(privateError);
  });

  it.each([
    ["wrong debug category", { code: "browser-session-failed" }],
    ["wrong debug summary", { summary: privateError }],
    ["extra private debug field", { privateText: privateError }],
    ["unknown debug schema", { schemaVersion: 2 }],
  ] as const)("rejects %s in the sidecar", async (_name, override) => {
    const input = await scenario();
    const result = await runCase(input, async (_report, debug) => {
      const parsed = JSON.parse(await readFile(debug, "utf8")) as Record<string, unknown>;
      await writeFile(debug, JSON.stringify({ ...parsed, ...override }));
    });
    expect(result.routes[0]?.reason).toBe("check-inconclusive");
    expect(result.exitCode).toBe(3);
    expect(JSON.stringify(result)).not.toContain(privateError);
  });

  it("rejects an absent sidecar and child-invented status or report path", async () => {
    const missing = await runCase(await scenario(), async (_report, debug) => await rm(debug));
    expect(missing.routes[0]?.reason).toBe("check-inconclusive");
    const partial = await runCase(await scenario(), undefined, { scanStatus: "partial" });
    expect(partial.routes[0]?.reason).toBe("check-inconclusive");
    const wrongReportPath = await runCase(await scenario(), undefined, {
      reportPath: join(tmpdir(), "other-report.json"),
    });
    expect(wrongReportPath.routes[0]?.reason).toBe("check-inconclusive");
  });

  it.each(["report", "debug"] as const)("refuses a symlinked %s even when its bytes are genuine", async (entry) => {
    const input = await scenario();
    const result = await runCase(input);
    expect(result.routes[0]?.reason).toBe("authentication-journey-failed");
    const report = join(input.output, "account", "report.json");
    const debug = join(input.output, "account", "failure-debug.json");
    const source = entry === "report" ? report : debug;
    const copy = join(input.root, entry + "-outside.json");
    await writeFile(copy, await readFile(source));
    await rm(source);
    try {
      await symlink(copy, source, "file");
    } catch (error) {
      // Windows without Developer Mode may forbid file symlinks. The
      // directory-junction case below still covers symlinked evidence paths.
      if (error instanceof Error && "code" in error && error.code === "EPERM") return;
      throw error;
    }
    expect(await inspectAuthenticatedJourneyFailure(report, target, "quick")).toBe(false);
  });

  it("refuses a symlinked route directory even if both underlying files are valid", async () => {
    const input = await scenario();
    const result = await runCase(input);
    expect(result.routes[0]?.reason).toBe("authentication-journey-failed");
    const real = join(input.output, "account");
    const alias = join(input.root, "junction-alias");
    // Windows directory junctions do not need Developer Mode.
    await symlink(real, alias, process.platform === "win32" ? "junction" : "dir");
    expect(await inspectAuthenticatedJourneyFailure(join(alias, "report.json"), target, "quick")).toBe(false);
  });
});
