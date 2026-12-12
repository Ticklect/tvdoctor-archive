import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli, type CliContext, type TestCommandRequest, type TestCommandResult } from "../src/cli.js";
import type { ReportTriage } from "../src/node-triage.js";

function triage(overrides: Partial<ReportTriage> = {}): ReportTriage {
  return {
    schemaVersion: "tvdoctor.triage/v1",
    run: { id: "scan-1", status: "completed", mode: "quick", platform: "web" },
    highestVerifiedSeverity: "high",
    summary: { total: 1, returned: 1, omitted: 0, VERIFIED: 1, REVIEW: 0, UNTESTED: 0 },
    findings: [{
      id: "NAV-1", rule: "keyboard.modal-focus-escape", title: "Focus leaves a modal", severity: "high",
      confidence: "deterministic", classification: "VERIFIED", pack: "navigation", screen: "Billing",
      expected: "Modal retains focus", observed: "Focus went to sidebar", evidence: [], artifacts: [],
      artifactsOmitted: 0, reproduction: { status: "deterministic", replayId: "replay-1", freshlyVerified: false, stepCount: 1 },
    }],
    coverage: {
      status: "completed", incomplete: false, observedOnly: true, noFindingsMeansFixed: false,
      reasons: [], exhaustedBudgets: [], screensObserved: 2, focusStatesObserved: 3,
      transitionsTested: 6, packs: [{ pack: "navigation", status: "completed" }], packsOmitted: 0,
    },
    integrity: { report: "validated", evidence: "none", artifactsChecked: 0,
      artifactsRejected: 0, artifactsNotChecked: 0, scope: "returned-findings" },
    ...overrides,
  };
}

function scan(overrides: Partial<TestCommandResult> = {}): TestCommandResult {
  return { status: "completed", issueCount: 1, highestSeverity: "high",
    highestVerifiedSeverity: "high", reportPath: "runs/check/report.json", details: [], ...overrides };
}

async function invoke(args: string[], report = scan(), inspection = triage(),
  compareStatus: "identical" | "regressed" | "failed-closed" = "identical") {
  const captured: TestCommandRequest[] = [];
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
    io: { writeStdout: (value) => { stdout += value; }, writeStderr: (value) => { stderr += value; } },
    runtimeProbe: async () => ({ capabilities: ["remote-input", "ui-tree"] }),
    operations: {
      replayIssue: async () => ({ status: "inconclusive", details: [] }),
      inspectReport: async () => inspection,
      testTarget: async (request) => { captured.push(request); return report; },
      compareBaseline: async () => ({
        status: compareStatus, shouldFail: compareStatus !== "identical",
        newIssues: compareStatus === "regressed" ? 1 : 0, resolvedIssues: 0, unchangedIssues: 1,
        structuralRegressions: 0, addedFocusTargets: 0, removedFocusTargets: 0,
        directionalTransitionChanges: 0, latencyRegressions: 0,
        blockers: compareStatus === "failed-closed" ? ["coverage-mismatch"] : [], outputPath: "compare.json",
      }),
    },
  };
  return { exit: await runCli(args, context), stdout, stderr, captured };
}

describe("mainstream developer check and offline findings workflow", () => {
  it("scans a normal web URL in safe keyboard mode with a bounded quick default and parseable JSON", async () => {
    const output = await invoke(["check", "http://127.0.0.1:4173/billing", "--json"]);
    expect(output.exit).toBe(EXIT_CODES.environmentFailure);
    expect(output.stderr).toBe("");
    expect(output.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(output.stdout)).toMatchObject({
      schemaVersion: "tvdoctor.developer-check/v1", status: "FINDINGS", shouldFail: true,
      scan: { status: "completed", reportPath: "runs/check/report.json" },
      triage: { summary: { VERIFIED: 1 } },
    });
    expect(output.captured).toMatchObject([{
      target: "http://127.0.0.1:4173/billing", inputMode: "keyboard", mode: "quick",
      packs: ["navigation"], disableRepetitionCompression: true,
    }]);
    expect(output.captured[0]?.keyboardInteractions).toBeUndefined();
  });

  it("requires explicit interactions and provides human reproduction instructions", async () => {
    const output = await invoke(["check", "http://localhost:4173/", "--interactions", "--mode", "standard", "--source-root", ".", "--output", "new-bundle"]);
    expect(output.exit).toBe(EXIT_CODES.environmentFailure);
    expect(output.captured[0]).toMatchObject({ keyboardInteractions: true, mode: "standard", sourceRoot: ".", outputPath: "new-bundle" });
    expect(output.stdout).toContain("Focus leaves a modal");
    expect(output.stdout).toContain("uiproof replay NAV-1");
    expect(output.stdout).toContain("uiproof verify-fix NAV-1");
    expect(output.stdout).toContain("not proof");
  });

  it("distinguishes review-only observations from proven failures", async () => {
    const inspection = triage({ highestVerifiedSeverity: null,
      summary: { total: 1, returned: 1, omitted: 0, VERIFIED: 0, REVIEW: 1, UNTESTED: 0 },
      findings: [{ ...triage().findings[0] as ReportTriage["findings"][number], classification: "REVIEW", confidence: "heuristic",
        reproduction: { status: "unavailable", replayId: null, freshlyVerified: false, stepCount: null } }],
    });
    const output = await invoke(["check", "http://localhost:4173", "--json"],
      scan({ highestVerifiedSeverity: null }), inspection);
    expect(output.exit).toBe(EXIT_CODES.success);
    expect(JSON.parse(output.stdout)).toMatchObject({
      status: "REVIEW_REQUIRED", shouldFail: false,
      triage: { summary: { REVIEW: 1, VERIFIED: 0 }, coverage: { noFindingsMeansFixed: false } },
    });
  });

  it("fails closed on partial exploration, evidence tampering, and contradictory scan summary", async () => {
    const partial = triage({ coverage: { ...triage().coverage, incomplete: true, reasons: ["budget-actions"] } });
    const scenarios = [
      [scan({ status: "partial" }), triage()],
      [scan(), partial],
      [scan(), triage({ integrity: { ...triage().integrity, evidence: "degraded", artifactsRejected: 1 } })],
      [scan({ issueCount: 2 }), triage()],
    ] as const;
    for (const [report, inspection] of scenarios) {
      const output = await invoke(["check", "http://localhost:4173", "--json"], report, inspection);
      expect(output.exit).toBe(EXIT_CODES.inconclusive);
      expect(JSON.parse(output.stdout)).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true });
    }
  });

  it("integrates reviewed baselines and treats a failed-closed comparison as inconclusive", async () => {
    const args = ["check", "http://localhost:4173", "--baseline", "reviewed.json", "--json", "--fail-on", "never"];
    expect((await invoke(args, scan(), triage(), "regressed")).exit).toBe(EXIT_CODES.environmentFailure);
    const failed = await invoke(args, scan(), triage(), "failed-closed");
    expect(failed.exit).toBe(EXIT_CODES.inconclusive);
    expect(JSON.parse(failed.stdout)).toMatchObject({ status: "INCONCLUSIVE",
      comparison: { status: "failed-closed" } });
  });

  it("inspects an original report without browser operations", async () => {
    const output = await invoke(["findings", "--report", "runs/original/report.json", "--json"]);
    expect(output.exit).toBe(EXIT_CODES.success);
    expect(JSON.parse(output.stdout)).toMatchObject({ schemaVersion: "tvdoctor.triage/v1", summary: { VERIFIED: 1 } });
    expect(output.captured).toHaveLength(0);
  });

  it("does not emit truncated or misleading JSON when the browser operation errors", async () => {
    let stdout = "";
    let stderr = "";
    const exit = await runCli(["check", "http://localhost:4173/", "--json"], {
      environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
      io: { writeStdout: (value) => { stdout += value; }, writeStderr: (value) => { stderr += value; } },
      operations: {
        replayIssue: async () => ({ status: "inconclusive", details: [] }),
        testTarget: async () => { throw new Error("target connection refused"); },
        inspectReport: async () => triage(),
      },
    });
    expect(exit).toBe(EXIT_CODES.executionError);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: "tvdoctor.developer-check/v1", status: "INCONCLUSIVE",
      shouldFail: true, triage: null,
    });
  });

  it.each([
    ["check", "http://example.test", "--pack", "all"],
    ["check", "http://example.test", "--input", "remote"],
    ["check", "http://example.test", "--interactions", "--interactions"],
    ["check", "http://example.test", "--mode", "quick", "--mode", "deep"],
    ["check", "https://admin:password@example.test", "--json"],
    ["check", "http://example.test", "--fail-on", "fatal"],
    ["check", "http://example.test", "--source-root", ".", "--source-root", "other"],
    ["findings", "--report", "valid", "--report", "second"],
  ])("rejects unsafe or ambiguous inputs before launching: %j", async (...args) => {
    const output = await invoke(args);
    expect(output.exit).toBe(EXIT_CODES.usageError);
    expect(output.captured).toHaveLength(0);
  });
});
