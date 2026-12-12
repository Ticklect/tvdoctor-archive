import { isAbsolute, relative, sep } from "node:path";
import { sanitiseUntrustedText as sanitiseProtocolText } from "@tvdoctor/protocol";

/** True when candidate lies inside root (root itself counts as contained). */
export function isPathContained(root: string, candidate: string): boolean {
  const difference = relative(root, candidate);
  return difference === "" || (!difference.startsWith(`..${sep}`) && difference !== ".." && !isAbsolute(difference));
}

const DEFAULT_MAX_TEXT_LENGTH = 4_000;

function redactUrl(candidate: string): string {
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return candidate;
  }
}

/** Bounded defence-in-depth redaction for all target-controlled report text. */
export function sanitiseUntrustedText(
  text: string,
  maxLength: number = DEFAULT_MAX_TEXT_LENGTH,
): string {
  // Historical reporters semantics (shared pipeline in @tvdoctor/protocol).
  return sanitiseProtocolText(text, { maximumLength: maxLength });
}

export function sanitiseTargetLocation(location: string): string {
  return sanitiseUntrustedText(redactUrl(location));
}

export function escapeHtml(text: string): string {
  return sanitiseUntrustedText(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Escape a label for a quoted Mermaid node, including bracket syntax. */
export function mermaidLabel(value: string): string {
  return sanitiseUntrustedText(value, 2_000)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll("{", "&#123;")
    .replaceAll("}", "&#125;")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Render target data as an inert indented Markdown code block. */
export function markdownDataBlock(text: string): string {
  const safe = sanitiseUntrustedText(text);
  const lines = safe.length === 0 ? ["(empty)"] : safe.split("\n");
  return lines.map((line) => `    ${line}`).join("\n");
}

export function isSensitiveEnvironmentKey(key: string): boolean {
  return /(?:api[-_ ]?key|access[-_ ]?key(?:[-_ ]?id)?|authorization|cookie|credentials?|database[-_ ]?url|(?:github|gitlab)[-_ ]?pat|(?:^|[-_ ])pat(?:$|[-_ ])|password|private[-_ ]?key|secret|session|token)/iu.test(key);
}
