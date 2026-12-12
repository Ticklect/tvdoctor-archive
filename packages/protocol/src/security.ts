import { stripVTControlCharacters } from "node:util";

const DEFAULT_MAX_TEXT_LENGTH = 4_000;

const BIDI_FORMAT_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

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

const NAMED_SECRET_PATTERN = /(["']?)([A-Za-z0-9_-]{0,64}?(?:(?:api|access|refresh|auth)[-_ ]?(?:key|token)|access[-_ ]?key[-_ ]?id|secret[-_ ]?access[-_ ]?key|authorization|cookie|credentials?|database[-_ ]?url|github[-_ ]?pat|gitlab[-_ ]?pat|pat|password|passwd|private[-_ ]?key|secret|session(?:[-_ ]?(?:id|key|token))?|token)[A-Za-z0-9_-]{0,64})\1(\s*[:=]\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;}]+))/giu;
// Overlapping lookahead variants used only to *collect* secret values: a
// value hiding inside another match (e.g. `token=password:"secret = x"`)
// is invisible to the sequential replacement scan but visible here.
// Prefix/suffix runs are capped at 64 so a long identifier run cannot force
// quadratic backtracking; the global scan still slides its window, so keys
// with longer prefixes are matched from a later start position.
const NAMED_SECRET_LOOKAHEAD = /(?=(["']?)([A-Za-z0-9_-]{0,64}?(?:(?:api|access|refresh|auth)[-_ ]?(?:key|token)|access[-_ ]?key[-_ ]?id|secret[-_ ]?access[-_ ]?key|authorization|cookie|credentials?|database[-_ ]?url|github[-_ ]?pat|gitlab[-_ ]?pat|pat|password|passwd|private[-_ ]?key|secret|session(?:[-_ ]?(?:id|key|token))?|token)[A-Za-z0-9_-]{0,64})\1\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;}]+)))/giu;
const BEARER_LOOKAHEAD = /(?=\bBearer\s+([^\s,;]+))/giu;
const BASIC_LOOKAHEAD = /(?=\bBasic\s+([A-Za-z0-9+/_=.:-]+))/giu;
const URL_COLLECT_PATTERN = /[A-Za-z][A-Za-z0-9+.-]{1,31}:\/\/[^\s<>"']+/gu;

/**
 * Collect every secret value visible to overlapping scans of the source
 * text. Values that are themselves key names (e.g. the value in
 * `secret = secret`) are excluded: scrubbing them literally would destroy
 * the key vocabulary rather than only secret data.
 */
function collectSecretValues(text: string): readonly string[] {
  const values = new Set<string>();
  const keys = new Set<string>();
  const add = (value: string | undefined): void => {
    if (typeof value === "string" && value.length >= 4) values.add(value);
  };
  for (const match of text.matchAll(NAMED_SECRET_LOOKAHEAD)) {
    if (match[2] !== undefined) keys.add(match[2]);
    add(match[3]);
    add(match[4]);
    add(match[5]);
  }
  for (const match of text.matchAll(BEARER_LOOKAHEAD)) add(match[1]);
  for (const match of text.matchAll(BASIC_LOOKAHEAD)) add(match[1]);
  for (const match of text.matchAll(URL_COLLECT_PATTERN)) {
    const raw = match[0];
    if (raw === undefined) continue;
    const trailing = raw.match(/[),.;!?\]}]+$/u)?.[0] ?? "";
    const candidate = trailing.length === 0 ? raw : raw.slice(0, -trailing.length);
    try {
      const url = new URL(candidate);
      if (url.password) add(decodeURIComponent(url.password));
      for (const value of url.searchParams.values()) add(value);
    } catch {
      // Unparseable URLs contribute no collectable values.
    }
  }
  return [...values]
    .filter((value) => !keys.has(value) && value !== "[REDACTED]")
    .sort((left, right) => right.length - left.length)
    .slice(0, 512);
}

function redactUrls(text: string): string {
  return text.replace(/[A-Za-z][A-Za-z0-9+.-]{1,31}:\/\/[^\s<>"']+/gu, (match) => {
    const trailing = match.match(/[),.;!?\]}]+$/u)?.[0] ?? "";
    const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
    return `${redactUrl(candidate)}${trailing}`;
  });
}

export interface SanitiseUntrustedTextOptions {
  /** Maximum code points kept (default 4000). */
  readonly maximumLength?: number;
  /** Trim surrounding whitespace after truncation (default false). */
  readonly trim?: boolean;
  /**
   * Terminal-sequence removal strategy. "strip-vt" uses Node's
   * stripVTControlCharacters (default); "regex" removes only terminated
   * OSC/CSI sequences. The two modes are retained for byte-compatible
   * behaviour of existing baseline/reporters consumers.
   */
  readonly terminalSequences?: "strip-vt" | "regex";
}

/**
 * Bounded defence-in-depth redaction for target-controlled text: terminal
 * sequences, control/bidi characters, credential-bearing URLs, sensitive
 * headers, bearer/basic tokens, and named secrets. This is the single
 * implementation shared by the baseline and reporters packages; their
 * wrappers select the mode that preserves their historical output.
 */
export function sanitiseUntrustedText(
  text: string,
  options: SanitiseUntrustedTextOptions = {},
): string {
  const maximumLength = options.maximumLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const withoutTerminalSequences = options.terminalSequences === "regex"
    ? text
      // These patterns intentionally name terminal control bytes so hostile
      // labels cannot alter CI output or a rendered baseline diff.
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    : stripVTControlCharacters(text);
  const printable = Array.from(withoutTerminalSequences)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || (code >= 32 && code !== 127 && !(code >= 128 && code <= 159));
    })
    .join("")
    .replace(BIDI_FORMAT_CONTROLS, "");
  const redactOnce = (value: string): string => redactUrls(value)
    .replace(
      /\b(authorization|proxy-authorization|cookie|set-cookie)(\s*:\s*)[^\n]*/giu,
      (_match, header: string, separator: string) => `${header}${separator}[REDACTED]`,
    )
    .replace(/\bBearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/\bBasic\s+[A-Za-z0-9+/_=.:-]+/giu, "Basic [REDACTED]")
    .replace(
      NAMED_SECRET_PATTERN,
      (_match, quote: string, key: string, separator: string) => (
        `${quote}${key}${quote}${separator}${quote}[REDACTED]${quote}`
      ),
    );
  const redactToFixedPoint = (value: string): string => {
    let current = value;
    for (let pass = 0; pass < 16; pass += 1) {
      const next = redactOnce(current);
      if (next === current) break;
      current = next;
    }
    return current;
  };
  // Redaction runs to a fixed point: a replacement can join neighbouring
  // fragments into a new match (e.g. `password:"x"Authorization: ...`), so a
  // single pass is not idempotent on adversarial concatenations. Each pass
  // only substitutes [REDACTED] spans, so iteration converges (bounded here
  // well above observed convergence depth) and the result satisfies
  // sanitise(sanitise(x)) === sanitise(x) by construction.
  let redacted = redactToFixedPoint(printable);
  // Pattern passes can also *orphan* a secret value: an overlapping match
  // consumes its key, leaving the bare value unmatched by every pattern
  // (e.g. nested `token=${s}Bearer ${s}` shells). Scrub every collected
  // secret value literally, then converge the patterns again so matches
  // formed across scrub boundaries are redacted too.
  for (const secretValue of collectSecretValues(printable)) {
    if (redacted.includes(secretValue)) {
      redacted = redacted.split(secretValue).join("[REDACTED]");
    }
  }
  redacted = redactToFixedPoint(redacted);
  const sliced = Array.from(redacted).slice(0, Math.max(0, maximumLength)).join("");
  return options.trim === true ? sliced.trim() : sliced;
}
