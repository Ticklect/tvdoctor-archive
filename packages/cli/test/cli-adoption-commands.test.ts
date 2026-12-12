import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HANDOFF_HELP_TEXT, HELP_TEXT, PROJECT_VERIFY_HELP_TEXT, runCli,
  type CliContext,
} from "../src/cli.js";

const environment = { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" };

function ioHarness(operations: CliContext["operations"] = undefined) {
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment,
    io: {
      writeStdout: (message) => { stdout += message; },
      writeStderr: (message) => { stderr += message; },
    },
    ...(operations === undefined ? {} : { operations }),
  };
  return { context, output: () => ({ stdout, stderr }) };
}

describe("public one-command adoption integrations", () => {
  it("advertises both public commands in global and specific help", async () => {
    expect(HELP_TEXT).toContain("uiproof handoff");
    expect(HELP_TEXT).toContain("uiproof project-verify");
    expect(HANDOFF_HELP_TEXT).toContain("Offline original-evidence repair handoff");
    expect(PROJECT_VERIFY_HELP_TEXT).toContain("not by comparing disappearing findings");
    const io = ioHarness();
    expect(await runCli(["help", "handoff"], io.context)).toBe(0);
    expect(io.output().stdout).toContain("uiproof handoff");
    const project = ioHarness();
    expect(await runCli(["project-verify", "--help"], project.context)).toBe(0);
    expect(project.output().stdout).toContain("--original SUMMARY_PATH");
  });

  it("returns bounded usage errors without starting browser work", async () => {
    for (const args of [
      ["project-verify"],
      ["project-verify", "--config", "project.json", "--original", "summary.json"],
      ["project-verify", "--authorized", "--config", "project.json"],
      ["project-verify", "--authorized", "--config", "a", "--config", "b", "--original", "s"],
      ["handoff"],
      ["handoff", "--report", "x", "--project", "y"],
      ["handoff", "--report", "x", "--unexpected"],
    ]) {
      const io = ioHarness();
      expect(await runCli(args, io.context), args.join(" ")).toBe(2);
      expect(io.output().stderr).not.toBe("");
    }
  });

  it("fails closed on an invalid offline report without opening Chromium", async () => {
    const io = ioHarness();
    const result = await runCli(["handoff", "--report", "does-not-exist", "--json"], io.context);
    expect(result).toBe(3);
    expect(io.output().stderr).toContain("INCONCLUSIVE");
    expect(io.output().stdout).toBe("");
  });

  it("rejects untrusted source project evidence without invoking verify-fix", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-cli-adoption-"));
    const config = join(root, "project.json");
    const original = join(root, "summary.json");
    const output = join(root, "verification");
    await writeFile(config, JSON.stringify({
      schemaVersion: "tvdoctor.project/v1", baseUrl: "http://127.0.0.1:4173/",
      mode: "quick", failOn: "any", interactions: true,
      routes: [{ id: "home", path: "/" }],
    }));
    await writeFile(original, JSON.stringify({ schemaVersion: "tampered", status: "PASS" }));
    let called = false;
    const io = ioHarness({
      async replayIssue() { return { status: "inconclusive", details: [] }; },
      async verifyOriginalFinding() {
        called = true;
        throw new Error("untrusted authentication token must not be exposed");
      },
    });
    const exit = await runCli(["project-verify", "--config", config,
      "--original", original, "--output", output, "--authorized", "--json"], io.context);
    expect(exit).toBe(3);
    expect(called).toBe(false);
    expect(JSON.parse(io.output().stdout)).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      reason: "invalid-or-incomplete-original-project-summary",
    });
    expect(io.output().stdout).not.toContain("authentication token");
    expect(await readFile(original, "utf8")).toContain("tampered");
  });
});
