import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { availableObservation, type ActionResult, type RemoteKey,
  type StateSnapshot, type TVDoctorIssue, type UiNodeSnapshot } from "@tvdoctor/protocol";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { createArtifactStore } from "@tvdoctor/reporters";
import type { AuditRunProducts } from "../src/node-audit-contracts.js";
import { captureIssue } from "../src/node-audit-evidence.js";

const TARGET = "http://127.0.0.1:4173/app/invoices";
const SECRET = "PRIVATE_NEXT_AUTH_SESSION_AND_CUSTOMER_DATA";
const PRODUCTS: AuditRunProducts = {
  navigation: null, navigationFindings: [], streaming: null, web: null,
};
const ISSUE_ID = "TVDOCTOR-NAV-MARKETAUTH00000000000000001";

function modalIssue(): TVDoctorIssue {
  return {
    id: ISSUE_ID, rule: "keyboard.modal-focus-escape", title: "Invoice modal focus escaped",
    description: "Focus escaped the open invoice dialog on Tab.", severity: "high",
    confidence: "deterministic", pack: "navigation", screen: "invoices",
    expected: "Focus remains inside invoice dialog.", observed: "Focus moved outside.",
    transition: {
      fromElement: "invoice-field", action: "TAB",
      expectedElement: "invoice-dialog", observedElement: "outside-modal",
    },
    evidence: [{ kind: "deterministic-failure", summary: "Tab left retained modal",
      source: "original discovery", artifact: null }],
    reproduction: { status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
      confidence: "deterministic", artifact: null },
  };
}

function node(focus: string, options: { focused?: boolean; name?: string; noStableId?: boolean } = {}): UiNodeSnapshot {
  return {
    stableId: options.noStableId === true ? null : focus, role: "textbox", name: options.name ?? "Invoice reference",
    text: options.name ?? "Invoice reference", bounds: { x: 10, y: 10, width: 150, height: 30 },
    visible: true, enabled: true, focusable: true, focused: options.focused ?? true,
    modal: false, selectionState: null, valueNow: null, children: [],
  };
}

function snapshot(options: {
  focus?: string; location?: string; duplicate?: boolean; missingFocus?: boolean;
  name?: string; noStableId?: boolean; after?: boolean;
} = {}): StateSnapshot & { readonly uiTreeMetadata: ReturnType<typeof availableObservation<{ truncated: false; nodeCount: number }>> } {
  const focus = options.focus ?? (options.after ? "outside-modal" : "invoice-field");
  const focusedNode = node(focus, {
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.noStableId === undefined ? {} : { noStableId: options.noStableId }),
  });
  const sourceNode = options.after ? node("invoice-field", {
    focused: false, ...(options.noStableId ? { noStableId: true, name: "Review export" } : {}),
  }) : focusedNode;
  return {
    capturedAt: "2026-11-01T00:00:00.000Z",
    location: availableObservation(options.location ?? TARGET),
    uiTreeMetadata: availableObservation({ truncated: false, nodeCount: 2 + Number(!!options.after) + Number(!!options.duplicate) }),
    focusedElement: availableObservation(options.missingFocus
      ? null : { ...(options.noStableId ? {} : { stableId: focus }), role: "textbox",
        name: options.name ?? "Invoice reference" }),
    uiTree: availableObservation([{
      ...node("invoice-dialog"), role: "dialog", name: "Invoice editor", focused: false,
      focusable: false, modal: true, children: [
        sourceNode,
        ...(options.duplicate ? [{ ...sourceNode }] : []),
      ],
    }, ...(options.after ? [focusedNode] : [])]),
  };
}

function driver(options: {
  initialDelay?: number; neverReady?: boolean; changedRoute?: boolean; duplicate?: boolean;
  changeAfterScreenshot?: boolean; renameAfterScreenshot?: boolean; noStableId?: boolean;
}) {
  let snapshots = 0;
  let asserted = false;
  let screenshotted = false;
  let location = TARGET;
  const press = vi.fn(async (key: RemoteKey): Promise<ActionResult> => {
    asserted = true;
    return { key, outcome: "applied", timing: { inputSentAtMs: 1 } };
  });
  const screenshot = vi.fn(async () => {
    screenshotted = true;
    return Uint8Array.from([1, 2, 3, 4]);
  });
  const takeSnapshot = vi.fn(async (): Promise<StateSnapshot> => {
    snapshots++;
    if (asserted) return snapshot({ after: true, name: "Outside modal",
      ...(options.noStableId ? { noStableId: true } : {}) });
    if (options.changedRoute) {
      location = "http://127.0.0.1:4173/login";
      return snapshot({ location });
    }
    if (options.neverReady || snapshots <= (options.initialDelay ?? 0)) {
      return snapshot({ missingFocus: true, focus: "pending-hydration" });
    }
    return snapshot({
      ...(options.noStableId ? { noStableId: true, name: "Review export", focus: "Review export" } : {}),
      ...(options.duplicate === undefined ? {} : { duplicate: options.duplicate }),
      ...(options.renameAfterScreenshot && screenshotted ? { name: "Different client" } : {}),
      ...(options.changeAfterScreenshot && screenshotted
        ? { focus: "changed-after-screenshot", name: "Different client" } : {}),
    });
  });
  const close = vi.fn(async () => undefined);
  const mock = {
    launch: vi.fn(async () => { snapshots = 0; asserted = false; screenshotted = false; location = TARGET; }),
    press,
    snapshot: takeSnapshot,
    getPage: () => ({ url: () => location, screenshot }),
    getLogs: vi.fn(async () => []),
    close,
  } as unknown as PlaywrightWebDriver;
  return { mock, press, screenshot, takeSnapshot, close };
}

afterEach(() => vi.restoreAllMocks());

describe("fresh source-proven modal evidence hydration readiness", () => {
  async function capture(config: Parameters<typeof driver>[0], timeoutMs = 5_000,
    sourceIssue: TVDoctorIssue = modalIssue()) {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-focus-ready-"));
    const mock = driver(config);
    try {
      const store = await createArtifactStore(root);
      const sourceFocus = sourceIssue.transition?.fromElement ?? "invoice-field";
      const original = snapshot({ focus: sourceFocus, ...(config.noStableId ? { noStableId: true, name: "Review export" } : {}) });
      const sourceAfter = snapshot({ after: true, name: "Outside modal",
        ...(config.noStableId ? { noStableId: true } : {}) });
      const products: AuditRunProducts = sourceIssue.rule === "keyboard.modal-focus-escape"
        ? {
          ...PRODUCTS,
          navigation: { graph: { actions: [{
            id: "source-action", key: "TAB", beforeSnapshot: original,
            afterSnapshot: sourceAfter,
            actionResult: { key: "TAB", outcome: "applied", timing: { inputSentAtMs: 1 } },
          }] } } as unknown as NonNullable<AuditRunProducts["navigation"]>,
          navigationFindings: [{ issue: sourceIssue, source: {
            actionAttemptId: "source-action",
          } }] as unknown as AuditRunProducts["navigationFindings"],
        } : PRODUCTS;
      const result = await captureIssue(store, TARGET, products,
        sourceIssue, () => mock.mock, undefined, true, undefined, false, timeoutMs);
      const evidence = await readFile(join(root, "evidence", ISSUE_ID, "navigation-path.json"), "utf8");
      return { result, mock, evidence };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("waits through async Next hydration for two stable exact focus witnesses before one Tab", async () => {
    const { result, mock, evidence } = await capture({ initialDelay: 3 });
    expect(result.failed).toBe(false);
    expect(result.replay).not.toBeNull();
    expect(result.issue.reproduction.status).toBe("available");
    expect(mock.press.mock.calls.map(([key]) => key)).toEqual(["TAB"]);
    expect(mock.takeSnapshot.mock.calls.length).toBeGreaterThanOrEqual(7);
    expect(evidence).toContain("TAB");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("accepts a uniquely focused ID-less button without mistaking null versus omitted stableId for drift", async () => {
    const source = modalIssue();
    const idless: TVDoctorIssue = { ...source,
      transition: { fromElement: "Review export", action: "TAB",
        expectedElement: "invoice-dialog", observedElement: "Outside modal" } };
    const { result, mock } = await capture({ noStableId: true, initialDelay: 1 }, 5_000, idless);
    expect(result.failed).toBe(false);
    expect(result.replay).not.toBeNull();
    expect(result.issue.reproduction.status).toBe("available");
    expect(mock.press.mock.calls.map(([key]) => key)).toEqual(["TAB"]);
  });

  it("withholds action when original focus never becomes ready inside bounded wait", async () => {
    const started = performance.now();
    const { result, mock } = await capture({ neverReady: true }, 340);
    expect(result.failed).toBe(true);
    expect(result.replay).toBeNull();
    expect(result.issue.reproduction.status).toBe("unavailable");
    expect(mock.press).not.toHaveBeenCalled();
    expect(mock.screenshot).not.toHaveBeenCalled();
    expect(performance.now() - started).toBeLessThan(2_500);
  });

  it.each([
    ["changed protected route", { changedRoute: true }],
    ["duplicate stable-id focus", { duplicate: true }],
    ["focus moved after screenshot", { changeAfterScreenshot: true }],
    ["same-id changed semantic focus", { renameAfterScreenshot: true }],
  ])("fails closed for %s without executing the assertion", async (_label, config) => {
    const { result, mock } = await capture(config, 370);
    expect(result.failed).toBe(true);
    expect(result.replay).toBeNull();
    expect(result.issue.reproduction.status).toBe("unavailable");
    expect(mock.press).not.toHaveBeenCalled();
    const output = JSON.stringify(result);
    expect(output).not.toContain(TARGET);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain("Different client");
  });

  it("does not add readiness polling to unrelated deterministic findings", async () => {
    const issue = { ...modalIssue(), rule: "remote.self-loop" };
    const { result, mock } = await capture({}, 500, issue);
    expect(result.failed).toBe(false);
    expect(mock.press).toHaveBeenCalledTimes(1);
    expect(mock.takeSnapshot).toHaveBeenCalledTimes(2);
  });
});
