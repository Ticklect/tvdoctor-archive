import { sanitiseSnapshotUrl } from "@tvdoctor/driver-web";
import type { ActionResult, StateSnapshot, TVDoctorIssue, UiNodeSnapshot } from "@tvdoctor/protocol";
import type { AuditRunProducts } from "./node-audit-contracts.js";

type Identity = readonly [string | null, string | null, string | null];
export interface ModalSourceWitness {
  readonly route: string;
  readonly modal: Identity;
  readonly ancestors: readonly Identity[];
  readonly source: Identity;
  readonly observed: Identity | null;
  /** The immutable ORIGINAL action's source snapshot, never a fresh fixture. */
  readonly originalBefore: StateSnapshot;
}

function identity(node: UiNodeSnapshot): Identity {
  return [node.stableId?.trim() || null, node.role, node.name];
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

function sameAnchor(node: UiNodeSnapshot, target: Identity): boolean {
  const observed = identity(node);
  // Authored IDs must be globally unique even if a duplicate has a different
  // accessible name. ID-less semantic identity uses exact role AND name.
  return target[0] !== null ? observed[0] === target[0] : sameIdentity(observed, target);
}

function named(value: string | null): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function semanticAncestors(nodes: readonly UiNodeSnapshot[]): readonly Identity[] {
  // Anonymous wrappers are not stable ancestry; named/ID-bearing containers
  // are. The core replay oracle follows the same named semantic hierarchy.
  return nodes.filter((node) => named(node.stableId)
    || (named(node.role) && named(node.name))).map(identity);
}

function sameAncestry(actual: readonly Identity[], source: readonly Identity[]): boolean {
  return actual.length === source.length
    && actual.every((value, index) => {
      const expected = source[index];
      return expected !== undefined && sameIdentity(value, expected);
    });
}

function isIdlessSource(source: ModalSourceWitness): boolean {
  return source.modal[0] === null || source.source[0] === null;
}

function sourceModeValid(source: ModalSourceWitness): boolean {
  return [source.modal, source.source].every((entry) =>
    named(entry[0]) || (entry[0] === null && named(entry[1]) && named(entry[2])));
}

interface SemanticControl {
  readonly key: string;
  readonly semantic: string;
  readonly role: string;
  readonly name: string;
  readonly ancestry: readonly string[];
  readonly eligible: boolean;
}

function completeTree(snapshot: StateSnapshot): boolean {
  const metadata = (snapshot as StateSnapshot & {
    readonly uiTreeMetadata?: {
      readonly status: "available" | "unavailable";
      readonly value?: { readonly truncated?: boolean };
    };
  }).uiTreeMetadata;
  return snapshot.uiTree.status === "available"
    && metadata?.status === "available" && metadata.value?.truncated === false;
}

/** Mirror the replay oracle's original-focusable-controls requirement, with
 * bounded named semantic ancestry; anonymous layout wrappers are irrelevant. */
function semanticControls(modal: UiNodeSnapshot, original: boolean): readonly SemanticControl[] | null {
  const result: SemanticControl[] = [];
  const pending = modal.children.map((node) => ({ node, ancestry: [] as readonly string[] }));
  const seen = new Set<UiNodeSnapshot>();
  let focusable = 0;
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) break;
    const { node, ancestry } = item;
    if (seen.has(node) || seen.size >= 512) return null;
    seen.add(node);
    const eligible = node.visible === true && node.enabled === true && node.focusable === true;
    if (original && eligible) {
      focusable += 1;
      if (!named(node.role) || !named(node.name) || focusable > 64) return null;
    }
    const id = node.stableId?.trim() || null;
    const role = named(node.role) ? node.role : null;
    const name = named(node.name) ? node.name : null;
    if (id !== null || (role !== null && name !== null)) {
      result.push({
        key: id === null ? `name:${JSON.stringify([role, name])}` : `id:${id}`,
        semantic: JSON.stringify([id, role, name]),
        role: role ?? "", name: name ?? "", ancestry, eligible,
      });
    }
    const ancestor = id !== null || (role !== null && name !== null)
      ? JSON.stringify([id, role, name]) : null;
    const next = ancestor === null ? ancestry : [...ancestry, ancestor];
    if (next.length > 32) return null;
    for (const child of node.children) pending.push({ node: child, ancestry: next });
  }
  return original && focusable === 0 ? null : result;
}

function retainedSemanticControls(before: UiNodeSnapshot, after: UiNodeSnapshot): boolean {
  const original = semanticControls(before, true);
  const current = semanticControls(after, false);
  if (original === null || current === null) return false;
  for (const entry of original.filter((candidate) => candidate.eligible)) {
    if (original.filter((candidate) => candidate.key === entry.key).length !== 1) return false;
    const matches = current.filter((candidate) => candidate.key === entry.key);
    const observed = matches[0];
    if (matches.length !== 1 || observed === undefined || !observed.eligible
      || observed.role !== entry.role || observed.name !== entry.name
      || !sameStringPath(observed.ancestry, entry.ancestry)) return false;
    for (const ancestor of entry.ancestry) {
      if (original.filter((candidate) => candidate.semantic === ancestor).length !== 1
        || current.filter((candidate) => candidate.semantic === ancestor).length !== 1) return false;
    }
  }
  return true;
}

function sameStringPath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function semanticSourceRetained(source: ModalSourceWitness, snapshot: StateSnapshot): boolean {
  if (!isIdlessSource(source)) return true;
  if (!completeTree(source.originalBefore) || !completeTree(snapshot)) return false;
  const original = observedModal(source.originalBefore, source.source);
  const current = observedModal(snapshot, source.source);
  return original !== null && current !== null
    && original.inside && original.sourceFound && current.sourceFound
    && sameIdentity(identity(original.modal), source.modal)
    && sameIdentity(identity(current.modal), source.modal)
    && retainedSemanticControls(original.modal, current.modal);
}

function matchingFocus(snapshot: StateSnapshot): UiNodeSnapshot | null {
  if (snapshot.focusedElement.status !== "available" || snapshot.uiTree.status !== "available") return null;
  const focus = snapshot.focusedElement.value;
  if (focus === null) return null;
  const stack = [...snapshot.uiTree.value];
  let found: UiNodeSnapshot | null = null;
  let visited = 0;
  while (stack.length > 0 && ++visited <= 4096) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node.focused === true) {
      if (found !== null || node.visible !== true || node.enabled !== true
        || node.focusable !== true || (node.stableId ?? null) !== (focus.stableId ?? null)
        || (node.role ?? null) !== (focus.role ?? null)
        || (node.name ?? null) !== (focus.name ?? null)) return null;
      found = node;
    }
    stack.push(...node.children);
  }
  return stack.length > 0 ? null : found;
}

interface ModalObservation {
  readonly modal: UiNodeSnapshot;
  readonly ancestors: readonly UiNodeSnapshot[];
  readonly inside: boolean;
  readonly focused: UiNodeSnapshot | null;
  readonly sourceFound: boolean;
}

/** Requires one visible, active modal and traces focus to the exact subtree. */
function observedModal(snapshot: StateSnapshot, source?: Identity): ModalObservation | null {
  if (snapshot.uiTree.status !== "available" || snapshot.focusedElement.status !== "available") return null;
  const entries: { node: UiNodeSnapshot; parents: readonly UiNodeSnapshot[] }[] =
    snapshot.uiTree.value.map((node) => ({ node, parents: [] }));
  let modal: { node: UiNodeSnapshot; parents: readonly UiNodeSnapshot[] } | null = null;
  const visitedNodes: UiNodeSnapshot[] = [];
  let focusedInside = false;
  let count = 0;
  while (entries.length > 0 && ++count <= 4096) {
    const entry = entries.shift();
    if (entry === undefined) break;
    const { node, parents } = entry;
    visitedNodes.push(node);
    if (node.modal === true && node.visible === true
      && (node.role === "dialog" || node.role === "alertdialog")) {
      // Both authored IDs and accessible semantic (role + name) identities
      // are valid. Exactly ONE visible active modal is mandatory either way.
      if (modal !== null || !named(node.name)) return null;
      modal = entry;
    }
    for (const child of node.children) entries.push({ node: child, parents: [...parents, node] });
  }
  if (entries.length > 0 || modal === null
    || visitedNodes.filter((node) => sameAnchor(node, identity(modal.node))).length !== 1) return null;
  const focused = matchingFocus(snapshot);
  let sourceMatches = 0;
  let validSourceInside = 0;
  const pending = snapshot.uiTree.value.map((node) => ({ node, inside: false }));
  let visited = 0;
  while (pending.length > 0 && ++visited <= 4096) {
    const entry = pending.pop();
    if (entry === undefined) break;
    const inside = entry.inside || entry.node === modal.node;
    if (focused === entry.node && entry.inside) focusedInside = true;
    if (source !== undefined && sameAnchor(entry.node, source)) {
      sourceMatches += 1;
      if (entry.inside && sameIdentity(identity(entry.node), source) && entry.node.visible === true
        && entry.node.enabled === true && entry.node.focusable === true) validSourceInside += 1;
    }
    for (const child of entry.node.children) pending.push({ node: child, inside });
  }
  if (pending.length > 0) return null;
  return {
    modal: modal.node, ancestors: modal.parents, inside: focusedInside, focused,
    sourceFound: sourceMatches === 1 && validSourceInside === 1,
  };
}

function uniqueFocusedIdentity(snapshot: StateSnapshot, target: Identity): boolean {
  if (snapshot.uiTree.status !== "available") return false;
  const stack = [...snapshot.uiTree.value];
  let matches = 0;
  let visited = 0;
  while (stack.length > 0 && ++visited <= 4096) {
    const node = stack.pop();
    if (node === undefined) break;
    // A stable ID is a globally unique identifier, not a wildcard that can
    // match any one of several nodes with the same ID but different names.
    if (target[0] === null ? sameIdentity(identity(node), target)
      : identity(node)[0] === target[0]) matches += 1;
    stack.push(...node.children);
  }
  return stack.length === 0 && matches === 1;
}

/** Source truth comes from the ORIGINAL action's beforeSnapshot, not the fresh DOM. */
export function sourceModalWitness(issue: TVDoctorIssue, products: AuditRunProducts): ModalSourceWitness | null {
  if (issue.rule !== "keyboard.modal-focus-escape" && issue.rule !== "keyboard.modal-tab-focus-loss") return null;
  if (issue.confidence !== "deterministic"
    || !issue.evidence.some((entry) => entry.kind === "deterministic-failure")
    || issue.reproduction.status !== "available"
    || issue.reproduction.confidence !== "deterministic") return null;
  const findings = products.navigationFindings.filter((entry) =>
    entry.issue.id === issue.id && entry.issue.rule === issue.rule);
  if (findings.length !== 1) return null;
  const attemptId = findings[0]?.source.actionAttemptId;
  if (typeof attemptId !== "string" || attemptId.length === 0) return null;
  const attempts = products.navigation?.graph.actions.filter((entry) => entry.id === attemptId) ?? [];
  if (attempts.length !== 1) return null;
  const attempt = attempts[0];
  const transition = issue.transition;
  if (attempt === undefined || transition === null || attempt.key !== transition.action
    || (attempt.key !== "TAB" && attempt.key !== "SHIFT_TAB")) return null;
  const before = attempt.beforeSnapshot;
  if (before.location.status !== "available" || attempt.afterSnapshot.location.status !== "available"
    || before.location.value !== attempt.afterSnapshot.location.value) return null;
  const observation = observedModal(before);
  if (observation === null || !observation.inside || observation.focused === null) return null;
  const focused = observation.focused;
  const modal = observation.modal;
  const focusId = focused.stableId ?? focused.name;
  if (focusId === null || focusId !== transition.fromElement
    || (modal.stableId ?? modal.name) !== transition.expectedElement) return null;
  const after = attempt.afterSnapshot;
  const postFocus = matchingFocus(after);
  if (issue.rule === "keyboard.modal-focus-escape"
    && (postFocus === null || !uniqueFocusedIdentity(after, identity(postFocus)))) return null;
  if (issue.rule === "keyboard.modal-tab-focus-loss"
    && (after.focusedElement.status !== "available" || after.focusedElement.value !== null)) return null;
  const witness: ModalSourceWitness = {
    route: before.location.value,
    modal: identity(modal),
    ancestors: semanticAncestors(observation.ancestors),
    source: identity(focused),
    observed: postFocus === null ? null : identity(postFocus),
    originalBefore: before,
  };
  if (!sourceModeValid(witness)) return null;
  if (isIdlessSource(witness)
    && (!completeTree(before) || !semanticSourceRetained(witness, before))) return null;
  return modalRecurrenceReason(issue, witness, before, attempt.afterSnapshot, attempt.actionResult) === null
    ? witness : null;
}

/** Fresh evidence cannot be called a recurrence if modal identity/ancestry differs. */
export function modalCheckpoint(snapshot: StateSnapshot, source: ModalSourceWitness): string | null {
  const observed = observedModal(snapshot, source.source);
  if (snapshot.location.status !== "available" || snapshot.location.value !== source.route
    || observed === null || !observed.inside || !observed.sourceFound
    || observed.focused === null || !sameIdentity(identity(observed.focused), source.source)
    || !sameIdentity(identity(observed.modal), source.modal)
    || !sameAncestry(semanticAncestors(observed.ancestors), source.ancestors)
    || !sourceModeValid(source)
    || !semanticSourceRetained(source, snapshot)) return null;
  return JSON.stringify([source.modal, source.ancestors, source.source]);
}

export function modalRecurrenceReason(
  issue: TVDoctorIssue,
  source: ModalSourceWitness,
  before: StateSnapshot,
  after: StateSnapshot,
  action: ActionResult | null,
): string | null {
  const transition = issue.transition;
  if (transition === null || action === null || action.outcome !== "applied"
    || action.key !== transition.action || modalCheckpoint(before, source) === null
    || before.location.status !== "available" || after.location.status !== "available"
    || before.location.value !== after.location.value || after.location.value !== source.route)
    return "evidence-modal-state-drift";
  const observed = observedModal(after, source.source);
  if (observed === null || !sameIdentity(identity(observed.modal), source.modal)
    || !sameAncestry(semanticAncestors(observed.ancestors), source.ancestors)
    || !observed.sourceFound || !semanticSourceRetained(source, after))
    return "evidence-modal-state-drift";
  if (issue.rule === "keyboard.modal-focus-escape") {
    const afterFocus = observed.focused;
    const postId = afterFocus?.stableId ?? afterFocus?.name;
    return afterFocus !== null && !observed.inside && postId === transition.observedElement
      && source.observed !== null && sameIdentity(identity(afterFocus), source.observed)
      && uniqueFocusedIdentity(after, identity(afterFocus))
      ? null : "evidence-rule-nonrecurrence";
  }
  if (issue.rule === "keyboard.modal-tab-focus-loss") {
    return transition.observedElement === null && after.focusedElement.status === "available"
      && after.focusedElement.value === null && observed.focused === null
      ? null : "evidence-rule-nonrecurrence";
  }
  return "evidence-rule-nonrecurrence";
}

export interface ModalOpenWitness {
  readonly modal: { readonly stableId: string; readonly role: "dialog" | "alertdialog"; readonly name: string };
  readonly opener: { readonly stableId: string; readonly role: "button"; readonly name: string };
}

/** An unchanged opener and the original, newly visible modal must coexist. */
export function modalOpenRecurrenceReason(
  before: StateSnapshot,
  after: StateSnapshot,
  action: ActionResult | null,
  source: ModalOpenWitness,
): string | null {
  if (action?.outcome !== "applied" || action.key !== "SELECT"
    || before.location.status !== "available" || after.location.status !== "available"
    || before.location.value !== after.location.value) return "evidence-rule-nonrecurrence";
  // No pre-existing active dialog can masquerade as a newly opened dialog.
  if (observedModal(before) !== null) return "evidence-modal-state-drift";
  const originalFocus = matchingFocus(before);
  if (originalFocus?.stableId !== source.opener.stableId || originalFocus.role !== source.opener.role
    || originalFocus.name !== source.opener.name) return "evidence-rule-nonrecurrence";
  const observed = observedModal(after);
  if (observed === null || observed.inside
    || observed.modal.stableId !== source.modal.stableId
    || observed.modal.role !== source.modal.role || observed.modal.name !== source.modal.name
    || observed.focused?.stableId !== source.opener.stableId
    || observed.focused.role !== source.opener.role || observed.focused.name !== source.opener.name)
    return "evidence-rule-nonrecurrence";
  const controls = [...observed.modal.children];
  let scanned = 0;
  while (controls.length > 0 && ++scanned <= 4096) {
    const node = controls.pop();
    if (node === undefined) break;
    if (node.visible === true && node.enabled === true && node.focusable === true) return null;
    controls.push(...node.children);
  }
  return "evidence-rule-nonrecurrence";
}

export function matchesPrivateRoute(snapshot: StateSnapshot, rawUrl: string, expectedRoute: string): boolean {
  return snapshot.location.status === "available" && snapshot.location.value === expectedRoute
    && sanitiseSnapshotUrl(rawUrl) === expectedRoute;
}
