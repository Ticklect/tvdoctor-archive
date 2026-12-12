import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import type { VerifyWorkflowRequest, VerifyWorkflowResult } from "../src/node-verify-workflow.js";

function result(classification: VerifyWorkflowResult["classification"], shouldFail: boolean): VerifyWorkflowResult {
  return {
    schemaVersion: "tvdoctor.verify-workflow/v1", classification,
    fixed: classification === "INCONCLUSIVE" ? null : classification === "FIXED",
    shouldFail, reason: classification === "INCONCLUSIVE" ? "evidence-incomplete" : null,
    original: { runId: "original", issueId: "ISSUE-1", rule: "keyboard.modal-focus-escape",
      reportSha256: "a".repeat(64), reportByteLength: 200, inputMode: "keyboard", targetOverridden: false },
    replay: { status: classification === "FIXED" ? "fixed" : classification === "REPRODUCED" ? "reproduced" : "inconclusive",
      stableFixConfirmationRequested: true, originalSequenceReused: true },
    freshScan: null, comparison: null,
  };
}

async function invoke(args: readonly string[], classification: VerifyWorkflowResult["classification"] = "FIXED",
  shouldFail = classification !== "FIXED") {
  const requests: VerifyWorkflowRequest[] = [];
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
    io: { writeStdout: (text) => { stdout += text; }, writeStderr: (text) => { stderr += text; } },
    operations: {
      replayIssue: async () => ({ status: "inconclusive", details: [] }),
      verifyOriginalFinding: async (request) => {
        requests.push(request);
        return result(classification, shouldFail);
      },
    },
  };
  return { exit: await runCli(args, context), stdout, stderr, requests };
}

describe("independent developer/CI verify-fix CLI", () => {
  it.each([
    ["FIXED", false, EXIT_CODES.success],
    ["REPRODUCED", true, EXIT_CODES.environmentFailure],
    ["INCONCLUSIVE", true, EXIT_CODES.inconclusive],
    ["FIXED", true, EXIT_CODES.environmentFailure],
  ] as const)("prints a structured %s result with CI failure %s", async (classification, shouldFail, expected) => {
    const command = await invoke(["verify-fix", "ISSUE-1", "--report", "original/report.json", "--authorized"], classification, shouldFail);
    expect(command.exit).toBe(expected);
    expect(command.stderr).toBe("");
    expect(JSON.parse(command.stdout)).toMatchObject({
      schemaVersion: "tvdoctor.verify-workflow/v1", classification, shouldFail,
      original: { issueId: "ISSUE-1" },
    });
    expect(command.requests).toEqual([{ originalReportPath: "original/report.json", issueId: "ISSUE-1", authorized: true }]);
  });

  it("passes original checksum, original journey, target override and independently scanned comparison inputs", async () => {
    const command = await invoke([
      "verify-fix", "ISSUE-1", "--report", "original/report.json", "--authorized",
      "--sha256", "b".repeat(64), "--target", "http://127.0.0.1:5173/app",
      "--journey", "journey.json", "--scan-output", "current-new-bundle",
      "--compare", "--screenshots", "--max-duration-ms", "45000", "--max-actions", "400",
    ]);
    expect(command.exit).toBe(0);
    expect(command.requests).toMatchObject([{
      originalReportPath: "original/report.json", authorized: true,
      targetOverride: "http://127.0.0.1:5173/app", expectedOriginalSha256: "b".repeat(64),
      journeyPath: "journey.json",
      freshScan: { outputPath: "current-new-bundle", compareToOriginal: true,
        screenshots: true, maxDurationMs: 45000, maxActions: 400 },
    }]);
  });
  it("forwards original authenticated content proof privately with explicit journey and route", async () => {
    const name = "Private account dashboard";
    const command = await invoke([
      "verify-fix", "ISSUE-1", "--report", "original/report.json", "--authorized",
      "--target", "http://127.0.0.1:5173/app", "--journey", "secret-journey.json",
      "--auth-ready-role", "heading", "--auth-ready-name", name,
    ]);
    expect(command.exit).toBe(EXIT_CODES.success);
    expect(command.requests).toMatchObject([{ authReady: { role: "heading", name },
      journeyPath: "secret-journey.json", targetOverride: "http://127.0.0.1:5173/app" }]);
    expect(command.stdout + command.stderr).not.toContain(name);
  });

  it("keeps large structured verification results valid JSON rather than truncating them as terminal prose", async () => {
    let stdout = "";
    const longBlocker = "changed-condition-".repeat(300);
    const code = await runCli(["verify-fix", "ISSUE-1", "--report", "original.json", "--authorized"], {
      environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
      io: { writeStdout: (value) => { stdout += value; }, writeStderr: (value) => { void value; } },
      operations: {
        replayIssue: async () => ({ status: "inconclusive", details: [] }),
        verifyOriginalFinding: async () => ({ ...result("INCONCLUSIVE", true), reason: longBlocker }),
      },
    });
    expect(code).toBe(EXIT_CODES.inconclusive);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({ classification: "INCONCLUSIVE", reason: longBlocker });
  });

  it.each([
    ["verify-fix", "ISSUE-1", "--report", "original.json"],
    ["verify-fix", "ISSUE-1", "--authorized"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--compare"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--scan-output", "scan", "--screenshots", "--screenshots"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--sha256", "not-a-sha"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--target", "https://admin:secret@domain.test/"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--auth-ready-role", "heading"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--auth-ready-name", "Account"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--journey", "private.json", "--auth-ready-role", "heading", "--auth-ready-name", "Account"],
    ["verify-fix", "ISSUE-1", "--authorized", "--report", "original.json", "--target", "http://127.0.0.1:5173/app", "--journey", "private.json", "--auth-ready-role", "textbox", "--auth-ready-name", "Account"],
  ])("rejects unsafe/incomplete invocation without running verification: %j", async (...args) => {
    const command = await invoke(args);
    expect(command.exit).toBe(EXIT_CODES.usageError);
    expect(command.requests).toHaveLength(0);
    expect(command.stderr).toContain("Run \"uiproof --help\" for usage.");
  });

  it("provides discoverable command-specific help without launching a browser", async () => {
    const command = await invoke(["help", "verify-fix"]);
    expect(command.exit).toBe(EXIT_CODES.success);
    expect(command.stdout).toContain("--authorized");
    expect(command.stdout).toContain("INCONCLUSIVE");
    expect(command.requests).toHaveLength(0);
  });
});
