import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";
import { createFirstRunHandoff } from "../src/first-run-handoff.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runQaVerify } from "../src/qa-verify.js";

const TARGET = "http://127.0.0.1:49494/workspace";
const FIXED_ID = `TVDOCTOR-NAV-${"0".repeat(31)}1`;
const REVIEW_ID = `TVDOCTOR-NAV-${"0".repeat(31)}2`;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function capture() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-accept-"));
  roots.push(root);
  const qaRoot = join(root, "original-qa");
  const reportRoot = join(qaRoot, "original");
  await mkdir(reportRoot, { recursive: true });
  const store = await createArtifactStore(reportRoot);
  const input = sampleReportInput();
  const artifacts = [];
  const issues = [];
  const replays = [];
  for (const [id, reviewed] of [[FIXED_ID, false], [REVIEW_ID, true]] as const) {
    const transition = await store.writeIssueArtifact({
      issueId: id, slot: "transition", data: '{"source":"original"}\n',
    });
    const replay = await store.writeIssueArtifact({
      issueId: id, slot: "replay", data: "replay:\n  - TAB\n",
    });
    artifacts.push(transition, replay);
    const issue = sampleIssue(id, "high");
    if (issue.reproduction.status !== "available") throw new Error("Invalid sample reproduction");
    issues.push({ ...issue,
      rule: reviewed ? "web.safe-keyboard-page-error" : "keyboard.modal-focus-escape",
      confidence: reviewed ? "heuristic" as const : "deterministic" as const,
      title: reviewed ? "App raised a safe keyboard exception" : "Dialog lost focus",
      evidence: [{ kind: reviewed ? "heuristic-warning" as const : "deterministic-failure" as const,
        summary: reviewed ? "Review the matching safe action and error class" : "Focus left modal",
        source: "action-5", artifact: transition.path }],
      reproduction: { ...issue.reproduction, artifact: replay.path,
        confidence: reviewed ? "best-effort" as const : "deterministic" as const },
    });
    replays.push({ ...sampleReplay(id), id: `replay:${id}`, issueId: id });
  }
  const report = buildTVDoctorReportV1({
    ...input,
    target: { ...input.target, location: TARGET,
      environment: { browser: "chromium", inputMode: "keyboard" } },
    run: { ...input.run, status: "completed" },
    coverage: { ...input.coverage, packs: [{ pack: "navigation", status: "completed" }],
      budget: { ...input.coverage.budget, exhausted: [] } },
    issues, replays, artifacts,
  });
  await writeReportBundle(store, report);
  const reportPath = join(reportRoot, "report.json");
  const reportBytes = await readFile(reportPath);
  const sha = createHash("sha256").update(reportBytes).digest("hex");
  const handoff = await createFirstRunHandoff({ reportPath });
  expect(handoff.findings.map((item) => item.classification))
    .toEqual(["VERIFIED_ORIGINAL", "REVIEW_ORIGINAL"]);
  await writeFile(join(qaRoot, "handoff.json"), JSON.stringify(handoff));
  await writeFile(join(qaRoot, "AGENT_REPAIR_BRIEF.md"), renderAgentRepairBrief(handoff));
  const qa = {
    schemaVersion: "tvdoctor.qa/v1", source: "url", status: "ACTION_REQUIRED",
    shouldFail: true, exitCode: 1, reason: null,
    originalPath: reportPath, handoffPath: join(qaRoot, "handoff.json"),
    agentBriefPath: join(qaRoot, "AGENT_REPAIR_BRIEF.md"),
    summaryPath: join(qaRoot, "qa-summary.json"), summary: handoff.summary,
    caveat: "Only source-proven original defects may be independently FIXED.",
  };
  await writeFile(qa.summaryPath, JSON.stringify(qa));
  return { root, qaRoot, reportPath, reportBytes, sha, report, handoff };
}

describe("mixed VERIFIED + REVIEW first-run acceptance", () => {
  it("runs only the VERIFIED original's independent oracle and retains REVIEW as an unverified lead", async () => {
    const run = await capture();
    let calls = 0;
    const result = await runQaVerify({
      originalQaPath: run.qaRoot, target: TARGET, authorized: true,
      outputRoot: join(run.root, "accepted"),
      executeVerify: async (argv) => {
        calls += 1;
        expect(argv[0]).toBe("verify-fix");
        expect(argv[1]).toBe(FIXED_ID);
        expect(argv.join(" ")).not.toContain(REVIEW_ID);
        expect(argv).toContain(run.sha);
        return { exitCode: 0, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.verify-workflow/v1", classification: "FIXED",
          fixed: true, shouldFail: false, reason: null,
          original: { runId: run.report.run.id, issueId: FIXED_ID,
            rule: "keyboard.modal-focus-escape", reportSha256: run.sha,
            reportByteLength: run.reportBytes.length, inputMode: "keyboard", targetOverridden: true },
          replay: { status: "fixed", stableFixConfirmationRequested: true, originalSequenceReused: true },
          freshScan: null, comparison: null,
        }) };
      },
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "FIXED", exitCode: 0,
      counts: { originalVerified: 1, checked: 1, fixed: 1 } });
    expect(result.perIssue).toHaveLength(1);
    expect(result.perIssue[0]?.issueId).toBe(FIXED_ID);
    expect(await readFile(run.reportPath)).toEqual(run.reportBytes);
    const savedHandoff = JSON.parse(await readFile(join(run.qaRoot, "handoff.json"), "utf8")) as {
      findings: { issueId: string; classification: string }[];
    };
    expect(savedHandoff.findings[1]).toMatchObject({ issueId: REVIEW_ID,
      classification: "REVIEW_ORIGINAL" });
  });

  it.each([
    ["forged-review-replay", (finding: Record<string, unknown>) => {
      const commands = finding["commands"] as Record<string, unknown>;
      commands["reproduce"] = `uiproof replay ${REVIEW_ID}`;
    }],
    ["forged-review-fixed", (finding: Record<string, unknown>) => {
      const commands = finding["commands"] as Record<string, unknown>;
      commands["verifyFix"] = `uiproof verify-fix ${REVIEW_ID} --sha256 ${"f".repeat(64)}`;
    }],
    ["forged-review-classification", (finding: Record<string, unknown>) => {
      finding["classification"] = "VERIFIED_ORIGINAL";
    }],
    ["forged-review-observation", (finding: Record<string, unknown>) => {
      finding["observed"] = "App was definitely FIXED";
    }],
    ["duplicate-review-issue", (finding: Record<string, unknown>) => {
      finding["issueId"] = FIXED_ID;
    }],
  ] as const)("rejects %s before a browser operation", async (_name, mutate) => {
    const run = await capture();
    const file = join(run.qaRoot, "handoff.json");
    const data = JSON.parse(await readFile(file, "utf8")) as {
      findings: Record<string, unknown>[];
    };
    const review = data.findings[1];
    if (!review) throw new Error("Missing source review");
    mutate(review);
    await writeFile(file, JSON.stringify(data));
    // Tamper with BOTH saved handoff and brief so the checksum comparison is
    // not the only protection. The source report itself remains untouched.
    await writeFile(join(run.qaRoot, "AGENT_REPAIR_BRIEF.md"),
      renderAgentRepairBrief(data as unknown as typeof run.handoff));
    let launched = 0;
    const checked = await runQaVerify({ originalQaPath: run.qaRoot, target: TARGET,
      authorized: true, outputRoot: join(run.root, "reject"),
      executeVerify: async () => { launched++; throw new Error("must never run"); },
    });
    expect(launched).toBe(0);
    expect(checked).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "original-evidence-changed-or-incomplete" });
    expect(await readFile(run.reportPath)).toEqual(run.reportBytes);
  });
});
