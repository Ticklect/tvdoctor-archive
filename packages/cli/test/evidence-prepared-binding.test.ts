import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitiseSnapshotUrl, type PlaywrightWebDriver } from "@tvdoctor/driver-web";
import {
  availableObservation,
  type RemoteKey,
  type StateSnapshot,
  type TVDoctorIssue,
  type TVDoctorReportV1,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";
import { createArtifactStore } from "@tvdoctor/reporters";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRunProducts } from "../src/node-audit-contracts.js";
import { captureIssue, type PreparedEvidenceBinding } from "../src/node-audit-evidence.js";
import { loadSealedModalWitness } from "../src/node-verify-modal-evidence.js";
import { modalCheckpoint, modalOpenRecurrenceReason, modalRecurrenceReason,
  sourceModalWitness } from "../src/node-audit-evidence-witness.js";

const LOGIN = "https://project.example/login";
const PROTECTED = "https://project.example/workspace";
const SECRET = "CUSTOMER_PRIVATE_AUTH_QRGW_123456";
const ISSUE = "TVDOCTOR-EVIDENCE-AUTH-MODAL-12345678";
const READY = { role: "heading" as const, name: "Workspace ready" };

function node(id: string, role: string, name: string, focused = false,
  children: readonly UiNodeSnapshot[] = [], modal = false): UiNodeSnapshot {
  return {
    stableId: id, role, name, text: name, focused, children,
    visible: true, enabled: true, focusable: children.length === 0,
    modal, selectionState: null, valueNow: null, bounds: null,
  };
}

type Stage = "before" | "escaped" | "repaired" | "null" | "replacement" | "missing-modal" | "new-route";

function state(stage: Stage, url = PROTECTED): StateSnapshot {
  const missing = stage === "missing-modal";
  const replacement = stage === "replacement";
  const outside = stage === "escaped" || stage === "new-route";
  const lost = stage === "null";
  const source = node("invoice-field", "textbox", "Invoice reference", !outside && !lost);
  const dialog = node("invoice-dialog", "dialog", replacement ? "A different modal" : "Invoice editor",
    false, [source], true);
  const external = node("outside-modal", "button", "Outside modal", outside);
  const tree = [node("main-region", "main", "Page", false,
    missing ? [source, external] : [dialog, external])];
  const focus = lost ? null : outside
    ? { stableId: "outside-modal", role: "button", name: "Outside modal" }
    : { stableId: "invoice-field", role: "textbox", name: "Invoice reference" };
  return {
    capturedAt: "2026-11-24T00:00:00.000Z",
    location: availableObservation(sanitiseSnapshotUrl(stage === "new-route" ? `${url}/other` : url)),
    focusedElement: availableObservation(focus),
    uiTree: availableObservation(tree),
  };
}

function finding(rule: "keyboard.modal-focus-escape" | "keyboard.modal-tab-focus-loss" = "keyboard.modal-focus-escape") {
  const nullAfter = rule === "keyboard.modal-tab-focus-loss";
  const issue: TVDoctorIssue = {
    id: ISSUE, rule, pack: "navigation", title: "Modal focus issue",
    description: "Source focus escapes a modal.", severity: "high", confidence: "deterministic",
    screen: null, expected: "Stays inside modal", observed: "Leaves modal",
    transition: { fromElement: "invoice-field", action: "TAB",
      expectedElement: "invoice-dialog", observedElement: nullAfter ? null : "outside-modal" },
    evidence: [{ kind: "deterministic-failure", summary: "Source captured", source: "unit", artifact: null }],
    reproduction: { status: "available", resetStrategy: "reload", confidence: "deterministic",
      originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null, artifact: null },
  };
  const navigationFindings = [{ issue, source: { actionAttemptId: "source-attempt" } }];
  const navigation = { graph: { actions: [{
      id: "source-attempt", key: "TAB", beforeSnapshot: state("before"),
      afterSnapshot: state(nullAfter ? "null" : "escaped"),
      actionResult: { key: "TAB", outcome: "applied", timing: { inputSentAtMs: 1 } },
    }] } } as unknown as NonNullable<AuditRunProducts["navigation"]>;
  const products: AuditRunProducts = {
    streaming: null, web: null,
    navigationFindings: navigationFindings as unknown as AuditRunProducts["navigationFindings"], navigation,
  };
  return { issue, products };
}

function mockDriver(options: {
  readonly before?: Stage;
  readonly after?: Stage;
  readonly beforeSnapshot?: StateSnapshot;
  readonly afterSnapshot?: StateSnapshot;
  readonly rawUrl?: string;
  readonly afterPressUrl?: string;
  readonly afterScreenshotUrl?: string;
  readonly authCount?: number;
  readonly throwOnPress?: boolean;
  readonly launchGate?: Promise<void>;
  readonly onLaunch?: () => void;
  readonly setupCount?: number;
  readonly hideAuthUntilSetup?: boolean;
} = {}) {
  let applied = false;
  let pressCount = 0;
  let rawUrl = options.rawUrl ?? PROTECTED;
  const press = vi.fn(async (key: RemoteKey) => {
    if (options.throwOnPress) throw new Error(`Untrusted DOM ${SECRET} https://private.example/token`);
    pressCount += 1;
    applied = pressCount > (options.setupCount ?? 0);
    if (options.afterPressUrl !== undefined) rawUrl = options.afterPressUrl;
    return { key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } };
  });
  const snapshot = vi.fn(async () => applied
    ? options.afterSnapshot ?? state(options.after ?? "escaped", rawUrl)
    : options.beforeSnapshot ?? state(options.before ?? "before", rawUrl));
  const launch = vi.fn(async () => {
    options.onLaunch?.();
    if (options.launchGate !== undefined) await options.launchGate;
    applied = false;
    pressCount = 0;
  });
  const getByRole = vi.fn((role: string) => {
    if (!["heading", "region", "button", "dialog", "alertdialog", "tabpanel"].includes(role)) {
      throw new TypeError("Unsupported test role");
    }
    return {
      count: async () => options.hideAuthUntilSetup === true && pressCount === 0
        ? 0 : options.authCount ?? 1,
      isVisible: async () => true,
    };
  });
  const close = vi.fn(async () => undefined);
  const mock = {
    press, snapshot, launch, close,
    getPage: () => ({
      url: () => rawUrl,
      getByRole,
      screenshot: async () => {
        if (options.afterScreenshotUrl !== undefined) rawUrl = options.afterScreenshotUrl;
        return Uint8Array.from([137, 80, 78, 71]);
      },
    }),
    getLogs: async () => [],
  } as unknown as PlaywrightWebDriver;
  return { mock, press, launch, close, getByRole, changeUrl: (next: string) => { rawUrl = next; } };
}

const prepared: PreparedEvidenceBinding = {
  rawUrl: PROTECTED, snapshotRoute: sanitiseSnapshotUrl(PROTECTED), authReady: READY,
};

async function captured(config: Parameters<typeof mockDriver>[0],
  binding: PreparedEvidenceBinding | null = prepared,
  source = finding(), maximumMs = 2_000) {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-evidence-route-binding-"));
  const fake = mockDriver(config);
  try {
    const store = await createArtifactStore(root);
    const result = await captureIssue(store, LOGIN, source.products,
      source.issue, () => fake.mock, undefined, false, undefined, false, maximumMs, binding ?? undefined);
    return { result, fake, rendered: JSON.stringify(result) };
  } finally { await rm(root, { recursive: true, force: true }); }
}

afterEach(() => vi.restoreAllMocks());

it("loads the sealed original controls and exact route from actual prepared capture artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-sealed-capture-"));
  try {
    const source = idlessFinding();
    const fake = mockDriver({ beforeSnapshot: source.before, afterSnapshot: source.after });
    const result = await captureIssue(await createArtifactStore(root), LOGIN, source.products,
      source.issue, () => fake.mock, undefined, false, "origin", false, 2_000, prepared);
    expect(result.failed).toBe(false);
    const report = { issues: [result.issue], artifacts: result.artifacts } as unknown as TVDoctorReportV1;
    const reportPath = join(root, "report.json");
    const sealed = await loadSealedModalWitness(reportPath, report, result.issue, PROTECTED);
    expect(sealed?.witness).toMatchObject({
      route: sanitiseSnapshotUrl(PROTECTED), modal: [null, "dialog", "Export invoice"],
      source: [null, "button", "Review export"],
    });
    expect(sealed?.witness.originalControls).toHaveLength(2);
    const uiPath = join(root, "evidence", result.issue.id, "ui-excerpt.json");
    const originalBytes = await readFile(uiPath);
    expect(originalBytes.toString()).not.toContain(PROTECTED);
    expect(await loadSealedModalWitness(reportPath, report, result.issue, LOGIN)).toBeNull();
    await writeFile(uiPath, "{}");
    expect(await loadSealedModalWitness(reportPath, report, result.issue, PROTECTED)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("private prepared evidence binding (browser-free)", () => {
  it.each([
    "crash.console-error", "focus.visibility", "layout.viewport-clipping",
    "performance.menu-response", "search.remote-flow",
  ])("accepts an unbound canonical root URL for M7 rule %s without bypassing a witness", async (rule) => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-m7-canonical-evidence-"));
    const target = "https://project.example";
    const fake = mockDriver({ rawUrl: `${target}/` });
    const original = finding().issue;
    const issue: TVDoctorIssue = {
      ...original, id: `${ISSUE}-${rule.replaceAll(".", "-")}`, rule,
      transition: null, evidence: [],
      reproduction: { status: "unavailable", reason: "No portable remote-only replay." },
    };
    try {
      const store = await createArtifactStore(root);
      const result = await captureIssue(store, target,
        { navigation: null, navigationFindings: [], streaming: null, web: null },
        issue, () => fake.mock);
      expect(fake.launch).toHaveBeenCalledWith({
        id: "cli-issue-evidence", launchUri: `${target}/`,
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(result.failed).toBe(false);
      expect(result.issue.rule).toBe(rule);
      expect(result.artifacts.filter((artifact) => artifact.status === "available")).toHaveLength(6);
      expect(result.issue.reproduction.status).toBe("unavailable");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps explicitly approved prepared raw URLs byte-exact even at the root", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-explicit-canonical-gate-"));
    const target = "https://project.example";
    const fake = mockDriver({ rawUrl: `${target}/` });
    const source = finding();
    try {
      const store = await createArtifactStore(root);
      const result = await captureIssue(store, target, source.products, source.issue,
        () => fake.mock, undefined, false, undefined, false, 1_000,
        { rawUrl: target, snapshotRoute: sanitiseSnapshotUrl(`${target}/`) });
      expect(result.failed).toBe(true);
      expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
        reason: expect.stringContaining("evidence-prepared-route-invalid") });
      expect(fake.launch).not.toHaveBeenCalled();
      expect(fake.close).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    ["cross-origin", "https://outsider.example/landing"],
    ["same-origin changed path", "https://project.example/landing"],
  ] as const)("rejects %s initial unbound launch redirects before any evidence action", async (_label, redirected) => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-m7-launch-redirect-"));
    const target = "https://project.example";
    const fake = mockDriver({ rawUrl: redirected });
    const original = finding().issue;
    const issue: TVDoctorIssue = { ...original, rule: "crash.console-error", transition: null,
      reproduction: { status: "unavailable", reason: "Not portable" } };
    try {
      const store = await createArtifactStore(root);
      const result = await captureIssue(store, target,
        { navigation: null, navigationFindings: [], streaming: null, web: null },
        issue, () => fake.mock);
      expect(result.failed).toBe(true);
      expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
        reason: expect.stringContaining("evidence-route-mismatch") });
      expect(fake.press).not.toHaveBeenCalled();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(redirected);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    ["cross-origin assertion", "https://outsider.example/phishing", undefined],
    ["same-origin nested route", "https://project.example/player/settings?tab=captions", undefined],
    ["cross-origin after screenshot", undefined, "https://outsider.example/phishing"],
  ] as const)("guards %s while permitting intentional same-origin stage navigation", async (_label, afterPressUrl, afterScreenshotUrl) => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-m7-stage-provenance-"));
    const target = "https://project.example";
    const fake = mockDriver({
      rawUrl: `${target}/`,
      ...(afterPressUrl === undefined ? {} : { afterPressUrl }),
      ...(afterScreenshotUrl === undefined ? {} : { afterScreenshotUrl }),
    });
    const original = finding().issue;
    const issue: TVDoctorIssue = { ...original, rule: "search.remote-flow", transition: null,
      reproduction: { status: "available", resetStrategy: "reload", confidence: "deterministic",
        originalSequence: [{ key: "DOWN", repeat: 1 }], minimizedSequence: null, artifact: null } };
    try {
      const store = await createArtifactStore(root);
      const result = await captureIssue(store, target,
        { navigation: null, navigationFindings: [], streaming: null, web: null },
        issue, () => fake.mock);
      const legitimate = _label === "same-origin nested route";
      if (afterScreenshotUrl === undefined) expect(fake.press).toHaveBeenCalledOnce();
      else expect(fake.press).not.toHaveBeenCalled();
      expect(result.failed).toBe(!legitimate);
      expect(result.issue.reproduction.status).toBe(legitimate ? "available" : "unavailable");
      if (!legitimate) expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
        reason: expect.stringContaining("evidence-route-mismatch") });
      expect(JSON.stringify(result)).not.toContain("outsider.example");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reproduces a modal Tab escape on the author-approved authenticated destination", async () => {
    const { result, fake, rendered } = await captured({});
    expect(result.failed).toBe(false);
    expect(result.issue.reproduction.status).toBe("available");
    expect(fake.launch).toHaveBeenCalledOnce();
    expect(fake.getByRole).toHaveBeenCalled();
    expect(fake.press.mock.calls.map(([key]) => key)).toEqual(["TAB"]);
    expect(rendered).not.toContain(LOGIN);
    expect(rendered).not.toContain(PROTECTED);
  });

  it.each(["dialog", "alertdialog", "tabpanel"] as const)(
    "honours an authored terminal %s marker without broadening manifest roles", async (role) => {
      const bound: PreparedEvidenceBinding = { ...prepared, authReady: { role, name: "Export invoice" } };
      const { result, fake } = await captured({}, bound);
      expect(result.failed).toBe(false);
      expect(fake.getByRole).toHaveBeenCalledWith(role, expect.objectContaining({
        name: "Export invoice", exact: true, includeHidden: true,
      }));
    },
  );

  it("waits for terminal authored dialog after safe setup, before the final Tab assertion", async () => {
    const source = finding();
    const withSetup = {
      ...source,
      issue: {
        ...source.issue,
        reproduction: source.issue.reproduction.status === "available"
          ? { ...source.issue.reproduction,
            originalSequence: [{ key: "TAB" as const, repeat: 2 }] }
          : source.issue.reproduction,
      },
    };
    const bound: PreparedEvidenceBinding = {
      ...prepared, authReady: { role: "dialog", name: "Invoice editor" },
    };
    const { result, fake } = await captured({ setupCount: 1, hideAuthUntilSetup: true },
      bound, withSetup);
    expect(result.failed).toBe(false);
    expect(fake.press.mock.calls.map(([key]) => key)).toEqual(["TAB", "TAB"]);
    expect(fake.getByRole).toHaveBeenCalledWith("dialog", expect.objectContaining({
      name: "Invoice editor", exact: true,
    }));
  });

  it("rejects redirect without an approved prepared route and bound marker", async () => {
    const { result, fake, rendered } = await captured({}, null, finding(), 350);
    expect(result.failed).toBe(true);
    expect(fake.press).not.toHaveBeenCalled();
    expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-route-mismatch") });
    expect(rendered).not.toContain(PROTECTED);
  });

  it("refuses unapproved, cross-origin and unproven redirected bindings before dispatch", async () => {
    for (const invalid of [
      { ...prepared, rawUrl: "https://outside.example/workspace" },
      { ...prepared, snapshotRoute: sanitiseSnapshotUrl(LOGIN) },
      { rawUrl: PROTECTED, snapshotRoute: sanitiseSnapshotUrl(PROTECTED) },
    ]) {
      const { result, fake, rendered } = await captured({}, invalid);
      expect(result.failed).toBe(true);
      expect(fake.press).not.toHaveBeenCalled();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
        reason: expect.stringContaining("evidence-prepared-route-invalid") });
      expect(rendered).not.toContain(PROTECTED);
    }
  });

  it("rejects a different live same-origin destination or an ambiguous auth marker", async () => {
    const badRoute = await captured({ rawUrl: "https://project.example/another-tenant" });
    expect(badRoute.result.failed).toBe(true);
    expect(badRoute.fake.press).not.toHaveBeenCalled();
    expect(badRoute.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-route-mismatch") });
    const badAuth = await captured({ authCount: 2 });
    expect(badAuth.result.failed).toBe(true);
    expect(badAuth.fake.press).not.toHaveBeenCalled();
    expect(badAuth.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-auth-unproven") });
  });

  it("rejects replacement or missing modal before dispatch, retaining source identity", async () => {
    for (const before of ["replacement", "missing-modal"] as const) {
      const { result, fake } = await captured({ before }, prepared, finding(), 350);
      expect(result.failed).toBe(true);
      expect(fake.press).not.toHaveBeenCalled();
      expect(result.issue.reproduction).toMatchObject({ status: "unavailable" });
    }
  });

  it("requires the original defect to recur, not merely the same action", async () => {
    const fixed = await captured({ after: "repaired" });
    expect(fixed.fake.press).toHaveBeenCalledOnce();
    expect(fixed.result.failed).toBe(true);
    expect(fixed.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-rule-nonrecurrence") });
    const lost = await captured({ after: "null" });
    expect(lost.result.failed).toBe(true);
    expect(lost.result.issue.reproduction.status).toBe("unavailable");
    const routeDrift = await captured({ after: "new-route" });
    expect(routeDrift.result.failed).toBe(true);
  });

  it("accepts only real null-focus recurrence for modal-tab-focus-loss", async () => {
    const source = finding("keyboard.modal-tab-focus-loss");
    const positive = await captured({ after: "null" }, prepared, source);
    expect(positive.result.failed).toBe(false);
    expect(positive.result.issue.reproduction.status).toBe("available");
    const fixed = await captured({ after: "repaired" }, prepared, source);
    expect(fixed.result.failed).toBe(true);
  });

  it("does not reproduce an unbound discovery or echo arbitrary browser exceptions", async () => {
    const source = finding();
    const unbound = await captured({}, prepared, { issue: source.issue,
      products: { navigation: null, navigationFindings: [], streaming: null, web: null } });
    expect(unbound.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-source-unbound") });
    expect(unbound.fake.launch).not.toHaveBeenCalled();
    const failure = await captured({ throwOnPress: true });
    expect(failure.result.failed).toBe(true);
    expect(failure.rendered).not.toContain(SECRET);
    expect(failure.rendered).not.toContain("private.example");
    expect(failure.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-operation-failed") });
  });

  it("honours caller cancellation before starting a browser", async () => {
    const controller = new AbortController();
    controller.abort(new Error(SECRET));
    const interrupted = await captured({}, { ...prepared, signal: controller.signal });
    expect(interrupted.result.failed).toBe(true);
    expect(interrupted.fake.launch).not.toHaveBeenCalled();
    expect(interrupted.result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-interrupted") });
    expect(interrupted.rendered).not.toContain(SECRET);
  });

  it("keeps a parent cancellation typed and private while launch is pending", async () => {
    let began!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { began = resolve; });
    const launchGate = new Promise<void>((resolve) => { release = resolve; });
    const controller = new AbortController();
    const resultPromise = captured({ onLaunch: began, launchGate },
      { ...prepared, signal: controller.signal });
    await ready;
    controller.abort(new Error(SECRET));
    const { result, fake, rendered } = await resultPromise;
    release();
    expect(result.failed).toBe(true);
    expect(fake.press).not.toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalledOnce();
    expect(result.issue.reproduction).toMatchObject({ status: "unavailable",
      reason: expect.stringContaining("evidence-interrupted") });
    expect(rendered).not.toContain(SECRET);
  });
});

describe("original modal ancestry and rule-specific pure evidence", () => {
  it("rejects identical focus outside its source modal and a same-ID semantic replacement", () => {
    const { issue, products } = finding();
    const source = sourceModalWitness(issue, products);
    expect(source).not.toBeNull();
    if (source === null) return;
    expect(modalCheckpoint(state("before"), source)).not.toBeNull();
    expect(modalCheckpoint(state("replacement"), source)).toBeNull();
    expect(modalCheckpoint(state("missing-modal"), source)).toBeNull();
    expect(modalRecurrenceReason(issue, source, state("before"), state("escaped"), {
      key: "TAB", outcome: "applied", timing: { inputSentAtMs: 1 },
    })).toBeNull();
  });

  it("modal-open recurrence requires the original newly opened dialog and retained opener", () => {
    const opener = node("open-preferences", "button", "Open preferences", true);
    const before: StateSnapshot = { ...state("before"),
      uiTree: availableObservation([opener]),
      focusedElement: availableObservation({ stableId: "open-preferences", role: "button", name: "Open preferences" }),
    };
    const modal = node("preferences-modal", "dialog", "Preferences", false,
      [node("modal-choice", "button", "Choice")], true);
    const after = { ...before, uiTree: availableObservation([opener, modal]) };
    const source = {
      opener: { stableId: "open-preferences", role: "button" as const, name: "Open preferences" },
      modal: { stableId: "preferences-modal", role: "dialog" as const, name: "Preferences" },
    };
    const action = { key: "SELECT" as const, outcome: "applied" as const, timing: { inputSentAtMs: 1 } };
    expect(modalOpenRecurrenceReason(before, after, action, source)).toBeNull();
    const replaced = { ...after, uiTree: availableObservation([opener,
      { ...modal, name: "Replacement modal" }]) };
    expect(modalOpenRecurrenceReason(before, replaced, action, source)).not.toBeNull();
    const alreadyOpen = { ...before, uiTree: availableObservation([opener, modal]) };
    expect(modalOpenRecurrenceReason(alreadyOpen, after, action, source)).not.toBeNull();
  });
});

describe("fresh modal-open source identity integration", () => {
  it("publishes only fresh evidence for the original opener and newly opened modal", async () => {
    const opener = node("open-preferences", "button", "Open menu", true);
    const nav = node("primary-navigation", "navigation", "Main navigation", false, [opener]);
    const modal = node("preferences-modal", "dialog", "Preferences", false,
      [node("save-preferences", "button", "Save")], true);
    const before: StateSnapshot = {
      ...state("before"),
      focusedElement: availableObservation({ stableId: "open-preferences", role: "button", name: "Open menu" }),
      uiTree: availableObservation([nav]),
    };
    const expected = { ...before, uiTree: availableObservation([nav, modal]) };
    const original = finding().issue;
    const modalOpen: TVDoctorIssue = {
      ...original,
      rule: "keyboard.modal-open-focus-not-transferred",
      transition: { fromElement: "open-preferences", action: "SELECT",
        expectedElement: "preferences-modal", observedElement: "open-preferences" },
      evidence: [
        { kind: "deterministic-failure", summary: "Focus remained on original opener.",
          source: "unit", artifact: null },
        { kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1",
          summary: JSON.stringify({
            modal: { stableId: "preferences-modal", role: "dialog", name: "Preferences" },
            opener: { stableId: "open-preferences", role: "button", name: "Open menu" },
          }), artifact: null },
      ],
      reproduction: { status: "available", resetStrategy: "reload", confidence: "deterministic",
        originalSequence: [{ key: "SELECT", repeat: 1 }], minimizedSequence: null, artifact: null },
    };
    for (const replacement of [false, true]) {
      const root = await mkdtemp(join(tmpdir(), "tvdoctor-modal-open-evidence-"));
      let applied = false;
      const press = vi.fn(async (key: RemoteKey) => {
        applied = true;
        return { key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } };
      });
      const page = { url: () => PROTECTED,
        getByRole: () => ({ count: async () => 1, isVisible: async () => true }),
        screenshot: async () => Uint8Array.from([1]),
      };
      const driver = {
        launch: async () => { applied = false; }, press,
        snapshot: async () => applied
          ? (replacement ? { ...expected, uiTree: availableObservation([nav,
            { ...modal, name: "Replacement modal" }]) } : expected)
          : before,
        getPage: () => page,
        getLogs: async () => [], close: async () => undefined,
      } as unknown as PlaywrightWebDriver;
      try {
        const store = await createArtifactStore(root);
        const result = await captureIssue(store, LOGIN,
          { navigation: null, navigationFindings: [], streaming: null, web: null },
          modalOpen, () => driver, undefined, false, undefined, false, 2_000, prepared);
        expect(press).toHaveBeenCalledTimes(1);
        expect(result.failed).toBe(replacement);
        expect(result.issue.reproduction.status).toBe(replacement ? "unavailable" : "available");
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
});

type SemanticStage = "source" | "escaped" | "retained" | "lost";
interface SemanticMutation {
  readonly route?: string;
  readonly modalName?: string;
  readonly modalRole?: "dialog" | "alertdialog";
  readonly modalId?: string | null;
  readonly sourceName?: string;
  readonly sourceId?: string | null;
  readonly parentName?: string;
  readonly innerGroupName?: string;
  readonly replaceControl?: boolean;
  readonly duplicateSource?: boolean;
  readonly duplicateDestination?: boolean;
  readonly destinationRole?: "link" | "button";
  readonly siblingModal?: boolean;
  readonly nestedModal?: boolean;
  readonly anonymousWrapper?: boolean;
  readonly truncated?: boolean;
  readonly unknownCoverage?: boolean;
}

/** Framework-like React snapshots: the modal, its source button and its
 * destination link are intentionally all ID-less, but have unique accessible
 * identities and explicit complete-tree metadata. */
function semanticSnapshot(phase: SemanticStage, mutation: SemanticMutation = {}): StateSnapshot {
  const sourceFocused = phase === "source" || phase === "retained";
  const escaped = phase === "escaped";
  const source = { ...node("", "button", mutation.sourceName ?? "Review export", sourceFocused),
    stableId: mutation.sourceId ?? null };
  const retainedControls: UiNodeSnapshot[] = [source, {
    ...node("", "button", mutation.replaceControl ? "Discard invoice" : "Cancel export"), stableId: null,
  }];
  const group = { ...node("", "group", mutation.innerGroupName ?? "Export actions",
    false, mutation.anonymousWrapper
      ? [{ ...node("", "", "", false, retainedControls), role: null, name: null, stableId: null }]
      : retainedControls), stableId: null };
  const modal = { ...node("", mutation.modalRole ?? "dialog", mutation.modalName ?? "Export invoice",
    false, [group], true), stableId: mutation.modalId ?? null };
  const link = { ...node("", mutation.destinationRole ?? "link", "Invoices", escaped), stableId: null };
  const children: UiNodeSnapshot[] = [modal, link];
  if (mutation.duplicateSource) children.push({ ...source, focused: false });
  if (mutation.duplicateDestination) children.push({ ...link, focused: false });
  if (mutation.siblingModal) children.push({ ...modal, focused: false });
  if (mutation.nestedModal) {
    children[0] = { ...modal, children: [...modal.children,
      { ...node("", "dialog", "Nested export", false, [], true), stableId: null }] };
  }
  const region = { ...node("", "region", mutation.parentName ?? "Invoice workspace",
    false, children), stableId: null };
  const snapshot = {
    capturedAt: "2026-11-24T23:00:00.000Z",
    location: availableObservation(sanitiseSnapshotUrl(mutation.route ?? PROTECTED)),
    focusedElement: availableObservation(phase === "lost" ? null : sourceFocused
      ? { ...(mutation.sourceId ? { stableId: mutation.sourceId } : {}), role: "button", name: mutation.sourceName ?? "Review export" }
      : { role: mutation.destinationRole ?? "link", name: "Invoices" }),
    uiTree: availableObservation([region]),
    ...(mutation.unknownCoverage ? {} : {
      uiTreeMetadata: { status: "available", value: { truncated: mutation.truncated ?? false } },
    }),
  };
  return snapshot as StateSnapshot;
}

function idlessFinding(before = semanticSnapshot("source"), after = semanticSnapshot("escaped"), ids: SemanticMutation = {}) {
  const base = finding();
  const issue: TVDoctorIssue = {
    ...base.issue,
    transition: { fromElement: ids.sourceId ?? "Review export", action: "TAB",
      expectedElement: ids.modalId ?? "Export invoice", observedElement: "Invoices" },
  };
  const actionResult = { key: "TAB" as const, outcome: "applied" as const,
    timing: { inputSentAtMs: 1 } };
  const navigation = { graph: { actions: [{
    id: "original-react-action", key: "TAB", beforeSnapshot: before,
    afterSnapshot: after, actionResult,
  }] } } as unknown as NonNullable<AuditRunProducts["navigation"]>;
  const navigationFindings = [{ issue, source: { actionAttemptId: "original-react-action" } }];
  return {
    issue, products: { navigation,
      navigationFindings: navigationFindings as unknown as AuditRunProducts["navigationFindings"],
      streaming: null, web: null } as AuditRunProducts,
    before, after, actionResult,
  };
}

describe("ID-less framework modal escape: strict semantic source provenance", () => {
  it.each([{ modalId: "export-modal" }, { sourceId: "review-button" }])(
    "binds mixed identity %j and refuses changed identity or incomplete evidence", (ids) => {
      const source = idlessFinding(semanticSnapshot("source", ids), semanticSnapshot("escaped", ids), ids);
      const witness = sourceModalWitness(source.issue, source.products);
      expect(witness).not.toBeNull();
      if (witness === null) return;
      expect(modalCheckpoint(source.before, witness)).not.toBeNull();
      expect(modalRecurrenceReason(source.issue, witness, source.before, source.after, source.actionResult)).toBeNull();
      for (const mutation of [
        { modalId: null, sourceId: null }, { modalId: "different-modal", sourceId: "different-source" },
        { unknownCoverage: true }, { truncated: true }, { replaceControl: true },
        { duplicateSource: true }, { innerGroupName: "Changed group" }, { parentName: "Changed parent" },
        { route: "https://project.example/wrong" }, { sourceName: "Changed source" },
      ]) {
        expect(modalCheckpoint(semanticSnapshot("source", { ...ids, ...mutation }), witness)).toBeNull();
        expect(modalRecurrenceReason(source.issue, witness, source.before,
          semanticSnapshot("escaped", { ...ids, ...mutation }), source.actionResult)).not.toBeNull();
      }
    });
  it("accepts the unique original React-style semantic modal source and exactly recurring Tab escape", async () => {
    const source = idlessFinding();
    const witness = sourceModalWitness(source.issue, source.products);
    expect(witness).not.toBeNull();
    if (witness === null) return;
    expect(witness.modal).toEqual([null, "dialog", "Export invoice"]);
    expect(witness.source).toEqual([null, "button", "Review export"]);
    expect(witness.ancestors).toEqual([[null, "region", "Invoice workspace"]]);
    expect(modalCheckpoint(source.before, witness)).not.toBeNull();
    expect(modalRecurrenceReason(source.issue, witness,
      semanticSnapshot("source"), semanticSnapshot("escaped"), source.actionResult)).toBeNull();
    const { result, fake } = await captured({
      beforeSnapshot: semanticSnapshot("source"), afterSnapshot: semanticSnapshot("escaped"),
    }, prepared, source);
    expect(fake.press.mock.calls.map(([key]) => key)).toEqual(["TAB"]);
    expect(result.failed).toBe(false);
    expect(result.issue.reproduction.status).toBe("available");
  });

  it("ignores anonymous React layout wrappers while retaining named semantic ancestry", () => {
    const source = idlessFinding();
    const witness = sourceModalWitness(source.issue, source.products);
    expect(witness).not.toBeNull();
    if (witness === null) return;
    expect(modalCheckpoint(semanticSnapshot("source", { anonymousWrapper: true }), witness)).not.toBeNull();
    expect(modalRecurrenceReason(source.issue, witness,
      semanticSnapshot("source", { anonymousWrapper: true }),
      semanticSnapshot("escaped", { anonymousWrapper: true }), source.actionResult)).toBeNull();
  });

  it.each([
    ["replacement dialog name", { modalName: "Delete invoice" }],
    ["replacement dialog role", { modalRole: "alertdialog" }],
    ["same-named dialog with replaced original control", { replaceControl: true }],
    ["ambiguous duplicate source", { duplicateSource: true }],
    ["ambiguous sibling dialog", { siblingModal: true }],
    ["nested active dialog", { nestedModal: true }],
    ["changed outer named ancestry", { parentName: "Billing workspace" }],
    ["changed inner named source ancestry", { innerGroupName: "Wrong export actions" }],
    ["different protected route", { route: "https://project.example/workspace/another" }],
    ["truncated UI tree", { truncated: true }],
    ["missing completeness metadata", { unknownCoverage: true }],
    ["partial ID on the source", { sourceId: "new-source-id" }],
    ["partial ID on the dialog", { modalId: "new-modal-id" }],
  ] as const)("refuses fresh pre-assertion checkpoint for %s", (_description, mutation) => {
    const source = idlessFinding();
    const witness = sourceModalWitness(source.issue, source.products);
    expect(witness).not.toBeNull();
    if (witness === null) return;
    expect(modalCheckpoint(semanticSnapshot("source", mutation), witness)).toBeNull();
  });

  it.each([
    ["replaced original focusable control", { replaceControl: true }],
    ["duplicate post-action link", { duplicateDestination: true }],
    ["different post-action role with the same label", { destinationRole: "button" }],
    ["duplicate source preserved elsewhere", { duplicateSource: true }],
    ["second sibling modal", { siblingModal: true }],
    ["nested modal", { nestedModal: true }],
    ["modal moved into other named parent", { parentName: "Other workspace" }],
    ["source moved under a renamed named group", { innerGroupName: "Changed controls" }],
    ["modal role replaced", { modalRole: "alertdialog" }],
    ["different route", { route: "https://project.example/another" }],
  ] as const)("refuses unrelated or replaced post-action evidence for %s", (_description, mutation) => {
    const source = idlessFinding();
    const witness = sourceModalWitness(source.issue, source.products);
    expect(witness).not.toBeNull();
    if (witness === null) return;
    expect(modalRecurrenceReason(source.issue, witness,
      semanticSnapshot("source"), semanticSnapshot("escaped", mutation), source.actionResult)).not.toBeNull();
  });

  it("does not call an ID-less repaired modal or denied Tab a fresh escape", () => {
    const source = idlessFinding();
    const witness = sourceModalWitness(source.issue, source.products);
    expect(witness).not.toBeNull();
    if (witness === null) return;
    expect(modalRecurrenceReason(source.issue, witness,
      semanticSnapshot("source"), semanticSnapshot("retained"), source.actionResult)).not.toBeNull();
    expect(modalRecurrenceReason(source.issue, witness,
      semanticSnapshot("source"), semanticSnapshot("escaped"), {
        key: "TAB", outcome: "failed", timing: { inputSentAtMs: 1 },
      })).not.toBeNull();
  });

  it("does not bind original discoveries with ambiguous, replaced, incomplete or wrong-action provenance", () => {
    for (const original of [
      idlessFinding(semanticSnapshot("source", { duplicateSource: true })),
      idlessFinding(semanticSnapshot("source", { siblingModal: true })),
      idlessFinding(semanticSnapshot("source", { modalId: "partially-authored" })),
      idlessFinding(semanticSnapshot("source", { truncated: true })),
      idlessFinding(semanticSnapshot("source", { unknownCoverage: true })),
      idlessFinding(semanticSnapshot("source"), semanticSnapshot("escaped", { replaceControl: true })),
      idlessFinding(semanticSnapshot("source"), semanticSnapshot("escaped", { route: "https://project.example/wrong" })),
    ]) {
      expect(sourceModalWitness(original.issue, original.products)).toBeNull();
    }
    const source = idlessFinding();
    expect(sourceModalWitness({ ...source.issue,
      confidence: "heuristic" }, source.products)).toBeNull();
    expect(sourceModalWitness({ ...source.issue,
      evidence: [] }, source.products)).toBeNull();
    const unrelated = [{ issue: source.issue, source: { actionAttemptId: "unrelated-action" } }];
    const wrongFinding = { ...source.products,
      navigationFindings: unrelated as unknown as AuditRunProducts["navigationFindings"] };
    expect(sourceModalWitness(source.issue, wrongFinding)).toBeNull();
    const repeatedFindings = { ...source.products,
      navigationFindings: [...source.products.navigationFindings,
        ...source.products.navigationFindings] };
    expect(sourceModalWitness(source.issue, repeatedFindings)).toBeNull();
    const navigation = source.products.navigation;
    if (navigation === null) throw new Error("Fixture must contain its original navigation graph.");
    const duplicateActionGraph = { ...source.products,
      navigation: { ...navigation,
        graph: { ...navigation.graph,
          actions: [...navigation.graph.actions, ...navigation.graph.actions] } },
    };
    expect(sourceModalWitness(source.issue, duplicateActionGraph)).toBeNull();
    const transition = source.issue.transition;
    if (transition === null) throw new Error("Fixture must contain its original Tab action.");
    const wrongAction: TVDoctorIssue = { ...source.issue,
      transition: { ...transition, action: "SHIFT_TAB" } };
    expect(sourceModalWitness(wrongAction, source.products)).toBeNull();
  });
});
