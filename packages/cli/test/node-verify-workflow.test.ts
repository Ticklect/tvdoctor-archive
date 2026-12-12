import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TVDoctorReportV1, TVDoctorIssue } from "@tvdoctor/protocol";
import { sanitiseSnapshotUrl } from "@tvdoctor/driver-web";
import type { CliOperations } from "../src/cli.js";
import { parseJourney } from "../src/journey.js";
import { PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY,
  projectAuthReadyDigest } from "../src/project-auth-binding.js";
import {
  verifyOriginalFindingWorkflow,
  type VerifyWorkflowRequest,
} from "../src/node-verify-workflow.js";

const ISSUE = "TVDOCTOR-KEYBOARD-MODAL-TEST";
const TARGET = "http://127.0.0.1:5050/modal";
const AUTH_READY = { role: "heading" as const, name: "Private workspace" };
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => rm(root, { recursive: true, force: true })));
});

function digest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function issue(overrides: Partial<TVDoctorIssue> = {}): TVDoctorIssue {
  return {
    id: ISSUE, rule: "keyboard.modal-focus-escape", title: "Focus escaped modal",
    description: "Tab moved outside the retained modal.", severity: "high",
    confidence: "deterministic", pack: "navigation", screen: "Modal",
    expected: "Focus remains inside modal", observed: "Focus outside modal",
    transition: {
      fromElement: "inside", action: "TAB", expectedElement: "modal-dialog", observedElement: "outside",
    },
    evidence: [{ kind: "deterministic-failure", summary: "Deterministic browser replay", source: "chromium", artifact: null }],
    reproduction: {
      status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "TAB", repeat: 1 }],
      minimizedSequence: null, confidence: "deterministic", artifact: null,
    }, ...overrides,
  };
}

function inventory(): Record<string, unknown> {
  return {
    status: "complete",
    screens: [{ key: "screen-1", label: "Home" }, { key: "screen-2", label: "Modal" }],
    focusTargets: [
      { key: "focus-a", screenKey: "screen-1", role: "button", name: "Open" },
      { key: "focus-b", screenKey: "screen-2", role: "button", name: "Stay" },
    ],
    transitions: [{
      key: "edge-1", fromScreenKey: "screen-1", fromFocusKey: "focus-a", action: "TAB",
      toScreenKey: "screen-2", toFocusKey: "focus-b",
    }],
    latencies: [{ key: "launch", operation: "Open", measuredMs: 120 }],
  };
}

function report(overrides: Partial<TVDoctorReportV1> = {}): TVDoctorReportV1 {
  const entry = issue();
  if (entry.transition === null) throw new Error("Modal test issue must provide its original transition.");
  return {
    schemaVersion: "tvdoctor.report/v1",
    run: {
      id: "original-run", tvdoctorVersion: "0.1.0", mode: "quick", status: "completed",
      startedAt: "2026-11-01T10:00:00.000Z", completedAt: "2026-11-01T10:00:10.000Z", durationMs: 10_000,
    },
    target: {
      name: "Local app", platform: "web", location: TARGET,
      environment: { browser: "chromium", inputMode: "keyboard" },
    },
    coverage: {
      screenStatesDiscovered: 2, focusStatesDiscovered: 2,
      transitionsTested: 1, actionsSent: 1,
      capabilitiesObserved: ["remote-input", "ui-tree"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: {
        maxActions: 200, maxStates: 50, maxDepth: 5,
        maxDurationMs: 30_000, maxRepetitiveItems: null, exhausted: [],
      },
    },
    issues: [entry], artifacts: [],
    replays: [{
      schemaVersion: "tvdoctor.replay/v1", id: "replay-modal",
      issueId: ISSUE, reset: { strategy: "reload" },
      steps: [{ key: "TAB", repeat: 1 }],
      assertion: { type: "transition", ...entry.transition },
    }],
    ...overrides,
  };
}

function freshRun(): TVDoctorReportV1["run"] {
  return {
    ...report().run, id: "fresh-run",
    startedAt: "2026-11-01T10:00:11.000Z",
    completedAt: "2026-11-01T10:00:21.000Z",
  };
}

async function writeBundle(root: string, document: TVDoctorReportV1,
  opts: { inventoryValue?: Record<string, unknown>; corruptHash?: boolean } = {}): Promise<string> {
  await mkdir(root, { recursive: true });
  const contents = Buffer.from(JSON.stringify(opts.inventoryValue ?? inventory()));
  await writeFile(join(root, "inventory.json"), contents);
  const withInventory = {
    ...document,
    artifacts: [...document.artifacts, {
      id: "run:inventory" as const, kind: "report" as const, status: "available" as const,
      path: "inventory.json", mediaType: "application/json", byteLength: contents.length,
      sha256: opts.corruptHash ? "0".repeat(64) : digest(contents),
    }],
  };
  const path = join(root, "report.json");
  await writeFile(path, JSON.stringify(withInventory));
  return path;
}

async function setup(document: TVDoctorReportV1 = report(), originalTarget = document.target.location): Promise<{
  readonly root: string; readonly originalReportPath: string;
  readonly request: VerifyWorkflowRequest;
}> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-verify-workflow-"));
  roots.push(root);
  const original = document.issues[0];
  if (original?.transition && ["keyboard.modal-focus-escape", "keyboard.modal-tab-focus-loss"].includes(original.rule)) {
    const transition = original.transition;
    const node = (stableId: string, role: string, name: string, focused: boolean, children: unknown[] = []) => ({
      stableId, role, name, focused, children, visible: true, enabled: true,
      focusable: role === "button", modal: role === "dialog", bounds: null, text: null,
      selectionState: null, valueNow: null,
    });
    const snapshot = (before: boolean) => ({
      capturedAt: "2026-11-01T10:00:00.000Z",
      location: { status: "available", value: sanitiseSnapshotUrl(originalTarget) },
      uiTreeMetadata: { status: "available", value: { truncated: false } },
      focusedElement: { status: "available", value: before
        ? { stableId: transition.fromElement, role: "button", name: "Inside" }
        : transition.observedElement === null ? null
          : { stableId: transition.observedElement, role: "button", name: "Outside" } },
      uiTree: { status: "available", value: [
        node(transition.expectedElement ?? "modal", "dialog", "Preferences", false, [
          node(transition.fromElement ?? "inside", "button", "Inside", before),
        ]),
        node(transition.observedElement ?? "outside", "button", "Outside", !before && transition.observedElement !== null),
      ] },
    });
    const directory = join(root, "original", "evidence", ISSUE);
    await mkdir(directory, { recursive: true });
    const artifacts = [...document.artifacts];
    for (const [slot, kind, value] of [
      ["ui-excerpt", "ui-tree", { before: snapshot(true), after: snapshot(false) }],
      ["transition", "transition", { freshlyObserved: {
        beforeFocusedElement: transition.fromElement, afterFocusedElement: transition.observedElement,
        action: { key: transition.action, outcome: "applied", timing: { inputSentAtMs: 1 } },
      }, recordedExpectedElement: transition.expectedElement }],
    ] as const) {
      const bytes = Buffer.from(JSON.stringify(value));
      await writeFile(join(directory, `${slot}.json`), bytes);
      artifacts.push({ id: `${ISSUE}:${slot}`, kind, status: "available",
        path: `evidence/${ISSUE}/${slot}.json`, mediaType: "application/json", byteLength: bytes.length, sha256: digest(bytes) });
    }
    document = { ...document, artifacts, issues: [{ ...original, evidence: original.evidence.map((entry) =>
      ({ ...entry, artifact: `evidence/${ISSUE}/transition.json` })) }, ...document.issues.slice(1)] };
  }
  const originalReportPath = await writeBundle(join(root, "original"), document);
  return {
    root, originalReportPath,
    request: { originalReportPath, issueId: ISSUE, authorized: true },
  };
}

function operations(status: "fixed" | "reproduced" | "inconclusive" = "fixed") {
  return {
    replayIssue: vi.fn<CliOperations["replayIssue"]>().mockResolvedValue({ status, details: [] }),
    testTarget: vi.fn<NonNullable<CliOperations["testTarget"]>>(),
  };
}

describe("independent CLI verify workflow", () => {
  it("rejects missing, tampered, or route-mismatched sealed modal evidence before replay", async () => {
    for (const slot of ["ui-excerpt", "transition"]) {
      const { request, root } = await setup();
      const path = join(root, "original", "evidence", ISSUE, `${slot}.json`);
      const mocks = operations();
      await writeFile(path, "{}");
      expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
        classification: "INCONCLUSIVE", reason: "original-rule-evidence-invalid-or-changed",
      });
      expect(mocks.replayIssue).not.toHaveBeenCalled();
    }
    const { request } = await setup(report(), "http://127.0.0.1:5050/wrong");
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-rule-evidence-invalid-or-changed",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("rejects a changed original UI artifact even when private replay reports fixed", async () => {
    const { request, root } = await setup();
    const mocks = operations();
    mocks.replayIssue.mockImplementation(async (replayRequest) => {
      const originalPath = join(root, "original", "evidence", ISSUE, "ui-excerpt.json");
      const privatePath = join(replayRequest.reportPath, "..", "evidence", ISSUE, "ui-excerpt.json");
      const initial = await readFile(originalPath);
      await writeFile(originalPath, "{}");
      expect(await readFile(privatePath)).toEqual(initial);
      return { status: "fixed", details: [] };
    });
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "cancelled-or-original-evidence-changed",
    });
    expect(mocks.replayIssue).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["fixed", "FIXED", false, true],
    ["reproduced", "REPRODUCED", true, false],
    ["inconclusive", "INCONCLUSIVE", true, null],
  ] as const)("classifies original modal replay %s without inferring from a fresh scan", async (
    status, expected, shouldFail, fixed,
  ) => {
    const { request, originalReportPath } = await setup();
    const mocks = operations(status);
    const result = await verifyOriginalFindingWorkflow(request, { operations: mocks });
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.verify-workflow/v1", classification: expected,
      fixed, shouldFail, original: { issueId: ISSUE, rule: "keyboard.modal-focus-escape" },
      replay: { status, stableFixConfirmationRequested: true,
        originalSequenceReused: status !== "inconclusive" },
    });
    expect(result.original.reportSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(mocks.replayIssue).toHaveBeenCalledWith(expect.objectContaining({
      reportPath: expect.stringMatching(/tvdoctor-verify-replay-.+[\\/]report\.json$/u),
      targetOverride: TARGET, issueId: ISSUE, confirmStableFix: true,
    }));
    const privatePath = mocks.replayIssue.mock.calls[0]?.[0].reportPath;
    expect(privatePath).not.toBe(originalReportPath);
    if (privatePath === undefined) throw new Error("Missing immutable replay snapshot.");
    await expect(stat(privatePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mocks.testTarget).not.toHaveBeenCalled();
  });

  it("does not touch the browser without explicit authorization", async () => {
    const { request } = await setup();
    const mocks = operations();
    const result = await verifyOriginalFindingWorkflow({ ...request, authorized: false }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", reason: "authorization-required", shouldFail: true,
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("refuses generic replay for every unsupported rule, including deterministic findings", async () => {
    const source = report();
    const first = source.issues[0];
    if (first === undefined) throw new Error("Test fixture has no source issue.");
    const altered = report({ issues: [{ ...first, rule: "remote.focus-trap" }] });
    const { request } = await setup(altered);
    const mocks = operations();
    const result = await verifyOriginalFindingWorkflow(request, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", reason: "unsupported-rule-or-reproduction",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("accepts a real evidence-shaped modal Tab focus-loss rule only through its distinct independent oracle", async () => {
    const original = report();
    const newIssue = issue({
      rule: "keyboard.modal-tab-focus-loss",
      transition: { fromElement: "inside", action: "SHIFT_TAB", expectedElement: "modal-dialog", observedElement: null },
      reproduction: {
        status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "SHIFT_TAB", repeat: 1 }],
        minimizedSequence: null, confidence: "deterministic", artifact: null,
      },
    });
    if (newIssue.transition === null) throw new Error("The focus-loss fixture requires a transition.");
    const { request } = await setup(report({
      issues: [newIssue],
      replays: [{
        schemaVersion: "tvdoctor.replay/v1", id: "replay-lost-tab-focus", issueId: ISSUE,
        reset: { strategy: "reload" }, steps: [{ key: "SHIFT_TAB", repeat: 1 }],
        assertion: { type: "transition", ...newIssue.transition },
      }],
      target: original.target,
    }));
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "FIXED", original: { rule: "keyboard.modal-tab-focus-loss" },
      replay: { originalSequenceReused: true, stableFixConfirmationRequested: true },
    });
    expect(mocks.replayIssue).toHaveBeenCalledTimes(1);
  });

  it("requires the exact original modal-and-opener semantic witness for modal-open verification", async () => {
    const witness = {
      modal: { stableId: "preferences-modal", role: "dialog", name: "Preferences" },
      opener: { stableId: "open-preferences", role: "button", name: "Open preferences" },
    };
    const second = issue({
      rule: "keyboard.modal-open-focus-not-transferred",
      transition: {
        fromElement: "open-preferences", action: "SELECT",
        expectedElement: "preferences-modal", observedElement: "open-preferences",
      },
      evidence: [
        { kind: "deterministic-failure", summary: "Modal open focus remained outside", source: "chromium", artifact: null },
        { kind: "verified-fact", summary: JSON.stringify(witness), source: "tvdoctor.keyboard.modal-open/v1", artifact: null },
      ],
      reproduction: {
        status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "SELECT", repeat: 1 }],
        minimizedSequence: null, confidence: "deterministic", artifact: null,
      },
    });
    if (second.transition === null) throw new Error("Modal-opening fixture requires original transition.");
    const base = report({
      issues: [second],
      replays: [{
        schemaVersion: "tvdoctor.replay/v1", id: "replay-open-modal", issueId: ISSUE,
        reset: { strategy: "reload" }, steps: [{ key: "SELECT", repeat: 1 }],
        assertion: { type: "transition", ...second.transition },
      }],
    });
    const intact = await setup(base);
    const intactMocks = operations("reproduced");
    expect(await verifyOriginalFindingWorkflow(intact.request, { operations: intactMocks })).toMatchObject({
      classification: "REPRODUCED", original: { rule: "keyboard.modal-open-focus-not-transferred" },
    });
    expect(intactMocks.replayIssue).toHaveBeenCalledTimes(1);

    const damaged = await setup(report({ ...base, issues: [{
      ...second,
      evidence: second.evidence.map((entry) => entry.source === "tvdoctor.keyboard.modal-open/v1"
        ? { ...entry, summary: JSON.stringify({ ...witness, modal: { ...witness.modal, stableId: "unrelated-modal" } }) }
        : entry),
    }] }));
    const damagedMocks = operations();
    expect(await verifyOriginalFindingWorkflow(damaged.request, { operations: damagedMocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "invalid-rule-specific-replay",
    });
    expect(damagedMocks.replayIssue).not.toHaveBeenCalled();
  });

  it("verifies the real reporter-attached modal-open transition checksum and fails closed after tampering", async () => {
    const payload = {
      modal: { stableId: "preferences-modal", role: "dialog", name: "Preferences" },
      opener: { stableId: "open-preferences", role: "button", name: "Open menu" },
    };
    const path = `evidence/${ISSUE}/transition.json`;
    const bytes = Buffer.from(JSON.stringify({ freshlyObserved: { action: "SELECT" } }));
    const originalIssue = issue({
      rule: "keyboard.modal-open-focus-not-transferred",
      transition: { fromElement: "open-preferences", action: "SELECT",
        expectedElement: "preferences-modal", observedElement: "open-preferences" },
      evidence: [
        { kind: "deterministic-failure", summary: "The opener retained focus", source: "chromium", artifact: path },
        { kind: "verified-fact", summary: JSON.stringify(payload),
          source: "tvdoctor.keyboard.modal-open/v1", artifact: path },
      ],
      reproduction: { status: "available", resetStrategy: "reload",
        originalSequence: [{ key: "SELECT", repeat: 1 }], minimizedSequence: null,
        confidence: "deterministic", artifact: null },
    });
    if (originalIssue.transition === null) throw new Error("Missing source transition.");
    const document = report({ issues: [originalIssue], replays: [{
      schemaVersion: "tvdoctor.replay/v1", id: "replay-open-modal", issueId: ISSUE,
      reset: { strategy: "reload" }, steps: [{ key: "SELECT", repeat: 1 }],
      assertion: { type: "transition", ...originalIssue.transition },
    }], artifacts: [{ id: `${ISSUE}:transition`, kind: "transition", status: "available",
      path, mediaType: "application/json", byteLength: bytes.length, sha256: digest(bytes) }] });
    const { request, root } = await setup(document);
    await mkdir(join(root, "original", "evidence", ISSUE), { recursive: true });
    const artifact = join(root, "original", "evidence", ISSUE, "transition.json");
    await writeFile(artifact, bytes);
    const valid = operations("reproduced");
    expect(await verifyOriginalFindingWorkflow(request, { operations: valid })).toMatchObject({
      classification: "REPRODUCED", original: { rule: "keyboard.modal-open-focus-not-transferred" },
    });
    expect(valid.replayIssue).toHaveBeenCalledTimes(1);

    await writeFile(artifact, Buffer.from("modified"));
    const invalid = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: invalid })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-rule-evidence-invalid-or-changed",
    });
    expect(invalid.replayIssue).not.toHaveBeenCalled();
  });

  it("fails closed on partial reports and exhausted scan budgets", async () => {
    const source = report();
    const { request } = await setup(report({
      run: { ...source.run, status: "partial" },
      coverage: { ...source.coverage, budget: { ...source.coverage.budget, exhausted: ["actions"] } },
    }));
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "unsupported-or-incomplete-original-scan",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("rejects ambiguous replay records and mismatched source assertions", async () => {
    const source = report();
    const { request } = await setup(report({ replays: [...source.replays, ...source.replays] }));
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-report-invalid-or-unavailable",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("requires the external original checksum pin to match before replay", async () => {
    const { request } = await setup();
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow({
      ...request, expectedOriginalSha256: "0".repeat(64),
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-report-sha256-mismatch",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("requires the complete target URL when the report redacted its route", async () => {
    const source = report();
    const { request } = await setup(report({
      target: { ...source.target, environment: {
        ...source.target.environment, replayTargetOverride: "required",
      } },
    }));
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "target-override-required",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
    expect((await verifyOriginalFindingWorkflow({
      ...request, targetOverride: TARGET,
    }, { operations: mocks })).classification).toBe("FIXED");
  });

  it("will not treat a different route as the repaired application", async () => {
    const { request } = await setup();
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow({
      ...request, targetOverride: "http://127.0.0.1:8080/unrelated",
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "target-route-differs", shouldFail: true,
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("rejects a changed URL fragment rather than confusing distinct SPA routes", async () => {
    const { request } = await setup();
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow({
      ...request, targetOverride: "http://127.0.0.1:5050/modal#other-state",
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "target-route-differs",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("pins the original secret-free journey and replays its private immutable bytes", async () => {
    const config = {
      schemaVersion: "tvdoctor.journey/v1", name: "authenticated workspace",
      steps: [
        { action: "expect-route", path: "/modal" },
        { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
      ],
    };
    const configHash = parseJourney(config).sha256;
    const source = report();
    const { request, root } = await setup(report({
      target: { ...source.target, environment: {
        ...source.target.environment, journeyConfigSha256: configHash,
        [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY),
      } },
    }));
    const journeyPath = join(root, "journey.json");
    const sourceBytes = JSON.stringify(config);
    await writeFile(journeyPath, sourceBytes);
    const mocks = operations();
    mocks.replayIssue.mockImplementation(async (replayRequest) => {
      expect(replayRequest.journeyPath).toBeDefined();
      expect(replayRequest.journeyPath).not.toBe(journeyPath);
      if (replayRequest.journeyPath === undefined) throw new Error("Missing private journey copy.");
      expect(await readFile(replayRequest.journeyPath, "utf8")).toBe(sourceBytes);
      await writeFile(journeyPath, JSON.stringify({ ...config, name: "changed identity" }));
      // A caller can rewrite its original local file, but cannot mutate the
      // verified private replay snapshot or make that replay a valid fix proof.
      expect(await readFile(replayRequest.journeyPath, "utf8")).toBe(sourceBytes);
      return { status: "fixed", details: [] };
    });
    expect(await verifyOriginalFindingWorkflow({
      ...request, journeyPath, authReady: AUTH_READY,
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "cancelled-or-original-evidence-changed",
      shouldFail: true,
    });
    expect(mocks.testTarget).not.toHaveBeenCalled();
  });

  it("rejects a changed journey configuration before any browser operation", async () => {
    const config = {
      schemaVersion: "tvdoctor.journey/v1", name: "original state",
      steps: [{ action: "expect-route", path: "/modal" }],
    };
    const source = report();
    const { request, root } = await setup(report({
      target: { ...source.target, environment: {
        ...source.target.environment, journeyConfigSha256: parseJourney(config).sha256,
        [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY),
      } },
    }));
    const journeyPath = join(root, "journey.json");
    await writeFile(journeyPath, JSON.stringify({ ...config, name: "different state" }));
    const mocks = operations();
    expect(await verifyOriginalFindingWorkflow({ ...request, journeyPath, authReady: AUTH_READY }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-journey-invalid-or-mismatch",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
  });

  it("rejects a replaced original protected-content assertion with no independent replay", async () => {
    const config = { schemaVersion: "tvdoctor.journey/v1", name: "test login",
      steps: [{ action: "expect-route", path: "/modal" }] };
    const source = report();
    const { request, root } = await setup(report({ target: {
      ...source.target,
      environment: { ...source.target.environment,
        journeyConfigSha256: parseJourney(config).sha256,
        [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY) },
    } }));
    const journeyPath = join(root, "private-journey.json");
    await writeFile(journeyPath, JSON.stringify(config));
    const mocks = operations("fixed");
    for (const authReady of [undefined,
      { role: "heading" as const, name: "Public login shell canary" }]) {
      const result = await verifyOriginalFindingWorkflow({ ...request, journeyPath,
        ...(authReady === undefined ? {} : { authReady }) }, { operations: mocks });
      expect(result).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      expect(JSON.stringify(result)).not.toContain("Public login shell canary");
      expect(mocks.replayIssue).not.toHaveBeenCalled();
    }
  });

  it("does not claim a fix if original evidence changes during independent replay", async () => {
    const { request, originalReportPath } = await setup();
    const mocks = operations();
    mocks.replayIssue.mockImplementation(async (replayRequest) => {
      const expectedOriginal = await readFile(originalReportPath);
      const privateSnapshot = await readFile(replayRequest.reportPath);
      expect(privateSnapshot.equals(expectedOriginal)).toBe(true);
      expect(replayRequest.reportPath).not.toBe(originalReportPath);
      const data = await readFile(originalReportPath, "utf8");
      await writeFile(originalReportPath, data + " ");
      expect((await readFile(replayRequest.reportPath)).equals(expectedOriginal)).toBe(true);
      return { status: "fixed", details: [] };
    });
    expect(await verifyOriginalFindingWorkflow(request, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "cancelled-or-original-evidence-changed",
      shouldFail: true,
    });
  });

  it("runs an independent fresh scan but never treats absent issues as a fixed replay", async () => {
    const { root, request } = await setup();
    const mocks = operations("reproduced");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    const result = await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: true },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "REPRODUCED", fixed: false, shouldFail: true,
      comparison: { status: "no-regressions", newFindings: 0, noLongerObserved: 1,
        noLongerObservedMeansFixed: false },
    });
    expect(mocks.testTarget).toHaveBeenCalledWith(expect.objectContaining({
      target: TARGET, mode: "quick", packs: ["navigation"], inputMode: "keyboard",
      requireTargetRoute: true,
    }));
  });

  it("rejects an already populated fresh-scan output before starting the browser", async () => {
    const { root, request } = await setup();
    const existingOutput = join(root, "fresh");
    await mkdir(existingOutput);
    const mocks = operations();
    const result = await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: existingOutput, compareToOriginal: false },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", fixed: null, shouldFail: true,
      reason: "fresh-scan-output-not-new",
    });
    expect(mocks.replayIssue).not.toHaveBeenCalled();
    expect(mocks.testTarget).not.toHaveBeenCalled();
  });

  const invalidFreshReports: readonly {
    readonly name: string;
    readonly mutate: (current: TVDoctorReportV1) => TVDoctorReportV1;
    readonly reason: string;
  }[] = [
    {
      name: "reused original run identity",
      mutate: (current) => ({ ...current, run: { ...current.run, id: "original-run" } }),
      reason: "fresh-report-not-distinct",
    },
    {
      name: "reported run before the original finished",
      mutate: (current) => ({ ...current, run: {
        ...current.run, startedAt: "2026-11-01T09:59:00.000Z",
        completedAt: "2026-11-01T09:59:10.000Z",
      } }),
      reason: "fresh-report-not-distinct",
    },
    {
      name: "unrelated application origin",
      mutate: (current) => ({ ...current, target: {
        ...current.target, location: "http://127.0.0.1:6060/modal",
      } }),
      reason: "fresh-scan-target-differs",
    },
    {
      name: "unrelated application route",
      mutate: (current) => ({ ...current, target: {
        ...current.target, location: "http://127.0.0.1:5050/unrelated",
      } }),
      reason: "fresh-scan-target-differs",
    },
    {
      name: "different SPA fragment",
      mutate: (current) => ({ ...current, target: {
        ...current.target, location: `${TARGET}#other-view`,
      } }),
      reason: "fresh-scan-target-differs",
    },
    {
      name: "different tenant query",
      mutate: (current) => ({ ...current, target: {
        ...current.target, location: `${TARGET}?tenant=other`,
      } }),
      reason: "fresh-scan-target-differs",
    },
    {
      name: "unverifiable origin-only report redaction",
      mutate: (current) => ({ ...current, target: {
        ...current.target, location: new URL(TARGET).origin,
        environment: { ...current.target.environment, replayTargetOverride: "required" },
      } }),
      reason: "fresh-scan-target-differs",
    },
    {
      name: "wrong platform",
      mutate: (current) => ({ ...current, target: { ...current.target, platform: "android-tv" } }),
      reason: "fresh-scan-platform-mode-or-input-differs",
    },
    {
      name: "wrong scan mode",
      mutate: (current) => ({ ...current, run: { ...current.run, mode: "standard" } }),
      reason: "fresh-scan-platform-mode-or-input-differs",
    },
    {
      name: "wrong input mode",
      mutate: (current) => ({ ...current, target: { ...current.target,
        environment: { ...current.target.environment, inputMode: "remote" },
      } }),
      reason: "fresh-scan-platform-mode-or-input-differs",
    },
    {
      name: "wrong engine version",
      mutate: (current) => ({ ...current, run: { ...current.run, tvdoctorVersion: "0.2.0" } }),
      reason: "fresh-scan-platform-mode-or-input-differs",
    },
    {
      name: "unexpected protected-content assertion",
      mutate: (current) => ({ ...current, target: { ...current.target,
        environment: { ...current.target.environment,
          [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY) },
      } }),
      reason: "fresh-scan-authorization-differs",
    },
    {
      name: "unexpected journey identity",
      mutate: (current) => ({ ...current, target: { ...current.target,
        environment: { ...current.target.environment, journeyConfigSha256: "0".repeat(64) },
      } }),
      reason: "fresh-scan-authorization-differs",
    },
  ];

  it.each(invalidFreshReports)("refuses a false FIXED verdict for $name even without semantic comparison",
    async ({ mutate, reason }) => {
      const { root, request } = await setup();
      const mocks = operations("fixed");
      mocks.testTarget.mockImplementation(async (scanRequest) => {
        const path = await writeBundle(scanRequest.outputPath, mutate(report({
          run: freshRun(), issues: [], replays: [],
        })));
        return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
      });
      const result = await verifyOriginalFindingWorkflow({
        ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: false },
      }, { operations: mocks });
      expect(result).toMatchObject({
        classification: "INCONCLUSIVE", fixed: null, shouldFail: true, reason,
        replay: { status: "fixed" },
      });
      expect(mocks.replayIssue).toHaveBeenCalledTimes(1);
      expect(mocks.testTarget).toHaveBeenCalledTimes(1);
    });

  it("accepts a full requested target when the original report retained only a redacted origin", async () => {
    const original = report();
    const requestedTarget = "http://localhost:8000/modal?tenant=approved#view";
    const { root, request } = await setup(report({ target: {
      ...original.target, location: new URL(TARGET).origin,
      environment: { ...original.target.environment, replayTargetOverride: "required" },
    } }), requestedTarget);
    const mocks = operations("fixed");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      expect(scanRequest.target).toBe(requestedTarget);
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
        target: { ...original.target, location: requestedTarget,
          environment: { ...original.target.environment, replayTargetOverride: "required" } },
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    expect(await verifyOriginalFindingWorkflow({
      ...request, targetOverride: requestedTarget,
      freshScan: { outputPath: join(root, "fresh"), compareToOriginal: false },
    }, { operations: mocks })).toMatchObject({
      classification: "FIXED", fixed: true, shouldFail: false,
      freshScan: { status: "completed", runId: "fresh-run" },
    });
  });

  it("rejects a different fresh route even when the original report was intentionally origin-redacted", async () => {
    const original = report();
    const requestedTarget = "http://localhost:8000/modal?tenant=approved#view";
    const { root, request } = await setup(report({ target: {
      ...original.target, location: new URL(TARGET).origin,
      environment: { ...original.target.environment, replayTargetOverride: "required" },
    } }), requestedTarget);
    const mocks = operations("fixed");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
        target: { ...original.target, location: "http://localhost:8000/unrelated?tenant=approved#view" },
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    expect(await verifyOriginalFindingWorkflow({
      ...request, targetOverride: requestedTarget,
      freshScan: { outputPath: join(root, "fresh"), compareToOriginal: false },
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", fixed: null,
      reason: "fresh-scan-target-differs", shouldFail: true,
    });
  });

  it("rejects changed protected-content authorization in a fresh scan without comparison", async () => {
    const source = report();
    const { root, request } = await setup(report({ target: { ...source.target,
      environment: { ...source.target.environment,
        [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY) },
    } }));
    const mocks = operations("fixed");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
        target: { ...source.target, environment: { ...source.target.environment,
          [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: "0".repeat(64) },
        },
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    const result = await verifyOriginalFindingWorkflow({
      ...request, authReady: AUTH_READY,
      freshScan: { outputPath: join(root, "fresh"), compareToOriginal: false },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", reason: "fresh-scan-authorization-differs", shouldFail: true,
    });
  });

  it("rejects a different journey fingerprint even if the protected-content assertion is unchanged", async () => {
    const source = report();
    const journey = { schemaVersion: "tvdoctor.journey/v1", name: "approved journey",
      steps: [{ action: "expect-route", path: "/modal" }] };
    const journeyFingerprint = parseJourney(journey).sha256;
    const originalEnvironment = { ...source.target.environment,
      journeyConfigSha256: journeyFingerprint,
      [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY),
    };
    const { root, request } = await setup(report({
      target: { ...source.target, environment: originalEnvironment },
    }));
    const journeyPath = join(root, "approved-journey.json");
    await writeFile(journeyPath, JSON.stringify(journey));
    const mocks = operations("fixed");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
        target: { ...source.target, environment: {
          ...originalEnvironment, journeyConfigSha256: "0".repeat(64),
        } },
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    expect(await verifyOriginalFindingWorkflow({
      ...request, journeyPath, authReady: AUTH_READY,
      freshScan: { outputPath: join(root, "fresh"), compareToOriginal: false },
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", fixed: null, shouldFail: true,
      reason: "fresh-scan-authorization-differs",
    });
  });

  it("fails closed when the baseline inventory hash disagrees with the original report", async () => {
    const { root, request, originalReportPath } = await setup();
    const source = JSON.parse(await readFile(originalReportPath, "utf8")) as TVDoctorReportV1;
    await writeFile(originalReportPath, JSON.stringify({
      ...source, artifacts: source.artifacts.map((entry) => entry.id === "run:inventory"
        ? { ...entry, sha256: "0".repeat(64) } : entry),
    }));
    const mocks = operations();
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [], replays: [],
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    const result = await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: true },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", shouldFail: true, reason: "comparison-inconclusive",
      comparison: { status: "inconclusive", reason: "inventory-missing-or-checksum-mismatch" },
    });
  });

  it("rejects a new scan with different recorded test conditions", async () => {
    const { root, request } = await setup();
    const mocks = operations();
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const source = report();
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(),
        issues: [], replays: [],
        coverage: { ...source.coverage, budget: { ...source.coverage.budget, maxActions: 999 } },
      }));
      return { status: "completed", reportPath: path, issueCount: 0, highestSeverity: null, details: [] };
    });
    expect(await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: true },
    }, { operations: mocks })).toMatchObject({
      classification: "INCONCLUSIVE", reason: "comparison-inconclusive",
      comparison: { status: "inconclusive", reason: "scan-conditions-or-target-differ" },
    });
  });

  it("fails closed if the fresh scan still finds a deterministic instance of the original rule", async () => {
    const { root, request } = await setup();
    const mocks = operations("fixed");
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const before = report();
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(),
        issues: [issue()], replays: before.replays,
      }));
      return { status: "completed", reportPath: path, issueCount: 1, highestSeverity: "high", details: [] };
    });
    const result = await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: true },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", fixed: null,
      reason: "fresh-scan-contradicts-fixed-replay", shouldFail: true,
      replay: { status: "fixed" },
      freshScan: { status: "completed", runId: "fresh-run" },
    });
  });

  it("keeps FIXED classification for the original issue but fails CI on new regressions", async () => {
    const { root, request } = await setup();
    const mocks = operations();
    mocks.testTarget.mockImplementation(async (scanRequest) => {
      const regression = { ...issue(), id: "NEW-REGRESSION", rule: "keyboard.new-regression",
        reproduction: { status: "unavailable" as const, reason: "New diagnostic has no deterministic replay." } };
      const path = await writeBundle(scanRequest.outputPath, report({
        run: freshRun(), issues: [regression], replays: [],
      }));
      return { status: "completed", reportPath: path, issueCount: 1, highestSeverity: "high", details: [] };
    });
    const result = await verifyOriginalFindingWorkflow({
      ...request, freshScan: { outputPath: join(root, "fresh"), compareToOriginal: true },
    }, { operations: mocks });
    expect(result).toMatchObject({
      classification: "FIXED", fixed: true, shouldFail: true,
      comparison: { status: "regressed", newFindings: 1, noLongerObservedMeansFixed: false },
    });
  });
});
