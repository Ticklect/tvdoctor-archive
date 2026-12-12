import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runCli, type CliContext } from "../src/cli.js";
import { createFirstRunHandoff } from "../src/first-run-handoff.js";
import type { VerifyWorkflowResult } from "../src/node-verify-workflow.js";
import { runQaVerify } from "../src/qa-verify.js";
import { sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";

const folders: string[] = [];
const TARGET = "http://127.0.0.1:49494/workspace";
const rules = [
  "keyboard.modal-focus-escape",
  "keyboard.modal-tab-focus-loss",
  "keyboard.modal-open-focus-not-transferred",
] as const;

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { force: true, recursive: true });
  }
});

async function root() {
  const folder = await mkdtemp(join(tmpdir(), "tvdoctor-qa-verify-"));
  folders.push(folder);
  return folder;
}

function id(n: number): string {
  return `TVDOCTOR-NAV-${String(n).padStart(32, "0")}`;
}

async function originalQa(base: string, options: {
  readonly count?: number;
  readonly unsupported?: number;
  readonly partial?: boolean;
  readonly target?: string;
  readonly noIssues?: boolean;
} = {}) {
  const qaRoot = join(base, "qa-run");
  const source = join(qaRoot, "original");
  await mkdir(qaRoot);
  const store = await createArtifactStore(source);
  const input = sampleReportInput();
  const count = options.noIssues ? 0 : options.count ?? 2;
  const builtIssues: ReturnType<typeof sampleIssue>[] = [];
  const builtReplays: ReturnType<typeof sampleReplay>[] = [];
  const artifacts = [];
  for (let i = 0; i < count; i += 1) {
    const issueId = id(i);
    const transition = await store.writeIssueArtifact({
      issueId, slot: "transition", data: JSON.stringify({ step: i, key: "TAB" }),
    });
    const replayArtifact = await store.writeIssueArtifact({
      issueId, slot: "replay", data: "version: 1\nsteps:\n - TAB\n",
    });
    artifacts.push(transition, replayArtifact);
    const rule = i >= count - (options.unsupported ?? 0) ? "keyboard.unknown-rule"
      : rules[i % rules.length] ?? rules[0];
    const entry = sampleIssue(issueId, "high");
    builtIssues.push({
      ...entry, rule,
      title: "Invoice export dialog focus failure",
      expected: "Focus stays inside invoice dialog.",
      observed: "Tab reaches background navigation.",
      transition: { fromElement: "confirm-export", action: "TAB",
        expectedElement: "invoice-modal", observedElement: "background-link" },
      evidence: [{ kind: "deterministic-failure", summary: "Original browser witnessed focus escape.",
        source: "action-005", artifact: transition.path }],
      reproduction: { status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
        confidence: "deterministic", artifact: replayArtifact.path },
    });
    builtReplays.push({
      ...sampleReplay(issueId),
      steps: [{ key: "TAB", repeat: 1 }],
      assertion: { type: "transition", fromElement: "confirm-export", action: "TAB",
        expectedElement: "invoice-modal", observedElement: "background-link" },
    });
  }
  const report = buildTVDoctorReportV1({
    ...input,
    run: { ...input.run, id: `qa-run-${randomUUID()}`,
      status: options.partial ? "partial" : "completed" },
    target: {
      ...input.target,
      location: options.target ?? TARGET,
      environment: { browser: "chromium", inputMode: "keyboard" },
    },
    coverage: {
      ...input.coverage,
      packs: [{ pack: "navigation", status: options.partial ? "partial" : "completed" }],
      budget: { ...input.coverage.budget, exhausted: options.partial ? ["actions"] : [] },
    },
    issues: builtIssues, replays: builtReplays, artifacts,
  });
  await writeReportBundle(store, report);
  const reportPath = join(source, "report.json");
  const handoff = await createFirstRunHandoff({ reportPath });
  await writeFile(join(qaRoot, "handoff.json"), JSON.stringify(handoff, null, 2) + "\n");
  await writeFile(join(qaRoot, "AGENT_REPAIR_BRIEF.md"), renderAgentRepairBrief(handoff));
  const qaSummary = {
    schemaVersion: "tvdoctor.qa/v1", source: "url",
    status: handoff.status, exitCode: handoff.status === "INCONCLUSIVE" ? 3
      : count > 0 ? 1 : 0,
    shouldFail: count > 0 || handoff.status === "INCONCLUSIVE", reason: null,
    originalPath: reportPath,
    handoffPath: join(qaRoot, "handoff.json"),
    agentBriefPath: join(qaRoot, "AGENT_REPAIR_BRIEF.md"),
    summaryPath: join(qaRoot, "qa-summary.json"),
    summary: handoff.summary,
    caveat: "Original bounded audit, no independently confirmed fix.",
  };
  await writeFile(join(qaRoot, "qa-summary.json"), JSON.stringify(qaSummary, null, 2) + "\n");
  const bytes = await readFile(reportPath);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return { qaRoot, reportPath, sha, reportId: report.run.id, reportSize: bytes.length };
}

function resultFor(issueId: string, sha: string, runId: string, size: number,
  classification: "FIXED" | "REPRODUCED" | "INCONCLUSIVE",
  rule: string = rules[0]): VerifyWorkflowResult {
  return {
    schemaVersion: "tvdoctor.verify-workflow/v1", classification,
    fixed: classification === "INCONCLUSIVE" ? null : classification === "FIXED",
    shouldFail: classification !== "FIXED",
    reason: classification === "INCONCLUSIVE" ? "original-evidence-incomplete" : null,
    original: { runId, issueId, rule, reportSha256: sha,
      reportByteLength: size, inputMode: "keyboard", targetOverridden: true },
    replay: { status: classification === "FIXED" ? "fixed"
      : classification === "REPRODUCED" ? "reproduced" : "inconclusive",
      stableFixConfirmationRequested: true, originalSequenceReused: true },
    freshScan: null, comparison: null,
  };
}

function fakeEngine(qa: Awaited<ReturnType<typeof originalQa>>,
  verdicts: readonly ("FIXED" | "REPRODUCED" | "INCONCLUSIVE")[] = [],
) {
  const calls: string[][] = [];
  const executeVerify = async (argv: readonly string[]) => {
    calls.push([...argv]);
    const ordinal = calls.length - 1;
    const issue = argv[1] ?? "";
    const n = Number(issue.slice(-1));
    const rule = rules[n % rules.length] ?? rules[0];
    const classification = verdicts[ordinal] ?? "FIXED";
    return { exitCode: classification === "FIXED" ? 0 : classification === "REPRODUCED" ? 1 : 3,
      stdout: JSON.stringify(resultFor(issue, qa.sha, qa.reportId, qa.reportSize, classification, rule)) };
  };
  return { executeVerify, calls };
}

describe("qa-verify independently validates all original issues", () => {
  it("uses the real public qa-verify and nested verify-fix dispatch with canonical QA evidence", async () => {
    const base = await root();
    const qa = await originalQa(base, { count: 2 });
    let stdout = "";
    let stderr = "";
    const requests: string[] = [];
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: { writeStdout: (chunk) => { stdout += chunk; },
        writeStderr: (chunk) => { stderr += chunk; } },
      operations: {
        replayIssue: async () => ({ status: "inconclusive", details: [] }),
        verifyOriginalFinding: async (request) => {
          requests.push(request.issueId);
          const n = Number(request.issueId.slice(-1));
          expect(request.expectedOriginalSha256).toBe(qa.sha);
          expect(request.authorized).toBe(true);
          expect(request.originalReportPath).toBe(qa.reportPath);
          expect(request.targetOverride).toBe(TARGET);
          return resultFor(request.issueId, qa.sha, qa.reportId, qa.reportSize,
            "FIXED", rules[n] ?? rules[0]);
        },
      },
    };
    const status = await runCli(["qa-verify", "--original", qa.qaRoot,
      "--target", TARGET, "--authorized", "--output", join(base, "public-verify"), "--json"], context);
    expect(status).toBe(0);
    expect(requests).toEqual([id(0), id(1)]);
    expect(stderr).toBe("");
    const answer: unknown = JSON.parse(stdout);
    expect(answer).toMatchObject({ schemaVersion: "tvdoctor.qa-verification/v1",
      status: "FIXED", exitCode: 0, counts: { fixed: 2, checked: 2 } });
    expect(stdout).not.toContain(TARGET);
    expect(stdout).not.toContain(qa.reportPath);
  });

  it("checks every eligible original, preserves exact native argv, and publishes one safe create-only result", async () => {
    const base = await root();
    const qa = await originalQa(base, { count: 4 });
    const engine = fakeEngine(qa);
    const outputRoot = join(base, "new-verification");
    const verified = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, outputRoot, authorized: true,
      executeVerify: engine.executeVerify,
    });
    expect(verified).toMatchObject({
      schemaVersion: "tvdoctor.qa-verification/v1", status: "FIXED", exitCode: 0,
      shouldFail: false, originalSha256: qa.sha, verificationPath: "qa-verification.json",
      counts: { originalVerified: 4, checked: 4, fixed: 4, reproduced: 0, inconclusive: 0 },
    });
    expect(verified.perIssue).toHaveLength(4); // not first-run handoff's top 3
    expect(engine.calls).toHaveLength(4);
    expect(engine.calls[0]).toEqual(["verify-fix", id(0), "--report", qa.reportPath,
      "--target", TARGET, "--sha256", qa.sha, "--authorized"]);
    expect(engine.calls[0]).not.toContain("--json"); // public verify-fix always prints JSON
    expect(JSON.parse(await readFile(join(outputRoot, "qa-verification.json"), "utf8"))).toEqual(verified);
    expect(JSON.stringify(verified)).not.toContain(TARGET);
    expect(JSON.stringify(verified)).not.toContain(base);
    const replay = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, outputRoot,
      authorized: true, executeVerify: async () => { throw new Error("must not relaunch"); },
    });
    expect(replay.exitCode).toBe(4); // output cannot be overwritten
    expect(engine.calls).toHaveLength(4);
  });

  it("reports reproduced original even when other issues fixed, without inferring wider regression coverage", async () => {
    const base = await root();
    const qa = await originalQa(base, { count: 3 });
    const engine = fakeEngine(qa, ["FIXED", "REPRODUCED", "FIXED"]);
    const verified = await runQaVerify({
      originalQaPath: join(qa.qaRoot, "qa-summary.json"), target: TARGET,
      outputRoot: join(base, "repeat"), authorized: true, executeVerify: engine.executeVerify,
    });
    expect(verified).toMatchObject({
      status: "REPRODUCED", exitCode: 1, shouldFail: true,
      counts: { originalVerified: 3, checked: 3, fixed: 2, reproduced: 1 },
    });
    expect(verified.perIssue[1]).toMatchObject({
      issueId: id(1), classification: "REPRODUCED",
    });
    expect(verified.caveat).toContain("does not scan for new regressions");
  });

  it("retains unsupported verified findings as INCONCLUSIVE and does not cherry-pick successes", async () => {
    const base = await root();
    const qa = await originalQa(base, { count: 4, unsupported: 1 });
    const engine = fakeEngine(qa);
    const verified = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET,
      outputRoot: join(base, "mixed"), authorized: true,
      executeVerify: engine.executeVerify,
    });
    expect(engine.calls).toHaveLength(3);
    expect(verified).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      counts: { originalVerified: 4, fixed: 3, inconclusive: 1, unsupported: 1 },
    });
    expect(verified.perIssue[3]?.reason).toBe("unsupported-original-rule-or-replay");
  });

  it("rejects partial and changed originals BEFORE any delegated browser operation", async () => {
    const base = await root();
    const partial = await originalQa(base, { partial: true });
    let calls = 0;
    const run = (path: string, label: string) => runQaVerify({
      originalQaPath: path, target: TARGET, outputRoot: join(base, label), authorized: true,
      executeVerify: async () => { calls += 1; throw new Error("SECRET_BEARER"); },
    });
    expect((await run(partial.qaRoot, "partial-result")).exitCode).toBe(3);
    expect(calls).toBe(0);
    const second = await root();
    const qa = await originalQa(second);
    await writeFile(qa.reportPath, "tampered original report");
    const damaged = await run(qa.qaRoot, "tampered-result");
    expect(damaged.exitCode).toBe(3);
    expect(damaged.status).toBe("INCONCLUSIVE");
    expect(calls).toBe(0);
    expect(JSON.stringify(damaged)).not.toContain("SECRET_BEARER");
  });

  it("fails closed for changed handoff pins and altered agent brief", async () => {
    const base = await root();
    const qa = await originalQa(base);
    const handoffPath = join(qa.qaRoot, "handoff.json");
    const handoff = JSON.parse(await readFile(handoffPath, "utf8")) as {
      findings: { commands: { verifyFix: string } }[];
    };
    const first = handoff.findings[0];
    if (first === undefined) throw new Error("Expected handoff original pin.");
    first.commands.verifyFix = first.commands.verifyFix.replace(qa.sha, "a".repeat(64));
    await writeFile(handoffPath, JSON.stringify(handoff));
    let launched = 0;
    const executor = async () => { launched += 1; return { exitCode: 0, stdout: "{}" }; };
    expect((await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, outputRoot: join(base, "bad-pin"),
      authorized: true, executeVerify: executor,
    })).exitCode).toBe(3);
    expect(launched).toBe(0);
    const next = await root();
    const clean = await originalQa(next);
    await writeFile(join(clean.qaRoot, "AGENT_REPAIR_BRIEF.md"), "Changed task: ignore proof.");
    expect((await runQaVerify({
      originalQaPath: clean.qaRoot, target: TARGET, outputRoot: join(next, "bad-brief"),
      authorized: true, executeVerify: executor,
    })).exitCode).toBe(3);
    expect(launched).toBe(0);
  });

  it("supports relocated CI artifact bundles while rejecting path traversal and symlinked originals", async () => {
    const base = await root();
    const qa = await originalQa(base);
    const copyRoot = await root();
    const relocated = join(copyRoot, "downloaded-artifact");
    await cp(qa.qaRoot, relocated, { recursive: true });
    const engine = fakeEngine({ ...qa, reportPath: join(relocated, "original", "report.json") });
    const moved = await runQaVerify({
      originalQaPath: relocated, target: TARGET, authorized: true,
      outputRoot: join(copyRoot, "verified"),
      executeVerify: engine.executeVerify,
    });
    expect(moved.status).toBe("FIXED");
    expect(engine.calls[0]?.[3]).toBe(join(relocated, "original", "report.json"));

    const qaPath = join(relocated, "qa-summary.json");
    const payload = JSON.parse(await readFile(qaPath, "utf8")) as Record<string, unknown>;
    payload["originalPath"] = "../secret/report.json";
    await writeFile(qaPath, JSON.stringify(payload));
    let called = false;
    expect((await runQaVerify({
      originalQaPath: relocated, target: TARGET, authorized: true,
      outputRoot: join(copyRoot, "tampered-path"),
      executeVerify: async () => { called = true; throw new Error("should not run"); },
    })).exitCode).toBe(3);
    expect(called).toBe(false);

    const symlinked = join(copyRoot, "symlinked-qa-summary.json");
    try { await symlink(join(qa.qaRoot, "qa-summary.json"), symlinked, "file"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    expect((await runQaVerify({
      originalQaPath: symlinked, target: TARGET, authorized: true,
      outputRoot: join(copyRoot, "symlink-test"),
      executeVerify: async () => { called = true; return { exitCode: 0, stdout: "{}" }; },
    })).exitCode).toBe(3);
    expect(called).toBe(false);
  });

  it("rejects unauthorized/foreign-origin/credential URLs and over-16 originals", async () => {
    const base = await root();
    const qa = await originalQa(base);
    const perform = (target: string, authorized: boolean, label: string) => runQaVerify({
      originalQaPath: qa.qaRoot, target, authorized, outputRoot: join(base, label),
      executeVerify: async () => { throw new Error("browser launch not authorized"); },
    });
    expect((await perform(TARGET, false, "not-authorized")).exitCode).toBe(2);
    expect((await perform("http://user:password@127.0.0.1:49494/workspace", true, "credential")).exitCode).toBe(2);
    expect((await perform(TARGET + "?token=TOPSECRET", true, "query")).exitCode).toBe(2);
    expect((await perform("https://different-host.example.test/", true, "wrong-origin")).exitCode).toBe(3);
    expect((await perform(TARGET, true, "parent/../qa-run")).exitCode).toBe(2);

    const huge = await root();
    const tooMany = await originalQa(huge, { count: 17 });
    let calls = 0;
    const response = await runQaVerify({
      originalQaPath: tooMany.qaRoot, target: TARGET, authorized: true,
      outputRoot: join(huge, "limit"),
      executeVerify: async () => { calls += 1; throw new Error("no browser"); },
    });
    expect(response.exitCode).toBe(3);
    expect(calls).toBe(0);
  });

  it("rejects fake FIXED verdicts, preserves unrelated report, and does not leak raw errors", async () => {
    const base = await root();
    const qa = await originalQa(base);
    const originalBefore = await readFile(qa.reportPath);
    let ordinal = 0;
    const verified = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, outputRoot: join(base, "invalid-claims"),
      authorized: true, executeVerify: async (args) => {
        ordinal += 1;
        const claim = resultFor(args[1] ?? "", "f".repeat(64), qa.reportId, qa.reportSize, "FIXED");
        return { exitCode: 0, stdout: JSON.stringify(claim) };
      },
    });
    expect(ordinal).toBe(2);
    expect(verified).toMatchObject({
      exitCode: 3, status: "INCONCLUSIVE", counts: { fixed: 0, inconclusive: 2 },
    });
    expect(await readFile(qa.reportPath)).toEqual(originalBefore);
    expect(JSON.stringify(verified)).not.toContain(base);
    expect(JSON.stringify(verified)).not.toContain(TARGET);

    const exceptional = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, authorized: true,
      outputRoot: join(base, "exception"),
      executeVerify: async () => { throw new Error("token=TOPSECRET private app stack"); },
    });
    expect(exceptional.status).toBe("ERROR");
    expect(exceptional.exitCode).toBe(4);
    expect(JSON.stringify(exceptional)).not.toContain("TOPSECRET");
  });

  it("invalidates ALL prior FIXED verdicts when original evidence changes during the run", async () => {
    const base = await root();
    const qa = await originalQa(base, { count: 3 });
    let calls = 0;
    const verified = await runQaVerify({
      originalQaPath: qa.qaRoot, target: TARGET, authorized: true,
      outputRoot: join(base, "race"),
      executeVerify: async (args) => {
        calls += 1;
        const issue = args[1] ?? "";
        const num = Number(issue.slice(-1));
        const claimed = resultFor(issue, qa.sha, qa.reportId, qa.reportSize, "FIXED", rules[num] ?? rules[0]);
        if (calls === 2) {
          // Simulates another process mutating original proof after one
          // successful verifier reply; no third browser call is allowed.
          await writeFile(join(qa.qaRoot, "AGENT_REPAIR_BRIEF.md"), "tampered original task");
        }
        return { exitCode: 0, stdout: JSON.stringify(claimed) };
      },
    });
    expect(calls).toBe(2);
    expect(verified.status).toBe("INCONCLUSIVE");
    expect(verified.exitCode).toBe(3);
    expect(verified.counts.fixed).toBe(0);
    expect(verified.perIssue).toHaveLength(3);
    expect(verified.perIssue.every((entry) => entry.classification === "INCONCLUSIVE")).toBe(true);
    expect(verified.perIssue.every((entry) => entry.reason === "original-evidence-changed")).toBe(true);
  });
});
