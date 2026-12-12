import { describe, expect, it } from "vitest";
import type { WebLogEntry } from "@tvdoctor/driver-web";
import { redactedConsoleEvidence } from "../src/node-audit-evidence.js";

describe("evidence capture of untrusted browser logs", () => {
  it("never serializes raw pageerror messages, stacks, URLs or arbitrary console secrets", () => {
    const sensitive = "CUSTOMER-ACCESS-TOKEN-secret-a85ff729";
    const logs = [{
      timestamp: "2026-11-01T17:00:00.000Z", source: "page-error",
      level: "error", message: `TypeError: ${sensitive}`,
      stack: `at app (https://example.test/dashboard?session=${sensitive})`,
      location: `https://example.test/dashboard?token=${sensitive}:10:3`,
    }, {
      timestamp: "2026-11-01T17:00:00.010Z", source: "console",
      level: "warning", message: `console.log('${sensitive}')`,
      location: null, stack: null,
    }] as unknown as readonly WebLogEntry[];
    const output = redactedConsoleEvidence(logs);
    const text = JSON.stringify(output);
    expect(text).not.toContain(sensitive);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("TypeError");
    expect(text).not.toContain("session=");
    expect(output).toEqual([{
      timestamp: "2026-11-01T17:00:00.000Z", source: "page-error",
      level: "error", message: "[REDACTED: application-authored console content]",
      stack: null, location: null,
    }, {
      timestamp: "2026-11-01T17:00:00.010Z", source: "console",
      level: "warning", message: "[REDACTED: application-authored console content]",
      stack: null, location: null,
    }]);
  });
  it("bounds retained entries without editing original in-memory log values", () => {
    const original = Array.from({ length: 540 }, (_, index) => ({
      timestamp: "2026-11-01T17:00:00.000Z", source: "page-error",
      level: "error", message: `private-${String(index)}`, stack: `private-${String(index)}`,
      location: `private-${String(index)}`,
    })) as unknown as readonly WebLogEntry[];
    const redacted = redactedConsoleEvidence(original);
    expect(Array.isArray(redacted) && redacted.length).toBe(512);
    expect(JSON.stringify(redacted)).not.toContain("private-539");
    expect(original[539]?.message).toBe("private-539");
  });
});
