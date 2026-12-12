import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  capturePublicRouteHealthOriginal,
  hashExpectedPublicMainText,
  verifyPublicRouteHealth,
  type PublicRouteHealthBrowser,
  type PublicRouteHealthBrowserFactory,
  type PublicRouteHealthContent,
  type PublicRouteHealthDocument,
  type PublicRouteHealthRoute,
} from "../src/public-route-health.js";

const baseUrl = "http://127.0.0.1:4173/";
const path = "/help";
const url = new URL(path, baseUrl).href;
const heading = "Product support";
const goodMainText = "Product support Manage your installation, download updates, and browse reliable release notes.";
const target: PublicRouteHealthRoute = {
  baseUrl, path, heading, expectedMainTextSha256: hashExpectedPublicMainText(goodMainText),
};
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-public-route-health-"));
  roots.push(root);
  return root;
}

function documentResponse(
  status: number,
  overrides: Partial<PublicRouteHealthDocument> = {},
): PublicRouteHealthDocument {
  return {
    requestUrl: url, responseUrl: url, finalUrl: url, status,
    method: "GET", mainFrameDocument: true,
    redirectCount: 0, navigationCount: 1,
    contentType: "text/html; charset=UTF-8", ...overrides,
  };
}

function content(overrides: Partial<PublicRouteHealthContent> = {}): PublicRouteHealthContent {
  return {
    finalUrl: url, navigationCount: 1,
    headingCount: 1, headingVisible: true,
    mainCount: 1, headingInMainCount: 1, headingInMainVisible: true,
    headingContextSha256: "b".repeat(64), sameHeadingNode: true,
    mainTextSha256: hashExpectedPublicMainText(goodMainText),
    mainTextLength: goodMainText.length, errorOrLoginShell: false, ...overrides,
  };
}

function observed(
  status: number,
  options: {
    readonly navigation?: Partial<PublicRouteHealthDocument>;
    readonly snapshots?: readonly PublicRouteHealthContent[];
    readonly onInspect?: (index: number) => Promise<void>;
  } = {},
) {
  let created = 0;
  let navigated = 0;
  let inspections = 0;
  let closed = 0;
  const createBrowser: PublicRouteHealthBrowserFactory = async (): Promise<PublicRouteHealthBrowser> => {
    created++;
    return {
      async navigate(requestedUrl) {
        expect(requestedUrl).toBe(url);
        navigated++;
        return documentResponse(status, options.navigation);
      },
      async inspect(requestedHeading) {
        expect(requestedHeading).toBe(heading);
        await options.onInspect?.(inspections);
        const next = options.snapshots?.[inspections] ?? content();
        inspections++;
        return next;
      },
      async close() { closed++; },
    };
  };
  return { createBrowser, state: () => ({ created, navigated, inspections, closed }) };
}

async function original(
  status = 404,
  route = target,
) {
  const root = await sandbox();
  const browser = observed(status);
  const capture = await capturePublicRouteHealthOriginal({
    authorized: true, route, outputRoot: join(root, "source"),
    createBrowser: browser.createBrowser,
  });
  return { root, capture, browser, route };
}

async function verify(
  fixture: Awaited<ReturnType<typeof original>>,
  browser: ReturnType<typeof observed>,
  patch: Partial<Parameters<typeof verifyPublicRouteHealth>[0]> = {},
) {
  return await verifyPublicRouteHealth({
    authorized: true, route: fixture.route,
    originalPath: fixture.capture.originalPath ?? "",
    expectedOriginalSha256: fixture.capture.originalSha256 ?? "",
    outputRoot: join(fixture.root, "verify"),
    createBrowser: browser.createBrowser,
    pause: () => Promise.resolve(),
    ...patch,
  });
}

describe("standalone public same-origin route-health original + independent verification", () => {
  it.each([404, 410])("captures an actual top-level nonredirected HTTP %s as a SHA-pinned versioned original", async (status) => {
    const { capture, browser } = await original(status);
    expect(capture.classification).toBe("VERIFIED_ORIGINAL");
    expect(capture.originalSha256).toMatch(/^[a-f0-9]{64}$/u);
    const bytes = await readFile(capture.originalPath ?? "");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(capture.originalSha256);
    const witness = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    expect(witness).toMatchObject({
      schemaVersion: "tvdoctor.public-route-health-original/v1",
      source: "chromium-main-frame-document-get", originalStatus: status,
      redirects: 0, exactRoute: true, expectedMainTextSha256: target.expectedMainTextSha256,
    });
    expect(bytes.toString("utf8")).not.toContain(url);
    expect(bytes.toString("utf8")).not.toContain(heading);
    expect(browser.state()).toEqual({ created: 1, navigated: 1, inspections: 0, closed: 1 });
  });

  it.each([
    ["200-is-not-original", 200, {}],
    ["500-is-not-original", 500, {}],
    ["redirect", 404, { redirectCount: 1 }],
    ["redirected-from", 410, { requestUrl: baseUrl }],
    ["redirected-to", 404, { finalUrl: baseUrl }],
    ["wrong-response-route", 404, { responseUrl: baseUrl }],
    ["not-main-frame", 404, { mainFrameDocument: false }],
    ["POST-not-GET", 404, { method: "POST" }],
    ["multiple-document-requests", 404, { navigationCount: 2 }],
  ] as const)("does not fabricate an original from %s", async (_name, status, navigation) => {
    const root = await sandbox();
    const browser = observed(status, { navigation });
    const result = await capturePublicRouteHealthOriginal({
      authorized: true, route: target,
      outputRoot: join(root, "source"), createBrowser: browser.createBrowser,
    });
    expect(result).toMatchObject({
      classification: "INCONCLUSIVE", originalPath: null, originalSha256: null,
    });
    expect(browser.state().closed).toBe(1);
  });

  it("requires authorization, exact public route and canonical origin before any browser", async () => {
    for (const [testRoute, authorized] of [
      [target, false],
      [{ ...target, baseUrl: "http://127.0.0.1:4173/private" }, true],
      [{ ...target, baseUrl: " http://127.0.0.1:4173/" }, true],
      [{ ...target, baseUrl: "http://user:password@127.0.0.1:4173/" }, true],
      [{ ...target, path: "/help?token=private" }, true],
      [{ ...target, path: "/help#x" }, true],
      [{ ...target, path: "//other-host/help" }, true],
      [{ ...target, path: "/../admin" }, true],
      [{ ...target, heading: "   " }, true],
    ] as const) {
      const root = await sandbox();
      const browser = observed(404);
      const result = await capturePublicRouteHealthOriginal({
        authorized, route: testRoute,
        outputRoot: join(root, "source"), createBrowser: browser.createBrowser,
      });
      expect(result.classification).toBe("INCONCLUSIVE");
      expect(browser.state().created).toBe(0);
    }
  });

  it("independently confirms real repaired HTTP200 with authored full-main fingerprint and two stable samples", async () => {
    const fixture = await original();
    const browser = observed(200);
    const result = await verify(fixture, browser);
    expect(result).toEqual({
      schemaVersion: "tvdoctor.public-route-health-verification/v1",
      classification: "FIXED", originalSha256: fixture.capture.originalSha256,
      regressionChecked: false, reason: null,
    });
    expect(browser.state()).toEqual({ created: 1, navigated: 1, inspections: 2, closed: 1 });
    expect(JSON.parse(await readFile(join(fixture.root, "verify", "verification.json"), "utf8")))
      .toEqual(result);
    expect((await readFile(fixture.capture.originalPath ?? "", "utf8"))).not.toContain(url);
  });

  it.each([404, 410])("independently REPRODUCES the original HTTP %s without inventing a healthy content state", async (status) => {
    const fixture = await original(404);
    const browser = observed(status);
    expect(await verify(fixture, browser)).toMatchObject({
      classification: "REPRODUCED", originalSha256: fixture.capture.originalSha256,
    });
    expect(browser.state().inspections).toBe(0);
  });

  it.each([
    ["soft-404 (HTTP200 generic body)", { mainTextSha256: hashExpectedPublicMainText("Product support Page not found"), mainTextLength: 150 }],
    ["counterfeit one heading", { mainCount: 0, mainTextSha256: null }],
    ["weak body with expected heading", { mainTextLength: 20 }],
    ["duplicate heading", { headingCount: 2 }],
    ["hidden heading", { headingVisible: false }],
    ["reparented heading", { headingInMainCount: 0 }],
    ["duplicate main", { mainCount: 2 }],
    ["marker hidden within main", { headingInMainVisible: false }],
    ["replacement reuse of original heading", { sameHeadingNode: false }],
    ["login shell", { errorOrLoginShell: true }],
    ["changed route", { finalUrl: baseUrl }],
    ["post-load redirect", { navigationCount: 2 }],
  ] as const)("refuses false FIXED for %s", async (_reason, changed) => {
    const fixture = await original();
    const browser = observed(200, { snapshots: [content(changed), content(changed)] });
    const result = await verify(fixture, browser);
    expect(result.classification).toBe("INCONCLUSIVE");
  });

  it.each([
    ["redirect", { redirectCount: 1 }],
    ["auth redirect", { finalUrl: baseUrl }],
    ["different response", { responseUrl: baseUrl }],
    ["not a top-level document", { mainFrameDocument: false }],
    ["POST", { method: "POST" }],
    ["new document", { navigationCount: 2 }],
  ] as const)("rejects %s even with HTTP200 and expected page text", async (_name, navigation) => {
    const fixture = await original();
    const browser = observed(200, { navigation });
    const result = await verify(fixture, browser);
    expect(result.classification).toBe("INCONCLUSIVE");
    expect(browser.state().inspections).toBe(0);
  });

  it("rejects absent independent expected-main content digest even when HTTP200 and heading look correct", async () => {
    const incomplete: PublicRouteHealthRoute = { baseUrl, path, heading };
    const fixture = await original(404, incomplete);
    const browser = observed(200);
    expect(await verify(fixture, browser)).toMatchObject({
      classification: "INCONCLUSIVE", reason: "independent-authored-content-proof-required",
    });
    expect(browser.state().inspections).toBe(0);
  });

  it("does not accept a repaired first frame followed by changed content or login shell", async () => {
    for (const later of [
      content({ mainTextSha256: hashExpectedPublicMainText("404 not found") }),
      content({ errorOrLoginShell: true }),
      content({ headingCount: 0 }),
      content({ headingContextSha256: "c".repeat(64) }),
      content({ sameHeadingNode: false }),
      content({ navigationCount: 2 }),
      content({ finalUrl: baseUrl }),
    ]) {
      const fixture = await original();
      const browser = observed(200, { snapshots: [content(), later] });
      expect((await verify(fixture, browser)).classification).toBe("INCONCLUSIVE");
      expect(browser.state().inspections).toBe(2);
    }
  });

  it("fails before starting browser for wrong external SHA, altered original, marker/content drift and cross-root overlap", async () => {
    const fixture = await original();
    const originalPath = fixture.capture.originalPath ?? "";
    const firstBytes = await readFile(originalPath);
    for (const mismatch of [
      { expectedOriginalSha256: "a".repeat(64) },
      { expectedOriginalSha256: "" },
      { route: { ...target, heading: "Unrelated page" } },
      { route: { ...target, path: "/unrelated" } },
      { route: { ...target, expectedMainTextSha256: "b".repeat(64) } },
      { outputRoot: join(fixture.root, "source", "nested") },
    ]) {
      const browser = observed(200);
      const root = await sandbox();
      const result = await verify(fixture, browser, {
        outputRoot: join(root, "verification"), ...mismatch,
      });
      expect(result.classification).toBe("INCONCLUSIVE");
      expect(browser.state().created).toBe(0);
    }
    const tampered = Buffer.from(firstBytes.toString("utf8").replace('"originalStatus":404', '"originalStatus":410'));
    await writeFile(originalPath, tampered);
    const browser = observed(200);
    const root = await sandbox();
    expect((await verify(fixture, browser, { outputRoot: join(root, "verification") })).classification)
      .toBe("INCONCLUSIVE");
    expect(browser.state().created).toBe(0);
  });

  it("enforces independent create-only capture output and verify output", async () => {
    const root = await sandbox();
    const browser = observed(404);
    const captureOptions = {
      authorized: true, route: target,
      outputRoot: join(root, "source"), createBrowser: browser.createBrowser,
    };
    const captured = await capturePublicRouteHealthOriginal(captureOptions);
    expect(captured.classification).toBe("VERIFIED_ORIGINAL");
    expect((await capturePublicRouteHealthOriginal(captureOptions)).classification).toBe("INCONCLUSIVE");
    expect(browser.state().created).toBe(1);
    const fixture = { root, route: target, capture: captured, browser };
    const healed = observed(200);
    expect((await verify(fixture, healed)).classification).toBe("FIXED");
    expect((await verify(fixture, healed)).classification).toBe("INCONCLUSIVE");
    expect(healed.state().created).toBe(1);
  });
});
