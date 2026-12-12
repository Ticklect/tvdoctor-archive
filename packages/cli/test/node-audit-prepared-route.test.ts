import { describe, expect, it, vi } from "vitest";
import { sanitiseSnapshotUrl, type PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { availableObservation, type StateSnapshot } from "@tvdoctor/protocol";
import type { TestCommandRequest } from "../src/cli.js";
import { parseJourney, type JourneyStep } from "../src/journey.js";
import { bindPreparedAuditRoute } from "../src/node-audit-prepared-route.js";

const TARGET = "https://workspace.example/app/invoices";
const READY = { role: "heading" as const, name: "Private invoices" };
const REQUEST: TestCommandRequest = {
  target: TARGET, packs: ["navigation"], mode: "standard", outputPath: "test-only",
  searchQuery: "", requireTargetRoute: true, requirePreparedJourneyRoute: true,
  authReady: READY,
};

function authored(steps: readonly JourneyStep[]) {
  return parseJourney({
    schemaVersion: "tvdoctor.journey/v1", name: "Authorized protected route",
    maxDurationMs: 30_000, steps,
  });
}

function readySource() {
  const getByRole = vi.fn(() => ({ count: async () => 1, isVisible: async () => true }));
  const driver = { getPage: () => ({ url: () => TARGET, getByRole }) } as unknown as PlaywrightWebDriver;
  const snapshot = {
    location: availableObservation(sanitiseSnapshotUrl(TARGET)),
  } as StateSnapshot;
  return { driver, snapshot, getByRole };
}

const routeStep: JourneyStep = { action: "wait-for-route", path: "/app/invoices", timeoutMs: 9_000 };
const waitStep: JourneyStep = {
  action: "wait-for-ui", role: "heading", name: READY.name, state: "visible", timeoutMs: 9_000,
};
const finalStep: JourneyStep = { action: "expect-route", path: "/app/invoices" };

describe("prepared route retains only an exact developer-authored terminal readiness wait", () => {
  it("forwards a bounded matching terminal wait into fresh evidence and restoration guards", async () => {
    const { driver, snapshot, getByRole } = readySource();
    const journey = authored([
      { action: "press", key: "TAB", repeat: 1 },
      routeStep, waitStep, finalStep,
    ]);
    const result = await bindPreparedAuditRoute(driver, REQUEST, journey, snapshot);
    expect(result).toMatchObject({
      rawUrl: TARGET, snapshotRoute: sanitiseSnapshotUrl(TARGET),
      authReady: { ...READY, authoredWaitMs: 9_000 },
    });
    expect(getByRole).toHaveBeenCalledWith("heading", {
      name: READY.name, exact: true, includeHidden: true,
    });
  });

  it("never grants a longer wait for a wrong landmark, earlier action, or absent journey", async () => {
    const { driver, snapshot } = readySource();
    const finalMarker: JourneyStep = { action: "expect-ui", role: READY.role,
      name: READY.name, state: "visible" };
    const cases = [
      authored([routeStep, { ...waitStep, name: "Other account" }, finalMarker, finalStep]),
      authored([routeStep, waitStep,
        { action: "press", key: "TAB", repeat: 1 }, routeStep, finalMarker, finalStep]),
      authored([routeStep, { ...waitStep, role: "region" }, finalMarker, finalStep]),
      authored([routeStep, finalMarker, finalStep]),
    ];
    for (const journey of cases) {
      const result = await bindPreparedAuditRoute(driver, REQUEST, journey, snapshot);
      expect(result?.authReady).toEqual(READY);
    }
    expect(await bindPreparedAuditRoute(driver, REQUEST, null, snapshot)).toBeUndefined();
  });

  it("does not accept an unapproved browser route merely because an authored wait matches", async () => {
    const { snapshot } = readySource();
    const journey = authored([routeStep, waitStep, finalStep]);
    const driver = {
      getPage: () => ({ url: () => "https://workspace.example/login",
        getByRole: () => ({ count: async () => 1, isVisible: async () => true }) }),
    } as unknown as PlaywrightWebDriver;
    expect(await bindPreparedAuditRoute(driver, REQUEST, journey, snapshot)).toBeUndefined();
  });
});
