import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import {
  createFirstRunHandoff, formatFirstRunHandoff, runFirstRunHandoffCli,
} from "../src/first-run-handoff.js";
import { runCli as runPublicCli, type CliContext } from "../src/cli.js";
import { ISSUE_ID, sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function testRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-first-run-handoff-"));
  folders.push(root);
  return root;
}

async function reportBundle(root: string, directory: string, options: {
  readonly rule?: string;
  readonly severity?: "critical" | "high" | "medium";
  readonly status?: "completed" | "partial";
  readonly confidence?: "deterministic" | "heuristic";
  readonly omitReplay?: boolean;
  readonly empty?: boolean;
  readonly title?: string;
  readonly originalTargetRequired?: boolean;
  readonly journey?: boolean;
  readonly legacyProtected?: boolean;
} = {}) {
  const path = join(root, directory);
  await mkdir(path);
  const store = await createArtifactStore(path);
  const input = sampleReportInput();
  const original = sampleIssue(ISSUE_ID, options.severity ?? "high");
  const issue = {
    ...original,
    rule: options.rule ?? "keyboard.modal-focus-escape",
    title: options.title ?? "Focus escaped the invoice export dialog",
    confidence: options.confidence ?? "deterministic",
    expected: "Focus remains in the modal.",
    observed: "The background navigation was reached.",
    ...(options.confidence === "heuristic"
      ? { evidence: [{
        kind: "heuristic-warning" as const, summary: "This needs a person to review.",
        source: null, artifact: null,
      }] } : {}),
  };
  const transition = await store.writeIssueArtifact({
    issueId: ISSUE_ID, slot: "transition", data: '{"kind":"transition"}\n',
  });
  const replay = await store.writeIssueArtifact({
    issueId: ISSUE_ID, slot: "replay", data: "schemaVersion: replay\nsteps: []\n",
  });
  const report = buildTVDoctorReportV1({
    ...input,
    run: { ...input.run, id: "scan-" + randomUUID(), status: options.status ?? "completed" },
    target: {
      ...input.target,
      location: "https://example.test/login?api_key=TOPSECRET#session",
      environment: {
        browser: "chromium", inputMode: "keyboard",
        ...(options.originalTargetRequired ? { replayTargetOverride: "required" } : {}),
        ...(options.journey ? { journeyConfigSha256: "a".repeat(64) } : {}),
        ...(options.journey && !options.legacyProtected ? { authReadySha256: "b".repeat(64) } : {}),
      },
    },
    coverage: {
      ...input.coverage,
      packs: [{ pack: "navigation", status: options.status ?? "completed" }],
      budget: { ...input.coverage.budget, exhausted: options.status === "partial" ? ["actions"] : [] },
    },
    issues: options.empty ? [] : [issue],
    replays: options.empty ? [] : [sampleReplay()],
    artifacts: options.empty ? [] : [transition, replay],
  });
  await writeReportBundle(store, report);
  if (options.omitReplay) {
    // Reports cannot claim a deterministic replay while declaring its owned
    // artifact unavailable. Simulate a real post-scan missing file instead.
    await rm(join(path, "replays", `${ISSUE_ID}.yaml`));
  }
  return {
    path: join(path, "report.json"),
    replay: options.omitReplay ? null : join(path, "replays", `${ISSUE_ID}.yaml`),
  };
}

function runCli(args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  return runFirstRunHandoffCli(args, {
    writeStdout: (value) => { stdout += value; },
    writeStderr: (value) => { stderr += value; },
  }).then((exit) => ({ stdout, stderr, exit }));
}

describe("one-command offline fix handoff — real report bundles", () => {
  it("picks an integrity-verified replay, pins independent verification, and does not expose credentials", async () => {
    const root = await testRoot();
    const { path } = await reportBundle(root, "authenticated", {
      originalTargetRequired: true, journey: true,
      title: "Export dialog password=TOPSECRET <script>danger</script>",
    });
    const handoff = await createFirstRunHandoff({ reportPath: path });
    expect(handoff).toMatchObject({
      schemaVersion: "tvdoctor.first-run-handoff/v1",
      source: "report", status: "ACTION_REQUIRED", shouldFail: true,
      summary: { routes: 1, verified: 1, selected: 1, incompleteRoutes: 0 },
    });
    const first = handoff.findings[0];
    if (first === undefined) throw new Error("No verified issue from actual report bundle.");
    const digest = createHash("sha256").update(await readFile(path)).digest("hex");
    expect(first).toMatchObject({
      issueId: ISSUE_ID, classification: "VERIFIED_ORIGINAL", replayArtifactVerified: true,
      reproduction: { stored: true, freshlyVerified: false },
    });
    expect(first.verifiedEvidenceFiles).toContain(`replays/${ISSUE_ID}.yaml`);
    expect(first.verifiedEvidenceFiles).toContain(`evidence/${ISSUE_ID}/transition.json`);
    expect(first.commands.inspect).toContain("uiproof findings --report");
    expect(first.commands.reproduce).toContain(`uiproof replay ${ISSUE_ID}`);
    expect(first.commands.reproduce).not.toContain("--sha256");
    expect(first.commands.verifyFix).toContain(`uiproof verify-fix ${ISSUE_ID}`);
    expect(first.commands.verifyFix).toContain(`--sha256 ${digest}`);
    expect(first.commands.verifyFix).toContain("--authorized");
    expect(first.commands.verifyFix).toContain('--target "REPLACE_WITH_ORIGINAL_AUTHORIZED_URL"');
    expect(first.commands.verifyFix).toContain('--journey "REPLACE_WITH_ORIGINAL_JOURNEY_JSON"');
    expect(first.commands.verifyFix).toContain("--auth-ready-role REPLACE_WITH_ORIGINAL_MARKER_ROLE");
    expect(first.commands.verifyFix).toContain('--auth-ready-name "REPLACE_WITH_ORIGINAL_PROTECTED_LANDMARK_NAME"');
    expect(first.commands.reproduce).toContain("--auth-ready-role REPLACE_WITH_ORIGINAL_MARKER_ROLE");
    expect(first.commands.regressionCompare).toContain("--scan-output \"REPLACE_WITH_NEW_DIRECTORY\" --compare");
    const text = formatFirstRunHandoff(handoff);
    expect(text).toContain("Expected: Focus remains in the modal.");
    expect(text).toContain("Observed: The background navigation was reached.");
    expect(text).toContain("FIXED requires a separate real browser replay");
    expect(text).not.toContain("TOPSECRET");
    expect(text).not.toContain("?api_key=");
    const cli = await runCli(["--report", path, "--json"]);
    expect(cli.exit).toBe(0);
    expect(cli.stderr).toBe("");
    expect(JSON.parse(cli.stdout)).toEqual(handoff);

    // Public dispatcher contract, not a custom test-only command adapter.
    let publicStdout = "";
    let publicStderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: {
        writeStdout: (value) => { publicStdout += value; },
        writeStderr: (value) => { publicStderr += value; },
      },
    };
    expect(await runPublicCli(["handoff", "--report", path, "--json"], context)).toBe(0);
    expect(JSON.parse(publicStdout)).toEqual(handoff);
    expect(publicStderr).toBe("");
  });
  it("does not invent an independent repair command for old protected originals lacking the source landmark binding", async () => {
    const root = await testRoot();
    const { path } = await reportBundle(root, "legacy-protected", {
      originalTargetRequired: true, journey: true, legacyProtected: true,
    });
    const handoff = await createFirstRunHandoff({ reportPath: path });
    const finding = handoff.findings[0];
    expect(finding).toBeDefined();
    expect(finding?.commands.reproduce).toBeNull();
    expect(finding?.commands.verifyFix).toBeNull();
    expect(finding?.commands.regressionCompare).toBeNull();
    expect(finding?.caution).toContain("Recapture the unrepaired original");
  });

  it("does not invent a fix oracle or replay when evidence is unsupported, review-only, or tampered", async () => {
    const root = await testRoot();
    const unsupported = await reportBundle(root, "unsupported", { rule: "keyboard.some-other-rule" });
    const diagnostic = await createFirstRunHandoff({ reportPath: unsupported.path });
    expect(diagnostic.findings[0]?.commands.reproduce).toContain("uiproof replay");
    expect(diagnostic.findings[0]?.commands.verifyFix).toBeNull();
    expect(diagnostic.findings[0]?.commands.regressionCompare).toBeNull();

    const review = await reportBundle(root, "review", { confidence: "heuristic" });
    const reviewHandoff = await createFirstRunHandoff({ reportPath: review.path });
    expect(reviewHandoff.status).toBe("REVIEW_REQUIRED");
    expect(reviewHandoff.findings).toHaveLength(0);

    const absent = await reportBundle(root, "absent", { omitReplay: true });
    const noReplay = await createFirstRunHandoff({ reportPath: absent.path });
    expect(noReplay.findings[0]?.replayArtifactVerified).toBe(false);
    expect(noReplay.findings[0]?.commands.reproduce).toBeNull();
    expect(noReplay.findings[0]?.commands.verifyFix).toBeNull();

    const tampered = await reportBundle(root, "tampered");
    if (tampered.replay === null) throw new Error("Test replay absent.");
    await writeFile(tampered.replay, "changed bytes");
    const degraded = await createFirstRunHandoff({ reportPath: tampered.path });
    expect(degraded.status).toBe("INCONCLUSIVE");
    expect(degraded.findings[0]?.commands.reproduce).toBeNull();
    expect(degraded.findings[0]?.commands.verifyFix).toBeNull();
  });

  it("aggregates project report routes by real priority and fails closed on incomplete routes", async () => {
    const root = await testRoot();
    await reportBundle(root, "home", { severity: "medium" });
    await reportBundle(root, "billing", { severity: "critical" });
    const summary = {
      schemaVersion: "tvdoctor.project-check/v1", status: "INCONCLUSIVE",
      routes: [
        { id: "home", status: "FINDINGS", verified: 1, review: 0, untested: 0,
          reportRelativePath: "home/report.json" },
        { id: "billing", status: "FINDINGS", verified: 1, review: 0, untested: 0,
          reportRelativePath: "billing/report.json" },
        { id: "staging", status: "INCONCLUSIVE", verified: 0, review: 0, untested: 0,
          reportRelativePath: null },
      ],
    };
    await writeFile(join(root, "summary.json"), JSON.stringify(summary));
    const result = await createFirstRunHandoff({ projectSummaryPath: root });
    expect(result).toMatchObject({
      source: "project", status: "INCONCLUSIVE", shouldFail: true,
      summary: { routes: 3, verified: 2, incompleteRoutes: 1, selected: 2 },
    });
    expect(result.findings.map((finding) => finding.routeId)).toEqual(["billing", "home"]);
    expect(result.findings[0]?.commands.verifyFix).toContain("billing");
    expect(result.caveats.join(" ")).toContain("INCONCLUSIVE");
    const cli = await runCli(["--project", root]);
    expect(cli.exit).toBe(3);
    expect(cli.stdout).toContain("2 original verified");

    await writeFile(join(root, "summary.json"), JSON.stringify({
      ...summary, routes: [{ ...summary.routes[0], reportRelativePath: "../secret/report.json" }],
    }));
    const unsafe = await runCli(["--project", root, "--json"]);
    expect(unsafe.exit).toBe(3);
    expect(unsafe.stderr).toContain("INCONCLUSIVE");
    expect(unsafe.stderr).not.toContain("secret");
  });

  it("returns safe summaries for clean/partial reports and rejects invalid invocation without a browser", async () => {
    const root = await testRoot();
    const clean = await reportBundle(root, "clean", { empty: true });
    const completed = await createFirstRunHandoff({ reportPath: clean.path });
    expect(completed.status).toBe("NO_VERIFIED_FAILURES_IN_COVERAGE");
    expect(completed.summary.selected).toBe(0);
    expect(completed.caveats.join(" ")).toContain("bounded");

    const partial = await reportBundle(root, "partial", { status: "partial" });
    expect((await createFirstRunHandoff({ reportPath: partial.path })).status).toBe("INCONCLUSIVE");
    expect((await runCli(["--report", partial.path])).exit).toBe(3);
    expect((await runCli(["--report", partial.path, "--project", root])).exit).toBe(2);
    expect((await runCli(["--unknown"])).exit).toBe(2);
    expect((await runCli(["--help"])).stdout).toContain("Usage: uiproof handoff");
  });
});
