import type { RemoteKey, StateSnapshot, UiNodeSnapshot } from "@tvdoctor/protocol";
import {
  describeStreamingElement,
  focusedEntry,
  nodeMatchesStreamingDescriptor,
  rankSemanticCandidates,
  semanticStateIdentity,
  uniqueDescriptorEntry,
  type RankedSemanticCandidate,
  type StreamingSemanticTarget,
} from "./semantics.js";
import type { StreamingElementDescriptor } from "./types.js";
import type { StreamingSession } from "./streaming-runtime.js";

const DIRECTIONAL_KEYS: readonly RemoteKey[] = ["UP", "RIGHT", "DOWN", "LEFT"];

export interface SearchResult {
  readonly status: "found" | "not-found";
  readonly sequence: readonly RemoteKey[];
  readonly snapshot: StateSnapshot;
  readonly candidate: RankedSemanticCandidate | null;
  readonly complete: boolean;
  readonly reason: "complete" | "max-local-depth" | "max-local-states";
  readonly detail: string;
}

export interface ExpandedState {
  readonly path: readonly RemoteKey[];
  readonly snapshot: StateSnapshot;
  readonly focused: StreamingElementDescriptor | null;
}

export interface ExpansionResult {
  readonly states: readonly ExpandedState[];
  readonly complete: boolean;
  readonly reason: "complete" | "focus-unobservable" | "max-local-depth" | "max-local-states";
  readonly expandedStates: number;
}

export function focusDescriptor(snapshot: StateSnapshot): StreamingElementDescriptor | null {
  const entry = focusedEntry(snapshot);
  return entry === null ? null : describeStreamingElement(entry.node);
}

function targetDirectionOrder(
  snapshot: StateSnapshot,
  target: RankedSemanticCandidate | undefined,
): readonly RemoteKey[] {
  const focused = focusedEntry(snapshot)?.node.bounds;
  const desired = target?.node.bounds;
  if (focused === null || focused === undefined || desired === null || desired === undefined) {
    return DIRECTIONAL_KEYS;
  }
  const horizontal = desired.x + desired.width / 2 - (focused.x + focused.width / 2);
  const vertical = desired.y + desired.height / 2 - (focused.y + focused.height / 2);
  const primary: RemoteKey = Math.abs(horizontal) >= Math.abs(vertical)
    ? horizontal >= 0 ? "RIGHT" : "LEFT"
    : vertical >= 0 ? "DOWN" : "UP";
  return [primary, ...DIRECTIONAL_KEYS.filter((key) => key !== primary)];
}

type VisitOutcome<T> =
  | { readonly type: "continue"; readonly nextOrder?: readonly RemoteKey[] }
  | { readonly type: "found"; readonly value: T }
  | { readonly type: "abort"; readonly value: T };

interface WalkResult<T> {
  readonly outcome: VisitOutcome<T> | null;
  readonly exhausted: boolean;
  readonly depthLimited: boolean;
  readonly expandedStates: number;
  readonly lastSnapshot: StateSnapshot;
  readonly lastSuffix: readonly RemoteKey[];
}

/**
 * The one local BFS walk: queue of key-suffixes, visited by semantic state
 * identity (unobservable states never dedupe), restore-and-replay from the
 * prefix for every node, depth/state budgets counted per expansion.
 * Callers supply only the per-state visit logic.
 */
async function walkLocalSurface<T>(
  session: StreamingSession,
  prefix: readonly RemoteKey[],
  kind: "discovery" | "probe",
  reuseRootSnapshot: boolean,
  onVisit: (snapshot: StateSnapshot, suffix: readonly RemoteKey[]) => VisitOutcome<T>,
): Promise<WalkResult<T>> {
  const queue: RemoteKey[][] = [[]];
  const visited = new Set<string>();
  let index = 0;
  let depthLimited = false;
  let expandedStates = 0;
  // Reused-root walks observe the prefix once up front; expanding walks pay
  // one restore per node including the root, exactly as before.
  let lastSnapshot: StateSnapshot | undefined = reuseRootSnapshot
    ? await session.restoreAndReplay(prefix, kind)
    : undefined;

  while (index < queue.length) {
    const suffix = queue[index];
    index += 1;
    if (suffix === undefined) break;
    const snapshot = suffix.length === 0 && reuseRootSnapshot && lastSnapshot !== undefined
      ? lastSnapshot
      : await session.restoreAndReplay([...prefix, ...suffix], kind);
    lastSnapshot = snapshot;
    const identity = semanticStateIdentity(snapshot) ?? `unobservable:${String(index)}`;
    if (visited.has(identity)) continue;
    visited.add(identity);
    const outcome = onVisit(snapshot, suffix);
    if (outcome.type !== "continue") {
      return { outcome, exhausted: false, depthLimited, expandedStates, lastSnapshot, lastSuffix: suffix };
    }
    if (suffix.length >= session.budgets.maxLocalDepth) {
      depthLimited = true;
      continue;
    }
    if (expandedStates >= session.budgets.maxLocalStates) {
      return { outcome: null, exhausted: true, depthLimited, expandedStates, lastSnapshot, lastSuffix: suffix };
    }
    expandedStates += 1;
    for (const key of outcome.nextOrder ?? DIRECTIONAL_KEYS) queue.push([...suffix, key]);
  }
  return { outcome: null, exhausted: false, depthLimited, expandedStates, lastSnapshot: lastSnapshot as StateSnapshot, lastSuffix: [] };
}

export async function findSemanticTarget(
  session: StreamingSession,
  prefix: readonly RemoteKey[],
  target: StreamingSemanticTarget,
): Promise<SearchResult> {
  let visibleCandidate: RankedSemanticCandidate | null = null;
  // Ranking depends on the immutable UI tree, not the snapshot wrapper or
  // focusedElement observation. Drivers can reuse a tree for repeated states;
  // cache only by exact tree-array identity so semantically similar but
  // distinct snapshots still get ranked independently and in queue order.
  const rankedCandidatesByTree = new WeakMap<
    readonly UiNodeSnapshot[],
    readonly RankedSemanticCandidate[]
  >();
  const rankedFor = (snapshot: StateSnapshot): readonly RankedSemanticCandidate[] => {
    if (snapshot.uiTree.status !== "available") return rankSemanticCandidates(snapshot, target);
    const roots = snapshot.uiTree.value;
    const cached = rankedCandidatesByTree.get(roots);
    if (cached !== undefined) return cached;
    const ranked = rankSemanticCandidates(snapshot, target);
    rankedCandidatesByTree.set(roots, ranked);
    return ranked;
  };

  const walk = await walkLocalSurface<RankedSemanticCandidate>(session, prefix, "discovery", true, (snapshot, suffix) => {
    void suffix;
    const rankedCandidates = rankedFor(snapshot);
    visibleCandidate ??= rankedCandidates[0] ?? null;
    const focusedNode = focusedEntry(snapshot)?.node;
    const focused = focusedNode === undefined ? null
      : rankedCandidates.find((candidate) => candidate.node === focusedNode) ?? null;
    if (focused !== null) return { type: "found", value: focused };
    return { type: "continue", nextOrder: targetDirectionOrder(snapshot, visibleCandidate ?? undefined) };
  });

  if (walk.outcome?.type === "found") {
    return {
      status: "found",
      sequence: [...prefix, ...walk.lastSuffix],
      snapshot: walk.lastSnapshot,
      candidate: walk.outcome.value,
      complete: true,
      reason: "complete",
      detail: `A safe ${target} control was reached using semantic D-pad discovery.`,
    };
  }
  if (walk.exhausted) {
    return {
      status: "not-found",
      sequence: prefix,
      snapshot: walk.lastSnapshot,
      candidate: visibleCandidate,
      complete: false,
      reason: "max-local-states",
      detail: `The ${target} search expanded exactly ${String(walk.expandedStates)} unique states and reached its local-state budget.`,
    };
  }
  return {
    status: "not-found",
    sequence: prefix,
    snapshot: walk.lastSnapshot,
    candidate: visibleCandidate,
    complete: !walk.depthLimited,
    reason: walk.depthLimited ? "max-local-depth" : "complete",
    detail: walk.depthLimited
      ? `The ${target} search reached its local-depth budget.`
      : `No reachable safe ${target} control was found after bounded local expansion.`,
  };
}

export async function findExactTarget(
  session: StreamingSession,
  prefix: readonly RemoteKey[],
  descriptor: StreamingElementDescriptor,
): Promise<SearchResult> {
  const walk = await walkLocalSurface<RankedSemanticCandidate>(session, prefix, "probe", true, (snapshot) => {
    const entry = uniqueDescriptorEntry(snapshot, descriptor);
    const focused = focusedEntry(snapshot);
    if (entry !== null && focused !== null && entry.node === focused.node) {
      return {
        type: "found",
        value: { ...entry, score: 0, descriptor: describeStreamingElement(entry.node) },
      };
    }
    return { type: "continue" };
  });

  if (walk.outcome?.type === "found") {
    return {
      status: "found",
      sequence: [...prefix, ...walk.lastSuffix],
      snapshot: walk.lastSnapshot,
      candidate: walk.outcome.value,
      complete: true,
      reason: "complete",
      detail: "The exact previously observed control was restored by local D-pad discovery.",
    };
  }
  if (walk.exhausted) {
    return {
      status: "not-found",
      sequence: prefix,
      snapshot: walk.lastSnapshot,
      candidate: null,
      complete: false,
      reason: "max-local-states",
      detail: `Exact-control restoration expanded exactly ${String(walk.expandedStates)} unique states and reached its local-state budget.`,
    };
  }
  return {
    status: "not-found",
    sequence: prefix,
    snapshot: walk.lastSnapshot,
    candidate: null,
    complete: !walk.depthLimited,
    reason: walk.depthLimited ? "max-local-depth" : "complete",
    detail: walk.depthLimited
      ? "Exact-control restoration reached its local-depth budget."
      : "The exact previously observed control was not remotely reachable.",
  };
}

export async function expandSurface(
  session: StreamingSession,
  prefix: readonly RemoteKey[],
): Promise<ExpansionResult> {
  const states: ExpandedState[] = [];
  let focusUnobservable = false;
  const walk = await walkLocalSurface<null>(session, prefix, "discovery", false, (snapshot, suffix) => {
    const focused = focusDescriptor(snapshot);
    states.push({ path: [...prefix, ...suffix], snapshot, focused });
    if (focused === null) {
      focusUnobservable = true;
      return { type: "abort", value: null };
    }
    return { type: "continue" };
  });

  if (focusUnobservable) {
    return { states, complete: false, reason: "focus-unobservable", expandedStates: walk.expandedStates };
  }
  if (walk.exhausted) {
    return { states, complete: false, reason: "max-local-states", expandedStates: walk.expandedStates };
  }
  return {
    states,
    complete: !walk.depthLimited,
    reason: walk.depthLimited ? "max-local-depth" : "complete",
    expandedStates: walk.expandedStates,
  };
}

export function nodeMatchesDescriptor(node: UiNodeSnapshot, descriptor: StreamingElementDescriptor): boolean {
  return nodeMatchesStreamingDescriptor(node, descriptor);
}

export function descriptorFromSnapshot(
  snapshot: StateSnapshot,
  descriptor: StreamingElementDescriptor,
): StreamingElementDescriptor | null {
  const entry = uniqueDescriptorEntry(snapshot, descriptor);
  return entry === null ? null : describeStreamingElement(entry.node);
}
