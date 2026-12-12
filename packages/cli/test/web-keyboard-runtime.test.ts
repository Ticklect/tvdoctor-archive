import { describe, expect, it, vi } from "vitest";
import type { ExplorationResult } from "@tvdoctor/core";
import type { PlaywrightWebDriver, WebActionRuntimeErrorSnapshot } from "@tvdoctor/driver-web";
import type { RemoteKey, StateSnapshot } from "@tvdoctor/protocol";
import { independentlyReobserveWebKeyboardErrors, WebKeyboardRuntimeWitnesses } from "../src/web-keyboard-runtime.js";

function snapshot(): StateSnapshot {
  const node = { stableId: "source", role: "button", name: "Safe control", focused: true, enabled: true, visible: true, focusable: true, children: [] };
  return { location: { status: "available", value: "https://fixture.invalid/" }, focusedElement: { status: "available", value: node }, uiTree: { status: "available", value: [node] }, uiTreeMetadata: { status: "available", value: { truncated: false } } } as unknown as StateSnapshot;
}

function event(token: number, generation = 1) {
  return { token, generation, key: "TAB" as const, inputSentAtMs: token, outcome: "applied" as const, correlation: "press-window" as const, pageErrorCount: 1, errorNames: ["TypeError"], truncated: false };
}

function setup(lengths: number[], dropped = 0) {
  let last = event(1);
  let runtime: WebActionRuntimeErrorSnapshot = { events: [], droppedRecords: 0 };
  const consume = vi.fn(() => { const drained = runtime; runtime = { events: [], droppedRecords: 0 }; return drained; });
  const driver = { getLastActionRuntimeEvidence: () => last, consumeActionRuntimeErrors: consume,
    snapshot: vi.fn(async () => snapshot()), press: vi.fn(async () => {
      last = event(last.token + 1, 2);
      runtime = { events: [last], droppedRecords: 0 };
      return { outcome: "applied" as const, key: "TAB" as const, timing: { inputSentAtMs: last.inputSentAtMs } };
    }) };
  const witnesses = new WebKeyboardRuntimeWitnesses(driver);
  const actions = lengths.map((length, index) => {
    last = event(index * 2 + 2);
    runtime = { events: [event(last.token - 1), last], droppedRecords: dropped };
    const afterSnapshot = snapshot();
    witnesses.observe("TAB", afterSnapshot);
    return { beforeSnapshot: snapshot(), afterSnapshot, toScreenStateId: "screen", toFocusStateId: "focus", actionSequence: Array.from({ length }, (): RemoteKey => "TAB"), actionResult: { outcome: "applied", timing: { inputSentAtMs: last.inputSentAtMs } } };
  });
  const navigation = { graph: { actions } } as unknown as ExplorationResult;
  const restore = vi.fn(async (signal: AbortSignal) => { signal.throwIfAborted(); return snapshot(); });
  return { driver, witnesses, navigation, restore, options: { driver: driver as unknown as PlaywrightWebDriver, navigation, witnesses, restore, fixtureProfileSelection: false } };
}

describe("keyboard runtime witness accounting", () => {
  it("isolates the current press from restoration records and discloses both caps", async () => {
    const f = setup([1, 1, 1, 17]);
    const selected = f.witnesses.original(f.navigation);
    expect(selected.candidates.map(({ witness }) => witness.runtime.events.map((entry) => entry.token))).toEqual([[2], [4]]);
    expect(selected.unresolvedReasons).toEqual({ "recheck-limit": 1, "step-limit": 1 });
    const result = await independentlyReobserveWebKeyboardErrors(f.options);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.reproduction.status).toBe("unavailable");
    expect(result.unresolvedCount).toBe(2);
    expect(result.unresolvedReasons).toEqual({ "recheck-limit": 1, "step-limit": 1 });
  });

  it("rejects dropped correlation records", async () => {
    const f = setup([1], 1);
    expect(await independentlyReobserveWebKeyboardErrors(f.options)).toEqual({ issues: [], unresolvedCount: 1, unresolvedReasons: { correlation: 1 } });
    expect(f.restore).not.toHaveBeenCalled();
  });

  it("reports a cancelled restore and never dispatches later candidates", async () => {
    const f = setup([1, 1]);
    const controller = new AbortController();
    const restore = vi.fn(async (signal: AbortSignal) => { controller.abort(); expect(signal.aborted).toBe(true); return snapshot(); });
    const result = await independentlyReobserveWebKeyboardErrors({ ...f.options, restore, signal: controller.signal });
    expect(result).toEqual({ issues: [], unresolvedCount: 2, unresolvedReasons: { cancelled: 2 } });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(f.driver.press).not.toHaveBeenCalled();
  });

  it("does not start another restore after a deadline or publish a late result", async () => {
    vi.useFakeTimers();
    try {
      const f = setup([1, 1]);
      let captured: AbortSignal | undefined;
      const restore = vi.fn((signal: AbortSignal) => { captured = signal; return new Promise<StateSnapshot>(() => { /* Intentionally never settles. */ }); });
      const pending = independentlyReobserveWebKeyboardErrors({ ...f.options, restore });
      await vi.advanceTimersByTimeAsync(12_001);
      expect(await pending).toEqual({ issues: [], unresolvedCount: 2, unresolvedReasons: { deadline: 2 } });
      expect(captured?.aborted).toBe(true);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(f.driver.press).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
