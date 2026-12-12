import {
  availableObservation,
  type StateSnapshot,
  type UiNodeSnapshot,
  type TVDoctorDriver,
  type RemoteKey,
} from "@tvdoctor/protocol";
import { describe, expect, it, vi } from "vitest";
import { keyboardActionsForState, safeKeyboardDriver } from "../src/keyboard-actions.js";

function node(id: string, role: string, name: string, focused = false, children: UiNodeSnapshot[] = [], modal = false): UiNodeSnapshot {
  return {
    stableId: id, role, name, text: name, focused, enabled: true, visible: true,
    focusable: !modal, modal, selectionState: null, valueNow: null, bounds: null, children,
  };
}

function snapshot(focus: string, tree: readonly UiNodeSnapshot[]): StateSnapshot {
  const all: UiNodeSnapshot[] = [...tree];
  let focused: UiNodeSnapshot | undefined;
  while (all.length > 0) {
    const candidate = all.pop();
    if (candidate === undefined) break;
    if (candidate.stableId === focus) focused = candidate;
    all.push(...candidate.children);
  }
  return {
    capturedAt: "2026-10-11T00:00:00.000Z",
    location: availableObservation("https://example.test/path"),
    focusedElement: availableObservation(focused === undefined ? null : {
      stableId: focus,
      ...(focused.role === null ? {} : { role: focused.role }),
      ...(focused.name === null ? {} : { name: focused.name }),
    }),
    uiTree: availableObservation(tree),
  };
}

describe("opt-in safe keyboard interactions", () => {
  it("uses Tab/Shift+Tab only for untrusted page controls, links and forms", () => {
    const page = snapshot("pay", [node("pay", "button", "Buy now", true)]);
    expect(keyboardActionsForState(page)).toEqual(["TAB", "SHIFT_TAB"]);
    const link = snapshot("help", [node("help", "link", "Read documentation", true)]);
    expect(keyboardActionsForState(link)).toEqual(["TAB", "SHIFT_TAB"]);
    const form = snapshot("submit", [node("form", "form", "Payment form", false, [node("submit", "button", "Close", true)])]);
    expect(keyboardActionsForState(form)).toEqual(["TAB", "SHIFT_TAB"]);
  });

  it("allows Escape for observed modal and Enter only for explicit modal dismissal or menu navigation", () => {
    const modal = snapshot("close", [node("dialog", "dialog", "Welcome", false, [node("close", "button", "Maybe later", true)], true)]);
    expect(keyboardActionsForState(modal)).toEqual(["TAB", "SHIFT_TAB", "BACK", "SELECT"]);
    const unsafe = snapshot("danger", [node("dialog", "dialog", "Confirm", false, [node("danger", "button", "Delete account", true)], true)]);
    expect(keyboardActionsForState(unsafe)).toEqual(["TAB", "SHIFT_TAB", "BACK"]);
    const nav = snapshot("menu", [node("navigation", "navigation", "Primary", false, [node("menu", "button", "Open menu", true)])]);
    expect(keyboardActionsForState(nav)).toEqual(["TAB", "SHIFT_TAB", "SELECT"]);
  });

  it("rechecks live snapshot and refuses risky Enter after the page changes", async () => {
    let current = snapshot("menu", [node("navigation", "navigation", "Primary", false, [node("menu", "button", "Open menu", true)])]);
    const pressed: RemoteKey[] = [];
    const driver: TVDoctorDriver = {
      capabilities: async () => new Set(),
      snapshot: async () => current,
      press: vi.fn(async (key: RemoteKey) => {
        pressed.push(key);
        return { key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } };
      }),
    };
    const safe = safeKeyboardDriver(driver);
    expect((await safe.press("SELECT")).outcome).toBe("applied");
    current = snapshot("pay", [node("pay", "button", "Buy now", true)]);
    expect((await safe.press("SELECT")).outcome).toBe("unsupported");
    expect((await safe.press("BACK")).outcome).toBe("unsupported");
    expect((await safe.press("TAB")).outcome).toBe("applied");
    expect(pressed).toEqual(["SELECT", "TAB"]);
  });

  it("does not forward Enter when cancellation occurs during the eligibility snapshot", async () => {
    const current = snapshot("menu", [node("navigation", "navigation", "Primary", false, [node("menu", "button", "Open menu", true)])]);
    const controller = new AbortController();
    const driver: TVDoctorDriver = {
      capabilities: async () => new Set(),
      snapshot: async () => { controller.abort(); return current; },
      press: vi.fn(async (key: RemoteKey) => ({ key, outcome: "applied" as const, timing: { inputSentAtMs: 1 } })),
    };
    await expect(safeKeyboardDriver(driver).press("SELECT", { signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(driver.press).not.toHaveBeenCalled();
  });
});
