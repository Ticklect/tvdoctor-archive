import type { RemoteKey, StateSnapshot, UiNodeSnapshot } from "@tvdoctor/protocol";

import type {
  RestorationDiagnostic,
  RestorationFailureSubtype,
  RestorationRejectionReason,
  RestorationStateDiagnostic,
  RestorationStrategy,
} from "./explorer-contracts.js";
import {
  computeSnapshotFingerprint,
  type ComputedSnapshotFingerprint,
} from "./fingerprint.js";
import { HASH32_FIRST_SEED, HASH32_SECOND_SEED, hash32Step } from "./hash32.js";

export const MAX_RESTORATION_DIAGNOSTICS = 64;
export const MAX_RESTORATION_HISTORY = 16;

const MAX_LOCATION_LENGTH = 512;
const MAX_STABLE_IDENTIFIERS = 32;
const MAX_FOCUS_PATH_DEPTH = 16;
const MAX_DIAGNOSTIC_TREE_NODES = 512;

interface PlatformRestorationContext {
  readonly platform?: string;
  readonly applicationId?: string | null;
  readonly processId?: number | null;
  readonly processGeneration?: number | null;
  readonly processIdentitySource?: string;
  readonly activity?: string | null;
  readonly activityGeneration?: number | null;
  readonly activityGenerationObservable?: boolean;
  readonly rootIdentity?: string | null;
  readonly rootIdentitySource?: string;
  readonly windowId?: number | null;
  readonly windowGeneration?: number | null;
  readonly observationSequence?: number | null;
  readonly observerStructureFingerprint?: string | null;
  readonly observerStateFingerprint?: string | null;
}

export interface PendingRestorationDiagnostic {
  readonly restorationCycleNumber: number;
  readonly traversalDepth: number;
  readonly destinationStateId: string;
  readonly strategy: RestorationStrategy;
  readonly status: "success" | "failed";
  readonly elapsedMs: number;
  readonly actionHistory?: readonly RemoteKey[];
  readonly before?: RestorationStateDiagnostic;
  readonly after?: RestorationStateDiagnostic;
  readonly expected?: RestorationStateDiagnostic;
  readonly history?: readonly RestorationStateDiagnostic[];
  readonly subtype?: RestorationFailureSubtype;
  readonly rejectionReason?: RestorationRejectionReason;
}

/**
 * Streaming equivalent of hashing tokens.join("\u001e") with both hash32 seeds:
 * same character sequence (including separators) through both hash32 seeds
 * without materialising the joined string or the token list.
 */
interface TokenHashAccumulator {
  first: number;
  second: number;
  length: number;
  count: number;
}

function createTokenHashAccumulator(): TokenHashAccumulator {
  return { first: HASH32_FIRST_SEED, second: HASH32_SECOND_SEED, length: 0, count: 0 };
}

function feedTokenHash(accumulator: TokenHashAccumulator, token: string): void {
  let { first, second } = accumulator;
  if (accumulator.count > 0) {
    first = hash32Step(first, 0x1e);
    second = hash32Step(second, 0x1e);
    accumulator.length += 1;
  }
  for (let index = 0; index < token.length; index += 1) {
    const code = token.charCodeAt(index);
    first = hash32Step(first, code);
    second = hash32Step(second, code);
  }
  accumulator.first = first;
  accumulator.second = second;
  accumulator.length += token.length;
  accumulator.count += 1;
}

function finishTokenHash(prefix: string, accumulator: TokenHashAccumulator): string {
  return `${prefix}-${accumulator.first.toString(16).padStart(8, "0")}${accumulator.second.toString(16).padStart(8, "0")}-${String(accumulator.length)}`;
}

/** The JavaScript \s character class, as UTF-16 code units (all members are BMP). */
function isDiagnosticSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d)
    || code === 0x20 || code === 0xa0 || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f
    || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * Single-pass equivalent of value.replace(/\s+/gu, " ").trim().slice(0, 128):
 * collapses whitespace runs to one space, drops leading/trailing runs, and
 * truncates at 128 code units (a collapsed space at the boundary is kept
 * only when a non-space follows it, matching the original pipeline).
 */
function diagnosticTokenField(value: string): string {
  let result = "";
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    if (isDiagnosticSpace(value.charCodeAt(index))) {
      if (result.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (result.length >= 128) break;
      result += " ";
      pendingSpace = false;
    }
    if (result.length >= 128) break;
    result += value[index];
  }
  return result;
}

function nodeToken(node: UiNodeSnapshot): string {
  return `${diagnosticTokenField(node.stableId ?? "")}|${diagnosticTokenField(node.role ?? "")}|${diagnosticTokenField(node.name ?? "")}`;
}

function treeDiagnostics(snapshot: StateSnapshot): {
  readonly focusedStableId?: string;
  readonly focusedPath?: readonly string[];
  readonly stableIdentifiers?: readonly string[];
  readonly visibleStructureFingerprint?: string;
  readonly actionableNodeFingerprint?: string;
  readonly navigationStructureFingerprint?: string;
  readonly visibleNodeCount?: number;
  readonly actionableNodeCount?: number;
} {
  if (snapshot.uiTree.status !== "available") return {};
  const targetStableId = snapshot.focusedElement.status === "available"
    ? snapshot.focusedElement.value?.stableId
    : undefined;
  const stableIdentifiers = new Set<string>();
  const visibleHash = createTokenHashAccumulator();
  const actionableHash = createTokenHashAccumulator();
  const navigationHash = createTokenHashAccumulator();
  let focusedPath: readonly string[] | undefined;
  let visibleNodeCount = 0;
  let actionableNodeCount = 0;
  let visited = 0;
  // Mutable DFS ancestry stack; the capped path is its last
  // MAX_FOCUS_PATH_DEPTH entries, exactly as the previous slice(-depth) copy.
  const ancestry: string[] = [];

  const visit = (node: UiNodeSnapshot): void => {
    if (visited >= MAX_DIAGNOSTIC_TREE_NODES) return;
    visited += 1;
    if (node.visible === false) return;
    visibleNodeCount += 1;
    const token = nodeToken(node);
    ancestry.push(token);
    const cappedDepth = Math.min(ancestry.length, MAX_FOCUS_PATH_DEPTH);
    feedTokenHash(visibleHash, `${String(cappedDepth)}:${token}`);
    if (node.stableId !== null && stableIdentifiers.size < MAX_STABLE_IDENTIFIERS) {
      stableIdentifiers.add(node.stableId.slice(0, 256));
    }
    const androidClickable = (node as UiNodeSnapshot & { readonly clickable?: boolean | null }).clickable === true;
    const actionable = node.enabled !== false && (node.focusable === true || androidClickable);
    if (actionable) {
      actionableNodeCount += 1;
      const actionToken = `${ancestry.slice(-MAX_FOCUS_PATH_DEPTH).join(">")}\u001fenabled`;
      feedTokenHash(actionableHash, actionToken);
      feedTokenHash(navigationHash, `${String(cappedDepth)}:${actionToken}`);
    }
    if (focusedPath === undefined
      && (node.focused === true || (targetStableId !== undefined && node.stableId === targetStableId))) {
      focusedPath = ancestry.slice(-MAX_FOCUS_PATH_DEPTH);
    }
    for (const child of node.children) visit(child);
    ancestry.pop();
  };
  for (const root of snapshot.uiTree.value) visit(root);

  return {
    ...(targetStableId === undefined ? {} : { focusedStableId: targetStableId.slice(0, 256) }),
    ...(focusedPath === undefined ? {} : { focusedPath }),
    stableIdentifiers: [...stableIdentifiers].sort(),
    visibleStructureFingerprint: finishTokenHash("visible", visibleHash),
    actionableNodeFingerprint: finishTokenHash("actionable", actionableHash),
    navigationStructureFingerprint: finishTokenHash("navigation", navigationHash),
    visibleNodeCount,
    actionableNodeCount,
  };
}

function boundedActionHistory(history: readonly RemoteKey[]): readonly RemoteKey[] {
  if (history.length <= MAX_RESTORATION_HISTORY) return [...history];
  return history.slice(history.length - MAX_RESTORATION_HISTORY);
}

export function restorationStateDiagnostic(
  snapshot: StateSnapshot,
  fingerprint: ComputedSnapshotFingerprint = computeSnapshotFingerprint(snapshot),
): RestorationStateDiagnostic {
  const location = snapshot.location.status === "available"
    ? snapshot.location.value.slice(0, MAX_LOCATION_LENGTH)
    : undefined;
  const platform = (snapshot as StateSnapshot & {
    readonly restorationContext?: PlatformRestorationContext;
  }).restorationContext;
  const tree = treeDiagnostics(snapshot);
  return {
    capturedAt: snapshot.capturedAt,
    stateFingerprint: fingerprint.fingerprint.stateValue,
    screenFingerprint: fingerprint.fingerprint.screen.value,
    focusFingerprint: fingerprint.fingerprint.focus.value,
    ...(location === undefined ? {} : { location }),
    focusIdentity: fingerprint.focusIdentity,
    ...tree,
    ...(platform === undefined ? {} : {
      ...(platform.platform === undefined ? {} : { platform: platform.platform }),
      ...(platform.applicationId === undefined ? {} : { applicationId: platform.applicationId }),
      ...(platform.processId === undefined ? {} : { processId: platform.processId }),
      ...(platform.processGeneration === undefined ? {} : { processGeneration: platform.processGeneration }),
      ...(platform.processIdentitySource === undefined ? {} : { processIdentitySource: platform.processIdentitySource }),
      ...(platform.activity === undefined ? {} : { activity: platform.activity }),
      ...(platform.activityGeneration === undefined ? {} : { activityGeneration: platform.activityGeneration }),
      ...(platform.activityGenerationObservable === undefined ? {} : {
        activityGenerationObservable: platform.activityGenerationObservable,
      }),
      ...(platform.rootIdentity === undefined ? {} : { rootIdentity: platform.rootIdentity }),
      ...(platform.rootIdentitySource === undefined ? {} : { rootIdentitySource: platform.rootIdentitySource }),
      ...(platform.windowId === undefined ? {} : { windowId: platform.windowId }),
      ...(platform.windowGeneration === undefined ? {} : { windowGeneration: platform.windowGeneration }),
      ...(platform.observationSequence === undefined ? {} : { observationSequence: platform.observationSequence }),
      ...(platform.observerStructureFingerprint === undefined ? {} : {
        observerStructureFingerprint: platform.observerStructureFingerprint,
      }),
      ...(platform.observerStateFingerprint === undefined ? {} : {
        observerStateFingerprint: platform.observerStateFingerprint,
      }),
    }),
  };
}

export function boundedRestorationHistory(
  history: readonly RestorationStateDiagnostic[],
): readonly RestorationStateDiagnostic[] {
  if (history.length <= MAX_RESTORATION_HISTORY) return [...history];
  return history.slice(history.length - MAX_RESTORATION_HISTORY);
}

export class RestorationDiagnosticRecorder {
  readonly #diagnostics: RestorationDiagnostic[] = [];
  readonly #retries = new Map<string, number>();
  #attempts = 0;
  #successes = 0;
  #failures = 0;

  record(input: PendingRestorationDiagnostic): void {
    const successfulRestorationsBeforeAttempt = this.#successes;
    this.#attempts += 1;
    if (input.status === "success") this.#successes += 1;
    else this.#failures += 1;

    const retryKey = `${input.destinationStateId}\u001f${input.strategy}`;
    const retryNumber = this.#retries.get(retryKey) ?? 0;
    this.#retries.set(retryKey, retryNumber + 1);

    if (this.#diagnostics.length >= MAX_RESTORATION_DIAGNOSTICS) return;
    this.#diagnostics.push({
      attemptNumber: this.#attempts,
      retryNumber,
      restorationCycleNumber: input.restorationCycleNumber,
      successfulRestorationsBeforeAttempt,
      traversalDepth: input.traversalDepth,
      destinationStateId: input.destinationStateId,
      strategy: input.strategy,
      status: input.status,
      elapsedMs: Math.max(0, input.elapsedMs),
      actionHistory: boundedActionHistory(input.actionHistory ?? []),
      ...(input.before === undefined ? {} : { before: input.before }),
      ...(input.after === undefined ? {} : { after: input.after }),
      ...(input.expected === undefined ? {} : { expected: input.expected }),
      history: boundedRestorationHistory(input.history ?? []),
      ...(input.subtype === undefined ? {} : { subtype: input.subtype }),
      ...(input.rejectionReason === undefined ? {} : { rejectionReason: input.rejectionReason }),
    });
  }

  get attempts(): number { return this.#attempts; }
  get successes(): number { return this.#successes; }
  get failures(): number { return this.#failures; }
  snapshot(): readonly RestorationDiagnostic[] { return [...this.#diagnostics]; }
}
