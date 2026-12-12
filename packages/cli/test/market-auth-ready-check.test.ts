import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli, type CliContext, type TestCommandRequest } from "../src/cli.js";

async function check(args: readonly string[]) {
  const received: TestCommandRequest[] = [];
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
    io: { writeStdout(value) { stdout += value; }, writeStderr(value) { stderr += value; } },
    runtimeProbe: async () => ({ capabilities: ["remote-input", "ui-tree"] }),
    operations: {
      replayIssue: async () => ({ status: "inconclusive", details: [] }),
      testTarget: async (request) => {
        received.push(request);
        return { status: "partial", issueCount: 0, highestSeverity: null,
          highestVerifiedSeverity: null, reportPath: null, details: [] };
      },
      inspectReport: async () => { throw new Error("No complete report expected."); },
    },
  };
  const exit = await runCli(args, context);
  return { exit, received, stdout, stderr };
}

const target = "http://127.0.0.1:4173/app/account";
const base = ["check", target, "--require-target-route", "--journey", "private-journey.json", "--json"];

describe("source CLI authenticated project content contract", () => {
  it("forwards the explicit exact accessible landmark without publishing private authored text", async () => {
    const result = await check([...base, "--auth-ready-role", "heading", "--auth-ready-name", "Account dashboard"]);
    expect(result.received).toMatchObject([{ target, requireTargetRoute: true,
      journeyPath: "private-journey.json", authReady: { role: "heading", name: "Account dashboard" } }]);
    expect(result.stdout).not.toContain("Account dashboard");
    expect(result.stderr).not.toContain("Account dashboard");
    expect(result.exit).toBe(EXIT_CODES.inconclusive);
  });

  it.each([
    ["--auth-ready-role", "heading"],
    ["--auth-ready-name", "Protected area"],
    ["--auth-ready-role", "input", "--auth-ready-name", "Account dashboard"],
    ["--auth-ready-role", "heading", "--auth-ready-name", "Canary\nSecret"],
    ["--auth-ready-role", "heading", "--auth-ready-name", "Account dashboard", "--auth-ready-role", "heading"],
  ])("rejects unsupported, partial, duplicate or non-printable auth assertions without executing a browser", async (...flags) => {
    const result = await check([...base, ...flags]);
    expect(result.exit).toBe(EXIT_CODES.usageError);
    expect(result.received).toHaveLength(0);
    expect(result.stdout + result.stderr).not.toContain("Canary");
  });

  it("requires both a pinned journey and an exact protected route", async () => {
    for (const without of [
      ["check", target, "--require-target-route"],
      ["check", target, "--journey", "private-journey.json"],
    ]) {
      const result = await check([...without, "--auth-ready-role", "button", "--auth-ready-name", "Private area", "--json"]);
      expect(result.exit).toBe(EXIT_CODES.usageError);
      expect(result.received).toHaveLength(0);
    }
  });
});
