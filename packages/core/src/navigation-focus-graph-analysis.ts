import type { ActionOutcome, RemoteKey } from "@tvdoctor/protocol";
import type { ExplorationResult, ExplorationTerminationReason } from "./explorer-contracts.js";

export type NavigationFrontierCategory = "budget" | "safety" | "capability" | "termination";

export type NavigationFrontierReason = ExplorationTerminationReason | "repetition-compression";

export interface NavigationFocusGraphCoverageSummary {
  readonly observedScreens: number;
  readonly observedFocusTargets: number;
  readonly observedTransitions: number;
  /** Focus-state keys for which every configured graph action was successfully applied. */
  readonly locallyCompleteFocusTargetKeys: readonly string[];
  readonly frontier: {
    readonly status: "complete" | "deferred";
    readonly category: NavigationFrontierCategory | null;
    readonly reason: NavigationFrontierReason;
    readonly remainingFrontierEntries: number;
    readonly remainingCandidateActions: number;
    readonly deferredStates: number;
  };
}

export interface NavigationFocusGraphCycle {
  /** Stable focus-state keys in one observed strongly-connected component. */
  readonly focusTargetKeys: readonly string[];
  /** Stable observed transition keys entirely inside the component. */
  readonly transitionKeys: readonly string[];
}

interface ObservedTransition {
  readonly key: string;
  readonly fromFocusTargetKey: string;
  readonly toFocusTargetKey: string | null;
  readonly outcome: ActionOutcome;
  readonly evidenceClassification: "verified-fact" | "unobservable";
}

export function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Length-first, then lexicographic by key. For equal-length paths this has
 * the same sign as comparing JSON.stringify(left) with
 * JSON.stringify(right): every RemoteKey is a [A-Z_] token, and all of those
 * code units sort after the JSON quote that would follow a shorter element,
 * so elementwise comparison decides at the same position. Avoids building
 * two JSON strings per comparison on hot graph paths.
 */
export function compareRemoteKeyPaths(
  left: readonly RemoteKey[],
  right: readonly RemoteKey[],
): number {
  const lengthDifference = left.length - right.length;
  if (lengthDifference !== 0) return lengthDifference;
  for (let index = 0; index < left.length; index += 1) {
    const leftKey = left[index];
    const rightKey = right[index];
    if (leftKey === undefined || rightKey === undefined) break;
    const difference = compareText(leftKey, rightKey);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function shortestKnownPath(paths: readonly (readonly RemoteKey[])[]): readonly RemoteKey[] {
  let best: readonly RemoteKey[] | undefined;
  for (const candidate of paths) {
    if (best === undefined || compareRemoteKeyPaths(candidate, best) < 0) best = candidate;
  }
  return best === undefined ? [] : [...best];
}

export function indexAppliedActions(actions: ExplorationResult["graph"]["actions"]): {
  readonly pathsByDestination: ReadonlyMap<string, readonly RemoteKey[]>;
  readonly keysBySource: ReadonlyMap<string, ReadonlySet<RemoteKey>>;
} {
  const pathsByDestination = new Map<string, readonly RemoteKey[]>();
  const keysBySource = new Map<string, Set<RemoteKey>>();
  for (const attempt of actions) {
    if (attempt.actionResult.outcome !== "applied") continue;
    if (attempt.toFocusStateId !== null) {
      const previous = pathsByDestination.get(attempt.toFocusStateId);
      if (previous === undefined || compareRemoteKeyPaths(attempt.actionSequence, previous) < 0) {
        pathsByDestination.set(attempt.toFocusStateId, attempt.actionSequence);
      }
    }
    if (attempt.actionResult.key === attempt.key) {
      const keys = keysBySource.get(attempt.fromFocusStateId);
      if (keys === undefined) keysBySource.set(attempt.fromFocusStateId, new Set([attempt.key]));
      else keys.add(attempt.key);
    }
  }
  return { pathsByDestination, keysBySource };
}

export function stableScreenKey(
  screenKeyById: ReadonlyMap<string, string>,
  screenStateId: string,
): string {
  const key = screenKeyById.get(screenStateId);
  if (key === undefined) {
    throw new Error(`Navigation diagnostic references unknown screen state ${screenStateId}.`);
  }
  return key;
}

export function stableFocusKey(
  focusKeyById: ReadonlyMap<string, string>,
  focusStateId: string | null,
): string | null {
  if (focusStateId === null) return null;
  const key = focusKeyById.get(focusStateId);
  if (key === undefined) {
    throw new Error(`Navigation diagnostic references unknown focus state ${focusStateId}.`);
  }
  return key;
}

function locallyCompleteFocusKeys(
  result: ExplorationResult,
  configuredActions: readonly RemoteKey[],
  focusKeyById: ReadonlyMap<string, string>,
  keysBySource: ReadonlyMap<string, ReadonlySet<RemoteKey>>,
): readonly string[] {
  if (configuredActions.length === 0) return [];
  return result.graph.focus.states.flatMap((state): readonly string[] => {
    const applied = keysBySource.get(state.id);
    if (applied === undefined || !configuredActions.every((action) => applied.has(action))) return [];
    const key = stableFocusKey(focusKeyById, state.id);
    return key === null ? [] : [key];
  }).sort(compareText);
}

function frontierCategory(result: ExplorationResult): NavigationFrontierCategory | null {
  if (result.termination.reason === "repetition-deferred") return "safety";
  if ((result.statistics.deferredStates ?? 0) > 0 && result.termination.complete) return "safety";
  switch (result.termination.reason) {
    case "max-actions":
    case "max-states":
    case "max-depth":
    case "max-duration":
      return "budget";
    case "remote-input-unavailable":
    case "restoration-unavailable":
    case "restoration-failed":
    case "settling-exhausted":
      return "capability";
    case "queue-exhausted":
      return null;
    default:
      return "termination";
  }
}

export function coverageSummary(
  result: ExplorationResult,
  configuredActions: readonly RemoteKey[],
  focusKeyById: ReadonlyMap<string, string>,
  observedTransitionCount: number,
  keysBySource: ReadonlyMap<string, ReadonlySet<RemoteKey>>,
): NavigationFocusGraphCoverageSummary {
  const deferredStates = result.statistics.deferredStates ?? 0;
  // Frontier exhaustion and verified navigation coverage are different facts.
  // A safety-withheld SELECT or truncated observer may leave no queued states,
  // but still leave unverified edges. Report an empty *known frontier* without
  // ever upgrading the separate overall coverage status to complete.
  const frontierExhausted = result.termination.reason === "queue-exhausted"
    && (result.termination.remainingFrontierEntries ?? 0) === 0
    && (result.termination.remainingCandidateActions ?? 0) === 0
    && deferredStates === 0;
  return {
    observedScreens: result.graph.screens.states.length,
    observedFocusTargets: result.graph.focus.states.length,
    observedTransitions: observedTransitionCount,
    locallyCompleteFocusTargetKeys: locallyCompleteFocusKeys(result, configuredActions, focusKeyById, keysBySource),
    frontier: {
      status: frontierExhausted ? "complete" : "deferred",
      category: frontierExhausted ? null : frontierCategory(result),
      reason: deferredStates > 0 && result.termination.complete
        ? "repetition-compression"
        : result.termination.reason,
      remainingFrontierEntries: result.termination.remainingFrontierEntries ?? 0,
      remainingCandidateActions: result.termination.remainingCandidateActions ?? 0,
      deferredStates,
    },
  };
}

export function observedCycles(
  transitions: readonly ObservedTransition[],
): readonly NavigationFocusGraphCycle[] {
  const eligible = transitions.filter((transition) => (
    transition.outcome === "applied"
    && transition.evidenceClassification === "verified-fact"
    && transition.toFocusTargetKey !== null
  ));
  const nodeSet = new Set<string>();
  const adjacency = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const transition of eligible) {
    const from = transition.fromFocusTargetKey;
    const to = transition.toFocusTargetKey;
    if (to === null) continue;
    nodeSet.add(from);
    nodeSet.add(to);
    const outgoing = adjacency.get(from);
    if (outgoing === undefined) adjacency.set(from, [to]);
    else outgoing.push(to);
    const incoming = reverse.get(to);
    if (incoming === undefined) reverse.set(to, [from]);
    else incoming.push(from);
    if (!adjacency.has(to)) adjacency.set(to, []);
    if (!reverse.has(from)) reverse.set(from, []);
  }

  const nodes = [...nodeSet].sort(compareText);
  const visited = new Set<string>();
  const finishOrder: string[] = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: { node: string; index: number }[] = [{ node: start, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      const neighbours = adjacency.get(frame.node) ?? [];
      const next = neighbours[frame.index];
      if (next !== undefined) {
        frame.index += 1;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push({ node: next, index: 0 });
        }
        continue;
      }
      finishOrder.push(frame.node);
      stack.pop();
    }
  }

  const assigned = new Set<string>();
  const components: string[][] = [];
  for (const start of [...finishOrder].reverse()) {
    if (assigned.has(start)) continue;
    assigned.add(start);
    const component: string[] = [];
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === undefined) break;
      component.push(node);
      for (const next of reverse.get(node) ?? []) {
        if (assigned.has(next)) continue;
        assigned.add(next);
        stack.push(next);
      }
    }
    components.push(component.sort(compareText));
  }

  const componentByKey = new Map<string, string[]>();
  for (const component of components) {
    for (const key of component) componentByKey.set(key, component);
  }
  const transitionKeysByComponent = new Map<string[], string[]>();
  for (const transition of eligible) {
    if (transition.toFocusTargetKey === null) continue;
    const component = componentByKey.get(transition.fromFocusTargetKey);
    if (component === undefined || component !== componentByKey.get(transition.toFocusTargetKey)) continue;
    const keys = transitionKeysByComponent.get(component);
    if (keys === undefined) transitionKeysByComponent.set(component, [transition.key]);
    else keys.push(transition.key);
  }
  // Decorate-sort-undecorate: each JSON key is built once instead of on
  // every comparison. The JSON ordering itself is preserved exactly,
  // including its array-length behaviour.
  const cycles = [...transitionKeysByComponent].map(([focusTargetKeys, transitionKeys]): NavigationFocusGraphCycle => {
    // An internal edge in a singleton component is a self-loop.
    return { focusTargetKeys, transitionKeys: transitionKeys.sort(compareText) };
  });
  return cycles
    .map((cycle) => [JSON.stringify(cycle.focusTargetKeys), cycle] as const)
    .sort((left, right) => compareText(left[0], right[0]))
    .map(([, cycle]) => cycle);
}
