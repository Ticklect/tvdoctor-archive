import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";
import { createFirstRunHandoff } from "../src/first-run-handoff.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runQaWorkflow } from "../src/qa-workflow.js";
import { runQaAccept } from "../src/qa-accept.js";
import { runCli, type CliContext } from "../src/cli.js";
import { inspectReport } from "../src/node-triage.js";

const roots: string[] = [];
const TARGET = "http://127.0.0.1:49771/workspace";
const RULE = "keyboard.modal-focus-escape";
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function temp() {
  const folder = await mkdtemp(join(tmpdir(), "tvdoctor-qa-accept-"));
  roots.push(folder);
  return folder;
}
function id(n: number) { return `TVDOCTOR-NAV-${String(n).padStart(32, "0")}`; }
async function reportAt(path: string, options: {
  readonly verified?: number;
  readonly review?: number;
  readonly partial?: boolean;
  readonly target?: string;
  readonly safeLinks?: boolean;
  readonly safeInteractions?: boolean;
} = {}) {
  const store = await createArtifactStore(path);
  const sample = sampleReportInput();
  const issues: ReturnType<typeof sampleIssue>[] = [];
  const replays: ReturnType<typeof sampleReplay>[] = [];
  const artifacts = [];
  for (let i = 0; i < (options.verified ?? 0); i += 1) {
    const issueId = id(i);
    const transition = await store.writeIssueArtifact({
      issueId, slot: "transition", data: JSON.stringify({ action: "TAB", index: i }),
    });
    const replay = await store.writeIssueArtifact({
      issueId, slot: "replay", data: "version: 1\nsteps:\n  - TAB\n",
    });
    artifacts.push(transition, replay);
    const entry = sampleIssue(issueId, "high");
    issues.push({
      ...entry, rule: RULE,
      transition: { fromElement: "caption-font-size", action: "TAB",
        expectedElement: "caption-text-colour", observedElement: "caption-background-colour" },
      evidence: [{ kind: "deterministic-failure", summary: "Escaped keyboard modal",
        source: "browser", artifact: transition.path }],
      reproduction: { status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
        confidence: "deterministic", artifact: replay.path },
    });
    const candidate = sampleReplay(issueId);
    replays.push({ ...candidate, steps: [{ key: "TAB", repeat: 1 }],
      assertion: { type: "transition", fromElement: "caption-font-size", action: "TAB",
        expectedElement: "caption-text-colour", observedElement: "caption-background-colour" } });
  }
  for (let i = 0; i < (options.review ?? 0); i += 1) {
    const item = sampleIssue(`TVDOCTOR-WEB-${String(i).padStart(32, "0")}`, "medium");
    issues.push({ ...item, rule: "web.startup-uncaught-page-error", confidence: "heuristic",
      evidence: [{ kind: "heuristic-warning", summary: "Review only",
        source: "browser", artifact: null }],
      reproduction: { status: "unavailable", reason: "review-only" } });
  }
  const report = buildTVDoctorReportV1({
    ...sample,
    run: { ...sample.run, id: `audit-${randomUUID()}`,
      status: options.partial === true ? "partial" : "completed" },
    target: { ...sample.target, platform: "web", location: options.target ?? TARGET,
      environment: { browser: "chromium", inputMode: "keyboard",
        safeLinkNavigation: options.safeLinks === true ? "enabled" : "disabled",
        keyboardInteractions: options.safeInteractions === false ? "disabled" : "enabled" } },
    coverage: { ...sample.coverage, packs: [{ pack: "navigation",
      status: options.partial === true ? "partial" : "completed" }],
      budget: { ...sample.coverage.budget,
        exhausted: options.partial === true ? ["actions"] : [] } },
    issues, replays, artifacts,
  });
  await writeReportBundle(store, report);
  const bytes = await readFile(join(path, "report.json"));
  return { sha: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length, id: report.run.id, reportPath: join(path, "report.json") };
}
async function originalQa(base: string, opts: {
  partial?: boolean; target?: string; safeLinks?: boolean; safeInteractions?: boolean;
} = {}) {
  const qaRoot = join(base, "original-qa");
  await mkdir(qaRoot);
  const report = await reportAt(join(qaRoot, "original"), {
    verified: 2,
    ...(opts.partial === undefined ? {} : { partial: opts.partial }),
    ...(opts.target === undefined ? {} : { target: opts.target }),
    ...(opts.safeLinks === undefined ? {} : { safeLinks: opts.safeLinks }),
    ...(opts.safeInteractions === undefined ? {} : { safeInteractions: opts.safeInteractions }),
  });
  const handoff = await createFirstRunHandoff({ reportPath: report.reportPath });
  await writeFile(join(qaRoot, "handoff.json"), JSON.stringify(handoff, null, 2) + "\n");
  await writeFile(join(qaRoot, "AGENT_REPAIR_BRIEF.md"), renderAgentRepairBrief(handoff));
  const result = {
    schemaVersion: "tvdoctor.qa/v1", source: "url", status: handoff.status,
    exitCode: handoff.status === "INCONCLUSIVE" ? 3 : 1,
    shouldFail: true, reason: null,
    originalPath: report.reportPath, handoffPath: join(qaRoot, "handoff.json"),
    agentBriefPath: join(qaRoot, "AGENT_REPAIR_BRIEF.md"),
    summaryPath: join(qaRoot, "qa-summary.json"),
    summary: handoff.summary, caveat: "Original bounded QA",
    scanPolicy: {
      schemaVersion: "tvdoctor.qa-scan-policy/v1",
      safeLinks: opts.safeLinks === true, safeInteractions: opts.safeInteractions !== false,
      mode: "standard", failOn: "any", reportSha256: report.sha,
    },
  };
  await writeFile(join(qaRoot, "qa-summary.json"), JSON.stringify(result, null, 2) + "\n");
  return { qaRoot, report };
}
function verifyChild(original: Awaited<ReturnType<typeof originalQa>>,
  verdicts: readonly ("FIXED" | "REPRODUCED" | "INCONCLUSIVE")[] = []) {
  const argv: string[][] = [];
  return {
    argv,
    executeVerify: async (args: readonly string[]) => {
      argv.push([...args]);
      const n = argv.length - 1;
      const classification = verdicts[n] ?? "FIXED";
      return {
        exitCode: classification === "FIXED" ? 0 : classification === "REPRODUCED" ? 1 : 3,
        stdout: JSON.stringify({
          schemaVersion: "tvdoctor.verify-workflow/v1", classification,
          fixed: classification === "INCONCLUSIVE" ? null : classification === "FIXED",
          shouldFail: classification !== "FIXED",
          reason: classification === "INCONCLUSIVE" ? "unverified" : null,
          original: { issueId: args[1], rule: RULE,
            runId: original.report.id, reportSha256: original.report.sha,
            reportByteLength: original.report.size, inputMode: "keyboard", targetOverridden: true },
          replay: { status: classification === "FIXED" ? "fixed"
            : classification === "REPRODUCED" ? "reproduced" : "inconclusive",
            stableFixConfirmationRequested: true, originalSequenceReused: true },
          freshScan: null, comparison: null,
        }),
      };
    },
  };
}
function freshQa(options: {
  readonly verified?: number; readonly review?: number;
  readonly partial?: boolean; readonly childException?: boolean;
  readonly mutateOriginal?: () => Promise<void>;
  readonly invalidSummary?: boolean;
  readonly invalidHandoff?: boolean;
  readonly invalidBrief?: boolean;
} = {}) {
  const argv: string[][] = [];
  return {
    argv,
    executeQa: async (args: readonly string[]) => {
      argv.push([...args]);
      if (options.childException === true) throw new Error("PRIVATE_APP_KEY=NEVER_LEAK");
      expect(args.slice(0, 2)).toEqual(["qa", TARGET]);
      expect(args.slice(-1)).toEqual(["--json"]);
      const safeLinks = args.includes("--safe-links");
      const safeInteractions = !args.includes("--no-interactions");
      const root = args[3];
      if (root === undefined) throw new Error("Missing output root");
      const result = await runQaWorkflow({
        source: "url", target: TARGET, outputRoot: root,
        safeLinks, safeInteractions,
        renderBrief: renderAgentRepairBrief,
        execute: async (nested) => {
          expect(nested[0]).toBe("check");
          const reportPath = join(root, "original");
          const run = await reportAt(reportPath, { ...options, safeLinks, safeInteractions });
          return {
            exitCode: options.partial === true ? 3 : (options.verified ?? 0) > 0 ? 1 : 0,
            stdout: JSON.stringify({
              schemaVersion: "tvdoctor.developer-check/v1",
              status: options.partial === true ? "INCONCLUSIVE"
                : (options.verified ?? 0) > 0 ? "FINDINGS" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
              shouldFail: options.partial === true || (options.verified ?? 0) > 0,
              scan: { status: options.partial === true ? "partial" : "completed",
                reportPath: run.reportPath },
            }),
          };
        },
      });
      if (options.mutateOriginal !== undefined) await options.mutateOriginal();
      if (options.invalidSummary === true) {
        await writeFile(join(root, "qa-summary.json"), '{"schemaVersion":"tampered"}');
      }
      if (options.invalidHandoff === true) {
        await writeFile(join(root, "handoff.json"), '{"schemaVersion":"tampered"}');
      }
      if (options.invalidBrief === true) {
        await writeFile(join(root, "AGENT_REPAIR_BRIEF.md"), "forged handoff brief");
      }
      return { exitCode: result.exitCode, stdout: JSON.stringify(result) };
    },
  };
}
function run(base: string, original: Awaited<ReturnType<typeof originalQa>>,
  verified: ReturnType<typeof verifyChild>,
  regression: ReturnType<typeof freshQa>,
  options: { readonly target?: string; readonly outputRoot?: string;
    readonly authorized?: boolean } = {}) {
  return runQaAccept({
    originalQaPath: original.qaRoot, target: options.target ?? TARGET,
    outputRoot: options.outputRoot ?? join(base, `accept-${randomUUID()}`),
    authorized: options.authorized ?? true,
    executeVerify: verified.executeVerify,
    executeQa: regression.executeQa,
  });
}

describe("QA acceptance composes independently verified repairs AND a new public QA scan", () => {
  it("smokes the real public nested verify-fix and qa CLI dispatch using injected offline browser results", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const verifyCalls: string[] = [];
    const scans: string[] = [];
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform,
        architecture: process.arch },
      io: { writeStdout: () => undefined, writeStderr: () => undefined },
      operations: {
        replayIssue: async () => ({ status: "inconclusive", details: [] }),
        verifyOriginalFinding: async (request) => {
          verifyCalls.push(request.issueId);
          expect(request.expectedOriginalSha256).toBe(original.report.sha);
          expect(request.targetOverride).toBe(TARGET);
          expect(request.authorized).toBe(true);
          return {
            schemaVersion: "tvdoctor.verify-workflow/v1", classification: "FIXED",
            fixed: true, shouldFail: false, reason: null,
            original: {
              issueId: request.issueId, rule: RULE, runId: original.report.id,
              reportSha256: original.report.sha, reportByteLength: original.report.size,
              inputMode: "keyboard", targetOverridden: true,
            },
            replay: { status: "fixed", stableFixConfirmationRequested: true,
              originalSequenceReused: true },
            freshScan: null, comparison: null,
          };
        },
        inspectReport,
        testTarget: async (request) => {
          scans.push(request.target);
          expect(request.inputMode).toBe("keyboard");
          expect(request.packs).toEqual(["navigation"]);
          const output = await reportAt(request.outputPath, { review: 1 });
          return {
            status: "completed", issueCount: 1,
            highestSeverity: "medium", highestVerifiedSeverity: null,
            reportPath: output.reportPath, details: [],
          };
        },
      },
    };
    const execute = async (args: readonly string[]) => {
      let stdout = "";
      const exitCode = await runCli(args, {
        ...context,
        io: { writeStdout: (chunk) => { stdout += chunk; },
          writeStderr: () => undefined },
      });
      return { exitCode, stdout };
    };
    const final = await runQaAccept({
      originalQaPath: original.qaRoot, target: TARGET,
      outputRoot: join(base, "actual-public-dispatch"),
      authorized: true, executeVerify: execute, executeQa: execute,
    });
    expect(final).toMatchObject({ status: "PASS", exitCode: 0,
      verification: { fixed: 2 }, regression: { verified: 0, review: 1 } });
    expect(verifyCalls).toEqual([id(0), id(1)]);
    expect(scans).toEqual([TARGET]);
  });

  it("runs both production nested gates, preserves original, and passes with REVIEW leads visible", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const before = await readFile(original.report.reportPath);
    const verified = verifyChild(original);
    const fresh = freshQa({ review: 2 });
    const result = await run(base, original, verified, fresh);
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.qa-accept/v1", status: "PASS",
      exitCode: 0, shouldFail: false, reason: null,
      original: { sha256: original.report.sha, verified: 2 },
      verification: { status: "FIXED", fixed: 2, reproduced: 0, inconclusive: 0,
        summaryPath: "verification/qa-verification.json" },
      regression: { status: "COMPLETED", verified: 0, review: 2, untested: 0,
        verifiedIssueIds: [], summaryPath: "regression/qa-summary.json" },
      acceptancePath: "qa-accept.json",
    });
    expect(verified.argv).toHaveLength(2);
    expect(fresh.argv).toHaveLength(1);
    const output = fresh.argv[0]?.[3];
    if (output === undefined) throw new Error("Missing production QA child output");
    expect(JSON.parse(await readFile(join(output, "..", "qa-accept.json"), "utf8"))).toEqual(result);
    expect(await readFile(original.report.reportPath)).toEqual(before);
    expect(JSON.stringify(result)).not.toContain(base);
    expect(JSON.stringify(result)).not.toContain(TARGET);
  });

  it("rejects new independently triaged VERIFIED regressions even when old fixes pass", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const verified = verifyChild(original);
    const fresh = freshQa({ verified: 1, review: 1 });
    const result = await run(base, original, verified, fresh);
    expect(result).toMatchObject({
      status: "REGRESSION_FOUND", exitCode: 1,
      verification: { fixed: 2 }, regression: { verified: 1, review: 1,
        verifiedIssueIds: [id(0)] },
    });
  });

  it("returns 1 on reproduced original and 3 when replay is inconclusive", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const reproduced = await run(base, original,
      verifyChild(original, ["REPRODUCED", "FIXED"]), freshQa());
    expect(reproduced).toMatchObject({ status: "REPRODUCED", exitCode: 1,
      verification: { reproduced: 1 } });
    const unclear = await run(base, original,
      verifyChild(original, ["INCONCLUSIVE", "FIXED"]), freshQa());
    expect(unclear).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      verification: { inconclusive: 1 } });
  });

  it("refuses partial fresh coverage instead of treating zero new issues as PASS", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const result = await run(base, original, verifyChild(original), freshQa({ partial: true }));
    expect(result.exitCode).toBe(3);
    expect(result.status).toBe("INCONCLUSIVE");
  });

  it("rejects unauthorized, origin mismatch, overlap and incomplete original before browser", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const verified = verifyChild(original);
    const fresh = freshQa();
    for (const options of [
      { authorized: false }, { target: "file:///secrets" },
      { target: "http://127.0.0.1:9999/workspace" },
      { target: "http://user:secret@127.0.0.1:49771/workspace" },
      { outputRoot: join(original.qaRoot, "new") },
    ]) {
      const got = await run(base, original, verified, fresh, options);
      expect([2, 3]).toContain(got.exitCode);
    }
    const partial = await originalQa(await temp(), { partial: true });
    const got = await run(base, partial, verified, fresh);
    expect(got.exitCode).toBe(3);
    expect(verified.argv).toHaveLength(0);
    expect(fresh.argv).toHaveLength(0);
  });

  it("never overwrites a previous acceptance and blocks symlinked output", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const verified = verifyChild(original);
    const fresh = freshQa();
    const output = join(base, "accept");
    expect((await run(base, original, verified, fresh, { outputRoot: output })).exitCode).toBe(0);
    const calls = verified.argv.length;
    expect((await run(base, original, verified, fresh, { outputRoot: output })).exitCode).toBe(4);
    expect(verified.argv).toHaveLength(calls);
    const link = join(base, "accept-link");
    try {
      await symlink(output, link, "junction");
      expect((await run(base, original, verified, fresh, { outputRoot: link })).exitCode).toBe(4);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    expect(verified.argv).toHaveLength(calls);
  });

  it("fails closed for tampered fresh machine summary and mutated immutable original", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const tampered = await run(base, original, verifyChild(original),
      freshQa({ invalidSummary: true }));
    expect(tampered.exitCode).toBe(3);
    expect(tampered.status).not.toBe("PASS");
    const handoff = await run(base, original, verifyChild(original),
      freshQa({ invalidHandoff: true }));
    expect(handoff).toMatchObject({ exitCode: 3, reason: "regression-evidence-invalid" });
    const brief = await run(base, original, verifyChild(original),
      freshQa({ invalidBrief: true }));
    expect(brief).toMatchObject({ exitCode: 3, reason: "regression-evidence-invalid" });
    const drift = await run(base, original, verifyChild(original),
      freshQa({ mutateOriginal: async () => {
        await writeFile(join(original.qaRoot, "AGENT_REPAIR_BRIEF.md"), "tampered original");
      } }));
    expect(drift).toMatchObject({ exitCode: 3, reason: "original-evidence-changed" });
  });

  it("accepts only canonical original summary and blocks a symlink to its proof before browser", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const verified = verifyChild(original);
    const fresh = freshQa();
    const success = await runQaAccept({
      originalQaPath: join(original.qaRoot, "qa-summary.json"),
      target: TARGET, outputRoot: join(base, "canonical-file-input"),
      authorized: true, executeVerify: verified.executeVerify, executeQa: fresh.executeQa,
    });
    expect(success.exitCode).toBe(0);
    expect(verified.argv).toHaveLength(2);
    const badRoot = join(base, "linked-original");
    try {
      await symlink(original.qaRoot, badRoot, "junction");
      const failure = await runQaAccept({
        originalQaPath: badRoot, target: TARGET,
        outputRoot: join(base, "after-bad-source"), authorized: true,
        executeVerify: verified.executeVerify, executeQa: fresh.executeQa,
      });
      expect(failure.exitCode).toBe(3);
      expect(verified.argv).toHaveLength(2);
      expect(fresh.argv).toHaveLength(1);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  });

  it("redacts child exception and does not expose app routes, stack or private tokens", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const result = await run(base, original, verifyChild(original),
      freshQa({ childException: true }));
    expect(result).toMatchObject({ exitCode: 4, status: "ERROR" });
    const printed = JSON.stringify(result);
    for (const unsafe of ["NEVER_LEAK", "PRIVATE_APP_KEY", TARGET, base, "stack"]) {
      expect(printed).not.toContain(unsafe);
    }
  });

  it("retains opted-in original safe-link coverage when independently accepting repairs", async () => {
    const base = await temp();
    const original = await originalQa(base, { safeLinks: true });
    const verified = verifyChild(original);
    const fresh = freshQa({ review: 1 });
    const result = await run(base, original, verified, fresh);
    expect(result).toMatchObject({ status: "PASS", exitCode: 0,
      verification: { fixed: 2 }, regression: { verified: 0, review: 1 } });
    const invocation = fresh.argv[0];
    expect(invocation).toContain("--safe-links");
    expect(invocation).not.toContain("--no-interactions");
    const root = invocation?.[3];
    if (root === undefined) throw new Error("Missing original-policy fresh output");
    const saved = JSON.parse(await readFile(join(root, "original", "report.json"), "utf8")) as {
      target: { environment: Record<string, string> };
    };
    expect(saved.target.environment).toMatchObject({
      safeLinkNavigation: "enabled", keyboardInteractions: "enabled",
    });
    expect(await readFile(original.report.reportPath)).toBeDefined();
  });

  it("rejects a deceptively clean fresh QA that silently drops original --safe-links", async () => {
    const base = await temp();
    const original = await originalQa(base, { safeLinks: true });
    const fresh = freshQa();
    const verified = verifyChild(original);
    let executed = 0;
    const result = await runQaAccept({
      originalQaPath: original.qaRoot, target: TARGET,
      outputRoot: join(base, "coverage-downgrade"), authorized: true,
      executeVerify: verified.executeVerify,
      executeQa: async (args) => {
        executed += 1;
        expect(args).toContain("--safe-links");
        // Simulate a faulty child ignoring the opt-in flag while returning a
        // truthful internally coherent but under-scoped clean QA report.
        return await fresh.executeQa(args.filter((part) => part !== "--safe-links"));
      },
    });
    expect(executed).toBe(1);
    expect(result).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3, reason: "regression-evidence-invalid",
      verification: { status: "FIXED", fixed: 2 },
      regression: { status: "NOT_RUN", verified: 0 },
    });
    expect(fresh.argv[0]).not.toContain("--safe-links");
    expect(JSON.stringify(result)).not.toContain(TARGET);
  });

  it("blocks missing or forged original scan-policy proof before independent verification", async () => {
    const base = await temp();
    const original = await originalQa(base, { safeLinks: true });
    const savedPath = join(original.qaRoot, "qa-summary.json");
    const saved = JSON.parse(await readFile(savedPath, "utf8")) as Record<string, unknown>;
    const verify = verifyChild(original);
    const fresh = freshQa();
    for (const [name, corrupted] of [
      ["missing-policy", { ...saved, scanPolicy: undefined }],
      ["forged-downgrade", { ...saved, scanPolicy: {
        ...(saved["scanPolicy"] as Record<string, unknown>), safeLinks: false,
      } }],
    ] as const) {
      await writeFile(savedPath, JSON.stringify(corrupted));
      const result = await runQaAccept({
        originalQaPath: original.qaRoot, target: TARGET,
        outputRoot: join(base, name), authorized: true,
        executeVerify: verify.executeVerify, executeQa: fresh.executeQa,
      });
      expect(result).toMatchObject({
        status: "INCONCLUSIVE", exitCode: 3, reason: "original-evidence-invalid",
      });
      expect(verify.argv).toHaveLength(0);
      expect(fresh.argv).toHaveLength(0);
    }
  });

  it("halts before fresh regression if independent verification throws or mutates original proof", async () => {
    const base = await temp();
    const original = await originalQa(base);
    const fresh = freshQa();
    const failure = await runQaAccept({
      originalQaPath: original.qaRoot, target: TARGET,
      outputRoot: join(base, "verifier-throws"), authorized: true,
      executeVerify: async () => { throw new Error("PRIVATE_VERIFY_STACK=secret"); },
      executeQa: fresh.executeQa,
    });
    expect(failure).toMatchObject({ status: "ERROR", exitCode: 4,
      regression: { status: "NOT_RUN" } });
    expect(JSON.stringify(failure)).not.toContain("PRIVATE_VERIFY_STACK");
    expect(fresh.argv).toHaveLength(0);
    const mutate = verifyChild(original);
    let calls = 0;
    const changed = await runQaAccept({
      originalQaPath: original.qaRoot, target: TARGET,
      outputRoot: join(base, "verifier-mutates"), authorized: true,
      executeVerify: async (args) => {
        calls += 1;
        const reply = await mutate.executeVerify(args);
        if (calls === 1) {
          await writeFile(join(original.qaRoot, "AGENT_REPAIR_BRIEF.md"), "changed original evidence");
        }
        return reply;
      },
      executeQa: fresh.executeQa,
    });
    expect(changed).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "original-evidence-changed", regression: { status: "NOT_RUN" } });
    expect(calls).toBe(1);
    expect(fresh.argv).toHaveLength(0);
  });
});
