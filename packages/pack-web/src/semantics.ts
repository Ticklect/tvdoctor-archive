import {
  flattenUiTree as flattenSharedUiTree,
  normaliseUiText,
  restrictToDeepestModalSurface,
  type FlatUiNode,
  type StateSnapshot,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";
import {
  assertBoundedSemanticText,
  focusedSemanticEntry,
} from "@tvdoctor/core";
import type { WebElementDescriptor } from "./types.js";

export const WEB_UI_TREE_LIMITS = {
  maxNodes: 4_096,
  maxDepth: 128,
  maxTextLength: 1_024,
  maxAbsoluteCoordinate: 1_000_000,
} as const;

export const UNSAFE_SETTINGS_TERMS = [
  "account",
  "billing",
  "buy",
  "checkout",
  "clear data",
  "confirm purchase",
  "delete",
  "erase",
  "factory reset",
  "log out",
  "logout",
  "order",
  "parental pin",
  "payment",
  "profile",
  "purchase",
  "remove",
  "rent",
  "reset app",
  "sign out",
  "subscribe",
  "subscription",
  "trial",
] as const;

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "menuitem",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

export type SemanticNodeEntry = FlatUiNode;

export type WebSemanticTarget =
  | "details-marker"
  | "search-input"
  | "search-navigation"
  | "search-result"
  | "search-submit"
  | "settings-navigation";

export interface RankedWebCandidate extends SemanticNodeEntry {
  readonly score: number;
  readonly descriptor: WebElementDescriptor;
}

function assertBoundedText(value: unknown, label: string): asserts value is string | null | undefined {
  assertBoundedSemanticText(value, label, WEB_UI_TREE_LIMITS.maxTextLength, "web");
}

function assertNullableBoolean(value: unknown, label: string): void {
  if (value !== null && typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean or null.`);
  }
}

function assertBounds(node: UiNodeSnapshot): void {
  if (node.bounds === null) return;
  const values = [node.bounds.x, node.bounds.y, node.bounds.width, node.bounds.height];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new TypeError("UI node bounds must contain finite numbers.");
  }
  if (values.some((value) => Math.abs(value) > WEB_UI_TREE_LIMITS.maxAbsoluteCoordinate)) {
    throw new RangeError("UI node bounds exceeded the web coordinate limit.");
  }
  if (node.bounds.width < 0 || node.bounds.height < 0) {
    throw new RangeError("UI node bounds width and height must not be negative.");
  }
}

export function normaliseWebSemanticText(value: string | null | undefined): string {
  return normaliseUiText(value, WEB_UI_TREE_LIMITS.maxTextLength * 512);
}

function assertWebNodeFields(node: UiNodeSnapshot): void {
  assertNullableBoolean(node.visible, "UI node visible");
  assertNullableBoolean(node.enabled, "UI node enabled");
  assertNullableBoolean(node.focusable, "UI node focusable");
  assertNullableBoolean(node.focused, "UI node focused");
  assertNullableBoolean(node.modal, "UI node modal");
  if (node.selectionState !== null && !["on", "off", "mixed"].includes(node.selectionState)) {
    throw new TypeError("UI node selectionState was invalid.");
  }
  if (node.valueNow !== null && !Number.isFinite(node.valueNow)) {
    throw new TypeError("UI node valueNow must be finite or null.");
  }
  assertBounds(node);
}

const NORMALISED_UNSAFE_SETTINGS_TERMS = UNSAFE_SETTINGS_TERMS.map(normaliseWebSemanticText);

export function flattenWebUiTree(nodes: readonly UiNodeSnapshot[]): readonly SemanticNodeEntry[] {
  return flattenSharedUiTree(nodes, WEB_UI_TREE_LIMITS, {
    scope: "web semantic", allowUndefinedText: true, validateNode: assertWebNodeFields,
  });
}

function availableEntries(snapshot: StateSnapshot): readonly SemanticNodeEntry[] {
  return snapshot.uiTree.status === "available" ? flattenWebUiTree(snapshot.uiTree.value) : [];
}

/** Restricts matching to the deepest visible modal surface when one exists. */
export function activeWebSurfaceEntries(snapshot: StateSnapshot): readonly SemanticNodeEntry[] {
  return activeWebSurfaceEntriesFromEntries(availableEntries(snapshot));
}

function activeWebSurfaceEntriesFromEntries(
  entries: readonly SemanticNodeEntry[],
): readonly SemanticNodeEntry[] {
  return restrictToDeepestModalSurface(entries);
}

export function ownText(node: UiNodeSnapshot): string {
  const name = node.name;
  const text = node.text;
  const hasName = typeof name === "string";
  const hasText = typeof text === "string";
  const value = hasName ? (hasText ? `${name} ${text}` : name) : (hasText ? text : "");
  return normaliseWebSemanticText(value);
}

const MAX_VISIBLE_SURFACE_SIGNATURE_ENTRIES = 96;
const MAX_VISIBLE_SURFACE_TEXT_LENGTH = 160;

/**
 * Summarises visible semantic content that appeared after an action but was
 * absent before it. State identity intentionally compresses surfaces to
 * focus/headings/main/modals, so informational additions such as a status note
 * need this bounded companion signal for isolated pointer proofs.
 */
export function distinctVisibleSurfaceChange(
  before: StateSnapshot,
  after: StateSnapshot,
): string | null {
  if (before.uiTree.status === "unavailable" || after.uiTree.status === "unavailable") return null;
  const collect = (roots: readonly UiNodeSnapshot[]): Set<string> => {
    const entries = new Set<string>();
    const pending = [...roots];
    let head = 0;
    while (head < pending.length && entries.size < MAX_VISIBLE_SURFACE_SIGNATURE_ENTRIES) {
      const node = pending[head];
      head += 1;
      if (node === undefined) break;
      if (node.visible === true) {
        const text = ownText(node).slice(0, MAX_VISIBLE_SURFACE_TEXT_LENGTH);
        if (text.length > 0) entries.add(`${normaliseWebSemanticText(node.role)}|${text}`);
      }
      for (const child of node.children) pending.push(child);
    }
    return entries;
  };
  const beforeEntries = collect(before.uiTree.value);
  for (const key of collect(after.uiTree.value)) {
    if (!beforeEntries.has(key)) return key.split("|")[1] ?? null;
  }
  return null;
}

export function webSemanticContext(entry: SemanticNodeEntry): string {
  const values: string[] = [];
  for (const ancestor of entry.ancestors) {
    if (ancestor.name !== null) values.push(ancestor.name);
    if (ancestor.text !== null) values.push(ancestor.text);
  }
  if (entry.node.name !== null) values.push(entry.node.name);
  if (entry.node.text !== null) values.push(entry.node.text);
  return normaliseWebSemanticText(values.join(" "));
}

function hasToken(value: string, token: string): boolean {
  return ` ${value} `.includes(` ${token} `);
}

export function isWebInteractiveNode(node: UiNodeSnapshot): boolean {
  return INTERACTIVE_ROLES.has(normaliseWebSemanticText(node.role));
}

export function isSafeWebControl(node: UiNodeSnapshot, context = ""): boolean {
  if (node.visible !== true || node.enabled === false || !isWebInteractiveNode(node)) return false;
  const semantics = ` ${normaliseWebSemanticText(`${ownText(node)} ${context}`)} `;
  return !NORMALISED_UNSAFE_SETTINGS_TERMS.some((term) => semantics.includes(` ${term} `));
}

function isSafeWebControlWithNormalisedParts(
  node: UiNodeSnapshot,
  own: string,
  context: string,
  role: string,
): boolean {
  if (node.visible !== true || node.enabled === false || !INTERACTIVE_ROLES.has(role)) return false;
  const semantics = ` ${own} ${context} `;
  return !NORMALISED_UNSAFE_SETTINGS_TERMS.some((term) => semantics.includes(` ${term} `));
}

/**
 * Activating ambiguous settings rows can mutate state. Only unmistakable menu
 * navigation is eligible; toggles/value controls and destructive context fail closed.
 */
export function isSafeSettingsSubmenu(entry: SemanticNodeEntry): boolean {
  const own = ownText(entry.node);
  const context = webSemanticContext(entry);
  const role = normaliseWebSemanticText(entry.node.role);
  if (!isSafeWebControlWithNormalisedParts(entry.node, own, context, role)) return false;
  if (entry.node.selectionState !== null || entry.node.valueNow !== null) return false;
  return role === "link" && /\b(menu|settings|preferences|options|accessibility)\b/u.test(own);
}

export function describeWebElement(node: UiNodeSnapshot): WebElementDescriptor {
  return {
    stableId: node.stableId,
    role: node.role,
    name: node.name ?? node.text,
    bounds: node.bounds,
    visible: node.visible,
    enabled: node.enabled,
    focusable: node.focusable,
  };
}

function scoreCandidate(
  target: WebSemanticTarget,
  entry: SemanticNodeEntry,
  own: string,
  context: string,
  role: string,
): number | null {
  const node = entry.node;
  if (target !== "details-marker" && !isSafeWebControlWithNormalisedParts(node, own, context, role)) return null;
  let score = role === "button" ? 20 : role === "link" ? 15 : 8;

  switch (target) {
    case "search-navigation":
      if (!hasToken(own, "search") || role === "textbox" || role === "searchbox") return null;
      if (own === "search") score += 100;
      if (/\b(nav|navigation|primary|rail)\b/u.test(context)) score += 40;
      if (/\b(submit|find|go)\b/u.test(own)) score -= 80;
      return score;
    case "search-input":
      if (role !== "textbox" && role !== "searchbox" && !/\b(query|search input)\b/u.test(own)) return null;
      return score + 140;
    case "search-submit":
      if (!/\b(search|submit|find)\b/u.test(own) || role === "textbox" || role === "searchbox") return null;
      if (/\b(nav|navigation|primary|rail)\b/u.test(context) && own === "search") score -= 100;
      if (/\b(query|results|keyboard|submit)\b/u.test(context)) score += 100;
      return score;
    case "search-result":
      if (/\b(clear|delete|space|keyboard|keypad|submit)\b/u.test(own)) return null;
      if (!/\b(result|results)\b/u.test(context)) return null;
      return score + 120;
    case "settings-navigation":
      if (!hasToken(own, "settings")
        || /\b(account|payment|player)\b/u.test(own)
        || /\b(player controls|while watching|transport controls)\b/u.test(context)) return null;
      if (own === "settings") score += 100;
      if (/\b(nav|navigation|primary|rail)\b/u.test(context)) score += 35;
      return score;
    case "details-marker":
      if (node.visible !== true) return null;
      if (/\b(details|episode|play|resume|watch now)\b/u.test(`${own} ${context}`)) return 100;
      return null;
  }
}

export function rankWebCandidates(
  snapshot: StateSnapshot,
  target: WebSemanticTarget,
): readonly RankedWebCandidate[] {
  const ranked: RankedWebCandidate[] = [];
  const sortKeys = new WeakMap<RankedWebCandidate, readonly [string, string]>();
  for (const entry of activeWebSurfaceEntries(snapshot)) {
    const own = ownText(entry.node);
    const context = webSemanticContext(entry);
    const role = normaliseWebSemanticText(entry.node.role);
    const score = scoreCandidate(target, entry, own, context, role);
    if (score === null) continue;
    const candidate: RankedWebCandidate = {
      ...entry,
      score,
      descriptor: describeWebElement(entry.node),
    };
    ranked.push(candidate);
    sortKeys.set(candidate, [own, role]);
  }
  ranked.sort((left, right) => {
    const leftKeys = sortKeys.get(left);
    const rightKeys = sortKeys.get(right);
    if (leftKeys === undefined || rightKeys === undefined) {
      throw new Error("A ranked web candidate was missing its semantic sort keys.");
    }
    return right.score - left.score
      || leftKeys[0].localeCompare(rightKeys[0], "en")
      || leftKeys[1].localeCompare(rightKeys[1], "en")
      || left.order - right.order;
  });
  return ranked;
}

export function rankOnScreenKeyboardKeys(
  snapshot: StateSnapshot,
  character: string,
): readonly RankedWebCandidate[] {
  if ([...character].length !== 1) {
    throw new TypeError("An on-screen keyboard target must be exactly one Unicode code point.");
  }
  const expected = character === " " ? "space" : normaliseWebSemanticText(character);
  return activeWebSurfaceEntries(snapshot)
    .map((entry): RankedWebCandidate | null => {
      const own = ownText(entry.node);
      const context = webSemanticContext(entry);
      const role = normaliseWebSemanticText(entry.node.role);
      if (!isSafeWebControlWithNormalisedParts(entry.node, own, context, role)) return null;
      if (!/\b(keyboard|keypad|search key)\b/u.test(context)) return null;
      const ownTokens = own.split(" ").filter((token) => token.length > 0);
      // Browser snapshots can expose the same short label as both accessible
      // name and direct text ("N N"). Accept only a bounded repetition of the
      // exact requested semantic token; unrelated labels remain excluded.
      const exact = character === " "
        ? hasToken(own, "space")
        : ownTokens.length > 0
          && ownTokens.length <= 4
          && ownTokens.every((token) => token === expected);
      if (!exact) return null;
      return {
        ...entry,
        score: 200 + (role === "button" ? 20 : 0),
        descriptor: describeWebElement(entry.node),
      };
    })
    .filter((entry): entry is RankedWebCandidate => entry !== null)
    .sort((left, right) => right.score - left.score || left.order - right.order);
}

export function focusedWebEntry(snapshot: StateSnapshot): SemanticNodeEntry | null {
  return focusedWebEntryFromEntries(snapshot, availableEntries(snapshot));
}

function focusedWebEntryFromEntries(
  snapshot: StateSnapshot,
  entries: readonly SemanticNodeEntry[],
): SemanticNodeEntry | null {
  return focusedSemanticEntry(snapshot, entries, WEB_UI_TREE_LIMITS.maxTextLength * 512);
}

export function focusedWebCandidate(
  snapshot: StateSnapshot,
  target: WebSemanticTarget,
): RankedWebCandidate | null {
  const focused = focusedWebEntry(snapshot);
  if (focused === null) return null;
  const matches = rankWebCandidates(snapshot, target).filter((candidate) => candidate.node === focused.node);
  return matches.length === 1 ? matches[0] ?? null : null;
}

export function webDescriptorMatches(
  left: WebElementDescriptor,
  right: WebElementDescriptor,
): boolean {
  if (left.stableId === null || right.stableId === null || left.stableId !== right.stableId) return false;
  const rolesMatch = left.role === null || right.role === null
    || normaliseWebSemanticText(left.role) === normaliseWebSemanticText(right.role);
  const namesMatch = left.name === null || right.name === null
    || normaliseWebSemanticText(left.name) === normaliseWebSemanticText(right.name);
  return rolesMatch && namesMatch;
}

function boundedFocusText(value: string | undefined, label: string): string {
  assertBoundedText(value, label);
  return normaliseWebSemanticText(value);
}

function boundedStableId(value: string | undefined): string {
  assertBoundedText(value, "Focused element stableId");
  return value?.normalize("NFKC") ?? "";
}

export function webSemanticStateIdentity(snapshot: StateSnapshot): string | null {
  if (snapshot.uiTree.status === "unavailable" || snapshot.focusedElement.status === "unavailable") return null;
  const focus = snapshot.focusedElement.value;
  const entries = availableEntries(snapshot);
  if (focus?.stableId !== undefined && focusedWebEntryFromEntries(snapshot, entries) === null) {
    return null;
  }
  const surface = activeWebSurfaceEntriesFromEntries(entries)
    .filter((entry) => entry.node.visible === true && (
      entry.node.modal === true
      || normaliseWebSemanticText(entry.node.role) === "heading"
      || normaliseWebSemanticText(entry.node.role) === "main"
    ))
    .slice(0, 16)
    .map((entry) => [normaliseWebSemanticText(entry.node.role), ownText(entry.node)]);
  if (focus === null) return JSON.stringify({ focus: null, surface });

  const stableId = boundedStableId(focus.stableId) || null;
  const fallbackBounds = stableId !== null || focus.bounds === undefined
    ? null
    : [focus.bounds.x, focus.bounds.y, focus.bounds.width, focus.bounds.height].map((value) => {
      if (!Number.isFinite(value) || Math.abs(value) > WEB_UI_TREE_LIMITS.maxAbsoluteCoordinate) {
        throw new RangeError("Focused element bounds exceeded the web coordinate limit.");
      }
      return Math.round(value / 8) * 8;
    });
  if (fallbackBounds !== null && ((fallbackBounds[2] ?? 0) < 0 || (fallbackBounds[3] ?? 0) < 0)) {
    throw new RangeError("Focused element bounds width and height must not be negative.");
  }
  return JSON.stringify({
    focus: {
      stableId,
      role: boundedFocusText(focus.role, "Focused element role"),
      name: boundedFocusText(focus.name, "Focused element name"),
      bounds: fallbackBounds,
    },
    surface,
  });
}
