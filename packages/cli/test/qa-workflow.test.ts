import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runQaWorkflow } from "../src/qa-workflow.js";
import { runCli, type CliContext } from "../src/cli.js";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { requireOriginalProjectRoute } from "../src/node-audit-project-route.js";
import { writeProjectRouteMismatchReport } from "../src/node-audit-output.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-source-workflow-"));
  roots.push(root);
  return root;
}

function childJson(path: string, exitCode: number, status: string): string {
  return JSON.stringify({ schemaVersion: "tvdoctor.developer-check/v1", status,
    shouldFail: exitCode !== 0, scan: { status: "completed", reportPath: path } });
}

async function writeCleanSourceReport(path: string): Promise<void> {
  const store = await createArtifactStore(path);
  const input = sampleReportInput();
  const report = buildTVDoctorReportV1({
    ...input,
    run: { ...input.run, status: "completed" },
    target: { ...input.target, platform: "web", location: "http://127.0.0.1:4010/",
      environment: { browser: "chromium", inputMode: "keyboard" } },
    coverage: { ...input.coverage, packs: [{ pack: "navigation", status: "completed" }],
      budget: { ...input.coverage.budget, exhausted: [] } },
    issues: [], artifacts: [], replays: [],
  });
  await writeReportBundle(store, report);
}

describe("one-command QA production evidence orchestration", () => {
  it("uses one existing scan and report inspector, writes a private fresh agent/CI bundle", async () => {
    const base = await tempRoot();
    const root = join(base, "qa-first-run");
    let invoked = 0;
    const result = await runQaWorkflow({
      source: "url", target: "http://127.0.0.1:4010/", outputRoot: root,
      safeLinks: true, renderBrief: renderAgentRepairBrief,
      execute: async (args) => {
        invoked++;
        expect(args).toEqual(["check", "http://127.0.0.1:4010/", "--json", "--output",
          join(root, "original"), "--mode", "standard", "--fail-on", "any", "--require-target-route", "--interactions", "--safe-links"]);
        await mkdir(join(root, "original"));
        await writeCleanSourceReport(join(root, "original"));
        return { exitCode: 0,
          stdout: childJson(join(root, "original", "report.json"), 0, "NO_VERIFIED_FAILURES_AT_THRESHOLD") };
      },
    });
    expect(invoked).toBe(1);
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.qa/v1", source: "url",
      status: "NO_VERIFIED_FAILURES_IN_COVERAGE", shouldFail: false, exitCode: 0,
      summary: { routes: 1, verified: 0, review: 0, incompleteRoutes: 0 },
    });
    expect(result.originalPath).toBe(join(root, "original", "report.json"));
    expect(JSON.parse(await readFile(join(root, "qa-summary.json"), "utf8"))).toEqual(result);
    expect(JSON.parse(await readFile(join(root, "handoff.json"), "utf8"))).toMatchObject({
      status: "NO_VERIFIED_FAILURES_IN_COVERAGE", findings: [],
    });
    const brief = await readFile(join(root, "AGENT_REPAIR_BRIEF.md"), "utf8");
    expect(brief).toContain("# UIProof — coding-agent repair brief");
    expect(brief).toContain("not** proof");
    expect(brief).not.toContain("http://127.0.0.1:4010/");
    // Never overwrite or reinterpret the original immutable run.
    await expect(runQaWorkflow({
      source: "url", target: "http://127.0.0.1:4010/", outputRoot: root,
      renderBrief: renderAgentRepairBrief,
      execute: async () => { throw new Error("should not execute"); },
    })).rejects.toThrow();
  });

  it("refuses child false-green claims, missing artifacts and raw browser errors", async () => {
    const base = await tempRoot();
    const original = join(base, "first", "original", "report.json");
    const result = await runQaWorkflow({ source: "url", target: "http://127.0.0.1:4010/",
      outputRoot: join(base, "first"), renderBrief: renderAgentRepairBrief,
      execute: async () => ({ exitCode: 0,
        stdout: childJson(original, 0, "NO_VERIFIED_FAILURES_AT_THRESHOLD") }),
    });
    expect(result).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      reason: "source-evidence-missing-or-incomplete", originalPath: null,
      handoffPath: null, agentBriefPath: null,
    });
    const contradictory = await runQaWorkflow({ source: "url", target: "http://127.0.0.1:4010/",
      outputRoot: join(base, "second"), renderBrief: renderAgentRepairBrief,
      execute: async () => ({ exitCode: 0, stdout: childJson(original, 1, "FINDINGS") }),
    });
    expect(contradictory.reason).toBe("source-audit-incomplete-or-contradictory");
    const privateFailure = await runQaWorkflow({ source: "url", target: "http://127.0.0.1:4010/",
      outputRoot: join(base, "third"), renderBrief: renderAgentRepairBrief,
      execute: async () => { throw new Error("private-token=PROTECTED private-url"); },
    });
    expect(privateFailure.exitCode).toBe(3);
    expect(JSON.stringify(privateFailure)).not.toContain("PROTECTED");
    expect((await readFile(join(base, "third", "qa-summary.json"), "utf8"))).not.toContain("private-url");
  });

  it("public qa parser rejects invalid/unsafe URLs and project flows before browser launch", async () => {
    let output = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: { writeStdout: (part) => { output += part; }, writeStderr: () => { /* Expected invalid argument errors. */ } },
    };
    for (const args of [
      ["qa"], ["qa", "file:///etc/passwd"], ["qa", "http://user:password@localhost:3000"],
      ["qa", "http://localhost:3000/?auth=secret"],
      ["qa", "http://localhost:3000", "--safe-links", "--no-interactions"],
      ["qa", "--config", "secret.json"],
      ["qa", "http://localhost:3000", "--config", "project.json", "--authorized"],
      ["qa", "http://localhost:3000", "--mode", "bad"],
    ]) {
      expect(await runCli(args, context), args.join(" ")).toBe(2);
    }
    expect(output).toBe("");
    expect(await runCli(["qa", "--help"], context)).toBe(0);
    expect(output).toContain("--safe-links");
  });

  it.each(["/login", "/app/invoices?private=CANARY", "/app/invoices#private", "https://foreign.test/login"])(
    "fails closed for an unauthorised browser destination %s", async (destination) => {
      const root = await tempRoot();
      const target = "http://127.0.0.1:4010/app/invoices";
      let stdout = "";
      const context: CliContext = {
        environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
        io: { writeStdout: (part) => { stdout += part; }, writeStderr: vi.fn() },
        runtimeProbe: async () => ({ capabilities: ["remote-input", "ui-tree"] }),
        operations: {
          replayIssue: async () => ({ status: "inconclusive", details: [] }),
          testTarget: async (request) => {
            expect(request.requireTargetRoute).toBe(true);
            const driver = { getPage: () => ({ url: () => new URL(destination, target).href }) } as unknown as PlaywrightWebDriver;
            expect(() => requireOriginalProjectRoute(driver, request)).toThrow();
            return await writeProjectRouteMismatchReport(await createArtifactStore(request.outputPath), request, new Date());
          },
          inspectReport: async () => { throw new Error("Partial scan must not be triaged as completed"); },
        },
      };
      const output = join(root, "redirect-qa");
      expect(await runCli(["qa", target, "--output", output, "--json"], context)).toBe(3);
      expect(JSON.parse(stdout)).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true, exitCode: 3 });
      const report = JSON.parse(await readFile(join(output, "original", "report.json"), "utf8"));
      expect(report).toMatchObject({ run: { status: "partial" }, target: { location: target,
        environment: { outcome: "project-route-inconclusive" } }, issues: [], replays: [] });
      expect(JSON.stringify(report) + stdout).not.toContain("CANARY");
      expect(JSON.stringify(report) + stdout).not.toContain("foreign.test");
    });
});
