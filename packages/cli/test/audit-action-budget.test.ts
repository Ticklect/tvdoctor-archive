import { describe, expect, it, vi } from "vitest";
import type { ActionResult, DriverOperationOptions, RemoteKey } from "@tvdoctor/protocol";
import { AuditActionBudget, AUDIT_ACTION_BUDGET_EXHAUSTED } from "../src/audit-action-budget.js";

function result(key: RemoteKey, outcome: ActionResult["outcome"] = "applied"): ActionResult {
  return { key, outcome, timing: { inputSentAtMs: 1 } };
}

class FakeDriver {
  #calls = 0;
  get calls(): number { return this.#calls; }
  async press(key: RemoteKey, _options?: DriverOperationOptions): Promise<ActionResult> {
    void _options;
    this.#calls += 1;
    return result(key);
  }
  identity(): FakeDriver { return this; }
}

describe("shared physical keypress budget", () => {
  it("shares capacity across real instance receivers without replacing other methods", async () => {
    const budget = new AuditActionBudget(2);
    const main = new FakeDriver();
    const isolated = new FakeDriver();
    expect(budget.wrap(main)).toBe(main);
    expect(budget.wrap(isolated)).toBe(isolated);
    expect(main.identity()).toBe(main);
    expect(main).toBeInstanceOf(FakeDriver);
    await main.press("TAB");
    await isolated.press("SHIFT_TAB");
    expect(await main.press("TAB")).toMatchObject({ outcome: "failed", message: AUDIT_ACTION_BUDGET_EXHAUSTED });
    expect([main.calls, isolated.calls, budget.used, budget.remaining, budget.exhausted, budget.denied]).toEqual([1, 1, 2, 0, true, 1]);
  });

  it("reserves before an asynchronous dispatch and rejects concurrent over-admission", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const press = vi.fn(async (key: RemoteKey) => { await hold; return result(key); });
    const budget = new AuditActionBudget(1);
    const main = budget.wrap({ press });
    const isolated = budget.wrap(new FakeDriver());
    const first = main.press("TAB");
    expect(budget.used).toBe(1);
    expect(await isolated.press("TAB")).toMatchObject({ outcome: "failed" });
    expect(isolated.calls).toBe(0);
    release();
    await first;
    expect(press).toHaveBeenCalledTimes(1);
    expect(budget.denied).toBe(1);
  });

  it("does not dispatch pre-aborted inputs or reserve their capacity", async () => {
    const budget = new AuditActionBudget(1);
    const driver = budget.wrap(new FakeDriver());
    const controller = new AbortController();
    controller.abort();
    await expect(driver.press("TAB", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect([driver.calls, budget.used, budget.remaining, budget.denied]).toEqual([0, 0, 1, 0]);
    expect((await driver.press("TAB")).outcome).toBe("applied");
  });

  it("never refunds a cancelled operation that may already have dispatched", async () => {
    const controller = new AbortController();
    const press = vi.fn(async (_key: RemoteKey, options?: DriverOperationOptions): Promise<ActionResult> => {
      await Promise.resolve();
      options?.signal?.throwIfAborted();
      throw new Error("unexpected");
    });
    const budget = new AuditActionBudget(1);
    const driver = budget.wrap({ press });
    const pending = driver.press("TAB", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(press).toHaveBeenCalledWith("TAB", { signal: controller.signal });
    expect(budget.used).toBe(1);
    expect((await driver.press("TAB")).message).toBe(AUDIT_ACTION_BUDGET_EXHAUSTED);
    expect(press).toHaveBeenCalledTimes(1);
  });

  it("refunds only explicit unsupported outcomes and retains failed and inconclusive attempts", async () => {
    const budget = new AuditActionBudget(2);
    const press = vi.fn<(key: RemoteKey) => Promise<ActionResult>>()
      .mockResolvedValueOnce(result("TAB", "unsupported"))
      .mockResolvedValueOnce(result("TAB", "failed"))
      .mockResolvedValueOnce(result("TAB", "inconclusive"));
    const driver = budget.wrap({ press });
    await driver.press("TAB");
    expect(budget.used).toBe(0);
    await driver.press("TAB");
    await driver.press("TAB");
    expect(budget.used).toBe(2);
    expect(budget.exhausted).toBe(true);
    expect((await driver.press("TAB")).outcome).toBe("failed");
    expect(press).toHaveBeenCalledTimes(3);
  });

  it("does not double-wrap or silently replace an existing budget", async () => {
    const budget = new AuditActionBudget(2);
    const driver = budget.wrap(new FakeDriver());
    const wrapped = driver.press;
    expect(budget.wrap(driver).press).toBe(wrapped);
    expect(() => new AuditActionBudget(5).wrap(driver)).toThrow(/another audit/u);
    await driver.press("TAB");
    expect(budget.used).toBe(1);
    expect(driver.calls).toBe(1);
  });

  it("fails closed at zero and rejects invalid limits", async () => {
    const budget = new AuditActionBudget(0);
    const driver = budget.wrap(new FakeDriver());
    expect((await driver.press("TAB")).message).toBe(AUDIT_ACTION_BUDGET_EXHAUSTED);
    expect(driver.calls).toBe(0);
    for (const invalid of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new AuditActionBudget(invalid)).toThrow(RangeError);
    }
  });
});
