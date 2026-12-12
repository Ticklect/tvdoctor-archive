import {
  REPLAY_SCHEMA_VERSION,
  availableObservation,
  parseTVDoctorReplayV1,
  unavailableObservation,
  type ActionResult,
  type Capability,
  type RemoteKey,
  type RemotePressStep,
  type ResetStrategy,
  type StateSnapshot,
  type TVDoctorDriver,
  type TVDoctorIssue,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";
import { describe, expect, it } from "vitest";
import { createModalReplayWitness } from "../src/replay-evaluation.js";

import {
  REPLAY_MINIMIZATION_NOT_ATTEMPTED_REASON,
  compileIssueReplay,
  compileReplay,
  executeReplay,
  type CompiledReplayPlan,
  type ReplayCompilationOptions,
} from "../src/index.js";

function uiNode(
  stableId: string,
  options: {
    readonly children?: readonly UiNodeSnapshot[];
    readonly focused?: boolean;
    readonly modal?: boolean;
    readonly role?: string;
  } = {},
): UiNodeSnapshot {
  return {
    stableId,
    role: options.role ?? "button",
    name: stableId,
    text: null,
    bounds: { x: 0, y: 0, width: 100, height: 50 },
    visible: true,
    enabled: true,
    focusable: true,
    focused: options.focused ?? false,
    modal: options.modal ?? false,
    selectionState: null,
    valueNow: null,
    children: options.children ?? [],
  };
}

function snapshot(
  focus: string | null,
  tree: readonly UiNodeSnapshot[] | null = null,
): StateSnapshot {
  return {
    capturedAt: "2026-08-20T12:00:00.000Z",
    location: availableObservation("app://fixture"),
    focusedElement: availableObservation(focus === null ? null : {
      stableId: focus,
      role: "button",
      name: focus,
    }),
    uiTree: availableObservation(tree ?? (focus === null
      ? []
      : [uiNode(focus, { focused: true })])),
  };
}

function completeWebSnapshot(
  focus: string | null,
  tree: readonly UiNodeSnapshot[],
  truncated = false,
): StateSnapshot {
  return Object.assign(snapshot(focus, tree), {
    uiTreeMetadata: availableObservation({ truncated }),
  });
}

type IdlessFocus = "Review export" | "Confirm export" | "Invoices" | null;

function idlessModalSnapshot(
  focus: IdlessFocus,
  options: {
    readonly modalName?: string;
    readonly sourceName?: string;
    readonly secondaryName?: string;
    readonly secondaryId?: string;
    readonly secondaryCollision?: boolean;
    readonly secondaryReparented?: boolean;
    readonly sourceRole?: string;
    readonly groupName?: string;
    readonly sourceOutsideGroup?: boolean;
    readonly modalId?: string | null;
    readonly sourceId?: string | null;
    readonly duplicateSource?: boolean;
    readonly duplicateOutside?: boolean;
    readonly duplicateGroup?: boolean;
    readonly duplicateModal?: boolean;
    readonly missingSource?: boolean;
    readonly omitSecondary?: boolean;
    readonly truncate?: boolean;
    readonly noFocusRole?: boolean;
    readonly duplicateAfter?: boolean;
    readonly hideOriginal?: boolean;
    readonly location?: string;
  } = {},
): StateSnapshot {
  const namedNode = (name: string, role = "button", focused = false): UiNodeSnapshot => ({
    ...uiNode(name, { role, focused }), stableId: null, name,
  });
  const source = {
    ...namedNode(options.sourceName ?? "Review export", options.sourceRole ?? "button",
      focus === "Review export"),
    stableId: options.sourceId ?? null,
    visible: !options.hideOriginal,
  };
  const secondary = { ...namedNode(options.secondaryName ?? "Confirm export", "button", focus === "Confirm export"),
    stableId: options.secondaryId ?? null };
  const group = {
    ...namedNode(options.groupName ?? "Export actions", "group"),
    focusable: false,
    children: [
      ...(options.sourceOutsideGroup || options.missingSource ? [] : [source]),
      ...(options.omitSecondary || options.secondaryReparented ? [] : [secondary]),
    ],
  };
  const modal = {
    ...namedNode(options.modalName ?? "Export invoice", "dialog"),
    stableId: options.modalId ?? null,
    modal: true,
    focusable: false,
    children: [group, ...(options.sourceOutsideGroup ? [source] : []),
      ...(options.secondaryReparented ? [secondary] : []),
      ...(options.duplicateGroup ? [{ ...group, children: [] }] : []),
      ...(options.duplicateAfter ? [namedNode("Review export")] : [])],
  };
  const outside = namedNode("Invoices", "button", focus === "Invoices");
  const tree: UiNodeSnapshot[] = [modal, outside,
    ...(options.secondaryCollision ? [{ ...secondary, focused: false,
      stableId: options.secondaryId ?? "collision-id", name: options.secondaryId ? "Other button" : secondary.name }] : []),
    ...(options.duplicateSource ? [namedNode("Review export")] : []),
    ...(options.duplicateOutside ? [namedNode("Invoices")] : []),
    ...(options.duplicateModal ? [{ ...modal }] : [])];
  const current = completeWebSnapshot(null, tree, options.truncate);
  return {
    ...current,
    location: availableObservation(options.location ?? "app://fixture"),
    focusedElement: availableObservation(focus === null ? null : {
      ...(options.noFocusRole ? {} : { role: "button" }),
      name: focus,
      ...(focus === "Review export" && options.sourceId ? { stableId: options.sourceId } : {}),
    }),
  };
}

interface IssueOptions {
  readonly action?: RemoteKey;
  readonly confidence?: TVDoctorIssue["confidence"];
  readonly expected?: string | null;
  readonly from?: string | null;
  readonly minimized?: readonly RemotePressStep[] | null;
  readonly observed?: string | null;
  readonly reproductionConfidence?: "deterministic" | "best-effort";
  readonly rule?: string;
  readonly sequence?: readonly RemotePressStep[];
}

function issue(options: IssueOptions = {}): TVDoctorIssue {
  const action = options.action ?? "RIGHT";
  return {
    id: "TVDOCTOR-NAV-0123456789ABCDEF0123456789ABCDEF",
    rule: options.rule ?? "remote.reachability",
    title: "Fixture navigation failure",
    description: "A controlled replay fixture issue.",
    severity: "high",
    confidence: options.confidence ?? "deterministic",
    pack: "streaming",
    screen: "fixture",
    expected: "Expected navigation state.",
    observed: "Observed navigation state.",
    transition: {
      fromElement: options.from === undefined ? "hero-watch" : options.from,
      action,
      expectedElement: options.expected === undefined ? "hero-more-info" : options.expected,
      observedElement: options.observed === undefined ? "hero-watch" : options.observed,
    },
    evidence: options.rule === "keyboard.modal-focus-escape"
      || options.rule === "keyboard.modal-tab-focus-loss" ? [{
      kind: "deterministic-failure",
      summary: "Same modal remained open while Tab moved focus outside its subtree.",
      source: null, artifact: null,
    }] : [],
    reproduction: {
      status: "available",
      resetStrategy: "reload",
      originalSequence: options.sequence ?? [{ key: action, repeat: 1 }],
      minimizedSequence: options.minimized ?? null,
      confidence: options.reproductionConfidence ?? "deterministic",
      artifact: null,
    },
  };
}

const modalOpenWitness = {
  modal: { stableId: "preferences-modal", role: "dialog", name: "Preferences" },
  opener: { stableId: "open-preferences", role: "button", name: "Open preferences" },
} as const;

function modalOpenIssue(): TVDoctorIssue {
  return {
    ...issue({
      rule: "keyboard.modal-open-focus-not-transferred", action: "SELECT",
      from: "open-preferences", expected: "preferences-modal", observed: "open-preferences",
      sequence: [{ key: "SELECT", repeat: 1 }],
    }),
    evidence: [
      { kind: "deterministic-failure", summary: "Safe SELECT left focus on the opener outside the new modal.",
        source: null, artifact: null },
      { kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1",
        summary: JSON.stringify(modalOpenWitness), artifact: null },
    ],
  };
}

function modalOpenSnapshot(
  focus: "open-preferences" | "save-preferences" | "other" | null,
  options: { readonly opened?: boolean; readonly modalId?: string; readonly modalName?: string;
    readonly openerName?: string; readonly route?: string; readonly secondModal?: boolean;
    readonly hiddenSave?: boolean } = {},
): StateSnapshot {
  const openerName = options.openerName ?? "Open preferences";
  const tree: UiNodeSnapshot[] = [
    { ...uiNode("open-preferences", { focused: focus === "open-preferences" }), name: openerName },
    ...(options.opened === true ? [{
      ...uiNode(options.modalId ?? "preferences-modal", { role: "dialog", modal: true, children: [
        { ...uiNode("save-preferences", { focused: focus === "save-preferences" }),
          visible: options.hiddenSave !== true },
      ] }),
      name: options.modalName ?? "Preferences",
    }] : []),
    ...(focus === "other" ? [uiNode("other", { focused: true })] : []),
    ...(options.secondModal === true
      ? [uiNode("other-modal", { role: "dialog", modal: true })] : []),
  ];
  const base = completeWebSnapshot(focus, tree);
  return {
    ...base,
    ...(options.route === undefined ? {} : { location: availableObservation(options.route) }),
    ...(focus === "open-preferences" ? {
      focusedElement: availableObservation({
        stableId: "open-preferences", role: "button", name: openerName,
      }),
    } : {}),
  };
}

function compiled(
  testIssue: TVDoctorIssue,
  options: ReplayCompilationOptions = {},
): CompiledReplayPlan {
  const result = compileIssueReplay(testIssue, options);
  if (result.status !== "compiled") {
    throw new Error(`Expected a compiled replay, received ${result.status}: ${result.reason.message}`);
  }
  return result.plan;
}

interface FakeDriverConfiguration {
  readonly capabilities?: () => Promise<ReadonlySet<Capability>>;
  readonly press?: (
    key: RemoteKey,
    index: number,
  ) => ActionResult | Promise<ActionResult>;
  readonly reset?: false | ((strategy: ResetStrategy) => void | Promise<void>);
  readonly snapshot: () => StateSnapshot | Promise<StateSnapshot>;
}

interface FakeDriverHarness {
  readonly driver: TVDoctorDriver;
  readonly pressed: RemoteKey[];
  readonly resets: ResetStrategy[];
}

function actionResult(
  key: RemoteKey,
  outcome: ActionResult["outcome"] = "applied",
  message?: string,
): ActionResult {
  return {
    key,
    outcome,
    timing: { inputSentAtMs: 1 },
    ...(message === undefined ? {} : { message }),
  };
}

function fakeDriver(configuration: FakeDriverConfiguration): FakeDriverHarness {
  const pressed: RemoteKey[] = [];
  const resets: ResetStrategy[] = [];
  const reset = configuration.reset;
  const driver: TVDoctorDriver = {
    capabilities: configuration.capabilities
      ?? (async () => new Set<Capability>(["remote-input", "ui-tree"])),
    press: async (key) => {
      pressed.push(key);
      return await (configuration.press?.(key, pressed.length - 1) ?? actionResult(key));
    },
    snapshot: async () => await configuration.snapshot(),
    ...(reset === false
      ? {}
      : {
        reset: async (strategy: ResetStrategy) => {
          resets.push(strategy);
          await reset?.(strategy);
        },
      }),
  };
  return { driver, pressed, resets };
}

describe("deterministic replay", () => {
  it("stops before touching the driver when replay is already interrupted", async () => {
    const controller = new AbortController();
    let capabilityCalls = 0;
    const harness = fakeDriver({
      capabilities: async () => {
        capabilityCalls += 1;
        return new Set<Capability>(["remote-input", "ui-tree"]);
      },
      snapshot: () => snapshot("hero-watch"),
    });
    controller.abort();

    const result = await executeReplay(harness.driver, compiled(issue()), {
      signal: controller.signal,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toMatchObject({ code: "interrupted", phase: "preflight" });
    expect(capabilityCalls).toBe(0);
    expect(harness.pressed).toHaveLength(0);
  });

  it("compiles the original exact path into setup and assertion phases and captures evidence", async () => {
    const original = [
      { key: "DOWN", repeat: 2 },
      { key: "RIGHT", repeat: 2 },
    ] as const;
    const minimized = [
      { key: "DOWN", repeat: 1 },
      { key: "RIGHT", repeat: 1 },
    ] as const;
    const plan = compiled(issue({ sequence: original, minimized }));

    expect(plan.replay).toMatchObject({
      schemaVersion: REPLAY_SCHEMA_VERSION,
      id: "replay-TVDOCTOR-NAV-0123456789ABCDEF0123456789ABCDEF",
      steps: original,
    });
    expect(parseTVDoctorReplayV1(plan.replay)).toBe(plan.replay);
    expect(plan.setup.steps).toEqual([
      { key: "DOWN", repeat: 2 },
      { key: "RIGHT", repeat: 1 },
    ]);
    expect(plan.assertion.action).toBe("RIGHT");
    expect(plan.totalActions).toBe(4);
    expect(plan.sequence).toEqual({
      originalSequence: original,
      minimizedSequence: minimized,
      executedSequence: "original",
      minimization: {
        status: "not-attempted",
        reason: REPLAY_MINIMIZATION_NOT_ATTEMPTED_REASON,
      },
    });

    let currentFocus = "root";
    const harness = fakeDriver({
      snapshot: () => snapshot(currentFocus),
      press: (key, index) => {
        currentFocus = index < 2 ? "root" : "hero-watch";
        return actionResult(key);
      },
    });
    const captures: string[] = [];
    const result = await executeReplay(harness.driver, plan, {
      evidence: {
        captureBefore: ({ snapshot: before }) => {
          captures.push(`before:${before.focusedElement.status === "available"
            ? before.focusedElement.value?.stableId
            : "unavailable"}`);
        },
        captureAfter: ({ afterSnapshot }) => {
          captures.push(`after:${afterSnapshot.focusedElement.status === "available"
            ? afterSnapshot.focusedElement.value?.stableId
            : "unavailable"}`);
        },
      },
    });

    expect(result.status).toBe("reproduced");
    expect(result.reason).toBeNull();
    expect(result.actionsPressed).toBe(4);
    expect(harness.pressed).toEqual(["DOWN", "DOWN", "RIGHT", "RIGHT"]);
    expect(harness.resets).toEqual(["reload"]);
    expect(captures).toEqual(["before:hero-watch", "after:hero-watch"]);
    expect(result.evidence.setupActionResults).toHaveLength(3);
    expect(result.evidence.assertionActionResult?.key).toBe("RIGHT");
  });

  it("returns fixed only when a deterministic replay matches the explicit expected transition", async () => {
    let focus = "details-play";
    const plan = compiled(issue({
      action: "BACK",
      from: "details-play",
      expected: "hero-watch",
      observed: "search-query",
      sequence: [{ key: "BACK", repeat: 1 }],
    }));
    const harness = fakeDriver({
      snapshot: () => snapshot(focus),
      press: (key) => {
        focus = "hero-watch";
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, plan);

    expect(result.status).toBe("fixed");
    expect(result.reason).toBeNull();
  });

  it("uses element-state assertions to replay and prove correction of a modal focus trap", async () => {
    const trapIssue = issue({
      action: "BACK",
      from: "profile-primary",
      expected: null,
      observed: "profile-primary",
      rule: "remote.focus-trap",
      sequence: [{ key: "BACK", repeat: 1 }],
    });
    let dialogOpen = true;
    let focus = "profile-primary";
    const tree = (): readonly UiNodeSnapshot[] => dialogOpen
      ? [uiNode("profile-dialog", {
        modal: true,
        role: "dialog",
        children: [uiNode("profile-primary", { focused: true })],
      })]
      : [uiNode("home", { focused: true })];
    const trapPlan = compiled(trapIssue);
    expect(trapPlan.elementStateAssertions).toEqual([{
      selector: { roles: ["dialog", "alertdialog"] },
      checkpoint: { present: true, visible: true, modal: true },
      reproduced: { present: true, visible: true, modal: true },
      fixed: { present: false },
    }]);
    const reproducedHarness = fakeDriver({
      snapshot: () => snapshot(focus, tree()),
    });
    const reproduced = await executeReplay(
      reproducedHarness.driver,
      trapPlan,
    );
    expect(reproduced.status).toBe("reproduced");

    dialogOpen = true;
    focus = "profile-primary";
    const fixedHarness = fakeDriver({
      snapshot: () => snapshot(focus, tree()),
      press: (key) => {
        dialogOpen = false;
        focus = "home";
        return actionResult(key);
      },
    });
    const fixed = await executeReplay(
      fixedHarness.driver,
      trapPlan,
    );
    expect(fixed.status).toBe("fixed");
  });

  it("proves keyboard modal focus escape only when the same complete modal contains focus", async () => {
    const modalIssue = issue({
      action: "TAB", from: "inside", expected: "dialog", observed: "outside",
      rule: "keyboard.modal-focus-escape", sequence: [{ key: "TAB", repeat: 1 }],
    });
    const modalPlan = compiled(modalIssue);
    expect(modalPlan.elementStateAssertions).toEqual([{
      selector: { roles: ["dialog", "alertdialog"] },
      checkpoint: { present: true, visible: true, modal: true, containsFocus: true },
      reproduced: { present: true, visible: true, modal: true, containsFocus: false,
        sameAsCheckpoint: true, sameLocationAsCheckpoint: true },
      fixed: { present: true, visible: true, modal: true, containsFocus: true,
        sameAsCheckpoint: true, sameLocationAsCheckpoint: true },
    }]);

    let focus: "inside" | "inside-secondary" | "outside" = "inside";
    const tree = (dialogId = "dialog"): readonly UiNodeSnapshot[] => [
      uiNode(dialogId, { role: "dialog", modal: true, children: [
        uiNode("inside", { focused: focus === "inside" }),
        uiNode("inside-secondary", { focused: focus === "inside-secondary" }),
      ] }),
      uiNode("outside", { focused: focus === "outside" }),
    ];
    const reproducedHarness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree()),
      press: (key) => { focus = "outside"; return actionResult(key); },
    });
    expect((await executeReplay(reproducedHarness.driver, modalPlan)).status).toBe("reproduced");

    focus = "inside";
    const fixedHarness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree()),
      press: (key) => { focus = "inside-secondary"; return actionResult(key); },
    });
    expect((await executeReplay(fixedHarness.driver, modalPlan)).status).toBe("fixed");
  });

  it("does not prove a modal fix when the dialog is replaced or the UI tree is truncated", async () => {
    const modalPlan = compiled(issue({
      action: "SHIFT_TAB", from: "inside", expected: "dialog", observed: "outside",
      rule: "keyboard.modal-focus-escape", sequence: [{ key: "SHIFT_TAB", repeat: 1 }],
    }));
    let focus: "inside" | "outside" = "inside";
    let dialogId = "dialog";
    let afterAction = false;
    const tree = (): readonly UiNodeSnapshot[] => [
      uiNode(dialogId, { role: "dialog", modal: true, children: [
        uiNode("inside", { focused: focus === "inside" }),
      ] }),
      uiNode("outside", { focused: focus === "outside" }),
    ];
    const replacedHarness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree()),
      press: (key) => {
        focus = "inside";
        dialogId = "replacement-dialog";
        return actionResult(key);
      },
    });
    expect((await executeReplay(replacedHarness.driver, modalPlan)).status).toBe("inconclusive");

    focus = "inside";
    dialogId = "dialog";
    afterAction = false;
    const truncatedHarness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree(), afterAction),
      press: (key) => {
        afterAction = true;
        return actionResult(key);
      },
    });
    expect((await executeReplay(truncatedHarness.driver, modalPlan)).status).toBe("inconclusive");
  });

  it("fails closed when a replacement modal reuses the original stable ID but changes accessible identity", async () => {
    const modalPlan = compiled(issue({
      action: "TAB", from: "inside", expected: "dialog", observed: "outside",
      rule: "keyboard.modal-focus-escape", sequence: [{ key: "TAB", repeat: 1 }],
    }));
    let replaced = false;
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot(replaced ? "new-control" : "inside", [
        {
          ...uiNode("dialog", { role: "dialog", modal: true, children: [
            uiNode(replaced ? "new-control" : "inside", { focused: true }),
          ] }),
          name: replaced ? "Different dialog" : "Help dialog",
        },
      ]),
      press: (key) => { replaced = true; return actionResult(key); },
    });
    const result = await executeReplay(harness.driver, modalPlan, { confirmStableFix: true });
    expect(result.status).toBe("inconclusive");
    expect(result.reason?.code).toBe("observation-unavailable");
  });

  it("rejects an identity assertion that supplies no effective predicate", () => {
    const sourceIssue = issue({
      action: "TAB", from: "inside", expected: "dialog", observed: "outside",
      rule: "keyboard.modal-focus-escape", sequence: [{ key: "TAB", repeat: 1 }],
    });
    const base = compiled(sourceIssue);
    const rejected = compileReplay(base.replay, {
      sourceIssue,
      elementStateAssertions: [{
        selector: { role: "dialog" },
        fixed: { sameAsCheckpoint: false },
      }],
    });
    expect(rejected).toMatchObject({ status: "invalid",
      reason: { code: "invalid-replay" } });
  });

  it("does not falsely verify a temporarily contained focus before a delayed escape", async () => {
    const modalPlan = compiled(issue({
      action: "TAB", from: "inside", expected: "dialog", observed: "outside",
      rule: "keyboard.modal-focus-escape", sequence: [{ key: "TAB", repeat: 1 }],
    }));
    let focus = "inside";
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, [
        uiNode("dialog", { role: "dialog", modal: true, children: [
          uiNode("inside", { focused: focus === "inside" }),
        ] }),
        uiNode("outside", { focused: focus === "outside" }),
      ]),
      press: (key) => {
        setTimeout(() => { focus = "outside"; }, 220);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, modalPlan, { confirmStableFix: true });
    expect(result.status).toBe("reproduced");
    expect(result.actionsPressed).toBe(1);
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("independently reproduces null-focus modal Tab loss and verifies restored contained focus", async () => {
    const lostIssue = issue({
      rule: "keyboard.modal-tab-focus-loss", action: "SHIFT_TAB",
      from: "inside", expected: "dialog", observed: null,
      sequence: [{ key: "SHIFT_TAB", repeat: 1 }],
    });
    const plan = compiled(lostIssue);
    expect(plan.keyboardOracle).toBe("modal-tab-focus-loss");
    expect(plan.elementStateAssertions).toEqual([{
      selector: { roles: ["dialog", "alertdialog"] },
      checkpoint: { present: true, visible: true, modal: true, containsFocus: true },
      reproduced: { present: true, visible: true, modal: true, focusAbsent: true,
        sameAsCheckpoint: true, sameLocationAsCheckpoint: true },
      fixed: { present: true, visible: true, modal: true, containsFocus: true,
        sameAsCheckpoint: true, sameLocationAsCheckpoint: true },
    }]);
    let focus: string | null = "inside";
    const tree = (): readonly UiNodeSnapshot[] => [
      { ...uiNode("dialog", { role: "dialog", modal: true, children: [
        uiNode("inside", { focused: focus === "inside" }),
        uiNode("secondary", { focused: focus === "secondary" }),
      ] }), name: "Help dialog" },
      uiNode("outside", { focused: focus === "outside" }),
    ];
    const observed = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree()),
      press: (key) => { focus = null; return actionResult(key); },
    });
    expect((await executeReplay(observed.driver, plan)).status).toBe("reproduced");
    expect(observed.pressed).toEqual(["SHIFT_TAB"]);
    focus = "inside";
    const repaired = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, tree()),
      press: (key) => { focus = "secondary"; return actionResult(key); },
    });
    expect((await executeReplay(repaired.driver, plan)).status).toBe("fixed");
    expect(repaired.pressed).toEqual(["SHIFT_TAB"]);
  });

  it("never declares a modal Tab-loss fix from outside focus, unobserved focus or replacement", async () => {
    const plan = compiled(issue({
      rule: "keyboard.modal-tab-focus-loss", action: "TAB",
      from: "inside", expected: "dialog", observed: null, sequence: [{ key: "TAB", repeat: 1 }],
    }));
    for (const scenario of ["outside", "unavailable", "replaced", "missing-source", "ambiguous", "hidden-focused"] as const) {
      let after = false;
      const harness = fakeDriver({
        snapshot: () => {
          const children: readonly UiNodeSnapshot[] = after && scenario === "missing-source"
            ? [uiNode("secondary", { focused: true })]
            : [uiNode("inside", { focused: !after }),
              { ...uiNode("secondary", { focused: after && scenario !== "outside" }),
                visible: !(after && scenario === "hidden-focused") }];
          const tree: readonly UiNodeSnapshot[] = [
            { ...uiNode("dialog", { role: "dialog", modal: true, children }),
              name: after && scenario === "replaced" ? "Different dialog" : "Help dialog" },
            uiNode("outside", { focused: after && scenario === "outside" }),
            ...(after && scenario === "ambiguous"
              ? [uiNode("other-dialog", { role: "dialog", modal: true })] : []),
          ];
          const current = completeWebSnapshot(!after ? "inside"
            : scenario === "outside" ? "outside" : "secondary", tree);
          return after && scenario === "unavailable"
            ? { ...current, focusedElement: unavailableObservation("not-observed") }
            : current;
        },
        press: (key) => { after = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, scenario).toBe("inconclusive");
      expect(harness.pressed, scenario).toEqual(["TAB"]);
    }
  });

  it("refuses a transient null-focus observation contradicted by the complete UI tree", async () => {
    const plan = compiled(issue({
      rule: "keyboard.modal-tab-focus-loss", action: "TAB",
      from: "inside", expected: "dialog", observed: null, sequence: [{ key: "TAB", repeat: 1 }],
    }));
    let after = false;
    const harness = fakeDriver({
      snapshot: () => ({
        ...completeWebSnapshot(after ? null : "inside", [
          uiNode("dialog", { role: "dialog", modal: true, children: [
            uiNode("inside", { focused: !after }),
            uiNode("secondary", { focused: after }),
          ] }),
        ]),
      }),
      press: (key) => { after = true; return actionResult(key); },
    });
    expect((await executeReplay(harness.driver, plan)).status).toBe("inconclusive");
  });

  it("does not call a short-lived null-focus blur a reproduced keyboard failure", async () => {
    const plan = compiled(issue({
      rule: "keyboard.modal-tab-focus-loss", action: "TAB",
      from: "inside", expected: "dialog", observed: null, sequence: [{ key: "TAB", repeat: 1 }],
    }));
    let focus: string | null = "inside";
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, [
        uiNode("dialog", { role: "dialog", modal: true, children: [
          uiNode("inside", { focused: focus === "inside" }),
          uiNode("second", { focused: focus === "second" }),
        ] }),
      ]),
      press: (key) => {
        focus = null;
        setTimeout(() => { focus = "second"; }, 230);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(result.status).toBe("inconclusive");
    expect(result.reason?.code).toBe("assertion-drift");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("independently verifies a safe SELECT modal-open repair using the original modal and opener identities", async () => {
    const plan = compiled(modalOpenIssue());
    expect(plan.keyboardOracle).toBe("modal-open-focus-not-transferred");
    expect(plan.keyboardModalOpenIdentity).toEqual(modalOpenWitness);
    const before = modalOpenSnapshot("open-preferences");
    const reproduced = fakeDriver({
      snapshot: () => reproduced.pressed.length === 0
        ? before : modalOpenSnapshot("open-preferences", { opened: true }),
    });
    const original = await executeReplay(reproduced.driver, plan);
    expect(original.status).toBe("reproduced");
    expect(reproduced.pressed).toEqual(["SELECT"]);

    let opened = false;
    const fixed = fakeDriver({
      snapshot: () => opened
        ? modalOpenSnapshot("save-preferences", { opened: true })
        : before,
      press: (key) => { opened = true; return actionResult(key); },
    });
    const corrected = await executeReplay(fixed.driver, plan);
    expect(corrected.status).toBe("fixed");
    expect(fixed.pressed).toEqual(["SELECT"]);
  });

  it("fails closed when saved modal-open semantic evidence is missing, forged or noncanonical", async () => {
    const original = modalOpenIssue();
    const originalTransition = original.transition;
    const identityEvidence = original.evidence.find((entry) => entry.kind === "verified-fact");
    if (originalTransition === null || identityEvidence === undefined) {
      throw new Error("Modal-open test fixture has incomplete original provenance.");
    }
    const malformed = [
      { ...original, evidence: original.evidence.filter((entry) => entry.kind !== "verified-fact") },
      { ...original, evidence: original.evidence.map((entry) => entry.kind === "verified-fact"
        ? { ...entry, source: "other:v1" } : entry) },
      { ...original, evidence: original.evidence.map((entry) => entry.kind === "verified-fact"
        ? { ...entry, summary: ` ${entry.summary}` } : entry) },
      { ...original, evidence: original.evidence.map((entry) => entry.kind === "verified-fact"
        ? { ...entry, summary: JSON.stringify({ ...modalOpenWitness, ignored: true }) } : entry) },
      { ...original, evidence: original.evidence.map((entry) => entry.kind === "verified-fact"
        ? { ...entry, summary: JSON.stringify({ ...modalOpenWitness,
          modal: { ...modalOpenWitness.modal, name: "Different modal" } }) } : entry),
        transition: { ...originalTransition, expectedElement: "wrong-modal" } },
      { ...original, evidence: [...original.evidence, identityEvidence] },
      { ...original, confidence: "heuristic" as const },
      { ...original, evidence: original.evidence.filter((entry) => entry.kind !== "deterministic-failure") },
    ];
    for (const candidate of malformed) {
      const plan = compiled(candidate);
      expect(plan.keyboardOracle).toBe("review-only");
      const harness = fakeDriver({ snapshot: () => modalOpenSnapshot("open-preferences") });
      expect((await executeReplay(harness.driver, plan)).status).toBe("inconclusive");
      expect(harness.pressed).toEqual([]);
    }
  });

  it("accepts only the original issue-owned reporter transition artifact path for a modal-open witness", () => {
    const original = modalOpenIssue();
    const path = `evidence/${original.id}/transition.json`;
    const withReporterArtifact: TVDoctorIssue = {
      ...original,
      evidence: original.evidence.map((entry) => entry.source === "tvdoctor.keyboard.modal-open/v1"
        ? { ...entry, artifact: path } : entry),
    };
    expect(compiled(withReporterArtifact).keyboardOracle).toBe("modal-open-focus-not-transferred");
    for (const artifact of [
      "../transition.json",
      `evidence/${original.id}/replay.json`,
      `evidence/OTHER-ISSUE/transition.json`,
      `evidence/${original.id}/../transition.json`,
      `evidence\\${original.id}\\transition.json`,
      `evidence/${original.id}/transition.json?query=1`,
    ]) {
      const changed: TVDoctorIssue = {
        ...original,
        evidence: original.evidence.map((entry) => entry.source === "tvdoctor.keyboard.modal-open/v1"
          ? { ...entry, artifact } : entry),
      };
      expect(compiled(changed).keyboardOracle, artifact).toBe("review-only");
    }
  });

  it("refuses modal-open false fixes from changed role/name/ID, moved opener, extra dialog or outside focus", async () => {
    const plan = compiled(modalOpenIssue());
    const cases: readonly { readonly name: string; readonly focus: "open-preferences" | "save-preferences" | "other";
      readonly options: Parameters<typeof modalOpenSnapshot>[1] }[] = [
      { name: "renamed", focus: "save-preferences", options: { opened: true, modalName: "Other dialog" } },
      { name: "new-id", focus: "save-preferences", options: { opened: true, modalId: "other-modal" } },
      { name: "different-opener", focus: "save-preferences", options: { opened: true, openerName: "Other action" } },
      { name: "route-change", focus: "save-preferences", options: { opened: true, route: "app://other" } },
      { name: "multiple-modals", focus: "save-preferences", options: { opened: true, secondModal: true } },
      { name: "hidden-control", focus: "save-preferences", options: { opened: true, hiddenSave: true } },
      { name: "outside-focus", focus: "other", options: { opened: true } },
    ];
    for (const scenario of cases) {
      let opened = false;
      const harness = fakeDriver({
        snapshot: () => opened
          ? modalOpenSnapshot(scenario.focus, scenario.options)
          : modalOpenSnapshot("open-preferences"),
        press: (key) => { opened = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, scenario.name).toBe("inconclusive");
      expect(harness.pressed).toEqual(["SELECT"]);
    }
  });

  it("rejects a delayed semantic modal replacement reusing the original stable ID", async () => {
    const plan = compiled(modalOpenIssue());
    let opened = false;
    let changed = false;
    const harness = fakeDriver({
      snapshot: () => !opened ? modalOpenSnapshot("open-preferences")
        : modalOpenSnapshot("save-preferences", {
          opened: true, modalName: changed ? "Other dialog" : "Preferences",
        }),
      press: (key) => {
        opened = true;
        setTimeout(() => { changed = true; }, 250);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(result.status).toBe("inconclusive");
    expect(result.reason?.code).toBe("observation-unavailable");
  });

  it("keeps all four currently heuristic keyboard rules inconclusive even with a forged deterministic replay", async () => {
    const cases: readonly { readonly rule: string; readonly action: RemoteKey;
      readonly from: string | null; readonly expected: string | null; readonly observed: string | null }[] = [
      { rule: "keyboard.escape-focus-loss", action: "BACK",
        from: "dialog", expected: null, observed: null },
      { rule: "keyboard.focus-offscreen", action: "TAB",
        from: null, expected: null, observed: "offscreen" },
      { rule: "keyboard.possible-focus-trap", action: "TAB",
        from: "one", expected: null, observed: "one" },
      { rule: "keyboard.unvisited-control", action: "TAB",
        from: null, expected: "two", observed: null },
    ];
    for (const candidate of cases) {
      const synthetic = issue({ ...candidate, confidence: "deterministic",
        reproductionConfidence: "deterministic", sequence: [{ key: candidate.action, repeat: 1 }] });
      const plan = compiled(synthetic);
      expect(plan.keyboardOracle).toBe("review-only");
      const harness = fakeDriver({ snapshot: () => completeWebSnapshot("one", [uiNode("one", { focused: true })]) });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, candidate.rule).toBe("inconclusive");
      expect(result.reason?.code, candidate.rule).toBe("observation-unavailable");
      expect(harness.pressed, candidate.rule).toEqual([]);
      expect(harness.resets, candidate.rule).toEqual([]);
    }
  });

  it("rejects fabricated modal provenance, even when the result happens to be contained", async () => {
    const actual = issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] });
    const candidates: readonly TVDoctorIssue[] = [
      { ...actual, evidence: [] },
      { ...actual, confidence: "heuristic" },
      { ...actual, reproduction: { ...actual.reproduction, confidence: "best-effort" } as TVDoctorIssue["reproduction"] },
      { ...actual, transition: {
        fromElement: "inside", action: "TAB", expectedElement: null, observedElement: "outside",
      } },
    ];
    for (const candidate of candidates) {
      const plan = compiled(candidate);
      expect(plan.keyboardOracle).toBe("review-only");
      const harness = fakeDriver({ snapshot: () => completeWebSnapshot("inside", [
        uiNode("dialog", { role: "dialog", modal: true,
          children: [uiNode("inside", { focused: true })] }),
      ]) });
      expect((await executeReplay(harness.driver, plan)).status).toBe("inconclusive");
      expect(harness.pressed).toEqual([]);
    }
  });

  it("requires exact stable source focus and a unique named modal before replaying Tab", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    const wrongSource = completeWebSnapshot("other", [
      uiNode("dialog", { role: "dialog", modal: true,
        children: [uiNode("other", { focused: true }), uiNode("inside")] }),
    ]);
    const duplicateModal = completeWebSnapshot("inside", [
      uiNode("dialog", { role: "dialog", modal: true, children: [uiNode("inside", { focused: true })] }),
      uiNode("second-modal", { role: "dialog", modal: true }),
    ]);
    const ambiguousSource = completeWebSnapshot("inside", [
      uiNode("dialog", { role: "dialog", modal: true, children: [
        uiNode("inside", { focused: true }),
        uiNode("inside", { focused: false }),
      ] }),
    ]);
    const withoutStableSource = completeWebSnapshot("inside", [
      uiNode("dialog", { role: "dialog", modal: true, children: [uiNode("inside", { focused: true })] }),
    ]);
    const withoutStableFocus: StateSnapshot = {
      ...withoutStableSource,
      focusedElement: availableObservation({ role: "button", name: "inside" }),
    };
    for (const original of [wrongSource, duplicateModal, ambiguousSource, withoutStableFocus]) {
      const harness = fakeDriver({ snapshot: () => original });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status).toBe("inconclusive");
      expect(harness.pressed).toEqual([]);
    }
  });

  it("rejects a changed route or replaced original control even when focus remains inside the same modal ID", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    for (const scenario of ["different-route", "replaced-source", "renamed-modal"] as const) {
      let after = false;
      const harness = fakeDriver({
        snapshot: () => {
          const originalSource = uiNode("inside", { focused: !after });
          const children: UiNodeSnapshot[] = after
            ? scenario === "replaced-source"
              ? [uiNode("replacement", { focused: true })]
              : [originalSource, uiNode("second", { focused: true })]
            : [originalSource, uiNode("second")];
          const current = completeWebSnapshot(after
            ? scenario === "replaced-source" ? "replacement" : "second" : "inside", [
            { ...uiNode("dialog", { role: "dialog", modal: true, children }),
              name: after && scenario === "renamed-modal" ? "Unrelated replacement" : "Help dialog" },
          ]);
          return after && scenario === "different-route"
            ? { ...current, location: availableObservation("app://unrelated-page") } : current;
        },
        press: (key) => { after = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, scenario).toBe("inconclusive");
      expect(result.reason?.code, scenario).toBe("observation-unavailable");
      expect(harness.pressed).toEqual(["TAB"]);
    }
  });

  it("rejects a delayed same-ID replacement with a changed accessible modal name", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let changed = false;
    let focus = "inside";
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot(focus, [
        { ...uiNode("dialog", { role: "dialog", modal: true,
          children: changed
            ? [uiNode("replacement", { focused: true })]
            : [uiNode("inside", { focused: focus === "inside" }),
              uiNode("second", { focused: focus === "second" })] }),
          name: changed ? "Different dialog" : "Help dialog" },
      ]),
      press: (key) => {
        focus = "second";
        setTimeout(() => { changed = true; focus = "replacement"; }, 250);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(result.status).toBe("inconclusive");
    expect(result.reason?.code).toBe("observation-unavailable");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("refuses FIXED when a delayed replacement preserves modal ID, name and source but swaps a sibling control", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let changed = false;
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot("inside", [
        { ...uiNode("dialog", { role: "dialog", modal: true, children: [
          uiNode("inside", { focused: true }),
          uiNode(changed ? "unrelated-replacement" : "original-secondary"),
        ] }), name: "Help dialog" },
      ]),
      press: (key) => {
        setTimeout(() => { changed = true; }, 260);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, plan, { confirmStableFix: true });
    expect(changed).toBe(true);
    expect(result.status).toBe("inconclusive");
    expect(result.reason?.code).toBe("observation-unavailable");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("rejects same-ID/name modal controls with renamed, duplicate or reparented accessible structure", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    for (const scenario of ["renamed", "role-changed", "duplicate", "reparented", "renamed-group"] as const) {
      let after = false;
      const tree = (): readonly UiNodeSnapshot[] => {
        const source = uiNode("inside", { focused: !after });
        const secondary = {
          ...uiNode("secondary", { focused: after }),
          name: after && scenario === "renamed" ? "Unrelated action" : "Secondary action",
          role: after && scenario === "role-changed" ? "link" : "button",
        };
        const left = { ...uiNode("left-group", { role: "group", children: [
          source, ...(after && scenario === "reparented" ? [] : [secondary]),
        ] }), name: after && scenario === "renamed-group"
          ? "Unrelated section" : "Primary actions", focusable: false };
        const right = { ...uiNode("right-group", { role: "group", children: [
          ...(after && scenario === "reparented" ? [secondary] : []),
        ] }), name: "Other actions", focusable: false };
        return [
          { ...uiNode("dialog", { role: "dialog", modal: true, children: [
            left, right,
            ...(after && scenario === "duplicate" ? [uiNode("secondary")] : []),
          ] }), name: "Help dialog" },
        ];
      };
      const harness = fakeDriver({
        snapshot: () => {
          const current = completeWebSnapshot(after ? "secondary" : "inside", tree());
          return after ? { ...current, focusedElement: availableObservation({
            stableId: "secondary",
            role: scenario === "role-changed" ? "link" : "button",
            name: scenario === "renamed" ? "Unrelated action" : "Secondary action",
          }) } : current;
        },
        press: (key) => { after = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, scenario).toBe("inconclusive");
      expect(result.reason?.code, scenario).toBe("observation-unavailable");
      expect(harness.pressed).toEqual(["TAB"]);
    }
  });

  it("still verifies a stable named modal after real focus movement and benign unrelated DOM changes", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "inside", expected: "dialog", observed: "outside",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let after = false;
    const harness = fakeDriver({
      snapshot: () => completeWebSnapshot(after ? "secondary" : "inside", [
        { ...uiNode("dialog", { role: "dialog", modal: true, children: [
          { ...uiNode("controls", { role: "group", children: [
            uiNode("inside", { focused: !after }),
            uiNode("secondary", { focused: after }),
            ...(after ? [{ ...uiNode("new-help-control"), role: null, name: null }] : []),
          ] }), name: "Actions", focusable: false },
          { ...uiNode("description"), role: "paragraph", focusable: false,
            text: after ? "Updated guidance" : "Initial guidance" },
        ] }), name: "Help dialog", focusable: false },
        uiNode(after ? "live-status-updated" : "live-status-before"),
      ]),
      press: (key) => { after = true; return actionResult(key); },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(result.status).toBe("fixed");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("independently verifies a repaired entirely ID-less modal with unique named controls", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let focus: IdlessFocus = "Review export";
    const harness = fakeDriver({
      snapshot: () => idlessModalSnapshot(focus),
      press: (key) => { focus = "Confirm export"; return actionResult(key); },
    });
    const result = await executeReplay(harness.driver, plan, { confirmStableFix: true });
    expect(result.status).toBe("fixed");
    expect(result.actionsPressed).toBe(1);
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("independently reproduces focus escape from a uniquely identified ID-less modal", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let focus: IdlessFocus = "Review export";
    const harness = fakeDriver({
      snapshot: () => idlessModalSnapshot(focus),
      press: (key) => { focus = "Invoices"; return actionResult(key); },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(result.status).toBe("reproduced");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it.each([
    { sourceId: "source-id", modalId: null },
    { sourceId: null, modalId: "dialog-id" },
  ])("verifies mixed modal identity %j against the original witness", async (identity) => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: identity.sourceId ?? "Review export", expected: identity.modalId ?? "Export invoice",
      observed: "Invoices", sequence: [{ key: "TAB", repeat: 1 }] }));
    let focus: IdlessFocus = "Review export";
    const harness = fakeDriver({ snapshot: () => idlessModalSnapshot(focus, identity),
      press: (key) => { focus = "Confirm export"; return actionResult(key); } });
    const witness = createModalReplayWitness(idlessModalSnapshot("Review export", identity),
      identity.sourceId ?? "Review export", identity.modalId ?? "Export invoice");
    if (witness === null) throw new Error("Expected original witness");
    const result = await executeReplay(harness.driver, plan, { originalModalWitness: witness });
    expect(result.status).toBe("fixed");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it.each([{}, { secondaryId: "secondary-id" }])("binds original sibling provenance %j before and after replay", async (identity) => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    const witness = createModalReplayWitness(idlessModalSnapshot("Review export", identity),
      "Review export", "Export invoice");
    if (witness === null) throw new Error("Expected original witness");
    expect(witness.originalControls).toHaveLength(2);
    for (const mutation of [
      { secondaryName: "Replacement" }, { omitSecondary: true },
      { secondaryReparented: true }, { secondaryCollision: true },
    ]) {
      expect(createModalReplayWitness(idlessModalSnapshot("Review export", { ...identity, secondaryCollision: true }),
        "Review export", "Export invoice")).toBeNull();
      const before = fakeDriver({ snapshot: () => idlessModalSnapshot("Review export", { ...identity, ...mutation }) });
      expect((await executeReplay(before.driver, plan, { originalModalWitness: witness })).status).toBe("inconclusive");
      expect(before.pressed).toEqual([]);
      let after = false;
      const replay = fakeDriver({ snapshot: () => after
        ? idlessModalSnapshot("Review export", { ...identity, ...mutation })
        : idlessModalSnapshot("Review export", identity),
      press: (key) => { after = true; return actionResult(key); } });
      expect((await executeReplay(replay.driver, plan, { originalModalWitness: witness })).status).toBe("inconclusive");
      expect(replay.pressed).toEqual(["TAB"]);
    }
    const legacy = { route: witness.route, modal: witness.modal, source: witness.source, ancestors: witness.ancestors };
    const missing = fakeDriver({ snapshot: () => idlessModalSnapshot("Review export", identity) });
    expect((await executeReplay(missing.driver, plan, { originalModalWitness: legacy })).status).toBe("inconclusive");
    expect(missing.pressed).toEqual([]);
  });

  it("fails closed before sending Tab for incomplete or ambiguous ID-less modal checkpoints", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    const cases = [
      ["duplicate-source", idlessModalSnapshot("Review export", { duplicateSource: true })],
      ["duplicate-modal", idlessModalSnapshot("Review export", { duplicateModal: true })],
      ["missing-focused-node", idlessModalSnapshot("Review export", { missingSource: true })],
      ["missing-focus", idlessModalSnapshot(null)],
      ["unnamed-focus-role", idlessModalSnapshot("Review export", { noFocusRole: true })],
      ["wrong-modal", idlessModalSnapshot("Review export", { modalName: "Different export" })],
      ["wrong-source", idlessModalSnapshot("Review export", { sourceName: "Unrelated control" })],
      ["truncated-tree", idlessModalSnapshot("Review export", { truncate: true })],
      ["mixed-source-id", idlessModalSnapshot("Review export", { sourceId: "source-id" })],
      ["mixed-modal-id", idlessModalSnapshot("Review export", { modalId: "dialog-id" })],
    ] as const;
    for (const [label, checkpoint] of cases) {
      const harness = fakeDriver({ snapshot: () => checkpoint });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, label).toBe("inconclusive");
      expect(harness.pressed, label).toEqual([]);
    }
  });

  it("fails closed for ID-less modal replacement, renamed/reparented descendants and duplicate names after Tab", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    const scenarios = [
      ["changed-modal", { modalName: "Different export" }],
      ["removed-original-control", { omitSecondary: true }],
      ["renamed-original-control", { secondaryName: "Unrelated action" }],
      ["reparented-original-source", { sourceOutsideGroup: true }],
      ["renamed-semantic-parent", { groupName: "Unrelated options" }],
      ["changed-original-role", { sourceRole: "link" }],
      ["ambiguous-reused-name", { duplicateAfter: true }],
      ["ambiguous-semantic-ancestor", { duplicateGroup: true }],
      ["duplicate-source-outside-modal", { duplicateSource: true }],
      ["new-modal-id", { modalId: "replacement-dialog" }],
      ["new-source-id", { sourceId: "replacement-source" }],
      ["hidden-original", { hideOriginal: true }],
      ["truncated", { truncate: true }],
      ["changed-route", { location: "app://unrelated" }],
    ] as const;
    for (const [label, options] of scenarios) {
      let after = false;
      const harness = fakeDriver({
        snapshot: () => after
          ? idlessModalSnapshot("Confirm export", options)
          : idlessModalSnapshot("Review export"),
        press: (key) => { after = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, label).toBe("inconclusive");
      expect(harness.pressed, label).toEqual(["TAB"]);
    }
  });

  it("does not report FIXED from missing or ambiguous ID-less post-TAB focus", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    for (const caseName of ["missing-focus", "duplicate-outside-focus", "missing-focus-role"] as const) {
      let after = false;
      const harness = fakeDriver({
        snapshot: () => after
          ? idlessModalSnapshot(caseName === "missing-focus" ? null : "Invoices", {
            ...(caseName === "duplicate-outside-focus" ? { duplicateOutside: true } : {}),
            ...(caseName === "missing-focus-role" ? { noFocusRole: true } : {}),
          })
          : idlessModalSnapshot("Review export"),
        press: (key) => { after = true; return actionResult(key); },
      });
      const result = await executeReplay(harness.driver, plan);
      expect(result.status, caseName).toBe("inconclusive");
      expect(harness.pressed).toEqual(["TAB"]);
    }
  });

  it("does not certify an ID-less modal with a transient fixed state followed by semantic replacement", async () => {
    const plan = compiled(issue({ rule: "keyboard.modal-focus-escape", action: "TAB",
      from: "Review export", expected: "Export invoice", observed: "Invoices",
      sequence: [{ key: "TAB", repeat: 1 }] }));
    let focus: IdlessFocus = "Review export";
    let replaced = false;
    const harness = fakeDriver({
      snapshot: () => idlessModalSnapshot(focus, {
        ...(replaced ? { secondaryName: "Unrelated action" } : {}),
      }),
      press: (key) => {
        focus = "Confirm export";
        setTimeout(() => { replaced = true; }, 260);
        return actionResult(key);
      },
    });
    const result = await executeReplay(harness.driver, plan);
    expect(replaced).toBe(true);
    expect(result.status).toBe("inconclusive");
    expect(harness.pressed).toEqual(["TAB"]);
  });

  it("returns inconclusive for a post-assertion state that matches neither outcome", async () => {
    let focus = "hero-watch";
    const harness = fakeDriver({
      snapshot: () => snapshot(focus),
      press: (key) => {
        focus = "unrelated-footer";
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "inconclusive",
      reason: { code: "assertion-drift", phase: "evaluation" },
    });
  });

  it("prioritises stable focus identity over a conflicting accessible name", async () => {
    let afterAssertion = false;
    const harness = fakeDriver({
      snapshot: () => afterAssertion
        ? {
          ...snapshot("hero-watch"),
          focusedElement: availableObservation({
            stableId: "hero-watch",
            name: "hero-more-info",
            role: "button",
          }),
        }
        : snapshot("hero-watch"),
      press: (key) => {
        afterAssertion = true;
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result.status).toBe("reproduced");
  });

  it("isolates replay classification from mutations inside evidence hooks", async () => {
    const harness = fakeDriver({ snapshot: () => snapshot("hero-watch") });
    const plan = compiled(issue());

    const result = await executeReplay(harness.driver, plan, {
      evidence: {
        captureBefore: (context) => {
          const mutable = context as unknown as {
            plan: { assertion: { action: RemoteKey } };
            snapshot: { focusedElement: { value: { stableId: string } } };
          };
          mutable.plan.assertion.action = "LEFT";
          mutable.snapshot.focusedElement.value.stableId = "hero-more-info";
        },
        captureAfter: (context) => {
          const mutable = context as unknown as {
            afterSnapshot: { focusedElement: { value: { stableId: string } } };
          };
          mutable.afterSnapshot.focusedElement.value.stableId = "hero-more-info";
        },
      },
    });

    expect(result.status).toBe("reproduced");
    expect(harness.pressed).toEqual(["RIGHT"]);
    expect(plan.assertion.action).toBe("RIGHT");
    expect(result.evidence.afterSnapshot?.focusedElement).toMatchObject({
      status: "available",
      value: { stableId: "hero-watch" },
    });
  });

  it("returns error when a driver operation throws", async () => {
    const harness = fakeDriver({
      capabilities: async () => {
        throw new Error("driver disconnected");
      },
      snapshot: () => snapshot("hero-watch"),
    });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "error",
      reason: {
        code: "driver-error",
        phase: "capabilities",
        message: "driver disconnected",
      },
    });
  });

  it("returns error instead of throwing when a malformed snapshot cannot be evaluated", async () => {
    const malformed = {
      ...snapshot("hero-watch"),
      focusedElement: null,
    } as unknown as StateSnapshot;
    const harness = fakeDriver({ snapshot: () => malformed });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "error",
      reason: { code: "evaluation-error", phase: "checkpoint" },
    });
  });

  it("keeps unavailable reset and remote input explicitly inconclusive", async () => {
    const noReset = fakeDriver({
      reset: false,
      snapshot: () => snapshot("hero-watch"),
    });
    await expect(executeReplay(noReset.driver, compiled(issue()))).resolves.toMatchObject({
      status: "inconclusive",
      reason: { code: "reset-unavailable", phase: "reset" },
    });

    const noRemoteInput = fakeDriver({
      capabilities: async () => new Set<Capability>(["ui-tree"]),
      snapshot: () => snapshot("hero-watch"),
    });
    await expect(executeReplay(noRemoteInput.driver, compiled(issue()))).resolves.toMatchObject({
      status: "inconclusive",
      reason: { code: "remote-input-unavailable", phase: "capabilities" },
    });
  });

  it("can restore through a host hook when the driver has no reset method", async () => {
    const noReset = fakeDriver({
      reset: false,
      snapshot: () => snapshot("hero-watch"),
    });
    const restored: ResetStrategy[] = [];

    const result = await executeReplay(noReset.driver, compiled(issue()), {
      restore: (context) => {
        const { strategy } = context;
        restored.push(strategy);
        const mutable = context as unknown as {
          plan: { assertion: { action: RemoteKey } };
        };
        mutable.plan.assertion.action = "LEFT";
      },
    });

    expect(result.status).toBe("reproduced");
    expect(restored).toEqual(["reload"]);
    expect(noReset.resets).toEqual([]);
    expect(noReset.pressed).toEqual(["RIGHT"]);
  });

  it("returns inconclusive when an advertised input is unsupported", async () => {
    const harness = fakeDriver({
      snapshot: () => snapshot("hero-watch"),
      press: (key) => actionResult(key, "unsupported", "RIGHT is unavailable"),
    });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "inconclusive",
      actionsPressed: 1,
      reason: {
        code: "input-unavailable",
        phase: "assertion",
        message: "RIGHT is unavailable",
      },
    });
  });

  it("returns error for a failed input without evaluating it as a finding", async () => {
    const harness = fakeDriver({
      snapshot: () => snapshot("hero-watch"),
      press: (key) => actionResult(key, "failed", "dispatch rejected"),
    });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "error",
      actionsPressed: 1,
      reason: { code: "input-failed", phase: "assertion", message: "dispatch rejected" },
    });
    expect(result.evidence.afterSnapshot).toBeNull();
  });

  it("stops at checkpoint drift before sending the assertion action", async () => {
    const harness = fakeDriver({ snapshot: () => snapshot("somewhere-else") });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "inconclusive",
      actionsPressed: 0,
      reason: { code: "checkpoint-drift", phase: "checkpoint" },
    });
    expect(harness.pressed).toEqual([]);
  });

  it("enforces action and duration budgets across the workflow", async () => {
    const twoActionPlan = compiled(issue({
      sequence: [{ key: "RIGHT", repeat: 2 }],
    }));
    const actionHarness = fakeDriver({ snapshot: () => snapshot("hero-watch") });
    const actionLimited = await executeReplay(actionHarness.driver, twoActionPlan, {
      budgets: { maxActions: 1 },
    });
    expect(actionLimited).toMatchObject({
      status: "inconclusive",
      actionsPressed: 0,
      reason: { code: "action-budget-exhausted", phase: "preflight" },
    });
    expect(actionHarness.resets).toEqual([]);
    expect(actionHarness.pressed).toEqual([]);

    const unsafeTimer = await executeReplay(actionHarness.driver, twoActionPlan, {
      budgets: { maxDurationMs: 2_147_483_648 },
    });
    expect(unsafeTimer).toMatchObject({
      status: "error",
      reason: { code: "invalid-options", phase: "preflight" },
    });

    const never = new Promise<ReadonlySet<Capability>>(() => undefined);
    const timeoutHarness = fakeDriver({
      capabilities: async () => await never,
      snapshot: () => snapshot("hero-watch"),
    });
    const timedOut = await executeReplay(timeoutHarness.driver, compiled(issue()), {
      budgets: { maxDurationMs: 10 },
    });
    expect(timedOut).toMatchObject({
      status: "inconclusive",
      actionsPressed: 0,
      reason: { code: "duration-budget-exhausted", phase: "capabilities" },
    });
  });

  it("never calls an expected match fixed for a heuristic best-effort replay", async () => {
    let focus = "hero-watch";
    const plan = compiled(issue({ confidence: "heuristic" }));
    expect(plan.confidence).toBe("best-effort");
    const harness = fakeDriver({
      snapshot: () => snapshot(focus),
      press: (key) => {
        focus = "hero-more-info";
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, plan);

    expect(result).toMatchObject({
      status: "inconclusive",
      confidence: "best-effort",
      reason: { code: "best-effort-cannot-prove-fixed", phase: "evaluation" },
    });
  });

  it("rejects a best-effort plan forged to deterministic before it can report fixed", async () => {
    let focus = "hero-watch";
    const plan = compiled(issue({ confidence: "heuristic" }));
    const mutable = plan as unknown as { confidence: string };
    mutable.confidence = "deterministic";
    const harness = fakeDriver({
      snapshot: () => snapshot(focus),
      press: (key) => {
        focus = "hero-more-info";
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, plan);

    expect(result).toMatchObject({
      status: "error",
      actionsPressed: 0,
      reason: { code: "invalid-plan", phase: "preflight" },
    });
    expect(harness.resets).toEqual([]);
    expect(harness.pressed).toEqual([]);
  });

  it("rejects coordinated assertion and checkpoint mutation after compilation", async () => {
    const plan = compiled(issue());
    const mutable = plan as unknown as {
      assertion: { fromElement: string | null };
      setup: { checkpointFocusElement: string | null };
    };
    mutable.assertion.fromElement = "forged-source";
    mutable.setup.checkpointFocusElement = "forged-source";
    const harness = fakeDriver({ snapshot: () => snapshot("forged-source") });

    const result = await executeReplay(harness.driver, plan);

    expect(result).toMatchObject({
      status: "error",
      actionsPressed: 0,
      reason: { code: "invalid-plan", phase: "preflight" },
    });
    expect(harness.resets).toEqual([]);
    expect(harness.pressed).toEqual([]);
  });

  it("executes an isolated plan snapshot when the caller mutates later during driver work", async () => {
    let releaseCapabilities: ((capabilities: ReadonlySet<Capability>) => void) | undefined;
    const capabilities = new Promise<ReadonlySet<Capability>>((resolve) => {
      releaseCapabilities = resolve;
    });
    const plan = compiled(issue());
    const harness = fakeDriver({
      capabilities: async () => await capabilities,
      snapshot: () => snapshot("hero-watch"),
    });

    const executing = executeReplay(harness.driver, plan);
    const mutable = plan as unknown as {
      assertion: { action: RemoteKey };
      confidence: string;
    };
    mutable.assertion.action = "LEFT";
    mutable.confidence = "best-effort";
    releaseCapabilities?.(new Set<Capability>(["remote-input", "ui-tree"]));
    const result = await executing;

    expect(result.status).toBe("reproduced");
    expect(result.confidence).toBe("deterministic");
    expect(harness.pressed).toEqual(["RIGHT"]);
  });

  it("defaults a standalone portable replay to best-effort and rejects a mismatched final action", () => {
    const portable = {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      id: "replay-portable",
      issueId: "issue-portable",
      reset: { strategy: "reload" },
      steps: [{ key: "RIGHT", repeat: 1 }],
      assertion: {
        type: "transition",
        fromElement: "source",
        action: "RIGHT",
        expectedElement: "expected",
        observedElement: "observed",
      },
    } as const;
    const standalone = compileReplay(portable);
    expect(standalone.status).toBe("compiled");
    if (standalone.status === "compiled") {
      expect(standalone.plan.confidence).toBe("best-effort");
    }

    expect(compileReplay({
      ...portable,
      assertion: { ...portable.assertion, action: "LEFT" },
    })).toMatchObject({
      status: "invalid",
      reason: { code: "invalid-replay" },
    });

    expect(compileReplay(portable, {
      sequenceMetadata: {
        originalSequence: [{ key: "LEFT", repeat: 1 }],
        minimizedSequence: null,
      },
    })).toMatchObject({
      status: "invalid",
      reason: {
        code: "invalid-replay",
        message: "Original sequence metadata must exactly match the executable replay steps.",
      },
    });

    expect(compileReplay(portable, { confidence: "deterministic" })).toMatchObject({
      status: "invalid",
      reason: {
        message: "Deterministic replay confidence requires correlated sourceIssue provenance.",
      },
    });
  });

  it("correlates loaded replay fields with their source issue before trusting confidence", () => {
    const sourceIssue = issue();
    const sourcePlan = compiled(sourceIssue);
    const correlated = compileReplay(sourcePlan.replay, {
      confidence: "deterministic",
      sourceIssue,
    });
    expect(correlated.status).toBe("compiled");
    if (correlated.status === "compiled") {
      expect(correlated.plan.confidence).toBe("deterministic");
    }

    expect(compileReplay({
      ...sourcePlan.replay,
      reset: { strategy: "relaunch" },
    }, {
      confidence: "deterministic",
      sourceIssue,
    })).toMatchObject({
      status: "invalid",
      reason: { message: "Replay reset strategy does not match its source issue." },
    });

    expect(compileReplay({
      ...sourcePlan.replay,
      assertion: {
        ...sourcePlan.replay.assertion,
        observedElement: "unrelated",
      },
    }, {
      confidence: "deterministic",
      sourceIssue,
    })).toMatchObject({
      status: "invalid",
      reason: { message: "Replay transition assertion does not match its source issue." },
    });
  });

  it("returns inconclusive when reproduced and corrected predicates overlap", async () => {
    let focus = "source";
    const ambiguousIssue = issue({
      from: "source",
      expected: "same-target",
      observed: "same-target",
    });
    const harness = fakeDriver({
      snapshot: () => snapshot(focus),
      press: (key) => {
        focus = "same-target";
        return actionResult(key);
      },
    });

    const result = await executeReplay(harness.driver, compiled(ambiguousIssue));

    expect(result).toMatchObject({
      status: "inconclusive",
      reason: { code: "assertion-ambiguous", phase: "evaluation" },
    });
  });

  it("does not turn unavailable checkpoint observations into a pass", async () => {
    const unavailableSnapshot: StateSnapshot = {
      ...snapshot("hero-watch"),
      focusedElement: unavailableObservation("focus API unavailable"),
    };
    const harness = fakeDriver({ snapshot: () => unavailableSnapshot });

    const result = await executeReplay(harness.driver, compiled(issue()));

    expect(result).toMatchObject({
      status: "inconclusive",
      reason: { code: "observation-unavailable", phase: "checkpoint" },
    });
  });
});
