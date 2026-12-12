import type { ActionResult, TVDoctorDriver } from "@tvdoctor/protocol";

export const AUDIT_ACTION_BUDGET_EXHAUSTED = "Audit physical keypress budget exhausted.";

type PressDriver = Pick<TVDoctorDriver, "press">;
const owners = new WeakMap<PressDriver, AuditActionBudget>();

/** A shared admission ledger for every browser driver in one audit.
 * Counts attempted dispatch conservatively: a failed or thrown press may have
 * reached the browser. Only an explicitly unsupported input releases its slot.
 */
export class AuditActionBudget {
  readonly #maximum: number;
  #used = 0;
  #denied = 0;

  constructor(maxActions: number) {
    if (!Number.isSafeInteger(maxActions) || maxActions < 0) {
      throw new RangeError("Audit action budget must be a non-negative safe integer.");
    }
    this.#maximum = maxActions;
  }

  get used(): number { return this.#used; }
  get remaining(): number { return this.#maximum - this.#used; }
  get exhausted(): boolean { return this.remaining === 0; }
  /** Requests rejected by the gate (never dispatched). */
  get denied(): number { return this.#denied; }

  /** Authored journey navigation and text entry share the reported action
   * budget, but are not dispatched via the remote-key driver. */
  chargeNonKeyActions(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.remaining) {
      throw new RangeError("Invalid non-key action budget charge.");
    }
    this.#used += count;
  }

  /** Install at the raw driver boundary before any policy adapters or callers
   * capture press. Keep the real instance and its private-field receivers.
   */
  wrap<T extends PressDriver>(driver: T): T {
    const owner = owners.get(driver);
    if (owner === this) return driver;
    if (owner !== undefined) throw new Error("Driver already belongs to another audit action budget.");
    const original = driver.press.bind(driver);
    driver.press = async (key, options): Promise<ActionResult> => {
      options?.signal?.throwIfAborted();
      if (this.exhausted) {
        this.#denied += 1;
        return { key, outcome: "failed", timing: { inputSentAtMs: Date.now() }, message: AUDIT_ACTION_BUDGET_EXHAUSTED };
      }
      // No asynchronous gap between capacity check and reservation. Pending
      // operations consume capacity even if their caller is cancelled.
      this.#used += 1;
      const result = await original(key, options);
      if (result.outcome === "unsupported") this.#used -= 1;
      return result;
    };
    owners.set(driver, this);
    return driver;
  }
}
