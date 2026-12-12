import {
  availableObservation,
  type ActionResult,
  type Capability,
  type RemoteKey,
  type StateSnapshot,
  type TVDoctorDriver,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";
import { describe, expect, it } from "vitest";
import { diagnoseKeyboardNavigation, explore } from "../src/index.js";

type ScreenMode = "open" | "closed";
type FocusPosition = "inside" | "outside" | "inside-next" | "none";

function node(
  id: string,
  focused: boolean,
  children: readonly UiNodeSnapshot[] = [],
  modal = false,
): UiNodeSnapshot {
  return {
    stableId: id,
    role: modal ? "dialog" : "button",
    name: id,
    text: id,
    bounds: { x: 10, y: 10, width: 150, height: 40 },
    visible: true,
    enabled: true,
    focusable: !modal,
    focused,
    modal,
    selectionState: null,
    valueNow: null,
    children,
  };
}

function snapshot(mode: ScreenMode, focus: FocusPosition): StateSnapshot {
  const id = focus === "inside" ? "dialog-confirm"
    : focus === "inside-next" ? "dialog-cancel"
      : focus === "outside" ? "page-link" : null;
  const observation = {
    capturedAt: "2026-10-11T00:00:00.000Z",
    location: availableObservation("https://example.test/dialog"),
    focusedElement: availableObservation(id === null ? null : {
      stableId: id,
      role: "button",
      name: id,
      bounds: { x: 10, y: 10, width: 150, height: 40 },
    }),
    uiTree: availableObservation([
      node("page-link", focus === "outside"),
      ...(mode === "open" ? [node("dialog", false, [
        node("dialog-confirm", focus === "inside"),
        node("dialog-cancel", focus === "inside-next"),
      ], true)] : []),
    ]),
  };
  return observation;
}

class KeyboardFixture implements TVDoctorDriver {
  #focus: FocusPosition = "inside";
  #mode: ScreenMode = "open";
  readonly #behavior: "escape" | "contained" | "closed" | "blur";

  constructor(behavior: "escape" | "contained" | "closed" | "blur") {
    this.#behavior = behavior;
  }

  async capabilities(): Promise<ReadonlySet<Capability>> {
    return new Set(["remote-input", "ui-tree"]);
  }

  async snapshot(): Promise<StateSnapshot> {
    const observed = snapshot(this.#mode, this.#focus);
    if (this.#behavior !== "blur") return observed;
    const complete = { ...observed, uiTreeMetadata: availableObservation({ truncated: false }) };
    return complete;
  }

  async press(key: RemoteKey): Promise<ActionResult> {
    if (key === "TAB" || key === "SHIFT_TAB") {
      if (this.#behavior === "escape") this.#focus = "outside";
      else if (this.#behavior === "contained") this.#focus = "inside-next";
      else if (this.#behavior === "blur") this.#focus = "none";
      else {
        this.#mode = "closed";
        this.#focus = "outside";
      }
    }
    return { key, outcome: "applied", timing: { inputSentAtMs: 1 } };
  }

  async reset(): Promise<void> {
    this.#mode = "open";
    this.#focus = "inside";
  }
}

async function run(behavior: "escape" | "contained" | "closed" | "blur", action: "TAB" | "SHIFT_TAB") {
  const result = await explore(new KeyboardFixture(behavior), {
    actions: [action],
    replayActions: [action],
    profile: "deep",
    budgets: { maxActions: 10, maxStates: 5, maxDepth: 2, maxDurationMs: 10000 },
  });
  return { result, diagnostics: diagnoseKeyboardNavigation(result) };
}

describe("keyboard modal focus diagnostics", () => {
  it.each(["TAB", "SHIFT_TAB"] as const)("flags observed %s focus escape while the modal is still open", async (action) => {
    const { result, diagnostics } = await run("escape", action);
    expect(result.graph.actions.some((attempt) => attempt.key === action)).toBe(true);
    expect(diagnostics.findings).toHaveLength(1);
    const finding = diagnostics.findings[0];
    expect(finding?.issue).toMatchObject({
      rule: "keyboard.modal-focus-escape",
      severity: "high",
      confidence: "deterministic",
      transition: { action, fromElement: "dialog-confirm", observedElement: "page-link" },
    });
    expect(finding?.issue.reproduction.status).toBe("available");
    expect(finding?.issue.id).toMatch(/^TVDOCTOR-NAV-/u);
  });

  it("does not report normal focus movement within an open modal", async () => {
    const { diagnostics } = await run("contained", "TAB");
    expect(diagnostics.findings).toEqual([]);
  });

  it("does not misreport moving outside a modal that actually closed", async () => {
    const { diagnostics } = await run("closed", "TAB");
    expect(diagnostics.findings).toEqual([]);
  });

  it.each(["TAB", "SHIFT_TAB"] as const)(
    "detects an applied %s that loses focus with a complete, unchanged modal and retained source control",
    async (key) => {
      const { result, diagnostics } = await run("blur", key);
      const transition = result.graph.actions.find((entry) => entry.key === key);
      expect(transition?.beforeSnapshot.focusedElement).toMatchObject({
        status: "available", value: { stableId: "dialog-confirm" },
      });
      expect(transition?.afterSnapshot.focusedElement).toMatchObject({ status: "available", value: null });
      expect(diagnostics.deterministicFindings).toHaveLength(1);
      expect(diagnostics.deterministicFindings[0]?.issue).toMatchObject({
        rule: "keyboard.modal-tab-focus-loss",
        severity: "high",
        confidence: "deterministic",
        transition: {
          fromElement: "dialog-confirm", action: key, expectedElement: "dialog", observedElement: null,
        },
        reproduction: { status: "available", confidence: "deterministic" },
      });
    },
  );

  it("recognizes null browser focus with only the serialized document root marked focused", async () => {
    const { result } = await run("blur", "SHIFT_TAB");
    const action = result.graph.actions.find((entry) => entry.key === "SHIFT_TAB");
    if (action === undefined || action.afterSnapshot.uiTree.status !== "available") {
      throw new Error("Missing the focus-loss observation");
    }
    const root = {
      ...node("document-root", true, action.afterSnapshot.uiTree.value),
      stableId: null, role: null, name: null,
    };
    const withRoot = {
      ...action, afterSnapshot: {
        ...action.afterSnapshot, uiTree: availableObservation([root]),
      },
    };
    const findings = (attempt: typeof withRoot) => diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [attempt] },
    }).findings.filter((finding) => finding.issue.rule === "keyboard.modal-tab-focus-loss");
    expect(findings(withRoot)).toHaveLength(1);

    // An unnamed custom descendant focused at the same time as the browser's
    // structural root is a conflicting observation, even without a role or ID.
    const ambiguous = {
      ...withRoot, afterSnapshot: {
        ...withRoot.afterSnapshot, uiTree: availableObservation([{
          ...root, children: [...root.children, {
            ...node("unnamed-custom", true), stableId: null, role: null,
          }],
        }]),
      },
    };
    expect(findings(ambiguous)).toEqual([]);
  });

  it("fails closed on ambiguous, replaced, incomplete or navigated modal focus-loss observations", async () => {
    const { result } = await run("blur", "TAB");
    const observed = result.graph.actions.find((entry) => entry.key === "TAB");
    if (observed === undefined) throw new Error("Missing applied Tab probe");
    const before = observed.beforeSnapshot;
    const after = observed.afterSnapshot;
    if (before.uiTree.status !== "available" || after.uiTree.status !== "available") {
      throw new Error("Missing complete probe trees");
    }
    const afterTree = after.uiTree.value;
    const withCoverage = (state: StateSnapshot, truncated: boolean): StateSnapshot => ({
      ...state, ...{ uiTreeMetadata: availableObservation({ truncated }) },
    });
    const mutateAfter = (nodes: readonly UiNodeSnapshot[]): StateSnapshot => ({
      ...after, uiTree: availableObservation(nodes),
    });
    const changeDialog = (transform: (node: UiNodeSnapshot) => UiNodeSnapshot): StateSnapshot => (
      mutateAfter(afterTree.map((node) => node.stableId === "dialog" ? transform(node) : node))
    );
    const variants: readonly (typeof observed)[] = [
      { ...observed, beforeSnapshot: withCoverage(before, true) },
      { ...observed, afterSnapshot: { ...after, ...{ uiTreeMetadata: { status: "unavailable", reason: "tree missing" } } } },
      { ...observed, afterSnapshot: { ...after, location: availableObservation("https://example.test/replacement") } },
      { ...observed, afterSnapshot: changeDialog((node) => ({ ...node, name: "replacement modal" })) },
      { ...observed, afterSnapshot: changeDialog((node) => ({ ...node, stableId: "another-dialog" })) },
      { ...observed, afterSnapshot: changeDialog((node) => ({
        ...node, children: node.children.filter((child) => child.stableId !== "dialog-confirm"),
      })) },
      { ...observed, afterSnapshot: changeDialog((node) => ({
        ...node, children: node.children.map((child) => (
          child.stableId === "dialog-confirm" ? { ...child, enabled: false } : child
        )),
      })) },
      { ...observed, afterSnapshot: mutateAfter([...afterTree, node("phantom-focused", true)]) },
      { ...observed, afterSnapshot: { ...after, ...{ uiTreeMetadata: availableObservation({ truncated: false }) },
        focusedElement: availableObservation({ stableId: "page-link", role: "button", name: "page-link" }) } },
      { ...observed, beforeSnapshot: { ...before,
        focusedElement: availableObservation({ stableId: "dialog-confirm", role: "button", name: "renamed" }) } },
    ];
    for (const attempt of variants) {
      const diagnostics = diagnoseKeyboardNavigation({
        ...result, graph: { ...result.graph, actions: [attempt] },
      });
      expect(diagnostics.findings.some((finding) => finding.issue.rule === "keyboard.modal-tab-focus-loss"))
        .toBe(false);
    }
  });

  it("requires real keyboard modal-opening evidence and rejects substituted focus, dialog and route state", async () => {
    const { result } = await run("contained", "TAB");
    const template = result.graph.actions[0];
    if (template === undefined) throw new Error("Missing source attempt");
    const complete = (state: StateSnapshot): StateSnapshot => {
      const observed = { ...state, uiTreeMetadata: availableObservation({ truncated: false }) };
      return observed;
    };
    const before = complete(snapshot("closed", "outside"));
    const after = complete(snapshot("open", "outside"));
    const witnessed = {
      ...template, key: "SELECT" as const,
      actionSequence: ["SELECT" as const],
      actionResult: { key: "SELECT" as const, outcome: "applied" as const, timing: { inputSentAtMs: 1 } },
      beforeSnapshot: before,
      afterSnapshot: after,
    };
    const find = (attempt: typeof witnessed) => diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [attempt] },
    }).findings.filter((finding) => finding.issue.rule === "keyboard.modal-open-focus-not-transferred");
    const supported = find(witnessed);
    expect(supported).toHaveLength(1);
    expect(supported[0]?.issue).toMatchObject({
      confidence: "deterministic", severity: "high",
      transition: {
        fromElement: "page-link", action: "SELECT",
        expectedElement: "dialog", observedElement: "page-link",
      },
      evidence: [expect.objectContaining({ kind: "deterministic-failure" }),
        expect.objectContaining({ kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1" })],
    });
    const fact = supported[0]?.issue.evidence[1];
    if (fact === undefined) throw new Error("Missing machine-readable original witness");
    expect(JSON.parse(fact.summary)).toEqual({
      modal: { stableId: "dialog", role: "dialog", name: "dialog" },
      opener: { stableId: "page-link", role: "button", name: "page-link" },
    });

    if (after.uiTree.status !== "available") throw new Error("Missing modal tree");
    const afterTree = after.uiTree.value;
    const changedDialog = (transform: (node: UiNodeSnapshot) => UiNodeSnapshot): StateSnapshot => {
      const revised = { ...after, uiTree: availableObservation(afterTree.map((node) =>
        node.stableId === "dialog" ? transform(node) : node)) };
      return revised;
    };
    const variants: readonly (typeof witnessed)[] = [
      { ...witnessed, beforeSnapshot: complete(snapshot("open", "outside")) },
      { ...witnessed, afterSnapshot: complete(snapshot("open", "inside")) },
      { ...witnessed, afterSnapshot: { ...after, location: availableObservation("https://example.test/other") } },
      { ...witnessed, beforeSnapshot: { ...before, ...{ uiTreeMetadata: availableObservation({ truncated: true }) } } },
      { ...witnessed, afterSnapshot: { ...after, ...{ uiTreeMetadata: availableObservation({ truncated: true }) } } },
      { ...witnessed, afterSnapshot: changedDialog((node) => ({ ...node, name: null })) },
      { ...witnessed, afterSnapshot: changedDialog((node) => ({ ...node, modal: false })) },
      { ...witnessed, afterSnapshot: changedDialog((node) => ({ ...node, children: [] })) },
      { ...witnessed, afterSnapshot: changedDialog((node) => ({ ...node, visible: false })) },
      { ...witnessed, afterSnapshot: { ...after, focusedElement: availableObservation(null) } },
      { ...witnessed, afterSnapshot: {
        ...after, uiTree: availableObservation(afterTree.map((node) =>
          node.stableId === "page-link" ? { ...node, name: "replacement opener" } : node)),
      } },
      { ...witnessed, afterSnapshot: {
        ...after, uiTree: availableObservation([...afterTree, node("page-link", false)]),
      } },
    ];
    for (const attempt of variants) {
      expect(find(attempt)).toEqual([]);
    }
  });

  it("reports a fully offscreen focused keyboard target as REVIEW, never a verified visual defect", async () => {
    const { result } = await run("closed", "TAB");
    const amended = {
      ...result,
      graph: {
        ...result.graph,
        actions: result.graph.actions.map((attempt, index) => index !== 0 ? attempt : {
          ...attempt,
          afterSnapshot: {
            ...attempt.afterSnapshot,
            viewport: availableObservation({ width: 1280, height: 720 }),
            focusedElement: availableObservation({
              stableId: "page-link", role: "button", name: "page-link",
              bounds: { x: 1700, y: 50, width: 120, height: 40 },
            }),
          },
        }),
      },
    };
    const diagnostics = diagnoseKeyboardNavigation(amended);
    expect(diagnostics.deterministicFindings).toHaveLength(0);
    expect(diagnostics.heuristicFindings).toHaveLength(1);
    expect(diagnostics.heuristicFindings[0]?.issue).toMatchObject({
      rule: "keyboard.focus-offscreen",
      severity: "medium",
      confidence: "heuristic",
      evidence: [expect.objectContaining({ kind: "heuristic-warning" })],
    });
  });

  it("reports a uniquely identified unvisited modal control only after complete keyboard traversal and full tree capture", async () => {
    const { result } = await run("contained", "TAB");
    const withCandidate = (original: StateSnapshot): StateSnapshot & {
      readonly uiTreeMetadata: { readonly truncated: boolean };
    } => {
      const focus = original.focusedElement.status === "available"
        ? original.focusedElement.value?.stableId : null;
      return {
        ...original,
        uiTreeMetadata: { truncated: false },
        uiTree: availableObservation([
          node("page-link", focus === "page-link"),
          node("dialog", false, [
            node("dialog-confirm", focus === "dialog-confirm"),
            node("dialog-cancel", focus === "dialog-cancel"),
            node("never-focused", false),
          ], true),
        ]),
      };
    };
    const modified = {
      ...result,
      graph: {
        ...result.graph,
        screens: {
          ...result.graph.screens,
          states: result.graph.screens.states.map((screen) => ({
            ...screen,
            representativeSnapshot: withCandidate(screen.representativeSnapshot),
          })),
        },
        focus: {
          ...result.graph.focus,
          states: result.graph.focus.states.map((state) => ({
            ...state, representativeSnapshot: withCandidate(state.representativeSnapshot),
          })),
        },
      },
    };
    const report = diagnoseKeyboardNavigation(modified);
    expect(report.heuristicFindings.some((finding) => finding.issue.rule === "keyboard.unvisited-control")).toBe(true);
    expect(report.deterministicFindings).toHaveLength(0);
    const partial = diagnoseKeyboardNavigation({ ...modified, termination: { reason: "max-duration" as const, complete: false } });
    expect(partial.findings.some((finding) => finding.issue.rule === "keyboard.unvisited-control")).toBe(false);
    const transient = {
      ...modified,
      graph: {
        ...modified.graph,
        focus: {
          ...modified.graph.focus,
          states: modified.graph.focus.states.map((state, index) => index === 0 ? {
            ...state, representativeSnapshot: { ...state.representativeSnapshot, uiTreeMetadata: { truncated: true } },
          } : state),
        },
      },
    };
    expect(diagnoseKeyboardNavigation(transient).findings.some((finding) =>
      finding.issue.rule === "keyboard.unvisited-control")).toBe(false);
    const disappeared = {
      ...modified,
      graph: {
        ...modified.graph,
        focus: {
          ...modified.graph.focus,
          states: modified.graph.focus.states.map((state, index) => {
            if (index !== 0 || state.representativeSnapshot.uiTree.status !== "available") return state;
            return {
              ...state,
              representativeSnapshot: {
                ...state.representativeSnapshot,
                uiTree: availableObservation(state.representativeSnapshot.uiTree.value.map((item) =>
                  item.stableId === "dialog" ? {
                    ...item,
                    children: item.children.filter((child) => child.stableId !== "never-focused"),
                  } : item)),
              },
            };
          }),
        },
      },
    };
    expect(diagnoseKeyboardNavigation(disappeared).findings.some((finding) =>
      finding.issue.rule === "keyboard.unvisited-control")).toBe(false);
  });

  it("credits a control visited on any screen identity, not only its own", async () => {
    const { result } = await run("contained", "TAB");
    const withCandidate = (original: StateSnapshot): StateSnapshot & {
      readonly uiTreeMetadata: { readonly truncated: boolean };
    } => ({
      ...original,
      uiTreeMetadata: { truncated: false },
      uiTree: availableObservation([
        node("page-link", false),
        node("dialog", false, [
          node("dialog-confirm", false),
          node("dialog-cancel", false),
          node("never-focused", false),
        ], true),
      ]),
    });
    const baseScreen = result.graph.screens.states[0];
    const baseState = result.graph.focus.states[0];
    if (baseScreen === undefined || baseState === undefined) throw new Error("Expected fixture graph.");
    const visitedElsewhere = {
      ...result,
      graph: {
        ...result.graph,
        screens: {
          ...result.graph.screens,
          states: [
            { ...baseScreen, representativeSnapshot: withCandidate(baseScreen.representativeSnapshot) },
            { ...baseScreen, id: "screen-overlay-variant", representativeSnapshot: withCandidate(baseScreen.representativeSnapshot) },
          ],
        },
        focus: {
          ...result.graph.focus,
          states: [
            { ...baseState, representativeSnapshot: withCandidate(baseState.representativeSnapshot) },
            {
              ...baseState,
              id: "focus-never-focused-overlay",
              screenStateId: "screen-overlay-variant",
              representativeSnapshot: {
                ...withCandidate(baseState.representativeSnapshot),
                focusedElement: availableObservation({
                  stableId: "never-focused", role: "button", name: "never-focused",
                  bounds: { x: 10, y: 10, width: 150, height: 40 },
                }),
              },
            },
          ],
        },
      },
    };
    // Same physical control, two screen identities: visited on the overlay
    // variant, so neither screen may report it as never focused. (The
    // sibling dialog-cancel remains genuinely unvisited and may be listed.)
    const unvisited = diagnoseKeyboardNavigation(visitedElsewhere).findings
      .filter((finding) => finding.issue.rule === "keyboard.unvisited-control");
    expect(unvisited.some((finding) => finding.target.element?.stableId === "never-focused")).toBe(false);
  });

  it("checks multiple unvisited controls with one tree read per focus state", async () => {
    const { result } = await run("contained", "TAB");
    const readingCounts = result.graph.focus.states.map(() => 0);
    const extra = Array.from({ length: 32 }, (_, index) => node(`unvisited-${String(index)}`, false));
    function completeSnapshot(original: StateSnapshot, index?: number) {
      const tree = original.uiTree;
      if (tree.status !== "available") throw new Error("Expected fixture UI tree.");
      const uiTree = availableObservation(tree.value.map((item) => item.modal === true
        ? { ...item, children: [...item.children, ...extra] } : item));
      return {
        ...original, uiTreeMetadata: { truncated: false },
        get uiTree() {
          if (index !== undefined) readingCounts[index] = (readingCounts[index] ?? 0) + 1;
          return uiTree;
        },
      };
    }
    const graph = {
      ...result.graph,
      screens: {
        ...result.graph.screens,
        states: result.graph.screens.states.map((screen) => ({
          ...screen, representativeSnapshot: completeSnapshot(screen.representativeSnapshot),
        })),
      },
      focus: {
        ...result.graph.focus,
        states: result.graph.focus.states.map((state, index) => ({
          ...state, representativeSnapshot: completeSnapshot(state.representativeSnapshot, index),
        })),
      },
    };
    const diagnostics = diagnoseKeyboardNavigation({ ...result, graph });
    expect(diagnostics.heuristicFindings.filter(({ issue }) => issue.rule === "keyboard.unvisited-control")).toHaveLength(32);
    expect(Math.max(...readingCounts)).toBeLessThanOrEqual(3);
  });

  it("reports suspected focus trap only after both observed Tab directions self-loop with siblings", async () => {
    const { result } = await run("contained", "TAB");
    const source = result.graph.focus.states[0];
    const witness = result.graph.actions[0];
    if (source === undefined || witness === undefined) throw new Error("Expected fixture state and action");
    const actions = (["TAB", "SHIFT_TAB"] as const).map((key, index) => ({
      ...witness,
      id: `self-loop-${index}`,
      key,
      fromScreenStateId: source.screenStateId,
      fromFocusStateId: source.id,
      toScreenStateId: source.screenStateId,
      toFocusStateId: source.id,
      beforeSnapshot: source.representativeSnapshot,
      afterSnapshot: source.representativeSnapshot,
      actionResult: { key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } },
      actionSequence: [key],
    }));
    const complete = {
      ...result,
      actionOrder: ["TAB", "SHIFT_TAB"] as const,
      graph: { ...result.graph, actions },
      termination: { reason: "queue-exhausted" as const, complete: true },
      statistics: { ...result.statistics, pendingStates: 0, deferredStates: 0 },
    };
    const report = diagnoseKeyboardNavigation(complete);
    expect(report.heuristicFindings.some((finding) => finding.issue.rule === "keyboard.possible-focus-trap")).toBe(true);
    const partial = diagnoseKeyboardNavigation({ ...complete, termination: { reason: "max-actions" as const, complete: false } });
    expect(partial.findings.some((finding) => finding.issue.rule === "keyboard.possible-focus-trap")).toBe(false);
    const contradictory = {
      ...complete,
      graph: {
        ...complete.graph,
        actions: [...actions, {
          ...witness,
          id: "escaped-on-second-tab",
          toFocusStateId: "different-focus-state",
        }],
      },
    };
    expect(diagnoseKeyboardNavigation(contradictory).findings.some((finding) =>
      finding.issue.rule === "keyboard.possible-focus-trap")).toBe(false);
  });

  it("only flags Escape focus loss if the same action visibly dismissed an open modal", async () => {
    const { result } = await run("contained", "TAB");
    const first = result.graph.actions[0];
    if (first === undefined) throw new Error("Expected fixture attempt");
    const after = snapshot("closed", "outside");
    const lost: StateSnapshot = { ...after, focusedElement: availableObservation(null) };
    const escape = {
      ...first,
      key: "BACK" as const,
      actionResult: { key: "BACK" as const, outcome: "applied" as const, timing: { inputSentAtMs: 1 } },
      afterSnapshot: lost,
      actionSequence: ["BACK" as const],
    };
    const report = diagnoseKeyboardNavigation({ ...result, graph: { ...result.graph, actions: [escape] } });
    expect(report.heuristicFindings.some((finding) => finding.issue.rule === "keyboard.escape-focus-loss")).toBe(true);
    const restored = diagnoseKeyboardNavigation({ ...result, graph: { ...result.graph, actions: [{ ...escape, afterSnapshot: after }] } });
    expect(restored.findings.some((finding) => finding.issue.rule === "keyboard.escape-focus-loss")).toBe(false);
    const navigated = diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [{
        ...escape, afterSnapshot: {
          ...lost, location: availableObservation("https://example.test/different-page"),
        },
      }] },
    });
    expect(navigated.findings.some((finding) => finding.issue.rule === "keyboard.escape-focus-loss")).toBe(false);
  });

  it("does not label ambiguous modal evidence as a deterministic focus-escape defect", async () => {
    const { result } = await run("escape", "TAB");
    const witness = result.graph.actions[0];
    if (witness === undefined) throw new Error("Missing keyboard action");
    const truncatedBefore = { ...witness.beforeSnapshot, uiTreeMetadata: { truncated: true } };
    const variants: readonly (typeof witness)[] = [
      { ...witness, afterSnapshot: {
        ...witness.afterSnapshot, location: availableObservation("https://example.test/new-route"),
      } },
      { ...witness, beforeSnapshot: truncatedBefore },
      { ...witness, afterSnapshot: {
        ...witness.afterSnapshot, uiTree: availableObservation([
          node("page-link", true),
          node("dialog", false, [node("dialog-confirm", false)], true),
          node("other-dialog", false, [node("other-confirm", false)], true),
        ]),
      } },
    ];
    for (const attempt of variants) {
      const diagnostics = diagnoseKeyboardNavigation({ ...result, graph: { ...result.graph, actions: [attempt] } });
      expect(diagnostics.deterministicFindings).toHaveLength(0);
    }
  });

  it("recognizes production Observation-wrapped tree truncation and fails closed on unavailable tree metadata", async () => {
    const { result } = await run("escape", "TAB");
    const witness = result.graph.actions[0];
    if (witness === undefined) throw new Error("Expected keyboard modal witness");
    const normal = {
      ...witness,
      beforeSnapshot: {
        ...witness.beforeSnapshot,
        uiTreeMetadata: availableObservation({ truncated: false }),
      },
      afterSnapshot: {
        ...witness.afterSnapshot,
        uiTreeMetadata: availableObservation({ truncated: false }),
      },
    };
    expect(diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [normal] },
    }).deterministicFindings).toHaveLength(1);
    const truncated = {
      ...normal,
      afterSnapshot: {
        ...normal.afterSnapshot,
        uiTreeMetadata: availableObservation({ truncated: true }),
      },
    };
    expect(diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [truncated] },
    }).deterministicFindings).toHaveLength(0);
    const unknown = {
      ...normal,
      beforeSnapshot: {
        ...normal.beforeSnapshot,
        uiTreeMetadata: { status: "unavailable" as const, reason: "partial DOM" },
      },
    };
    expect(diagnoseKeyboardNavigation({
      ...result, graph: { ...result.graph, actions: [unknown] },
    }).deterministicFindings).toHaveLength(0);
  });

  it("does not trust an apparently visible modal inside a hidden ancestor", async () => {
    const { result } = await run("escape", "TAB");
    const witness = result.graph.actions[0];
    if (witness === undefined) throw new Error("Expected keyboard modal witness");
    const before = snapshot("open", "inside");
    const after = snapshot("open", "outside");
    const hide = (state: StateSnapshot): StateSnapshot => {
      if (state.uiTree.status !== "available") throw new Error("Expected UI tree");
      return {
        ...state,
        uiTree: availableObservation([
          node("page-link", state.focusedElement.status === "available"
            && state.focusedElement.value?.stableId === "page-link"),
          { ...node("hidden-wrapper", false, state.uiTree.value.filter((item) => item.stableId === "dialog")),
            visible: false },
        ]),
      };
    };
    const diagnostics = diagnoseKeyboardNavigation({
      ...result, graph: {
        ...result.graph, actions: [{ ...witness, beforeSnapshot: hide(before), afterSnapshot: hide(after) }],
      },
    });
    expect(diagnostics.deterministicFindings).toHaveLength(0);
  });

  it("does not invent deterministic TAB or Enter focus-loss findings when async replacement or activation has no directly supported assertion", async () => {
    const { result } = await run("contained", "TAB");
    const witness = result.graph.actions[0];
    if (witness === undefined) throw new Error("Expected keyboard attempt");
    const lost = { ...witness.afterSnapshot, focusedElement: availableObservation(null) };
    for (const key of ["TAB", "SELECT"] as const) {
      const modified = {
        ...witness, key,
        actionResult: { key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } },
        afterSnapshot: lost,
      };
      expect(diagnoseKeyboardNavigation({
        ...result, graph: { ...result.graph, actions: [modified] },
      }).deterministicFindings).toHaveLength(0);
    }
  });
});
