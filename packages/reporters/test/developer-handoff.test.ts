import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTVDoctorReportV1,
  createArtifactStore,
  renderReportHtml,
  writeReportBundle,
} from "../src/index.js";
import { ISSUE_ID, sampleIssue, sampleReplay, sampleReportInput } from "./sample.js";

function keyboardReport(options: {
  readonly rule?: string;
  readonly status?: "completed" | "partial" | "failed";
  readonly confidence?: "deterministic" | "heuristic";
  readonly journey?: boolean;
  readonly targetOverride?: boolean;
  readonly title?: string;
} = {}) {
  const input = sampleReportInput();
  const reference = sampleIssue();
  if (reference.reproduction.status !== "available") throw new Error("Expected sample replay.");
  const rule = options.rule ?? "keyboard.modal-focus-escape";
  const issue = {
    ...reference,
    rule,
    title: options.title ?? "Keyboard focus escapes export dialog",
    confidence: options.confidence ?? "deterministic",
    expected: "Focus remains inside the open export dialog.",
    observed: "Tab moved focus outside the open export dialog.",
    transition: {
      fromElement: "review-export", action: "TAB" as const,
      expectedElement: "export-dialog", observedElement: "menu-toggle",
    },
    reproduction: {
      ...reference.reproduction,
      status: "available" as const,
      originalSequence: [{ key: "TAB" as const, repeat: 1 }],
    },
  };
  const replay = sampleReplay();
  return buildTVDoctorReportV1({
    ...input,
    run: { ...input.run, status: options.status ?? "completed" },
    coverage: { ...input.coverage, packs: [{ pack: "navigation", status: "completed" }] },
    target: {
      ...input.target,
      location: "https://example.test/workspace?token=TOPSECRET#private",
      environment: {
        inputMode: "keyboard",
        browser: "chromium",
        ...(options.journey ? { journeyConfigSha256: "a".repeat(64) } : {}),
        ...(options.targetOverride ? { replayTargetOverride: "required" } : {}),
      },
    },
    issues: [issue],
    replays: [{
      ...replay,
      steps: [{ key: "TAB", repeat: 1 }],
      assertion: { type: "transition", fromElement: "review-export",
        action: "TAB", expectedElement: "export-dialog", observedElement: "menu-toggle" },
    }],
    artifacts: input.artifacts ?? [],
  });
}

describe("first-run web keyboard handoff inside the real report renderer", () => {
  it("gives an above-the-fold reproduce, verify, and regression path with safe authenticated placeholders", async () => {
    const report = keyboardReport({
      journey: true,
      targetOverride: true,
      title: 'Export <script>alert("x")</script> dialog session_token=TOPSECRET',
    });
    const html = renderReportHtml(report);
    const panelStart = html.indexOf('aria-label="Developer next steps"');
    expect(panelStart).toBeGreaterThan(0);
    expect(panelStart).toBeLessThan(html.indexOf('aria-label="Scan confidence and next action"'));
    expect(html).toContain("Start here: reproduce and fix a keyboard failure");
    expect(html).toContain('href="#' + ISSUE_ID + '"');
    expect(html).toContain("Focus remains inside the open export dialog.");
    expect(html).toContain("Tab moved focus outside the open export dialog.");
    expect(html).toContain("uiproof findings --report report.json");
    expect(html).toContain("uiproof replay " + ISSUE_ID + " --report report.json");
    expect(html).toContain("uiproof verify-fix " + ISSUE_ID + " --report report.json --authorized");
    expect(html).toContain("--scan-output &quot;REPLACE_WITH_NEW_DIRECTORY&quot; --compare");
    expect(html).toContain('--journey &quot;REPLACE_WITH_ORIGINAL_JOURNEY_JSON&quot;');
    expect(html).toContain('--target &quot;REPLACE_WITH_ORIGINAL_AUTHORIZED_URL&quot;');
    expect(html).toContain("A partial or non-comparable inventory");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("TOPSECRET");
    expect(html).not.toContain("?token=");
    expect(html).not.toContain("replay FIXED");

    const root = await mkdtemp(join(tmpdir(), "tvdoctor-developer-handoff-"));
    try {
      const store = await createArtifactStore(root);
      const transition = await store.writeIssueArtifact({
        issueId: ISSUE_ID, slot: "transition", data: "{}\n",
      });
      const replay = await store.writeIssueArtifact({
        issueId: ISSUE_ID, slot: "replay", data: "version: 1\nsteps: []\n",
      });
      const sealedReport = buildTVDoctorReportV1({
        ...report,
        artifacts: report.artifacts.map((artifact) =>
          artifact.id === transition.id ? transition
            : artifact.id === replay.id ? replay : artifact),
      });
      await writeReportBundle(store, sealedReport);
      const onDisk = await readFile(join(root, "report.html"), "utf8");
      expect(onDisk).toBe(renderReportHtml(sealedReport));
      expect(onDisk).not.toContain("TOPSECRET");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("withholds verify-fix on unsupported, heuristic, and partial findings", () => {
    const unsupported = renderReportHtml(keyboardReport({ rule: "keyboard.unknown-rule" }));
    expect(unsupported).toContain("Start here: reproduce and fix a keyboard failure");
    expect(unsupported).toContain("independent verify-fix command is not supported");
    expect(unsupported).not.toContain("uiproof verify-fix");

    const heuristic = renderReportHtml(keyboardReport({ confidence: "heuristic" }));
    expect(heuristic).toContain("Next steps: review the findings");
    expect(heuristic).not.toContain("uiproof verify-fix");
    expect(heuristic).not.toContain("uiproof replay " + ISSUE_ID);

    const partial = renderReportHtml(keyboardReport({ status: "partial" }));
    expect(partial).toContain("Next steps: finish the audit");
    expect(partial).toContain("INCONCLUSIVE");
    const beforeFinding = partial.slice(partial.indexOf('aria-label="Developer next steps"'),
      partial.indexOf('aria-label="Scan confidence and next action"'));
    expect(beforeFinding).not.toContain("uiproof verify-fix");
    expect(beforeFinding).not.toContain("uiproof replay " + ISSUE_ID);
  });

  it("does not rewrite the existing TV report or fabricate a pass on zero findings", () => {
    const legacy = buildTVDoctorReportV1(sampleReportInput());
    expect(renderReportHtml(legacy)).not.toContain('aria-label="Developer next steps"');
    const input = sampleReportInput();
    const empty = buildTVDoctorReportV1({
      ...input,
      target: { ...input.target, environment: { browser: "chromium", inputMode: "keyboard" } },
      coverage: { ...input.coverage, packs: [{ pack: "navigation", status: "completed" }] },
      issues: [], replays: [], artifacts: [],
    });
    const html = renderReportHtml(empty);
    expect(html).toContain("Next steps: extend your coverage");
    expect(html).toContain("No independently verified keyboard failure");
    expect(html).toContain("Other logged-in routes and menu/dialog states");
    expect(html).not.toContain("Still verify on real TV hardware");
    expect(html).not.toContain("uiproof verify-fix");
  });
});
