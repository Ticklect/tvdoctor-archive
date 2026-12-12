import type { StateSnapshot, UiNodeSnapshot } from "@tvdoctor/protocol";

import type {
  ReplayElementSelector,
  ReplayElementStateAssertion,
  ReplayElementStateExpectation,
  ReplayModalOpenIdentity,
  ModalReplayIdentity,
  ModalReplayControlWitness,
  ModalReplayWitness,
} from "./replay-contracts.js";

export interface PredicateEvaluation {
  readonly status: "match" | "mismatch" | "unobservable" | "absent";
  readonly detail: string;
}

export { evaluateFocus } from "./replay-focus-predicate.js";

function flattenUiTree(roots: readonly UiNodeSnapshot[]): readonly UiNodeSnapshot[] {
  const flattened: UiNodeSnapshot[] = [];
  const pending = [...roots].reverse();
  const visited = new Set<UiNodeSnapshot>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined || visited.has(node)) continue;
    visited.add(node);
    flattened.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return flattened;
}

/**
 * Chromium can focus BODY after an explicit blur while reporting no active
 * interactive focus target. page-observation omits HTML and exposes BODY as
 * one anonymous top-level node. Never disregard a focused identified node.
 */
function meaningfulFocusedNodes(snapshot: StateSnapshot): readonly UiNodeSnapshot[] {
  if (snapshot.uiTree.status !== "available") return [];
  const roots = new Set(snapshot.uiTree.value);
  return flattenUiTree(snapshot.uiTree.value).filter((node) => {
    if (node.focused !== true) return false;
    return !(snapshot.focusedElement.status === "available" && snapshot.focusedElement.value === null
      && roots.has(node) && node.stableId === null && node.role === null && node.name === null);
  });
}

function nodeMatchesSelector(node: UiNodeSnapshot, selector: ReplayElementSelector): boolean {
  return (selector.stableId === undefined || node.stableId === selector.stableId)
    && (selector.role === undefined || node.role === selector.role)
    && (selector.roles === undefined || (node.role !== null && selector.roles.includes(node.role)))
    && (selector.name === undefined || node.name === selector.name);
}

function selectorLabel(selector: ReplayElementSelector): string {
  return selector.stableId ?? selector.name ?? selector.role ?? selector.roles?.join(" or ") ?? "element";
}

type ElementStateProperty = "present" | "visible" | "enabled" | "focusable" | "focused" | "modal";

interface CompleteUiTreeMetadata {
  readonly status: "available";
  readonly value: { readonly truncated: false };
}

function hasCompleteUiTree(snapshot: StateSnapshot): boolean {
  const metadata = (snapshot as StateSnapshot & { readonly uiTreeMetadata?: CompleteUiTreeMetadata }).uiTreeMetadata;
  return snapshot.uiTree.status === "available"
    && metadata?.status === "available" && metadata.value?.truncated === false;
}

function namedIdentity(node: UiNodeSnapshot): boolean {
  return typeof node.role === "string" && node.role.trim().length > 0
    && typeof node.name === "string" && node.name.trim().length > 0;
}

function stableIdentity(node: { readonly stableId?: string | null }): boolean {
  return typeof node.stableId === "string" && node.stableId.trim().length > 0;
}

function visibleModal(node: UiNodeSnapshot): boolean {
  return node.visible === true && node.modal === true
    && (node.role === "dialog" || node.role === "alertdialog");
}

function identityTuple(node: UiNodeSnapshot): ModalReplayIdentity {
  return [node.stableId, node.role, node.name];
}

function identityMatches(node: UiNodeSnapshot, tuple: ModalReplayIdentity): boolean {
  return node.stableId === tuple[0] && node.role === tuple[1] && node.name === tuple[2];
}

function uniqueIdentity(nodes: readonly UiNodeSnapshot[], node: UiNodeSnapshot): boolean {
  return (stableIdentity(node)
    ? nodes.filter((candidate) => candidate.stableId === node.stableId)
    : namedIdentity(node)
      ? nodes.filter((candidate) => candidate.role === node.role && candidate.name === node.name)
      : []).length === 1;
}

function ancestryOf(roots: readonly UiNodeSnapshot[], target: UiNodeSnapshot): readonly UiNodeSnapshot[] | null {
  const pending = roots.map((node) => ({ node, ancestors: [] as readonly UiNodeSnapshot[] }));
  const visited = new Set<UiNodeSnapshot>();
  let result: readonly UiNodeSnapshot[] | null = null;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current.node)) return null;
    visited.add(current.node);
    if (current.node === target) result = current.ancestors;
    for (const node of current.node.children) {
      pending.push({ node, ancestors: [...current.ancestors, current.node] });
    }
  }
  return result;
}

function modalCheckpoint(snapshot: StateSnapshot, sourceLabel: string | null, modalLabel: string | null):
  { readonly modal: UiNodeSnapshot; readonly source: UiNodeSnapshot; readonly witness: ModalReplayWitness } | null {
  if (!hasCompleteUiTree(snapshot) || snapshot.uiTree.status !== "available"
    || snapshot.location.status !== "available" || snapshot.focusedElement.status !== "available"
    || sourceLabel === null || modalLabel === null) return null;
  const focus = snapshot.focusedElement.value;
  if (focus === null) return null;
  const nodes = flattenUiTree(snapshot.uiTree.value);
  const sources = nodes.filter((node) => node.focused === true);
  const modals = nodes.filter(visibleModal);
  const source = sources[0];
  const modal = modals[0];
  if (sources.length !== 1 || modals.length !== 1 || source === undefined || modal === undefined
    || !uniqueIdentity(nodes, source) || !uniqueIdentity(nodes, modal)
    || !namedIdentity(source) || !namedIdentity(modal)
    || (stableIdentity(source) ? source.stableId : source.name) !== sourceLabel
    || (stableIdentity(modal) ? modal.stableId : modal.name) !== modalLabel
    || (focus.stableId ?? null) !== source.stableId
    || (focus.role !== undefined && focus.role !== source.role)
    || (focus.name !== undefined && focus.name !== source.name)
    || (!stableIdentity(source) && (focus.role !== source.role || focus.name !== source.name))
    || source.visible !== true || source.enabled !== true || source.focusable !== true) return null;
  const path = ancestryOf(snapshot.uiTree.value, source);
  if (path === null || !path.includes(modal)) return null;
  const ancestors = path.filter((node) => stableIdentity(node) || namedIdentity(node));
  const originalControls = collectOriginalControls(modal, nodes);
  if (ancestors.some((node) => !uniqueIdentity(nodes, node))
    || originalControls === null || !retainedModalControls(modal, modal, true)) return null;
  return { modal, source, witness: { route: snapshot.location.value,
    modal: identityTuple(modal), source: identityTuple(source), ancestors: ancestors.map(identityTuple),
    originalControls } };
}

/** Generate provenance only from the caller's sealed original before snapshot. */
export function createModalReplayWitness(
  snapshot: StateSnapshot, sourceLabel: string | null, modalLabel: string | null,
): ModalReplayWitness | null {
  return modalCheckpoint(snapshot, sourceLabel, modalLabel)?.witness ?? null;
}

export function evaluateKeyboardModalCheckpoint(
  snapshot: StateSnapshot,
  sourceElement: string | null,
  expectedModal: string | null,
  originalWitness?: ModalReplayWitness,
): PredicateEvaluation {
  const current = modalCheckpoint(snapshot, sourceElement, expectedModal);
  if (current === null) return { status: "unobservable", detail: "Modal source identity is incomplete, ambiguous or changed." };
  if (originalWitness !== undefined && (!sameModalWitness(current.witness, originalWitness)
    || !retainsOriginalControls(current.witness.originalControls, originalWitness.originalControls))) {
    return { status: "mismatch", detail: "The original modal source witness changed." };
  }
  return { status: "match", detail: "Unique modal and focused source matched the complete checkpoint." };
}

function sameModalWitness(left: ModalReplayWitness, right: ModalReplayWitness): boolean {
  const same = (a: ModalReplayIdentity, b: ModalReplayIdentity): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  return left.route === right.route && same(left.modal, right.modal) && same(left.source, right.source)
    && left.ancestors.length === right.ancestors.length
    && left.ancestors.every((entry, index) => {
      const other = right.ancestors[index];
      return other !== undefined && same(entry, other);
    });
}

interface ModalControlIdentity {
  readonly identity: ModalReplayIdentity;
  readonly ancestorIdentities: readonly ModalReplayIdentity[];
  readonly key: string;
  readonly semanticKey: string;
  readonly role: string;
  readonly name: string;
  /** Only accessible, named containers affect the control's semantic parentage. */
  readonly ancestry: readonly string[];
  readonly originalFocusable: boolean;
}

const MAX_MODAL_IDENTITY_NODES = 512;
const MAX_MODAL_FOCUSABLE_CONTROLS = 64;
const MAX_MODAL_SEMANTIC_DEPTH = 32;

/**
 * Snapshot a bounded semantic witness for the original modal's controls.
 * We keep the identity of controls that were usable at the checkpoint, while
 * ignoring unrelated page content, text updates, focus changes and newly
 * introduced controls. A plain anonymous layout wrapper is not semantic
 * parentage; a named group, region, or other accessible container is.
 */
function modalControlIdentities(
  modal: UiNodeSnapshot,
  checkpoint: boolean,
): readonly ModalControlIdentity[] | null {
  const controls: ModalControlIdentity[] = [];
  let focusableCount = 0;
  const pending: { readonly node: UiNodeSnapshot; readonly ancestry: readonly string[];
    readonly ancestorIdentities: readonly ModalReplayIdentity[] }[] =
    modal.children.map((node) => ({ node, ancestry: [], ancestorIdentities: [] }));
  const visited = new Set<UiNodeSnapshot>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const { node, ancestry, ancestorIdentities } = current;
    if (visited.has(node) || visited.size >= MAX_MODAL_IDENTITY_NODES) return null;
    visited.add(node);
    const originalFocusable = node.focusable === true && node.visible === true && node.enabled === true;
    if (checkpoint && originalFocusable) {
      focusableCount += 1;
      if (typeof node.role !== "string" || node.role.trim().length === 0
        || typeof node.name !== "string" || node.name.trim().length === 0
        || focusableCount > MAX_MODAL_FOCUSABLE_CONTROLS) {
        return null;
      }
    }
    const id = typeof node.stableId === "string" && node.stableId.trim().length > 0
      ? node.stableId : null;
    const role = typeof node.role === "string" && node.role.trim().length > 0 ? node.role : null;
    const name = typeof node.name === "string" && node.name.trim().length > 0 ? node.name : null;
    if (id !== null || (role !== null && name !== null)) {
      controls.push({
        identity: identityTuple(node), ancestorIdentities,
        key: id !== null ? `id:${id}` : `name:${JSON.stringify([role, name])}`,
        semanticKey: JSON.stringify([id, role, name]),
        role: role ?? "",
        name: name ?? "",
        ancestry,
        originalFocusable,
      });
    }
    // Named accessible ancestors are stable semantic structure; anonymous
    // layout wrappers and their changing text are intentionally ignored.
    const ancestor = id !== null || (role !== null && name !== null)
      ? JSON.stringify([id, role, name]) : null;
    const nextAncestry = ancestor === null ? ancestry : [...ancestry, ancestor];
    if (nextAncestry.length > MAX_MODAL_SEMANTIC_DEPTH) return null;
    const nextIdentities = ancestor === null ? ancestorIdentities : [...ancestorIdentities, identityTuple(node)];
    for (const child of node.children) pending.push({ node: child, ancestry: nextAncestry, ancestorIdentities: nextIdentities });
  }
  return controls;
}

function tupleEqual(left: ModalReplayIdentity, right: ModalReplayIdentity): boolean {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

function uniqueTuple(nodes: readonly UiNodeSnapshot[], tuple: ModalReplayIdentity): boolean {
  const matches = nodes.filter((node) => tuple[0] !== null
    ? node.stableId === tuple[0] : node.role === tuple[1] && node.name === tuple[2]);
  return matches.length === 1 && matches[0] !== undefined && identityMatches(matches[0], tuple);
}

function collectOriginalControls(
  modal: UiNodeSnapshot, nodes: readonly UiNodeSnapshot[],
): readonly ModalReplayControlWitness[] | null {
  const controls = modalControlIdentities(modal, true);
  if (controls === null) return null;
  const eligible = controls.filter((entry) => entry.originalFocusable);
  if (eligible.length === 0 || eligible.some((entry) =>
    !uniqueTuple(nodes, entry.identity) || entry.ancestorIdentities.some((ancestor) => !uniqueTuple(nodes, ancestor)))) return null;
  return eligible.map((entry) => ({ identity: entry.identity, ancestors: entry.ancestorIdentities }));
}

function retainsOriginalControls(
  current: readonly ModalReplayControlWitness[] | undefined,
  original: readonly ModalReplayControlWitness[] | undefined,
): boolean {
  if (current === undefined || original === undefined || original.length === 0
    || original.length > MAX_MODAL_FOCUSABLE_CONTROLS) return false;
  return original.every((entry) => {
    const matches = current.filter((candidate) => tupleEqual(candidate.identity, entry.identity));
    const match = matches[0];
    return matches.length === 1 && match !== undefined
      && match.ancestors.length === entry.ancestors.length
      && match.ancestors.every((ancestor, index) => {
        const expected = entry.ancestors[index];
        return expected !== undefined && tupleEqual(ancestor, expected);
      });
  });
}

function retainsObservedControls(
  modal: UiNodeSnapshot, nodes: readonly UiNodeSnapshot[],
  original: readonly ModalReplayControlWitness[] | undefined,
): boolean {
  const controls = modalControlIdentities(modal, false);
  if (controls === null || original === undefined) return false;
  const eligible = controls.filter((entry) => entry.originalFocusable)
    .map((entry) => ({ identity: entry.identity, ancestors: entry.ancestorIdentities }));
  return retainsOriginalControls(eligible, original)
    && original.every((entry) => uniqueTuple(nodes, entry.identity)
      && entry.ancestors.every((ancestor) => uniqueTuple(nodes, ancestor)));
}

function retainedModalControls(
  before: UiNodeSnapshot,
  after: UiNodeSnapshot,
  idless = false,
): boolean {
  const original = modalControlIdentities(before, true);
  const observed = modalControlIdentities(after, false);
  if (original === null || observed === null) return false;
  const witnessed = original.filter((entry) => entry.originalFocusable);
  if (witnessed.length === 0) return false;
  // A control cannot be proven unchanged if its ID/name is ambiguous in either
  // complete tree. Newly added, independently identified controls are permitted.
  for (const entry of witnessed) {
    if (original.filter((candidate) => candidate.key === entry.key).length !== 1) return false;
    const matches = observed.filter((candidate) => candidate.key === entry.key);
    if (matches.length !== 1) return false;
    const match = matches[0];
    if (match === undefined || !match.originalFocusable
      || match.role !== entry.role || match.name !== entry.name
      || match.ancestry.length !== entry.ancestry.length
      || match.ancestry.some((ancestor, index) => ancestor !== entry.ancestry[index])) return false;
    if (idless && entry.ancestry.some((ancestor) =>
      original.filter((candidate) => candidate.semanticKey === ancestor).length !== 1
      || observed.filter((candidate) => candidate.semanticKey === ancestor).length !== 1)) return false;
  }
  return true;
}

export function evaluateRetainedKeyboardSource(
  checkpoint: StateSnapshot,
  observed: StateSnapshot,
  sourceId: string | null,
  modalId: string | null,
): PredicateEvaluation {
  const original = modalCheckpoint(checkpoint, sourceId, modalId);
  const unavailable: PredicateEvaluation = { status: "unobservable", detail: "Original modal, source, route or ancestry could not be retained." };
  if (original === null || !hasCompleteUiTree(observed) || observed.uiTree.status !== "available"
    || observed.location.status !== "available" || observed.location.value !== original.witness.route) return unavailable;
  const nodes = flattenUiTree(observed.uiTree.value);
  const modals = nodes.filter(visibleModal);
  const modal = modals[0];
  const source = nodes.find((node) => identityMatches(node, original.witness.source));
  if (modals.length !== 1 || modal === undefined || source === undefined
    || !identityMatches(modal, original.witness.modal)
    || !uniqueIdentity(nodes, modal) || !uniqueIdentity(nodes, source)
    || source.visible !== true || source.enabled !== true || source.focusable !== true
    || !retainedModalControls(original.modal, modal, true)
    || !retainsObservedControls(modal, nodes, original.witness.originalControls)) return unavailable;
  const path = ancestryOf(observed.uiTree.value, source);
  if (path === null || !path.includes(modal)) return unavailable;
  const ancestors = path.filter((node) => stableIdentity(node) || namedIdentity(node));
  if (ancestors.some((node) => !uniqueIdentity(nodes, node))
    || !sameModalWitness(original.witness, { route: observed.location.value,
      modal: identityTuple(modal), source: identityTuple(source), ancestors: ancestors.map(identityTuple) })) return unavailable;
  return { status: "match", detail: "Original modal and source retained their identity and ancestry." };
}

/** A modal-open fix starts with a unique *opener*; the modal is not yet present. */
export function evaluateModalOpenCheckpoint(
  snapshot: StateSnapshot,
  identity: ReplayModalOpenIdentity,
): PredicateEvaluation {
  if (!hasCompleteUiTree(snapshot) || snapshot.uiTree.status !== "available"
    || snapshot.location.status !== "available"
    || snapshot.focusedElement.status !== "available") {
    return { status: "unobservable", detail: "The modal-open checkpoint requires a complete tree and available focus/route." };
  }
  const nodes = flattenUiTree(snapshot.uiTree.value);
  const modalNodes = nodes.filter((node) => node.modal === true && node.visible === true
    && (node.role === "dialog" || node.role === "alertdialog"));
  const openerNodes = nodes.filter((node) => node.stableId === identity.opener.stableId);
  if (modalNodes.length !== 0 || openerNodes.length !== 1) {
    return { status: "unobservable", detail: "The initial screen must contain one unique opener and no open modal." };
  }
  const opener = openerNodes[0];
  const focus = snapshot.focusedElement.value;
  if (opener === undefined || focus === null
    || focus.stableId !== identity.opener.stableId
    || opener.role !== identity.opener.role || opener.name !== identity.opener.name
    || opener.visible !== true || opener.enabled !== true || opener.focusable !== true
    || opener.focused !== true || meaningfulFocusedNodes(snapshot).length !== 1
    || (focus.role !== undefined && focus.role !== identity.opener.role)
    || (focus.name !== undefined && focus.name !== identity.opener.name)) {
    return { status: "unobservable", detail: "The exact safe modal opener is not uniquely focused at the checkpoint." };
  }
  return { status: "match", detail: "Unique named opener focused with no visible modal before SELECT." };
}

/** Positive before/after oracles for an independently observed safe modal-open SELECT. */
export function evaluateModalOpenOutcome(
  checkpoint: StateSnapshot,
  observed: StateSnapshot,
  identity: ReplayModalOpenIdentity,
  phase: "reproduced" | "fixed",
): PredicateEvaluation {
  const source = evaluateModalOpenCheckpoint(checkpoint, identity);
  if (source.status !== "match") return source;
  if (!hasCompleteUiTree(observed) || observed.uiTree.status !== "available"
    || observed.location.status !== "available"
    || checkpoint.location.status !== "available"
    || observed.location.value !== checkpoint.location.value
    || observed.focusedElement.status !== "available") {
    return { status: "unobservable", detail: "The newly opened modal, focus or original route is not observable." };
  }
  const nodes = flattenUiTree(observed.uiTree.value);
  const modalNodes = nodes.filter((node) => node.modal === true && node.visible === true
    && (node.role === "dialog" || node.role === "alertdialog"));
  const openerNodes = nodes.filter((node) => node.stableId === identity.opener.stableId);
  if (modalNodes.length !== 1 || openerNodes.length !== 1) {
    return { status: "unobservable", detail: "Exactly one visible modal and one retained opener are required." };
  }
  const modal = modalNodes[0];
  const opener = openerNodes[0];
  if (modal === undefined || opener === undefined
    || modal.stableId !== identity.modal.stableId
    || modal.role !== identity.modal.role || modal.name !== identity.modal.name
    || opener.role !== identity.opener.role || opener.name !== identity.opener.name
    || opener.visible !== true || opener.enabled !== true || opener.focusable !== true
    || containsNode(modal, opener)
    || nodes.filter((node) => node.stableId === identity.modal.stableId).length !== 1) {
    return { status: "unobservable", detail: "The modal or opener identity changed after SELECT." };
  }
  const focus = observed.focusedElement.value;
  if (focus === null || typeof focus.stableId !== "string" || focus.stableId.length === 0) {
    return { status: "unobservable", detail: "A unique interactive focus target was not observable after opening the modal." };
  }
  const focusMatches = nodes.filter((node) => node.stableId === focus.stableId);
  const active = focusMatches[0];
  if (focusMatches.length !== 1 || active === undefined || active.focused !== true
    || active.visible !== true || active.enabled !== true || active.focusable !== true
    || meaningfulFocusedNodes(observed).length !== 1
    || (focus.role !== undefined && focus.role !== active.role)
    || (focus.name !== undefined && focus.name !== active.name)) {
    return { status: "unobservable", detail: "After SELECT, focus cannot be uniquely correlated with a visible enabled control." };
  }
  if (phase === "reproduced") {
    return active === opener
      ? { status: "match", detail: "The original opener retained focus outside the newly opened modal." }
      : { status: "mismatch", detail: "Focus did not remain on the opener." };
  }
  return active !== modal && containsNode(modal, active)
    ? { status: "match", detail: "Focus entered an enabled, visible descendant of the exact new modal." }
    : { status: "mismatch", detail: "Focus did not enter the newly opened modal." };
}

function containsNode(root: UiNodeSnapshot, candidate: UiNodeSnapshot): boolean {
  const pending = [root];
  const visited = new Set<UiNodeSnapshot>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined || visited.has(node)) continue;
    if (node === candidate) return true;
    visited.add(node);
    pending.push(...node.children);
  }
  return false;
}

function evaluateElementState(
  snapshot: StateSnapshot,
  selector: ReplayElementSelector,
  expectation: ReplayElementStateExpectation,
  checkpointSnapshot?: StateSnapshot,
): PredicateEvaluation {
  if (snapshot.uiTree.status === "unavailable") {
    return { status: "unobservable", detail: `UI tree is unavailable: ${snapshot.uiTree.reason}` };
  }
  const nodes = flattenUiTree(snapshot.uiTree.value);
  const matches = nodes.filter((node) => nodeMatchesSelector(node, selector));
  const label = selectorLabel(selector);
  if (expectation.present === false) {
    return matches.length === 0
      ? { status: "match", detail: `${label} is absent, as asserted.` }
      : { status: "mismatch", detail: `${label} is still present.` };
  }
  if (matches.length === 0) return { status: "mismatch", detail: `${label} is absent.` };
  const assertedProperties = ["visible", "enabled", "focusable", "focused", "modal"]
    .filter((key): key is Exclude<ElementStateProperty, "present"> => (
      expectation[key as Exclude<ElementStateProperty, "present">] !== undefined
    ));
  if (assertedProperties.length === 0 && expectation.containsFocus === undefined
    && expectation.focusAbsent === undefined
    && expectation.sameAsCheckpoint !== true) {
    return { status: "match", detail: `${label} is present, as asserted.` };
  }
  if (matches.length > 1) {
    return { status: "unobservable", detail: `${label} matched multiple UI nodes, so its state is ambiguous.` };
  }
  const node = matches[0];
  if (node === undefined) return { status: "mismatch", detail: `${label} is absent.` };
  for (const property of assertedProperties) {
    const actual = node[property];
    const expected = expectation[property];
    if (actual === null) return { status: "unobservable", detail: `${label}.${property} is unavailable.` };
    if (actual !== expected) return { status: "mismatch", detail: `${label}.${property} did not match the assertion.` };
  }
  if (expectation.sameAsCheckpoint === true) {
    if (checkpointSnapshot === undefined || checkpointSnapshot.uiTree.status === "unavailable"
      || !hasCompleteUiTree(snapshot) || !hasCompleteUiTree(checkpointSnapshot)) {
      return { status: "unobservable", detail: `${label} identity could not be compared against a complete checkpoint tree.` };
    }
    const checkpointMatches = flattenUiTree(checkpointSnapshot.uiTree.value)
      .filter((candidate) => nodeMatchesSelector(candidate, selector));
    const checkpointNode = checkpointMatches[0];
    if (checkpointMatches.length !== 1 || checkpointNode === undefined) {
      return { status: "unobservable", detail: `${label} has no unique original identity.` };
    }
    const originalHasId = stableIdentity(checkpointNode);
    const observedHasId = stableIdentity(node);
    if (originalHasId !== observedHasId) {
      return { status: "mismatch", detail: `${label} identity changed after the action.` };
    }
    if (!originalHasId) {
      // Only modal-focus replay uses this ID-less semantic assertion.
      // Everything else retains strict stable-ID requirements.
      if (!((node.role === "dialog" || node.role === "alertdialog")
        && selector.roles !== undefined
        && selector.roles.every((role) => role === "dialog" || role === "alertdialog"))
        || !namedIdentity(checkpointNode) || !namedIdentity(node)
        || checkpointNode.role !== node.role || checkpointNode.name !== node.name
        || checkpointNode.modal !== true || node.modal !== true
        || !retainedModalControls(checkpointNode, node, true)) {
        return { status: "unobservable", detail: `${label} ID-less modal semantic continuity is not established.` };
      }
    } else if (checkpointNode.stableId !== node.stableId) {
      return { status: "mismatch", detail: `${label} identity changed after the action.` };
    }
    // Stable IDs are only selectors. A replacement dialog may deliberately
    // reuse the same DOM id while changing its accessible identity. Do not
    // certify that a different semantic dialog retained the original focus.
    // This is a semantic continuity check, not proof of DOM-node identity.
    if (typeof checkpointNode.role !== "string" || checkpointNode.role.length === 0
      || typeof node.role !== "string" || node.role.length === 0
      || typeof checkpointNode.name !== "string" || checkpointNode.name.trim().length === 0
      || typeof node.name !== "string" || node.name.trim().length === 0) {
      return { status: "unobservable", detail: `${label} has insufficient accessible identity to establish semantic continuity.` };
    }
    if (checkpointNode.role !== node.role || checkpointNode.name !== node.name
      || checkpointNode.modal !== node.modal) {
      return { status: "unobservable", detail: `${label} retained its stable ID but changed accessible identity or modal semantics.` };
    }
  }
  if (expectation.sameLocationAsCheckpoint === true) {
    if (checkpointSnapshot === undefined || snapshot.location.status !== "available"
      || checkpointSnapshot.location.status !== "available"
      || snapshot.location.value !== checkpointSnapshot.location.value) {
      return { status: "unobservable", detail: "The original route did not remain the same after the keyboard action." };
    }
  }
  if (expectation.focusAbsent === true) {
    if (!hasCompleteUiTree(snapshot) || snapshot.focusedElement.status !== "available") {
      return { status: "unobservable", detail: "Absent browser focus could not be confirmed in a complete tree." };
    }
    const focusedNodes = meaningfulFocusedNodes(snapshot);
    if (snapshot.focusedElement.value === null && focusedNodes.length === 0) {
      return { status: "match", detail: "Browser focus was explicitly null and no UI-tree node was focused." };
    }
    if ((snapshot.focusedElement.value === null) !== (focusedNodes.length === 0)) {
      return { status: "unobservable", detail: "Browser focus and complete UI tree disagree about absent focus." };
    }
    return { status: "mismatch", detail: "Browser focus was retained after the keyboard action." };
  }
  if (expectation.containsFocus !== undefined) {
    if (!hasCompleteUiTree(snapshot) || snapshot.focusedElement.status === "unavailable") {
      return { status: "unobservable", detail: `${label} focus containment could not be observed in a complete UI tree.` };
    }
    if (snapshot.focusedElement.value === null) {
      // Explicit null focus disproves positive containment when corroborated
      // by the complete tree. It does NOT prove negative containment; the
      // modal-escape rule requires a uniquely observed outside focus target.
      return meaningfulFocusedNodes(snapshot).length === 0 && expectation.containsFocus === true
        ? { status: "mismatch", detail: `${label} contains no focused descendant.` }
        : { status: "unobservable", detail: `${label} focus containment could not be observed.` };
    }
    const focusedTarget = snapshot.focusedElement.value;
    const matchingFocusNodes = stableIdentity(focusedTarget)
      ? nodes.filter((candidate) => candidate.stableId === focusedTarget.stableId)
      : typeof focusedTarget.role === "string" && focusedTarget.role.trim().length > 0
        && typeof focusedTarget.name === "string" && focusedTarget.name.trim().length > 0
        ? nodes.filter((candidate) => candidate.role === focusedTarget.role && candidate.name === focusedTarget.name)
        : [];
    if (matchingFocusNodes.length !== 1) {
      return { status: "unobservable", detail: "The focused element could not be uniquely matched in the complete UI tree." };
    }
    const focusedNode = matchingFocusNodes[0];
    if (focusedNode === undefined || focusedNode.focused !== true
      || (focusedTarget.stableId ?? null) !== focusedNode.stableId) {
      return { status: "unobservable", detail: "The focused element identity conflicts with its UI-tree focus state." };
    }
    if (focusedNode.visible !== true || focusedNode.enabled !== true || focusedNode.focusable !== true) {
      return { status: "unobservable", detail: "The focused target is not a visible, enabled focusable control." };
    }
    if (focusedTarget.role !== undefined && focusedTarget.role !== focusedNode.role
      || focusedTarget.name !== undefined && focusedTarget.name !== focusedNode.name) {
      return { status: "unobservable", detail: "The focused target's accessible identity conflicts with its tree node." };
    }
    const focusedNodes = nodes.filter((candidate) => candidate.focused === true);
    if (focusedNodes.length !== 1 || focusedNodes[0] !== focusedNode) {
      return { status: "unobservable", detail: "The complete UI tree does not identify exactly one focused element." };
    }
    const isInside = containsNode(node, focusedNode);
    if (isInside !== expectation.containsFocus) {
      return { status: "mismatch", detail: `${label} focus containment did not match the assertion.` };
    }
  }
  return { status: "match", detail: `${label} matched its asserted state.` };
}

export function combinePredicates(predicates: readonly PredicateEvaluation[]): PredicateEvaluation {
  if (predicates.length === 0) return { status: "absent", detail: "No predicate was supplied." };
  const mismatch = predicates.find((predicate) => predicate.status === "mismatch");
  if (mismatch !== undefined) return mismatch;
  const unobservable = predicates.find((predicate) => predicate.status === "unobservable");
  if (unobservable !== undefined) return unobservable;
  return { status: "match", detail: "Every predicate matched." };
}

export function evaluateElementPhase(
  snapshot: StateSnapshot,
  assertions: readonly ReplayElementStateAssertion[],
  phase: "checkpoint" | "reproduced" | "fixed",
  checkpointSnapshot?: StateSnapshot,
): readonly PredicateEvaluation[] {
  return assertions.flatMap((assertion) => {
    const expectation = assertion[phase];
    return expectation === undefined
      ? []
      : [evaluateElementState(snapshot, assertion.selector, expectation, checkpointSnapshot)];
  });
}
