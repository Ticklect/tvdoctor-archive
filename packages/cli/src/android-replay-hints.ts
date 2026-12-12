import type { DirectionalReplayHintProvider, VerifiedStateEdge } from "@tvdoctor/core";
import type { AndroidStateSnapshot } from "@tvdoctor/driver-android";
import type { ElementBounds, StateSnapshot } from "@tvdoctor/protocol";

const MAX_GRID_BUTTONS = 32;
const DIRECTIONS = [
  ["UP", 0, -1], ["DOWN", 0, 1], ["LEFT", -1, 0], ["RIGHT", 1, 0],
] as const;

function activeAndroid(snapshot: StateSnapshot): AndroidStateSnapshot | null {
  if (!("restorationContext" in snapshot) || !("hierarchyMetadata" in snapshot)) return null;
  const android = snapshot as AndroidStateSnapshot;
  return android.hierarchyMetadata.status === "available"
    && android.hierarchyMetadata.value.targetWindowActive
    && !android.hierarchyMetadata.value.truncated ? android : null;
}

function sameBounds(left: ElementBounds | undefined, right: ElementBounds): boolean {
  return left !== undefined && left.x === right.x && left.y === right.y
    && left.width === right.width && left.height === right.height;
}

function separated(values: readonly number[], size: number): boolean {
  return size > 0 && values.slice(1).every((value, index) => value - (values[index] ?? value) >= size);
}

export const androidReplayHints: DirectionalReplayHintProvider = ({ sourceSnapshot, sourceIdentity, states }) => {
  const source = activeAndroid(sourceSnapshot);
  if (source === null || source.location.status !== "available" || source.uiTree.status !== "available") return null;
  const location = source.location.value;
  const scope = source.restorationContext;
  if (scope.applicationId === null || scope.windowId === null || scope.processGeneration === null
    || !scope.observerStructureFingerprint || !location.startsWith(`android://${scope.applicationId}/`)) return null;

  const buttons = new Map<string, ElementBounds>();
  const pending = [...source.uiTree.value];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    pending.push(...node.children);
    if (node.focusable !== true || node.visible === false || node.enabled === false) continue;
    if (node.visible !== true || node.enabled !== true || node.packageName !== scope.applicationId
      || node.role !== "button" || node.bounds === null || node.stableId === null
      || buttons.has(node.stableId) || buttons.size >= MAX_GRID_BUTTONS) return null;
    buttons.set(node.stableId, node.bounds);
  }
  const bounds = [...buttons.values()];
  const xs = [...new Set(bounds.map(({ x }) => x))].sort((a, b) => a - b);
  const ys = [...new Set(bounds.map(({ y }) => y))].sort((a, b) => a - b);
  const first = bounds[0];
  if (first === undefined || xs.length < 2 || ys.length < 2 || xs.length * ys.length !== buttons.size
    || !separated(xs, first.width) || !separated(ys, first.height)
    || bounds.some(({ width, height }) => width !== first.width || height !== first.height)
    || new Set(bounds.map(({ x, y }) => `${x},${y}`)).size !== buttons.size) return null;

  function matchingButton(snapshot: StateSnapshot): ElementBounds | undefined {
    const android = activeAndroid(snapshot);
    if (android === null || android.location.status !== "available" || android.location.value !== location
      || android.focusedElement.status !== "available") return undefined;
    const current = android.restorationContext;
    if (current.applicationId !== scope.applicationId
      || current.observerStructureFingerprint !== scope.observerStructureFingerprint) return undefined;
    const focus = android.focusedElement.value;
    const known = focus?.stableId === undefined ? undefined : buttons.get(focus.stableId);
    return known !== undefined && sameBounds(focus?.bounds, known) ? known : undefined;
  }

  const byCoordinate = new Map<string, string>();
  const byIdentity = new Map<string, readonly [number, number]>();
  for (const [identity, { representativeSnapshot }] of states) {
    const button = matchingButton(representativeSnapshot);
    if (button === undefined) continue;
    const x = xs.indexOf(button.x);
    const y = ys.indexOf(button.y);
    const coordinate = `${x},${y}`;
    if (byCoordinate.has(coordinate)) return null;
    byCoordinate.set(coordinate, identity);
    byIdentity.set(identity, [x, y]);
  }
  if (!byIdentity.has(sourceIdentity)) return null;
  const edges: VerifiedStateEdge[] = [];
  for (const [fromIdentity, [x, y]] of byIdentity) {
    for (const [key, dx, dy] of DIRECTIONS) {
      const toIdentity = byCoordinate.get(`${x + dx},${y + dy}`);
      if (toIdentity !== undefined) edges.push({ fromIdentity, toIdentity, key, expandable: true });
    }
  }
  return {
    edges,
    stillValid: (snapshot) => {
      const current = activeAndroid(snapshot)?.restorationContext;
      return current !== undefined && current.windowId === scope.windowId
        && current.windowGeneration === scope.windowGeneration && current.processGeneration === scope.processGeneration
        && matchingButton(snapshot) !== undefined;
    },
  };
};
