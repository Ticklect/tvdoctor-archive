import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, renderReportJson } from "@tvdoctor/reporters";
import type { TVDoctorIssue } from "@tvdoctor/protocol";
import { compareBaselineFromFiles, createBaselineFromFiles } from "../src/node-baseline.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async (path) => {
    await rm(path, { recursive: true, force: true });
  }));
});

function issue(id: string): TVDoctorIssue {
  return {
    id,
    rule: `navigation.${id}`,
    title: `Finding ${id}`,
    description: "A deterministic navigation finding.",
    severity: "high",
    confidence: "deterministic",
    pack: "navigation",
    screen: "home",
    expected: "Focus should move.",
    observed: "Focus did not move.",
    transition: null,
    evidence: [{ kind: "deterministic-failure", summary: "The focus remained unchanged.", source: null, artifact: null }],
    reproduction: { status: "unavailable", reason: "No stable replay was recorded." },
  };
}

function report(runId: string, issues: readonly TVDoctorIssue[]) {
  return buildTVDoctorReportV1({
    run: {
      id: runId,
      tvdoctorVersion: "0.1.0",
      mode: "quick",
      status: "completed",
      startedAt: "2026-09-08T12:00:00.000Z",
      completedAt: "2026-09-08T12:00:01.000Z",
      durationMs: 1_000,
    },
    target: { name: "Fixture", platform: "web", location: "https://example.test/app", environment: {} },
    coverage: {
      screenStatesDiscovered: 1,
      focusStatesDiscovered: 1,
      transitionsTested: 1,
      actionsSent: 1,
      capabilitiesObserved: ["remote-input", "ui-tree"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: {
        maxActions: 10,
        maxStates: 10,
        maxDepth: 2,
        maxDurationMs: 10_000,
        maxRepetitiveItems: 1,
        exhausted: [],
      },
    },
    issues,
    artifacts: [],
    replays: [],
  });
}

const inventory = {
  status: "complete" as const,
  screens: [{ key: "home", label: "Home" }],
  focusTargets: [{ key: "hero", screenKey: "home", role: "button", name: "Play" }],
  transitions: [{ key: "home/hero:RIGHT", fromScreenKey: "home", fromFocusKey: "hero", action: "RIGHT" as const, toScreenKey: "home", toFocusKey: "hero" }],
  latencies: [],
};

function withInventory(source: ReturnType<typeof report>, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { ...source, artifacts: [{ id: "run:inventory", kind: "report" as const, status: "available" as const, path: "inventory.json", mediaType: "application/json", byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] };
}

describe("baseline file adapter", () => {
  it("creates and compares versioned baseline files without changing issue ordering", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-baseline-cli-"));
    temporaryDirectories.push(root);
    const firstReport = join(root, "first-report.json");
    const currentReport = join(root, "current-report.json");
    const inventoryPath = join(root, "inventory.json");
    const baselinePath = join(root, "baseline.json");
    const comparisonPath = join(root, "comparison.json");
    const known = issue("TVDOCTOR-NAV-KNOWN00000000000000000000001");
    const added = issue("TVDOCTOR-NAV-ADDED00000000000000000000001");
    await writeFile(firstReport, renderReportJson(withInventory(report("baseline-run", [known]), inventory)));
    await writeFile(currentReport, renderReportJson(withInventory(report("current-run", [added, known]), inventory)));
    await writeFile(inventoryPath, JSON.stringify(inventory));

    await expect(createBaselineFromFiles({
      reportPath: firstReport,
      inventoryPath,
      outputPath: baselinePath,
    })).resolves.toMatchObject({ issueCount: 1, outputPath: baselinePath });
    const compared = await compareBaselineFromFiles({
      baselinePath,
      reportPath: currentReport,
      inventoryPath,
      outputPath: comparisonPath,
    });
    expect(compared).toMatchObject({
      status: "regressed",
      shouldFail: true,
      newIssues: 1,
      resolvedIssues: 0,
      unchangedIssues: 1,
      addedFocusTargets: 0,
      removedFocusTargets: 0,
      directionalTransitionChanges: 0,
      latencyRegressions: 0,
      markdownPath: join(root, "comparison.md"),
    });
    expect(JSON.parse(await readFile(comparisonPath, "utf8"))).toMatchObject({
      schemaVersion: "tvdoctor.comparison/v1",
      status: "regressed",
    });
    const comparisonMarkdown = await readFile(join(root, "comparison.md"), "utf8");
    expect(comparisonMarkdown).toContain("# UIProof Baseline Comparison");
    expect(comparisonMarkdown).toContain("### Introduced findings");
    expect(comparisonMarkdown).toContain(added.id);
  });

  it("renders a compact Mermaid map for changed navigation transitions", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-baseline-navigation-map-"));
    temporaryDirectories.push(root);
    const baselineReportPath = join(root, "baseline-report.json");
    const currentReportPath = join(root, "current-report.json");
    const inventoryPath = join(root, "inventory.json");
    const baselinePath = join(root, "baseline.json");
    const comparisonPath = join(root, "comparison.json");
    const baselineInventory = {
      status: "complete" as const,
      screens: [{ key: "home", label: "Home" }],
      focusTargets: [
        { key: "hero", screenKey: "home", role: "button", name: "Play" },
        { key: "settings", screenKey: "home", role: "button", name: "Settings" },
      ],
      transitions: [{
        key: "home/hero:directional",
        fromScreenKey: "home",
        fromFocusKey: "hero",
        action: "RIGHT" as const,
        toScreenKey: "home",
        toFocusKey: "settings",
      }],
      latencies: [],
    };
    const currentInventory = {
      ...baselineInventory,
      transitions: [{
        ...baselineInventory.transitions[0],
        action: "DOWN" as const,
      }],
    };
    const baselineReport = report("baseline-run", []);
    const currentReport = report("current-run", []);
    await writeFile(baselineReportPath, renderReportJson(withInventory({
      ...baselineReport,
      coverage: { ...baselineReport.coverage, focusStatesDiscovered: baselineInventory.focusTargets.length },
    }, baselineInventory)));
    await writeFile(currentReportPath, renderReportJson(withInventory({
      ...currentReport,
      coverage: { ...currentReport.coverage, focusStatesDiscovered: currentInventory.focusTargets.length },
    }, currentInventory)));
    await writeFile(inventoryPath, JSON.stringify(baselineInventory));
    await createBaselineFromFiles({
      reportPath: baselineReportPath,
      inventoryPath,
      outputPath: baselinePath,
    });
    await writeFile(inventoryPath, JSON.stringify(currentInventory));

    const compared = await compareBaselineFromFiles({
      baselinePath,
      reportPath: currentReportPath,
      inventoryPath,
      outputPath: comparisonPath,
    });

    expect(compared.directionalTransitionChanges).toBe(1);
    const markdown = await readFile(join(root, "comparison.md"), "utf8");
    expect(markdown).toContain("## Changed navigation map");
    expect(markdown).toContain("```mermaid\nflowchart LR");
    expect(markdown).toContain('N0 -- "was RIGHT" --> N1');
    expect(markdown).toContain('N0 -- "now DOWN" --> N1');
    expect(markdown).toContain('N0["home/hero"]');
    expect(markdown).toContain('N1["home/settings"]');
  });

  it("does not render a navigation-change diagram when comparison fails closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-baseline-failed-closed-map-"));
    temporaryDirectories.push(root);
    const reportPath = join(root, "report.json");
    const inventoryPath = join(root, "inventory.json");
    const baselinePath = join(root, "baseline.json");
    const comparisonPath = join(root, "comparison.json");
    await writeFile(reportPath, renderReportJson(withInventory(report("baseline-run", []), inventory)));
    await writeFile(inventoryPath, JSON.stringify(inventory));
    await createBaselineFromFiles({ reportPath, inventoryPath, outputPath: baselinePath });
    await writeFile(inventoryPath, JSON.stringify({ ...inventory, status: "partial" }));
    await writeFile(reportPath, renderReportJson(withInventory(report("current-run", []), { ...inventory, status: "partial" })));

    const compared = await compareBaselineFromFiles({
      baselinePath,
      reportPath,
      inventoryPath,
      outputPath: comparisonPath,
    });

    expect(compared.status).toBe("failed-closed");
    expect(compared.shouldFail).toBe(true);
    const markdown = await readFile(join(root, "comparison.md"), "utf8");
    expect(markdown).toContain("Status: **FAILED-CLOSED**");
    expect(markdown).not.toContain("## Changed navigation map");
  });

  it("refuses to overwrite a reviewed baseline", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-baseline-no-clobber-"));
    temporaryDirectories.push(root);
    const reportPath = join(root, "report.json");
    const inventoryPath = join(root, "inventory.json");
    const outputPath = join(root, "baseline.json");
    await writeFile(reportPath, renderReportJson(withInventory(report("baseline-run", []), inventory)));
    await writeFile(inventoryPath, JSON.stringify(inventory));
    await writeFile(outputPath, "reviewed");
    await expect(createBaselineFromFiles({ reportPath, inventoryPath, outputPath }))
      .rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(outputPath, "utf8")).resolves.toBe("reviewed");
  });

  it("rejects substituted, modified and unbound inventories for creation and comparison", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-baseline-provenance-"));
    temporaryDirectories.push(root);
    const reportPath = join(root, "report.json");
    const inventoryPath = join(root, "inventory.json");
    const baselinePath = join(root, "baseline.json");
    const outputPath = join(root, "comparison.json");
    await writeFile(reportPath, renderReportJson(withInventory(report("baseline-run", []), inventory)));
    await writeFile(inventoryPath, JSON.stringify(inventory));
    await createBaselineFromFiles({ reportPath, inventoryPath, outputPath: baselinePath });
    const alternate = join(root, "alternate.json");
    await writeFile(alternate, JSON.stringify(inventory));
    const rejects = async (path: string, message: RegExp) => {
      await expect(createBaselineFromFiles({ reportPath, inventoryPath: path, outputPath })).rejects.toThrow(message);
      await expect(compareBaselineFromFiles({ baselinePath, reportPath, inventoryPath: path, outputPath })).rejects.toThrow(message);
    };
    await rejects(alternate, /path must match/u);
    await writeFile(inventoryPath, JSON.stringify(inventory).replace("Home", "H0me"));
    await rejects(inventoryPath, /SHA-256/u);
    await writeFile(inventoryPath, JSON.stringify(inventory) + " ");
    await rejects(inventoryPath, /size/u);
    await writeFile(reportPath, renderReportJson(report("current-run", [])));
    await rejects(inventoryPath, /descriptor/u);
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
