import type { RemoteKey } from "@tvdoctor/protocol";

import type { ExplorationFrontierStrategy, ExplorationTermination } from "./explorer-contracts.js";
import type { InternalFocusState, RepetitionGroup } from "./explorer-state.js";

export interface QueueEntry {
  readonly state: InternalFocusState;
  readonly sequence: readonly RemoteKey[];
  /** Exact semantic state expected after each corresponding replay action. */
  readonly checkpoints: readonly string[];
  readonly insertionOrder: number;
  /** Already-selected sibling actions still awaiting expansion for this state. */
  readonly remainingActions?: readonly RemoteKey[];
}

function compareEntries(
  left: QueueEntry,
  right: QueueEntry,
  actionRank: ReadonlyMap<RemoteKey, number>,
): number {
  const priority = left.state.frontierPriority - right.state.frontierPriority;
  if (priority !== 0) return priority;
  const depth = left.sequence.length - right.sequence.length;
  if (depth !== 0) return depth;
  const sequence = compareSequences(left.sequence, right.sequence, actionRank);
  return sequence !== 0 ? sequence : left.insertionOrder - right.insertionOrder;
}

// Once initialized, the membership index assumes queue mutations flow through
// enqueueFrontier/takeFrontier/takePreferredFrontier below. The runtime keeps
// the mutable array private and does not mutate it directly.
const frontierIdentityCounts = new WeakMap<QueueEntry[], Map<string, number>>();

function ensureIdentityCounts(frontier: QueueEntry[]): Map<string, number> {
  let counts = frontierIdentityCounts.get(frontier);
  if (counts === undefined) {
    counts = new Map();
    for (const entry of frontier) {
      counts.set(entry.state.identity, (counts.get(entry.state.identity) ?? 0) + 1);
    }
    frontierIdentityCounts.set(frontier, counts);
  }
  return counts;
}

function addIdentityCount(counts: Map<string, number>, entry: QueueEntry): void {
  counts.set(entry.state.identity, (counts.get(entry.state.identity) ?? 0) + 1);
}

function removeIdentityCount(counts: Map<string, number>, entry: QueueEntry | undefined): void {
  if (entry === undefined) return;
  const count = counts.get(entry.state.identity) ?? 0;
  if (count <= 1) counts.delete(entry.state.identity);
  else counts.set(entry.state.identity, count - 1);
}

export function frontierHasIdentity(frontier: QueueEntry[], identity: string): boolean {
  return (ensureIdentityCounts(frontier).get(identity) ?? 0) > 0;
}

/** In the explorer's priority mode, keep pending entries ordered on insertion.
 * This replaces quadratic repeated JavaScript path scans with one binary search
 * per inserted entry and one array shift per selected entry. */
export function enqueueFrontier(
  frontier: QueueEntry[],
  entry: QueueEntry,
  priorityOrder?: ReadonlyMap<RemoteKey, number>,
): void {
  const identityCounts = frontierIdentityCounts.get(frontier);
  if (priorityOrder === undefined) {
    frontier.push(entry);
    if (identityCounts !== undefined) addIdentityCount(identityCounts, entry);
    return;
  }
  let lower = 0;
  let upper = frontier.length;
  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    const candidate = frontier[middle];
    if (candidate !== undefined && compareEntries(entry, candidate, priorityOrder) >= 0) {
      lower = middle + 1;
    } else {
      upper = middle;
    }
  }
  frontier.splice(lower, 0, entry);
  if (identityCounts !== undefined) addIdentityCount(identityCounts, entry);
}

export function scheduleDestinationFrontier(input: {
  readonly frontier: QueueEntry[];
  readonly priorityOrder?: ReadonlyMap<RemoteKey, number> | undefined;
  readonly state: InternalFocusState;
  readonly sequence: readonly RemoteKey[];
  readonly checkpoints: readonly string[];
  readonly insertionOrder: number;
  readonly repetitionGroup: RepetitionGroup | undefined;
  readonly maxExpandedRepresentativesPerGroup: number;
  readonly markDeferred: (stateIdentity: string) => void;
}): { readonly insertionOrder: number; readonly queueSize: number } {
  if (input.state.scheduled) {
    return { insertionOrder: input.insertionOrder, queueSize: input.frontier.length };
  }
  if (input.repetitionGroup !== undefined
    && input.repetitionGroup.expandedRepresentatives >= input.maxExpandedRepresentativesPerGroup) {
    input.markDeferred(input.state.identity);
    return { insertionOrder: input.insertionOrder, queueSize: input.frontier.length };
  }
  input.state.scheduled = true;
  if (input.repetitionGroup !== undefined) input.repetitionGroup.expandedRepresentatives += 1;
  enqueueFrontier(input.frontier, {
    state: input.state,
    sequence: input.sequence,
    checkpoints: input.checkpoints,
    insertionOrder: input.insertionOrder,
  }, input.priorityOrder);
  return { insertionOrder: input.insertionOrder + 1, queueSize: input.frontier.length };
}

export function scheduleFrontierContinuation(input: {
  readonly frontier: QueueEntry[];
  readonly priorityOrder?: ReadonlyMap<RemoteKey, number> | undefined;
  readonly entry: QueueEntry;
  readonly stateActionOrder: readonly RemoteKey[];
  readonly stateActionIndex: number;
  readonly insertionOrder: number;
  readonly restorationEnabled: boolean;
  readonly replayable: boolean;
  readonly expandable: boolean;
  readonly observedIdentity: string;
}): {
  readonly remainingActions: readonly RemoteKey[];
  readonly yieldToLiveDestination: boolean;
  readonly insertionOrder: number;
  readonly queueSize: number;
} {
  const remainingActions = input.stateActionOrder.slice(input.stateActionIndex + 1);
  const yieldToLiveDestination = input.restorationEnabled
    && remainingActions.length >= 2
    && input.replayable
    && input.expandable
    && input.observedIdentity !== input.entry.state.identity
    && frontierHasIdentity(input.frontier, input.observedIdentity);
  if (!yieldToLiveDestination) {
    return {
      remainingActions,
      yieldToLiveDestination: false,
      insertionOrder: input.insertionOrder,
      queueSize: input.frontier.length,
    };
  }
  enqueueFrontier(input.frontier, {
    state: input.entry.state,
    sequence: input.entry.sequence,
    checkpoints: input.entry.checkpoints,
    insertionOrder: input.insertionOrder,
    remainingActions,
  }, input.priorityOrder);
  return {
    remainingActions,
    yieldToLiveDestination: true,
    insertionOrder: input.insertionOrder + 1,
    queueSize: input.frontier.length,
  };
}

export function remainingFrontierCandidateActions(
  frontier: readonly QueueEntry[],
  maxDepth: number,
  defaultActionCount: number,
): number {
  return frontier.reduce((total, entry) => (
    entry.sequence.length >= maxDepth
      ? total
      : total + (entry.remainingActions?.length ?? defaultActionCount)
  ), 0);
}

export function annotateFrontierTermination(
  termination: ExplorationTermination,
  frontier: readonly QueueEntry[],
  maxDepth: number,
  defaultActionCount: number,
  activeRemainingActions = 0,
): ExplorationTermination {
  const safetyLimited = termination.reason === "max-actions"
    || termination.reason === "max-states"
    || termination.reason === "max-depth"
    || termination.reason === "max-duration";
  const unfinishedRestoration = termination.reason === "restoration-unavailable"
    || termination.reason === "target-foreground-lost"
    || termination.reason === "replay-diverged";
  const interrupted = termination.reason === "interrupted";
  const activeEntryCount = activeRemainingActions > 0 ? 1 : 0;
  if ((!safetyLimited && !unfinishedRestoration && !interrupted)
    || (frontier.length === 0 && activeEntryCount === 0)) return termination;
  const remainingEntries = frontier.length + activeEntryCount;
  return {
    ...termination,
    remainingFrontierEntries: remainingEntries,
    remainingCandidateActions: remainingFrontierCandidateActions(
      frontier, maxDepth, defaultActionCount,
    ) + activeRemainingActions,
    // A restoration rejection contains the concrete reason why its branch
    // cannot be replayed; do not replace that explanation with a queue count.
    detail: safetyLimited
      ? `Bounded-incomplete: ${String(remainingEntries)} frontier entries remain after ${termination.reason}.`
      : termination.detail ?? `Incomplete: ${String(remainingEntries)} frontier entries remain after ${termination.reason}.`,
  };
}

export function takePreferredFrontierWithCount(
  frontier: QueueEntry[],
  frontierStrategy: ExplorationFrontierStrategy,
  actionRank: ReadonlyMap<RemoteKey, number>,
  preferredIdentity: string | null,
  preorderedPriority = false,
): { readonly entry: QueueEntry | undefined; readonly pendingStates: number } {
  return {
    entry: takePreferredFrontier(frontier, frontierStrategy, actionRank, preferredIdentity, preorderedPriority),
    pendingStates: frontier.length,
  };
}

function compareSequences(
  left: readonly RemoteKey[],
  right: readonly RemoteKey[],
  actionRank: ReadonlyMap<RemoteKey, number>,
): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftKey = left[index];
    const rightKey = right[index];
    if (leftKey === undefined || rightKey === undefined) break;
    const difference = (actionRank.get(leftKey) ?? Number.MAX_SAFE_INTEGER)
      - (actionRank.get(rightKey) ?? Number.MAX_SAFE_INTEGER);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

export function takeFrontier(
  frontier: QueueEntry[],
  frontierStrategy: ExplorationFrontierStrategy,
  actionRank: ReadonlyMap<RemoteKey, number>,
): QueueEntry | undefined {
  const identityCounts = frontierIdentityCounts.get(frontier);
  if (frontierStrategy === "breadth-first") {
    const entry = frontier.shift();
    if (identityCounts !== undefined) removeIdentityCount(identityCounts, entry);
    return entry;
  }
  let bestIndex = 0;
  for (let index = 1; index < frontier.length; index += 1) {
    const candidate = frontier[index];
    const best = frontier[bestIndex];
    if (candidate === undefined || best === undefined) continue;
    const priorityDifference = candidate.state.frontierPriority - best.state.frontierPriority;
    if (priorityDifference < 0) { bestIndex = index; continue; }
    if (priorityDifference > 0) continue;
    const depthDifference = candidate.sequence.length - best.sequence.length;
    if (depthDifference < 0) { bestIndex = index; continue; }
    if (depthDifference > 0) continue;
    // Navigation paths can be hundreds of presses long. Their lexicographic
    // comparison matters only after the cheap priority and depth decisions.
    const sequenceDifference = compareSequences(candidate.sequence, best.sequence, actionRank);
    if (sequenceDifference < 0
      || (sequenceDifference === 0 && candidate.insertionOrder < best.insertionOrder)) {
      bestIndex = index;
    }
  }
  const entry = frontier.splice(bestIndex, 1)[0];
  if (identityCounts !== undefined) removeIdentityCount(identityCounts, entry);
  return entry;
}

export function takePreferredFrontier(
  frontier: QueueEntry[],
  frontierStrategy: ExplorationFrontierStrategy,
  actionRank: ReadonlyMap<RemoteKey, number>,
  preferredIdentity: string | null,
  preorderedPriority = false,
): QueueEntry | undefined {
  const identityCounts = frontierIdentityCounts.get(frontier);
  if (preferredIdentity !== null
    && (identityCounts === undefined || (identityCounts.get(preferredIdentity) ?? 0) > 0)) {
    const preferredIndex = frontier.findIndex((entry) => entry.state.identity === preferredIdentity);
    if (preferredIndex >= 0) {
      const entry = frontier.splice(preferredIndex, 1)[0];
      if (identityCounts !== undefined) removeIdentityCount(identityCounts, entry);
      return entry;
    }
  }
  if (preorderedPriority && frontierStrategy === "priority") {
    const entry = frontier.shift();
    if (identityCounts !== undefined) removeIdentityCount(identityCounts, entry);
    return entry;
  }
  return takeFrontier(frontier, frontierStrategy, actionRank);
}
