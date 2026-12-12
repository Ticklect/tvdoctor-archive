import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPLAY_SCHEMA_VERSION,
  REPORT_SCHEMA_VERSION_V1,
  type ArtifactDescriptor,
  type TVDoctorIssue,
  type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { inspectReport } from "../src/node-triage.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const transition = {
  fromElement: "first",
  action: "DOWN" as const,
  expectedElement: "second",
  observedElement: "first",
};

function issue(id: string, severity: TVDoctorIssue["severity"], confidence: TVDoctorIssue["confidence"] = "deterministic"): TVDoctorIssue {
  return {
    id,
    rule: "remote.self-loop",
    title: "Focus stuck at first control",
    description: "Observed original failure",
    severity, confidence, pack: "navigation", screen: "Home",
    expected: "second", observed: "first",
    transition,
    evidence: [{ kind: confidence === "deterministic" ? "deterministic-failure" : "heuristic-warning",
      summary: "Observed before and after snapshots", source: null, artifact: null }],
    reproduction: {
      status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "DOWN", repeat: 1 }],
      minimizedSequence: null,
      confidence: confidence === "deterministic" ? "deterministic" : "best-effort",
      artifact: null,
    },
  };
}

function report(issues: TVDoctorIssue[], artifacts: ArtifactDescriptor[] = []): TVDoctorReportV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: {
      id: "run-triage-test", tvdoctorVersion: "0.1.0", mode: "standard",
      status: "partial", startedAt: "2026-11-01T11:00:00.000Z",
      completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000,
    },
    target: { name: "Sample", platform: "web", location: "https://example.test/", environment: {} },
    coverage: {
      screenStatesDiscovered: 1, focusStatesDiscovered: 1, transitionsTested: 1, actionsSent: 1,
      capabilitiesObserved: ["remote-input"], packs: [{ pack: "navigation", status: "partial" }],
      budget: {
        maxActions: 1, maxStates: 1, maxDepth: 1, maxDurationMs: 1000, maxRepetitiveItems: null,
        exhausted: ["actions"],
      },
    },
    issues,
    artifacts,
    replays: issues.filter((item) => item.reproduction.status === "available").map((item) => ({
      schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${item.id}`,
      issueId: item.id,
      reset: { strategy: "reload" as const },
      steps: [{ key: "DOWN" as const, repeat: 1 }],
      assertion: { type: "transition" as const, ...transition },
    })),
  };
}

async function bundle(value: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "uiproof triage "));
  directories.push(root);
  await writeFile(join(root, "report.json"), JSON.stringify(value));
  return root;
}

function descriptor(id: string, bytes: Buffer): ArtifactDescriptor {
  return {
    id: `${id}:before-screenshot`, kind: "screenshot", status: "available",
    path: `evidence/${id}/before-screenshot.png`, mediaType: "image/png",
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

describe("inspectReport — offline actionable findings", () => {
  it("prioritizes original deterministic failures, exposes global severity and does not infer a fix from incomplete coverage", async () => {
    const low = issue("TVDOCTOR-LOW", "low");
    const review = issue("TVDOCTOR-REVIEW", "critical", "heuristic");
    const high = issue("TVDOCTOR-HIGH", "high");
    const root = await bundle(report([low, review, high]));
    const triage = await inspectReport(join(root, "report.json"), { maxFindings: 2 });
    expect(triage.schemaVersion).toBe("tvdoctor.triage/v1");
    expect(triage.highestVerifiedSeverity).toBe("high");
    expect(triage.summary).toMatchObject({ total: 3, returned: 2, omitted: 1, VERIFIED: 2, REVIEW: 1, UNTESTED: 0 });
    expect(triage.findings.map((item) => item.id)).toEqual(["TVDOCTOR-HIGH", "TVDOCTOR-LOW"]);
    expect(triage.findings[0]).toMatchObject({
      severity: "high", confidence: "deterministic", classification: "VERIFIED",
      reproduction: { status: "deterministic", freshlyVerified: false, stepCount: 1 },
    });
    expect(triage.coverage).toMatchObject({
      status: "partial", incomplete: true, observedOnly: true, noFindingsMeansFixed: false,
      exhaustedBudgets: ["actions"],
    });
    expect(triage.coverage.reasons).toContain("budget-actions");
    expect(triage.integrity.evidence).toBe("bounded");
    expect(triage.run).not.toHaveProperty("targetUrl");
  });

  it("verifies evidence by original SHA-256 and suppresses unsafe or altered references", async () => {
    const selected = issue("TVDOCTOR-EVIDENCE", "critical");
    const bytes = Buffer.from("screenshot evidence");
    const artifact = descriptor(selected.id, bytes);
    const withPath = {
      ...selected,
      evidence: selected.evidence.map((entry) => ({
        ...entry,
        artifact: artifact.status === "available" ? artifact.path : null,
      })),
    };
    const root = await bundle(report([withPath], [artifact]));
    const file = join(root, (artifact as Extract<ArtifactDescriptor, { status: "available" }>).path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    const valid = await inspectReport(root);
    expect(valid.integrity).toMatchObject({ report: "validated", evidence: "verified", artifactsChecked: 1 });
    expect(valid.findings[0]?.evidence[0]?.artifact).toBe((artifact as Extract<ArtifactDescriptor, { status: "available" }>).path);
    expect(valid.findings[0]?.artifacts[0]).toMatchObject({ status: "verified", path: (artifact as Extract<ArtifactDescriptor, { status: "available" }>).path });

    await writeFile(file, Buffer.from("different evidence"));
    const invalid = await inspectReport(root);
    expect(invalid.integrity).toMatchObject({ evidence: "degraded", artifactsRejected: 1 });
    expect(invalid.findings[0]?.artifacts[0]).toMatchObject({ status: "invalid", path: null });
    expect(invalid.findings[0]?.evidence[0]?.artifact).toBeNull();
    expect(invalid.findings[0]?.classification).toBe("VERIFIED");
  });

  it("rejects mismatched or malicious manifests and bounded input without reading artifacts", async () => {
    const base = report([issue("TVDOCTOR-ONE", "high")]);
    const badRoot = await bundle({ ...base, issues: [{ ...base.issues[0], id: "../escape" }] });
    await expect(inspectReport(badRoot)).rejects.toThrow();
    const traversal = await bundle({ ...base, artifacts: [
      { id: "TVDOCTOR-ONE:before-screenshot", kind: "screenshot", status: "available",
        path: "../escape", mediaType: "image/png", byteLength: 4, sha256: "a".repeat(64) },
    ] });
    await expect(inspectReport(traversal)).rejects.toThrow();
    const malformed = await bundle({ schemaVersion: "tvdoctor.report/v1" });
    await expect(inspectReport(malformed)).rejects.toThrow();
    await expect(inspectReport(await bundle(base), { maxFindings: 1.25 })).rejects.toThrow(/maxFindings/u);
  });

  it("reports absence of findings as observed coverage only, including completed bounded scans", async () => {
    const zero = report([]);
    const completed = {
      ...zero,
      run: { ...zero.run, status: "completed" },
      coverage: { ...zero.coverage, budget: { ...zero.coverage.budget, exhausted: [] },
        packs: [{ pack: "navigation", status: "completed" }] },
    };
    const root = await bundle(completed);
    const result = await inspectReport(root);
    expect(result.summary).toMatchObject({ total: 0, returned: 0, VERIFIED: 0 });
    expect(result.highestVerifiedSeverity).toBeNull();
    expect(result.coverage).toMatchObject({ incomplete: false, observedOnly: true, noFindingsMeansFixed: false });
    expect(result.integrity.evidence).toBe("none");
  });

  it("never exposes paths through a symlinked evidence file", async () => {
    const id = "TVDOCTOR-LINK";
    const bytes = Buffer.from("private");
    const artifact = descriptor(id, bytes);
    const root = await bundle(report([issue(id, "high")], [artifact]));
    const path = (artifact as Extract<ArtifactDescriptor, { status: "available" }>).path;
    const destination = join(root, "elsewhere");
    await writeFile(destination, bytes);
    const linkPath = join(root, path);
    await mkdir(dirname(linkPath), { recursive: true });
    try {
      await symlink(destination, linkPath, "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const result = await inspectReport(root);
    expect(result.integrity.evidence).toBe("degraded");
    expect(result.findings[0]?.artifacts[0]).toMatchObject({ status: "invalid", path: null });
    expect(await readFile(destination)).toEqual(bytes);
  });
});
