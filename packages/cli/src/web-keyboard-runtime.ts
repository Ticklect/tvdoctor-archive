import { createHash } from "node:crypto";

import {
  confirmWebSafeKeyboardPageError,
  type PlaywrightWebDriver,
  type WebActionRuntimeErrorSnapshot,
  type WebRuntimeErrorActionWitness,
} from "@tvdoctor/driver-web";
import { OperationDeadlineExceeded, runWithOperationDeadline, type ExplorationResult } from "@tvdoctor/core";
import type { RemoteKey, StateSnapshot, TVDoctorIssue, TVDoctorDriver } from "@tvdoctor/protocol";

import { safeKeyboardDriver } from "./keyboard-actions.js";
import { createSafeExplorationDriver } from "./node-audit-navigation.js";

const MAX_RECHECKS = 2;
const MAX_RECHECK_STEPS = 16;
const MAX_RECHECK_MS = 12_000;

export type WebKeyboardRuntimeUnresolvedReason = "correlation" | "incomplete-witness" | "step-limit"
  | "recheck-limit" | "cancelled" | "deadline" | "restore-failed" | "setup-error"
  | "action-unconfirmed" | "not-reobserved" | "comparison-failed";
type ReasonCounts = Partial<Record<WebKeyboardRuntimeUnresolvedReason, number>>;
export interface WebKeyboardRuntimeResult {
  readonly issues: readonly TVDoctorIssue[];
  readonly unresolvedCount: number;
  readonly unresolvedReasons: Readonly<ReasonCounts>;
}

function increment(counts: ReasonCounts, reason: WebKeyboardRuntimeUnresolvedReason, count = 1): void {
  if (count > 0) counts[reason] = (counts[reason] ?? 0) + count;
}

/**
 * Snapshot identities are taken directly from the existing explorer's
 * onActionObserved callback. This avoids guessing which graph edge a runtime
 * event belongs to from wall-clock timestamps or reused focus names.
 */
export class WebKeyboardRuntimeWitnesses {
  readonly #byAfter = new WeakMap<StateSnapshot, WebActionRuntimeErrorSnapshot>();
  readonly #unresolved: ReasonCounts = {};
  #observed = 0;
  readonly #driver: Pick<PlaywrightWebDriver,
    "getLastActionRuntimeEvidence" | "consumeActionRuntimeErrors">;

  constructor(driver: Pick<PlaywrightWebDriver,
    "getLastActionRuntimeEvidence" | "consumeActionRuntimeErrors">) { this.#driver = driver; }

  observe(key: RemoteKey, afterSnapshot: StateSnapshot): void {
    const last = this.#driver.getLastActionRuntimeEvidence();
    const runtime = this.#driver.consumeActionRuntimeErrors();
    const matching = last === null ? [] : runtime.events.filter((event) => event.token === last.token && event.generation === last.generation);
    // Older completed press records belong to restoration, not this graph edge.
    // A dropped buffer or ambiguous current press remains insufficient evidence.
    if (last === null || last.key !== key || last.outcome !== "applied"
      || runtime.droppedRecords !== 0 || matching.length !== 1) {
      if (runtime.droppedRecords !== 0 || (last?.pageErrorCount ?? 0) > 0 || matching.length > 0
        || (last === null && runtime.events.length > 0)) {
        increment(this.#unresolved, "correlation");
      }
      return;
    }
    this.#observed += 1;
    this.#byAfter.set(afterSnapshot, { events: matching, droppedRecords: 0 });
  }

  original(result: ExplorationResult): { readonly candidates: readonly { readonly witness: WebRuntimeErrorActionWitness }[]; readonly unresolvedReasons: ReasonCounts } {
    const candidates: { witness: WebRuntimeErrorActionWitness }[] = [];
    const unresolvedReasons = { ...this.#unresolved };
    let represented = 0;
    for (const attempt of result.graph.actions) {
      const runtime = this.#byAfter.get(attempt.afterSnapshot);
      if (runtime === undefined) continue;
      represented += 1;
      if (attempt.actionResult.outcome !== "applied"
        || attempt.toScreenStateId === null || attempt.toFocusStateId === null
        || attempt.actionSequence.length === 0
        || runtime.events[0]?.inputSentAtMs !== attempt.actionResult.timing.inputSentAtMs) {
        increment(unresolvedReasons, "incomplete-witness"); continue;
      }
      if (attempt.actionSequence.length > MAX_RECHECK_STEPS) {
        increment(unresolvedReasons, "step-limit"); continue;
      }
      if (candidates.length >= MAX_RECHECKS) {
        increment(unresolvedReasons, "recheck-limit"); continue;
      }
      candidates.push({ witness: {
        before: attempt.beforeSnapshot, after: attempt.afterSnapshot,
        sequence: attempt.actionSequence, runtime,
      } });
    }
    increment(unresolvedReasons, "incomplete-witness", Math.max(0, this.#observed - represented));
    return { candidates, unresolvedReasons };
  }
}

/**
 * Re-observation is review evidence, not a FIXED oracle. Deliberately do not
 * create a portable generic transition replay: missing errors after a later
 * scan never establish repair of a JavaScript exception.
 */
export async function independentlyReobserveWebKeyboardErrors(options: {
  readonly driver: PlaywrightWebDriver;
  readonly navigation: ExplorationResult;
  readonly witnesses: WebKeyboardRuntimeWitnesses;
  readonly restore: (signal: AbortSignal) => Promise<StateSnapshot>;
  readonly fixtureProfileSelection: boolean;
  readonly signal?: AbortSignal;
  /** Optional runner-owned driver with safe policy and shared physical-input budget. */
  readonly pressDriver?: TVDoctorDriver;
}): Promise<WebKeyboardRuntimeResult> {
  const issues: TVDoctorIssue[] = [];
  const { candidates, unresolvedReasons } = options.witnesses.original(options.navigation);
  for (const [index, { witness }] of candidates.entries()) {
    if (options.signal?.aborted === true) {
      increment(unresolvedReasons, "cancelled", candidates.length - index); break;
    }
    let phase: WebKeyboardRuntimeUnresolvedReason = "restore-failed";
    try {
      const issue = await runWithOperationDeadline({ timeoutMs: MAX_RECHECK_MS, ...(options.signal === undefined ? {} : { signal: options.signal }) }, async (signal): Promise<TVDoctorIssue | null> => {
      await options.restore(signal);
      signal.throwIfAborted();
      const pressDriver: TVDoctorDriver = options.pressDriver ?? safeKeyboardDriver(createSafeExplorationDriver(options.driver, {
        fixtureProfileSelection: options.fixtureProfileSelection,
      }));
      // Restore/replay inputs are intentionally not credited as original
      // action evidence. An error during setup invalidates comparability.
      phase = "setup-error";
      const restoredRuntime = options.driver.consumeActionRuntimeErrors();
      if (restoredRuntime.droppedRecords !== 0 || restoredRuntime.events.length > 0) return null;
      for (const key of witness.sequence.slice(0, -1)) {
        signal.throwIfAborted();
        const result = await pressDriver.press(key, { signal });
        signal.throwIfAborted();
        const setup = options.driver.consumeActionRuntimeErrors();
        if (result.outcome !== "applied" || setup.events.length > 0 || setup.droppedRecords !== 0) return null;
      }
      signal.throwIfAborted();
      phase = "action-unconfirmed";
      const before = await options.driver.snapshot({ signal });
      signal.throwIfAborted();
      const final = witness.sequence.at(-1);
      if (final === undefined) return null;
      const result = await pressDriver.press(final, { signal });
      signal.throwIfAborted();
      const last = options.driver.getLastActionRuntimeEvidence();
      const runtime = options.driver.consumeActionRuntimeErrors();
      if (result.outcome !== "applied" || last?.key !== final
        || last.outcome !== "applied" || runtime.droppedRecords !== 0
        || last.inputSentAtMs !== result.timing.inputSentAtMs) return null;
      phase = "not-reobserved";
      if (runtime.events.length !== 1 || runtime.events[0]?.token !== last.token
        || runtime.events[0]?.generation !== last.generation) return null;
      phase = "comparison-failed";
      const after = await options.driver.snapshot({ signal });
      signal.throwIfAborted();
      const verified = confirmWebSafeKeyboardPageError(witness, {
        before, after, sequence: witness.sequence, runtime,
      });
      if (verified === null) return null;
      const id = `TVDOCTOR-WEB-${createHash("sha256")
        .update(JSON.stringify([verified.rule, verified.source.stableId,
          verified.action, verified.errorClass, witness.before.location]))
        .digest("hex").slice(0, 32).toUpperCase()}`;
      const issue: TVDoctorIssue = {
        id, rule: verified.rule, pack: "navigation", severity: "high",
        confidence: "deterministic", screen: null,
        title: `Uncaught ${verified.errorClass} reobserved during a safe keyboard action`,
        description: "An uncaught page exception was observed during the same safe keyboard action after an independent browser reset. Timing is correlated, but causation and an independently corrected state are not proven.",
        expected: "No uncaught page exception while this safe keyboard action settles.",
        observed: `The same ${verified.errorClass} recurred during ${verified.action} on the same identified control after a fresh restoration.`,
        transition: null,
        evidence: [{
          kind: "deterministic-failure",
          summary: "Two separate browser generations directly observed the same safe-input press-window exception class and stable source control; no exception text, stack or URL was retained.",
          source: "PlaywrightWebDriver:pageerror-press-window/v1", artifact: null,
        }],
        reproduction: { status: "unavailable",
          reason: "The source was independently reobserved, but no portable rule-specific fixed-state oracle exists. Review before claiming a fix." },
      };
      return issue;
      });
      if (issue === null) increment(unresolvedReasons, phase);
      else if (!issues.some((entry) => entry.id === issue.id)) issues.push(issue);
    } catch (error) {
      // A changed route, auth state, failed restore, unobservable browser or
      // unsafe/unsettled action is insufficient original functional evidence.
      if (options.signal?.aborted || error instanceof OperationDeadlineExceeded) {
        increment(unresolvedReasons, options.signal?.aborted ? "cancelled" : "deadline", candidates.length - index);
        // Do not reuse a driver while a timed-out operation may still be settling.
        break;
      }
      increment(unresolvedReasons, phase);
    }
  }
  return { issues, unresolvedReasons, unresolvedCount: Object.values(unresolvedReasons).reduce((sum, count) => sum + count, 0) };
}
