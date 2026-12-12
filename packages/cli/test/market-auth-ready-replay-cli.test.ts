import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli, type CliContext, type ReplayCommandRequest } from "../src/cli.js";

async function invoke(args: readonly string[]) {
  const calls: ReplayCommandRequest[] = [];
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
    io: { writeStdout(value) { stdout += value; }, writeStderr(value) { stderr += value; } },
    operations: { replayIssue: async (request) => {
      calls.push(request);
      return { status: "inconclusive" as const, details: ["Proof must come from the browser."] };
    } },
  };
  const exit = await runCli(args, context);
  return { exit, calls, stdout, stderr };
}

const base = ["replay", "TVDOCTOR-TEST-001", "--report", "original.json",
  "--target", "http://127.0.0.1:5173/app", "--journey", "approved.json"];

describe("public authenticated replay landmark contract", () => {
  it("forwards authored accessible landmark with its exact pinned journey and route", async () => {
    const result = await invoke([...base, "--auth-ready-role", "heading",
      "--auth-ready-name", "Private invoice dashboard"]);
    expect(result.exit).toBe(EXIT_CODES.replayInconclusive);
    expect(result.calls).toMatchObject([{ issueId: "TVDOCTOR-TEST-001", reportPath: "original.json",
      targetOverride: "http://127.0.0.1:5173/app", journeyPath: "approved.json",
      authReady: { role: "heading", name: "Private invoice dashboard" } }]);
    expect(result.stdout + result.stderr).not.toContain("Private invoice dashboard");
  });

  it.each([
    ["--auth-ready-role", "heading"],
    ["--auth-ready-name", "Private invoice dashboard"],
    ["--auth-ready-role", "input", "--auth-ready-name", "Private invoice dashboard"],
    ["--auth-ready-role", "heading", "--auth-ready-name", "CANARY\nSECRET"],
    ["--auth-ready-role", "heading", "--auth-ready-name", "Private invoice dashboard",
      "--auth-ready-role", "heading"],
  ])("rejects partial or unsafe marker args before calling replay", async (...flags) => {
    const result = await invoke([...base, ...flags]);
    expect(result.exit).toBe(EXIT_CODES.usageError);
    expect(result.calls).toHaveLength(0);
    expect(result.stdout + result.stderr).not.toContain("CANARY");
  });

  it("requires explicit route and journey alongside marker", async () => {
    for (const args of [
      ["replay", "TVDOCTOR-TEST-001", "--report", "original.json", "--journey", "approved.json"],
      ["replay", "TVDOCTOR-TEST-001", "--report", "original.json", "--target", "http://127.0.0.1:5173/app"],
    ]) {
      const result = await invoke([...args, "--auth-ready-role", "region", "--auth-ready-name", "Account"]);
      expect(result.exit).toBe(EXIT_CODES.usageError);
      expect(result.calls).toHaveLength(0);
    }
  });
});
