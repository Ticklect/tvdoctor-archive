import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  availableObservation,
  type ActionResult,
  type StateSnapshot,
  type UiNodeSnapshot,
  type TVDoctorDriver,
  type TVDoctorIssue,
} from "@tvdoctor/protocol";
import { sanitiseSnapshotUrl, type PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { keyboardActionsForState, safeKeyboardDriver } from "../src/keyboard-actions.js";
import { createSafeExplorationDriver, idlessFocusedSafeLink } from "../src/node-audit-navigation.js";
import { createSafeLinkNavigationDriver } from "../src/web-safe-link-runtime.js";

const observerFactory = vi.hoisted(() => vi.fn());
vi.mock("@tvdoctor/driver-web", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tvdoctor/driver-web")>(),
  observeSafeFocusedLinkDocumentFailure: observerFactory,
}));

const URL = "http://127.0.0.1:4173/workspace";
const NAME = "Read documentation";
const allowed: ActionResult = { key: "SELECT", outcome: "applied", timing: { inputSentAtMs: 1 } };
function link(overrides: Partial<UiNodeSnapshot> = {}): UiNodeSnapshot {
  return {
    stableId: null, role: "link", name: NAME, text: NAME, bounds: null,
    visible: true, enabled: true, focusable: true, focused: true,
    modal: false, selectionState: null, valueNow: null, children: [],
    ...overrides,
  };
}
function parent(children: readonly UiNodeSnapshot[], overrides: Partial<UiNodeSnapshot> = {}): UiNodeSnapshot {
  return {
    stableId: "navigation", role: "navigation", name: "Primary", text: null,
    bounds: null, visible: true, enabled: true, focusable: false,
    focused: false, modal: false, selectionState: null, valueNow: null,
    children, ...overrides,
  };
}
function snap(options: {
  readonly children?: readonly UiNodeSnapshot[];
  readonly truncate?: boolean;
  readonly missingMetadata?: boolean;
  readonly focus?: { readonly role?: string; readonly name?: string; readonly stableId?: string } | null;
  readonly location?: string;
} = {}): StateSnapshot {
  const snapshot = {
    capturedAt: "2026-11-02T00:00:00Z",
    location: availableObservation(sanitiseSnapshotUrl(options.location ?? URL)),
    focusedElement: availableObservation(options.focus === undefined
      ? { role: "link", name: NAME } : options.focus),
    uiTree: availableObservation(options.children ?? [parent([link()])]),
    ...(!options.missingMetadata ? {
      uiTreeMetadata: availableObservation({ truncated: options.truncate ?? false }),
    } : {}),
  };
  return snapshot;
}

interface Harness {
  readonly browser: PlaywrightWebDriver;
  readonly pressed: ReturnType<typeof vi.fn>;
  readonly issues: TVDoctorIssue[];
  readonly page: {
    isClosed(): boolean;
    url(): string;
    evaluateHandle: ReturnType<typeof vi.fn>;
  };
  readonly live: { href: string; name: string; parents: string }[];
  setSnapshots(values: StateSnapshot[]): void;
  setRawUrl(url: string): void;
  changeRawAfterSnapshot(index: number, url: string): void;
}
function harness(): Harness {
  let snapshots = [snap()];
  let index = 0;
  let rawUrl = URL;
  let rawDrift: { readonly index: number; readonly url: string } | null = null;
  const live = [
    { href: "/guide", name: NAME, parents: "nav/body" },
    { href: "/guide", name: NAME, parents: "nav/body" },
  ];
  let liveIndex = 0;
  const dispose = vi.fn(async () => undefined);
  const page = {
    isClosed: () => false, url: () => rawUrl,
    evaluateHandle: vi.fn(async () => ({
      evaluate: vi.fn(async () => live[Math.min(liveIndex++, live.length - 1)] ?? null),
      dispose,
    })),
  };
  const pressed = vi.fn(async () => allowed);
  const browser = {
    snapshot: vi.fn(async () => {
      const ordinal = index++;
      const result = snapshots[Math.min(ordinal, snapshots.length - 1)];
      if (rawDrift?.index === ordinal) rawUrl = rawDrift.url;
      return result;
    }),
    getPage: () => page,
    press: pressed,
    capabilities: async () => new Set(),
    reset: async () => undefined,
  } as unknown as PlaywrightWebDriver;
  const issues: TVDoctorIssue[] = [];
  return {
    browser, page, live, pressed, issues,
    setSnapshots: (values) => { snapshots = values; index = 0; liveIndex = 0; rawDrift = null; },
    setRawUrl: (url) => { rawUrl = url; },
    changeRawAfterSnapshot: (snapshotIndex, url) => {
      rawDrift = { index: snapshotIndex, url };
    },
  };
}
function wrapper(h: Harness): TVDoctorDriver {
  const deny = vi.fn(async (): Promise<ActionResult> => ({
    ...allowed, outcome: "unsupported",
  }));
  const safeKeyboard: TVDoctorDriver = {
    capabilities: async () => new Set(),
    snapshot: async () => snap(),
    press: deny,
  };
  const policyDriver = createSafeExplorationDriver(h.browser);
  return createSafeLinkNavigationDriver({
    browser: h.browser, safeKeyboard, policyDriver, issues: h.issues,
  });
}

beforeEach(() => {
  observerFactory.mockReset();
  observerFactory.mockImplementation(async () => ({
    finish: () => ({
      rule: "web.safe-link-document-failure", classification: "review", severity: "high",
      sourceStableId: "link-private-hash", action: "SELECT", status: 404,
      evidence: "main-frame-get-document-http-error", reproduction: "unavailable",
    }),
    dispose: vi.fn(),
  }));
});

describe("strict opt-in ID-less safe-link policy", () => {
  it("offers SELECT only for a complete, unique, visible focused ID-less link", async () => {
    const good = snap();
    expect(idlessFocusedSafeLink(good)).not.toBeNull();
    expect(keyboardActionsForState(good)).toEqual(["TAB", "SHIFT_TAB"]);
    expect(keyboardActionsForState(good, { safeLinks: true }))
      .toEqual(["TAB", "SHIFT_TAB", "SELECT"]);
    const browser = harness();
    const normal = createSafeExplorationDriver(browser.browser);
    expect((await normal.press("SELECT")).outcome).toBe("unsupported");
    expect((await safeKeyboardDriver(normal).press("SELECT")).outcome).toBe("unsupported");
    expect(browser.pressed).not.toHaveBeenCalled();
  });

  it.each([
    ["duplicate accessible names", snap({ children: [parent([link(), link({ focused: false })])] })],
    ["duplicate focused controls", snap({ children: [parent([link(), link()])] })],
    ["truncated UI tree", snap({ truncate: true })],
    ["missing completeness proof", snap({ missingMetadata: true })],
    ["hidden", snap({ children: [parent([link({ visible: false })])] })],
    ["disabled", snap({ children: [parent([link({ enabled: false })])] })],
    ["wrong focus role", snap({ focus: { role: "button", name: NAME } })],
    ["missing focus name", snap({ focus: { role: "link" } })],
    ["IDful source", snap({ children: [parent([link({ stableId: "guide" })])] })],
    ["renamed source", snap({ children: [parent([link({ name: "Different" })])] })],
    ["unsafe source text", snap({ focus: { role: "link", name: "Delete account" },
      children: [parent([link({ name: "Delete account", text: "Delete account" })])] })],
    ["unsafe parent navigation context", snap({ children: [parent([link()], {
      name: "Billing and payments", text: null,
    })] })],
    ["modal ancestor", snap({ children: [parent([link()], { role: "dialog", modal: true })] })],
    ["form ancestor", snap({ children: [parent([link()], { role: "form" })] })],
    ["hidden ancestor", snap({ children: [parent([link()], { visible: false })] })],
  ])("does not offer Enter for %s", (_, source) => {
    expect(idlessFocusedSafeLink(source)).toBeNull();
    expect(keyboardActionsForState(source, { safeLinks: true })).not.toContain("SELECT");
  });

  it("uses the live observer and physically pinned anchor; reports only REVIEW", async () => {
    const h = harness();
    expect(snap().location).toEqual(availableObservation(sanitiseSnapshotUrl(URL)));
    expect(sanitiseSnapshotUrl(URL)).not.toBe(URL);
    const result = await wrapper(h).press("SELECT");
    expect(result.outcome).toBe("applied");
    expect(observerFactory).toHaveBeenCalledOnce();
    expect(h.pressed).toHaveBeenCalledExactlyOnceWith("SELECT", undefined);
    expect(h.issues).toHaveLength(1);
    expect(h.issues[0]).toMatchObject({
      confidence: "heuristic", transition: null,
      reproduction: { status: "unavailable" },
    });
    expect(JSON.stringify(h.issues)).not.toContain(URL);
    expect(JSON.stringify(h.issues)).not.toContain("/guide");
    expect(JSON.stringify(h.issues)).not.toContain(NAME);
  });

  it.each([
    ["initial source snapshot", 0, URL + "#quiet-anchor"],
    ["nested pre-action snapshot", 1, URL + "#quiet-anchor"],
    ["recheck snapshot after observer arms", 2, URL + "#quiet-anchor"],
    ["different raw path during recheck", 2, URL + "/other"],
    ["changed query during recheck", 2, URL + "?session=PRIVATE"],
  ])("rejects raw URL drift after %s even if the route snapshot may not change", async (_, step, destination) => {
    const h = harness();
    const expected = sanitiseSnapshotUrl(URL);
    if (destination.includes("#quiet-anchor")) {
      // Ordinary fragment anchors are intentionally removed by the sanitizer;
      // these must still be detected using raw URL equality kept in memory.
      expect(sanitiseSnapshotUrl(destination)).toBe(expected);
    }
    h.changeRawAfterSnapshot(step, destination);
    const result = await wrapper(h).press("SELECT");
    expect(result.outcome).toBe("unsupported");
    expect(h.pressed).not.toHaveBeenCalled();
    expect(h.issues).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(destination);
  });

  it("accepts a stable raw URL with a different sanitized snapshot representation", async () => {
    const h = harness();
    h.setRawUrl(URL + "#quiet-anchor");
    h.setSnapshots([snap({ location: URL + "#quiet-anchor" })]);
    expect(sanitiseSnapshotUrl(URL + "#quiet-anchor")).toBe(sanitiseSnapshotUrl(URL));
    expect((await wrapper(h).press("SELECT")).outcome).toBe("applied");
    expect(h.pressed).toHaveBeenCalledOnce();
    expect(h.issues).toHaveLength(1);
  });

  it.each([
    ["source reparented", [snap(), snap(), snap({ children: [parent([link()], { stableId: "changed" })] })]],
    ["focused label changed", [snap(), snap(), snap({ focus: { role: "link", name: "Changed" } })]],
    ["source duplicated", [snap(), snap(), snap({ children: [parent([link(), link({ focused: false })])] })]],
    ["tree truncated after observer", [snap(), snap(), snap({ truncate: true })]],
    ["route drift", [snap(), snap(), snap({ location: URL + "/changed" })]],
  ])("refuses %s between observer and dispatch", async (_, states) => {
    const h = harness();
    h.setSnapshots(states);
    const result = await wrapper(h).press("SELECT");
    expect(result.outcome).toBe("unsupported");
    expect(h.pressed).not.toHaveBeenCalled();
    expect(h.issues).toHaveLength(0);
  });

  it.each([
    ["href repointed", { href: "/changed", name: NAME, parents: "nav/body" }],
    ["name changed", { href: "/guide", name: "Different", parents: "nav/body" }],
    ["physically reparented", { href: "/guide", name: NAME, parents: "different/body" }],
  ])("rejects live DOM %s before Enter", async (_, changed) => {
    const h = harness();
    h.live[1] = changed;
    const result = await wrapper(h).press("SELECT");
    expect(result.outcome).toBe("unsupported");
    expect(h.pressed).not.toHaveBeenCalled();
  });

  it.each(["unsafe mutation-looking GET", "query link", "duplicate href", "hidden anchor"])(
    "refuses %s when the existing browser observer disqualifies the destination", async () => {
      observerFactory.mockResolvedValueOnce(null);
      const h = harness();
      const result = await wrapper(h).press("SELECT");
      expect(result.outcome).toBe("unsupported");
      expect(h.pressed).not.toHaveBeenCalled();
      expect(h.issues).toHaveLength(0);
    },
  );

  it("does not produce a REVIEW after an HTTP redirect or unsettled Enter", async () => {
    observerFactory.mockResolvedValueOnce({ finish: () => null, dispose: vi.fn() });
    const h = harness();
    expect((await wrapper(h).press("SELECT")).outcome).toBe("applied");
    expect(h.issues).toHaveLength(0);
  });

  it("does not use this exception for buttons, or when opt-in observer was not armed", async () => {
    const h = harness();
    h.setSnapshots([snap({ focus: { role: "button", name: "Delete" }, children: [parent([
      link({ role: "button", name: "Delete" }),
    ])] })]);
    const result = await wrapper(h).press("SELECT");
    expect(result.outcome).toBe("unsupported");
    expect(h.pressed).not.toHaveBeenCalled();
  });

  it("preserves the existing normal policy for IDful ordinary links", async () => {
    const h = harness();
    h.setSnapshots([snap({ focus: { stableId: "docs", role: "link", name: NAME },
      children: [parent([link({ stableId: "docs" })])] })]);
    expect((await wrapper(h).press("SELECT")).outcome).toBe("applied");
    expect(h.pressed).toHaveBeenCalledOnce();
    expect(h.issues[0]).toMatchObject({
      confidence: "heuristic", reproduction: { status: "unavailable" },
    });
  });
});
