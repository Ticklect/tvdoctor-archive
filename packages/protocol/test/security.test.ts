import { describe, expect, it } from "vitest";

import { sanitiseUntrustedText } from "../src/security.js";

describe("sanitiseUntrustedText shared pipeline", () => {
  it("redacts URLs, headers, tokens, and named secrets identically in both modes", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["plain text", "plain text"],
      [
        "Visit https://user:pass@Example.COM:8080/path?token=secret#frag now",
        "Visit https://example.com:8080/path now",
      ],
      ["Authorization: Bearer abc123", "Authorization: [REDACTED]"],
      ["Bearer abc.def-123_456", "Bearer [REDACTED]"],
      ["api_key = 'sk-live-12345'", "api_key = [REDACTED]"],
      ["CSI colors \u001b[31mred\u001b[0m plain", "CSI colors red plain"],
      ["Bidi \u202eoverrid\u2066den\u2069 text", "Bidi overridden text"],
    ];
    for (const [input, expected] of cases) {
      expect(sanitiseUntrustedText(input)).toBe(expected);
      expect(sanitiseUntrustedText(input, { terminalSequences: "regex" })).toBe(expected);
    }
  });

  it("preserves the historical mode differences pinned by golden outputs", () => {
    // Default (reporters) mode: no trim, stripVTControlCharacters.
    expect(sanitiseUntrustedText("  padded  ")).toBe("  padded  ");
    expect(sanitiseUntrustedText("Unterminated CSI \u001b[31")).toBe("Unterminated CSI ");
    expect(sanitiseUntrustedText("Unterminated OSC \u001b]0;window title payload"))
      .toBe("Unterminated OSC ;window title payload");
    expect(sanitiseUntrustedText("abcdef", { maximumLength: -5 })).toBe("");

    // Regex+trim (baseline) mode: raw slice bound and surrounding trim.
    const baselineMode = { trim: true, terminalSequences: "regex" } as const;
    expect(sanitiseUntrustedText("  padded  ", baselineMode)).toBe("padded");
    expect(sanitiseUntrustedText("Unterminated CSI \u001b[31", baselineMode)).toBe("Unterminated CSI [31");
    expect(sanitiseUntrustedText("Unterminated OSC \u001b]0;window title payload", baselineMode))
      .toBe("Unterminated OSC ]0;window title payload");
    expect(sanitiseUntrustedText("abcdef", { ...baselineMode, maximumLength: -5 })).toBe("");
    expect(sanitiseUntrustedText("   ", baselineMode)).toBe("");
  });

  it("is idempotent by construction on adversarial concatenations", () => {
    // A replacement can join neighbouring fragments into a new match, so a
    // single redaction pass was not idempotent. The pipeline now iterates
    // to a fixed point: the fully-redacted output below is reached in one
    // call, and sanitising it again is a no-op in every mode.
    expect(sanitiseUntrustedText('password:"dq"Authorization: Authorization:  secret = secret'))
      .toBe("password:[REDACTED] [REDACTED]");

    // Nested shells: overlapping pattern matches consume the inner secret's
    // key and orphan its bare value. Value-collection scrubbing (overlapping
    // lookahead scan + literal replacement) must leave no trace of it.
    const nested = (depth: number): string => {
      let value = "secret = innermost-value";
      for (let index = 0; index < depth; index += 1) {
        value = index % 2 === 0
          ? `password:"${value}"Authorization: ${value}`
          : `token=${value}Bearer ${value} cookie: ${value}`;
      }
      return value;
    };
    for (const depth of [1, 2, 3, 4, 5]) {
      for (const options of [{}, { terminalSequences: "regex" }] as const) {
        const cleaned = sanitiseUntrustedText(nested(depth), options);
        expect(cleaned).not.toContain("innermost-value");
        expect(sanitiseUntrustedText(cleaned, options)).toBe(cleaned);
      }
    }
    expect(sanitiseUntrustedText('token=password:"secret = innermost-value"'))
      .not.toContain("innermost-value");
    // URL credentials collected from the URL itself scrub repeated values.
    expect(sanitiseUntrustedText("https://user:secret123@example.com secret123"))
      .toBe("https://example.com/ [REDACTED]");
    expect(sanitiseUntrustedText("https://example.com/?token=querysecret9 querysecret9"))
      .not.toContain("querysecret9");
    let seed = 987654321;
    const random = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const fragments = [
      "https://user:pass@example.com:8080/p?q=1#f", "example.com", "Authorization: ", "Bearer ", "Basic ",
      "api_key", "=", "secret", "token", "password:", "'quoted'", '"dq"', "abc123", " ", "\t", "\n",
      "\u001b[31m", "plain", ":", ";", ",", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "[", "]", "Bearer",
      "session_token", "AKIA1234567890", "https://", "?", "#", "@", "user:pass@", "\u202e", "é😀",
    ];
    const modes = [
      {},
      { terminalSequences: "regex" },
      { trim: true, terminalSequences: "regex" },
    ] as const;
    for (let trial = 0; trial < 4000; trial += 1) {
      const count = 1 + Math.floor(random() * 8);
      let input = "";
      for (let index = 0; index < count; index += 1) {
        input += fragments[Math.floor(random() * fragments.length)] + (random() < 0.5 ? " " : "");
      }
      for (const options of modes) {
        const once = sanitiseUntrustedText(input, options);
        expect(sanitiseUntrustedText(once, options)).toBe(once);
      }
    }
  });

  it("stays linear on long identifier runs (no quadratic backtracking)", () => {
    const startedAt = performance.now();
    const output = sanitiseUntrustedText("a".repeat(40_000));
    const elapsedMs = performance.now() - startedAt;
    expect(output).toBe("a".repeat(4_000));
    expect(elapsedMs).toBeLessThan(3_000);
  });
});
