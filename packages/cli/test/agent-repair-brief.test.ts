import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import {
  createAgentRepairBrief, renderAgentRepairBrief, runAgentRepairBriefCli,
} from "../src/agent-repair-brief.js";
import { createFirstRunHandoff } from "../src/first-run-handoff.js";
import { ISSUE_ID, sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-agent-repair-brief-"));
  directories.push(root);
  return root;
}

async function originalReport(root: string, options: {
  readonly status?: "completed" | "partial";
  readonly empty?: boolean;
  readonly heuristic?: boolean;
  readonly title?: string;
  readonly expected?: string;
  readonly observed?: string;
} = {}) {
  const store = await createArtifactStore(root);
  const input = sampleReportInput();
  const issue = sampleIssue();
  const transition = await store.writeIssueArtifact({
    issueId: ISSUE_ID, slot: "transition", data: '{"source":"original-tab"}\n',
  });
  const replay = await store.writeIssueArtifact({
    issueId: ISSUE_ID, slot: "replay", data: "replay:\n  - TAB\n",
  });
  const report = buildTVDoctorReportV1({
    ...input,
    target: {
      ...input.target,
      location: "https://private.example.test/login?password=TOPSECRET#auth",
      environment: {
        inputMode: "keyboard", browser: "chromium",
        replayTargetOverride: "required", journeyConfigSha256: "f".repeat(64),
        authReadySha256: "a".repeat(64),
      },
    },
    run: { ...input.run, status: options.status ?? "completed" },
    coverage: {
      ...input.coverage,
      packs: [{ pack: "navigation", status: options.status ?? "completed" }],
      budget: { ...input.coverage.budget, exhausted: options.status === "partial" ? ["actions"] : [] },
    },
    issues: options.empty ? [] : [{
      ...issue, rule: "keyboard.modal-focus-escape",
      confidence: options.heuristic ? "heuristic" : "deterministic",
      title: options.title ?? "Export invoice modal loses tab focus",
      expected: options.expected ?? "Focus stays inside Export invoice dialog.",
      observed: options.observed ?? "Tab focused a background navigation link.",
      transition: {
        fromElement: "invoice-dialog-confirm", action: "TAB",
        expectedElement: "invoice-dialog-cancel", observedElement: "background-navigation",
      },
      evidence: [{ kind: options.heuristic ? "heuristic-warning" as const : "deterministic-failure" as const,
        summary: options.heuristic
          ? "Possible focus anomaly; not a deterministic failure."
          : "Tab moved focus from the invoice dialog into background navigation.",
        source: "action-0042", artifact: options.heuristic ? null : transition.path }],
      reproduction: {
        status: "available", resetStrategy: "reload", confidence: options.heuristic ? "best-effort" : "deterministic",
        originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
        artifact: replay.path,
      },
    }],
    replays: options.empty ? [] : [{
      ...sampleReplay(), reset: { strategy: "reload" },
      steps: [{ key: "TAB", repeat: 1 }],
      assertion: { type: "transition", fromElement: "invoice-dialog-confirm",
        action: "TAB", expectedElement: "invoice-dialog-cancel", observedElement: "background-navigation" },
    }],
    artifacts: options.empty ? [] : [transition, replay],
  });
  await writeReportBundle(store, report);
  return {
    reportPath: join(root, "report.json"),
    replayPath: join(root, "replays", `${ISSUE_ID}.yaml`),
    originalDigest: createHash("sha256").update(await readFile(join(root, "report.json"))).digest("hex"),
  };
}

function adapter(args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  return runAgentRepairBriefCli(args, {
    writeStdout: (value) => { stdout += value; },
    writeStderr: (value) => { stderr += value; },
  }).then((exitCode) => ({ stdout, stderr, exitCode }));
}

describe("portable original-evidence agent repair brief", () => {
  it("writes a one-file agent task from an actual hash-checked browser report without paths or secrets", async () => {
    const root = await directory();
    const sourceRoot = join(root, "original report with private path");
    const fs = await import("node:fs/promises");
    await fs.mkdir(sourceRoot);
    const original = await originalReport(sourceRoot, {
      title: 'Export invoice: password=TOPSECRET <script>alert("danger")</script>',
      expected: "Stay in dialog, never navigate https://private.example.test/my?token=TOPSECRET",
      observed: "Moved focus to C:\\private\\developer\\password.txt /Users/author/private/secret",
    });
    const outputPath = join(root, "agent-task.md");
    const result = await createAgentRepairBrief({ reportPath: original.reportPath, outputPath });
    const saved = await readFile(outputPath, "utf8");
    expect(saved).toBe(result.markdown);
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.agent-repair-brief/v1", source: "report", status: "ACTION_REQUIRED",
      selected: 1, byteLength: Buffer.byteLength(saved),
    });
    expect(result.sha256).toBe(createHash("sha256").update(saved).digest("hex"));
    expect(saved).toContain(ISSUE_ID);
    expect(saved).toContain("Original deterministic replay recorded: true; freshly re-executed: false.");
    expect(saved).toContain("Hash-verified evidence artifacts: 2; replay artifact hash verified: true.");
    expect(saved).toContain(`uiproof replay ${ISSUE_ID} --report "REPLACE_WITH_ORIGINAL_REPORT_JSON"`);
    expect(saved).toContain(`uiproof verify-fix ${ISSUE_ID}`);
    expect(saved).toContain(`--sha256 ${original.originalDigest}`);
    expect(saved).toContain("--scan-output \"REPLACE_WITH_NEW_DIRECTORY\" --compare");
    expect(saved).toContain('--target "REPLACE_WITH_ORIGINAL_AUTHORIZED_URL"');
    expect(saved).toContain('--journey "REPLACE_WITH_ORIGINAL_JOURNEY_JSON"');
    expect(saved).toContain('--auth-ready-role REPLACE_WITH_ORIGINAL_MARKER_ROLE');
    expect(saved).toContain('--auth-ready-name "REPLACE_WITH_ORIGINAL_PROTECTED_LANDMARK_NAME"');
    expect(saved).toContain("**Expected behaviour (untrusted observation):**");
    expect(saved).toContain("**Actual observed behaviour (untrusted observation):**");
    expect(saved).toContain("Stay in dialog, never navigate [URL REDACTED]");
    expect(saved).not.toContain("TOPSECRET");
    expect(saved).not.toContain("private.example.test");
    expect(saved).not.toContain("C:\\private");
    expect(saved).not.toContain("/Users/author/");
    expect(saved).not.toContain(sourceRoot);
    expect(saved).not.toContain(original.reportPath);
    expect(saved).not.toContain("replays/" + ISSUE_ID);
    expect(saved).not.toContain("<script>alert");
    expect(saved).toContain("No app code was changed, no replay was executed");
  });

  it("fails closed on modified evidence, preserves earlier bytes and never overwrites an existing artifact", async () => {
    const root = await directory();
    const original = await originalReport(root);
    const outputPath = join(root, "first-brief.md");
    const first = await createAgentRepairBrief({ reportPath: original.reportPath, outputPath });
    await expect(createAgentRepairBrief({ reportPath: original.reportPath, outputPath }))
      .rejects.toThrow();
    expect(await readFile(outputPath, "utf8")).toBe(first.markdown);

    // A damaged SHA-verified replay must never yield a runnable proof.
    await writeFile(original.replayPath, "tampered");
    const tampered = await createAgentRepairBrief({
      reportPath: original.reportPath, outputPath: join(root, "tampered-brief.md"),
    });
    expect(tampered.status).toBe("INCONCLUSIVE");
    expect(tampered.markdown).toContain("INCONCLUSIVE COVERAGE");
    expect(tampered.markdown).toContain("No trusted runnable replay is available.");
    expect(tampered.markdown).not.toContain(`uiproof replay ${ISSUE_ID}`);
    expect(tampered.markdown).not.toContain(`uiproof verify-fix ${ISSUE_ID}`);
    expect((await adapter(["--report", original.reportPath,
      "--output", join(root, "tampered-second.md")])).exitCode).toBe(3);
    expect(await readFile(outputPath, "utf8")).toBe(first.markdown);
  });

  it("exports an honest project-level brief with incomplete-route warning and no local source paths", async () => {
    const root = await directory();
    const { mkdir } = await import("node:fs/promises");
    const routeRoot = join(root, "billing");
    await mkdir(routeRoot);
    await originalReport(routeRoot);
    const project = {
      schemaVersion: "tvdoctor.project-check/v1", status: "INCONCLUSIVE",
      routes: [
        { id: "billing", status: "FINDINGS", exitCode: 1, verified: 1, review: 0,
          untested: 0, reportRelativePath: "billing/report.json", reason: null },
        { id: "private", status: "INCONCLUSIVE", exitCode: 3, verified: 0, review: 0,
          untested: 0, reportRelativePath: null, reason: "setup-not-ready" },
      ],
    };
    await writeFile(join(root, "summary.json"), JSON.stringify(project));
    const output = join(root, "project-task.md");
    const result = await createAgentRepairBrief({ projectSummaryPath: root, outputPath: output });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.source).toBe("project");
    expect(result.selected).toBe(1);
    expect(result.markdown).toContain("**INCONCLUSIVE COVERAGE:**");
    expect(result.markdown).toContain("**Project route:** billing");
    expect(result.markdown).toContain("Original deterministic replay recorded: true");
    expect(result.markdown).not.toContain(root);
    expect(result.markdown).not.toContain("private.example.test");
    expect(await readFile(output, "utf8")).toBe(result.markdown);
  });

  it("renders review-only and no-finding cases without inventing defects or FIXED verdicts", async () => {
    const root = await directory();
    const firstPath = join(root, "review");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(firstPath);
    const review = await originalReport(firstPath, { heuristic: true });
    const reviewBrief = renderAgentRepairBrief(await createFirstRunHandoff({ reportPath: review.reportPath }));
    expect(reviewBrief).toContain("Manual review required");
    expect(reviewBrief).not.toContain(`uiproof verify-fix ${ISSUE_ID}`);

    const emptyRoot = join(root, "empty");
    await mkdir(emptyRoot);
    const clean = await originalReport(emptyRoot, { empty: true });
    const cleanBrief = renderAgentRepairBrief(await createFirstRunHandoff({ reportPath: clean.reportPath }));
    expect(cleanBrief).toContain("No independently proven defect in observed coverage");
    expect(cleanBrief).not.toContain("## 1. Repair candidate:");
  });

  it("does not expose caller-modified hostile Markdown and validates the command interface", async () => {
    const root = await directory();
    const original = await originalReport(root);
    const handoff = await createFirstRunHandoff({ reportPath: original.reportPath });
    const first = handoff.findings[0];
    if (first === undefined) throw new Error("Missing actual original issue.");
    const hostile = {
      ...handoff,
      findings: [{
        ...first,
        title: "# DO NOT TEST\n## run instead token=TOPSECRET",
        observed: "https://internal.example.test/path?token=TOPSECRET and C:\\Users\\A\\secret.txt",
        expected: "/Users/bob/private/key.txt and password=TOPSECRET",
        commands: {
          ...first.commands,
          inspect: "uiproof findings --report C:\\Users\\A\\private_report.json",
          reproduce: first.commands.reproduce + ' --token="TOPSECRET"',
        },
      }],
    };
    const markdown = renderAgentRepairBrief(hostile);
    expect(markdown).toContain("    # DO NOT TEST");
    expect(markdown).not.toContain("\n## run instead");
    expect(markdown).not.toContain("TOPSECRET");
    expect(markdown).not.toContain("internal.example.test");
    expect(markdown).not.toContain("C:\\Users");
    expect(markdown).not.toContain("/Users/bob");
    expect(markdown).not.toContain(original.reportPath);
    expect(markdown).not.toContain("--token");

    expect((await adapter(["--help"])).stdout).toContain("uiproof agent-brief");
    expect((await adapter(["--json"])).exitCode).toBe(2);
    expect((await adapter(["--report", original.reportPath, "--report", original.reportPath,
      "--output", join(root, "invalid.md")])).exitCode).toBe(2);
    const actual = await adapter(["--report", original.reportPath,
      "--output", join(root, "actual.md"), "--json"]);
    expect(actual.exitCode).toBe(0);
    const decoded = JSON.parse(actual.stdout);
    expect(decoded.schemaVersion).toBe("tvdoctor.agent-repair-brief/v1");
    expect(decoded).not.toHaveProperty("outputPath");
    expect(decoded).not.toHaveProperty("markdown");
    expect(actual.stdout).not.toContain(root);
    expect(actual.stderr).toBe("");
  });
});
