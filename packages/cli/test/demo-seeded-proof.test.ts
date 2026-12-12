import type { ExplorationResult, NavigationDiagnosticFinding } from "@tvdoctor/core";
import type { TestCommandRequest } from "../src/cli.js";
import { describe, expect, it } from "vitest";
import { applyControlledDemoContract } from "../src/demo-seeded-proof.js";

const validRequest: TestCommandRequest = {
  target: "http://127.0.0.1:32451/?tvdoctorDemo=navigation",
  targetName: "Northstar controlled demo",
  packagedDemo: true,
  packs: ["navigation"], mode: "quick", outputPath: "unused-test-output",
  searchQuery: "N",
};

const complete = {
  termination: { complete: true, reason: "queue-exhausted", remainingFrontierEntries: 0, remainingCandidateActions: 0 },
  statistics: { pendingStates: 0, deferredStates: 0 },
} as ExplorationResult;

const seeded = {
  classification: "heuristic",
  issue: {
    id: "TVDOCTOR-NAV-DEMO", rule: "remote.reachability",
    confidence: "heuristic", pack: "navigation",
    transition: { fromElement: "hero-watch", action: "RIGHT", expectedElement: "hero-more-info", observedElement: "hero-watch" },
    reproduction: { status: "available", confidence: "best-effort" },
    evidence: [{ kind: "heuristic-warning", source: "geometry", summary: "Adjacent" }],
  },
  source: {}, target: {},
} as unknown as NavigationDiagnosticFinding;

describe("explicit controlled-demo proof boundary", () => {
  it("upgrades only one exact known seeded contract on a complete packaged demo", () => {
    const [result] = applyControlledDemoContract(validRequest, complete, [seeded]);
    expect(result?.classification).toBe("deterministic");
    expect(result?.issue.reproduction).toMatchObject({ status: "available", confidence: "deterministic" });
    expect(result?.issue.evidence[0]).toMatchObject({ kind: "deterministic-failure", source: "Northstar packaged seeded-navigation contract" });
    expect(result?.issue.id).toBe("TVDOCTOR-NAV-DEMO");
  });

  it.each([
    ["ordinary website", { packagedDemo: false }],
    ["incorrect target label", { targetName: "Another site" }],
    ["non-localhost", { target: "https://example.org/?tvdoctorDemo=navigation" }],
    ["wrong fixture route", { target: "http://127.0.0.1:32451/other?tvdoctorDemo=navigation" }],
    ["additional fixture query", { target: "http://127.0.0.1:32451/?tvdoctorDemo=navigation&x=1" }],
    ["keyboard traversal", { inputMode: "keyboard" as const }],
  ])("never upgrades %s", (_name, override) => {
    const [result] = applyControlledDemoContract({ ...validRequest, ...override }, complete, [seeded]);
    expect(result).toBe(seeded);
  });

  it("does not promote a partial or deferred scan", () => {
    for (const result of [
      { ...complete, termination: { ...complete.termination, complete: false } },
      { ...complete, statistics: { ...complete.statistics, pendingStates: 1 } },
    ]) {
      expect(applyControlledDemoContract(validRequest, result, [seeded])[0]).toBe(seeded);
    }
  });

  it("refuses ambiguous duplicate seeded matches or a changed witness", () => {
    expect(applyControlledDemoContract(validRequest, complete, [seeded, seeded])).toEqual([seeded, seeded]);
    const changed = { ...seeded, issue: { ...seeded.issue,
      transition: { fromElement: "hero-watch", action: "RIGHT" as const, expectedElement: "hero-more-info", observedElement: "hero-more-info" },
    } };
    expect(applyControlledDemoContract(validRequest, complete, [changed])[0]).toBe(changed);
  });
});
