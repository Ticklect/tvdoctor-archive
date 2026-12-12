import { describe, expect, it } from "vitest";

import { renderSpaJourneyGraph } from "../src/spa-graph.js";
import type { SpaJourneyResult } from "../src/spa-journey.js";

describe("SPA journey graph evidence viewer", () => {
  it("links opaque states and replay edges, preserves deferred coverage and escapes unsafe fields", () => {
    const first = "state-1";
    const second = "state-2";
    const result: SpaJourneyResult = {
      schemaVersion: "tvdoctor.spa-journey/v1", status: "partial", targetIdentity: "secret-route",
      states: [
        { id: first, routeIdentity: "route-1", depth: 0, replay: [], candidatesObserved: 2 },
        { id: second, routeIdentity: "route-2", depth: 1, replay: [
          { index: 1, kind: "menu-toggle", targetFingerprint: "opaque", checkpoint: second },
        ], candidatesObserved: 1 },
      ],
      edges: [
        { from: first, to: second, kind: "menu-toggle", targetIndex: 1,
          targetFingerprint: "opaque", replay: [{ index: 1, kind: "menu-toggle", targetFingerprint: "opaque", checkpoint: second }],
          status: "observed", reason: null },
        { from: second, to: null, kind: "anchor", targetIndex: 0, targetFingerprint: "hidden",
          replay: [], status: "deferred", reason: "max-states<script>alert(1)</script>" },
      ],
      deferred: [{ from: second, targetFingerprint: "hidden", reason: "max-states" }],
      issues: [{ rule: "spa.expanded-panel-mismatch", stateId: second, edgeIndex: 0,
        confidence: "heuristic", reviewRequired: true, evidence: "observed-dom-after-action" }],
      terminationReasons: ["max-states"], actionsUsed: 5, replayActions: 2,
      driftCount: 1, unsafeRequestsBlocked: 3, unsafeCandidatesSkipped: 4, candidatesTruncated: false,
      budgets: { maxStates: 2, maxActions: 20, maxDepth: 4, maxDurationMs: 10_000 },
    };
    const html = renderSpaJourneyGraph(result);
    expect(html).toContain('href="#state-2"');
    expect(html).toContain('id="state-1"');
    expect(html).toContain("Deferred candidates");
    expect(html).toContain("Replay steps");
    expect(html).toContain('id="issues"');
    expect(html).toContain("candidate 2");
    expect(html).toContain("human review required");
    expect(html).toContain('href="spa-journey.json"');
    expect(html).toContain("max-states&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("secret-route");
    const history = renderSpaJourneyGraph({ ...result, issues: [{
      rule: "spa.history-back-stale-view", stateId: second, edgeIndex: 0,
      confidence: "heuristic", reviewRequired: true, evidence: "observed-dom-after-history-back",
      historyBack: {
        expectedStateId: first, observedStateId: "returned-state",
        expectedRouteIdentity: "source-route", observedRouteIdentity: "source-route",
        beforeHeadingFingerprint: "before-hash", forwardHeadingFingerprint: "forward-hash",
        returnedHeadingFingerprint: "forward-hash", historyDelta: 1, settledSamples: 2,
        screenshot: { path: "evidence/back-edge-001.png", sha256: "a".repeat(64), byteLength: 1024 },
      },
    }] });
    expect(history).toContain("possible stale view after browser Back");
    expect(history).toContain("browser Back was independently observed during this scan");
    expect(history).toContain("not a replay of browser Back");
    expect(history).toContain('href="evidence/back-edge-001.png"');
    expect(history).toContain("captured after browser Back");
    expect(history).not.toContain("possible expanded-panel mismatch");
    const interruption = renderSpaJourneyGraph({ ...result, issues: [{
      rule: "spa.history-back-interrupted-stale-view", stateId: second, edgeIndex: 0,
      confidence: "heuristic", reviewRequired: true, evidence: "observed-dom-after-interrupted-history-back",
      historyBack: {
        expectedStateId: first, observedStateId: "returned-state",
        expectedRouteIdentity: "source-route", observedRouteIdentity: "source-route",
        beforeHeadingFingerprint: "initial-hash", forwardHeadingFingerprint: "middle-hash",
        returnedHeadingFingerprint: "middle-hash", historyDelta: 2, settledSamples: 2,
        interruptedBack: { intermediateStateId: "middle-state", finalForwardStateId: second,
          intermediateRouteIdentity: "middle-route" },
        screenshot: { path: "evidence/back-interrupted-edge-001.png", sha256: "b".repeat(64), byteLength: 1024 },
      },
    }] });
    expect(interruption).toContain("possible stale view after two interrupted browser Backs");
    expect(interruption).toContain("rapid pair of genuine browser Back actions");
    expect(interruption).toContain('href="evidence/back-interrupted-edge-001.png"');
    const sourceEdge = result.edges[0];
    if (sourceEdge === undefined) throw new Error("Missing controlled source SPA edge");
    const content = renderSpaJourneyGraph({
      ...result,
      issues: [{ rule: "spa.route-content-missing", stateId: second, edgeIndex: 0,
        confidence: "heuristic", reviewRequired: true, evidence: "observed-dom-after-action" }],
      edges: [{ ...sourceEdge, kind: "anchor", replay: [{
        index: 1, kind: "anchor", targetFingerprint: "opaque", checkpoint: second,
      }] }],
    });
    expect(content).toContain("possible missing content after client-side route change");
    expect(content).toContain("destination might intentionally be empty");
    expect(content).toContain("not independent FIXED proof");
    expect(content).not.toContain("secret-route");
  });
});
