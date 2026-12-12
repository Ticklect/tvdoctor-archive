import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ActionResult, RemoteKey, StateSnapshot } from "@tvdoctor/protocol";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { authoredProtectedContentWaitMs, executeJourney, parseJourney, terminalJourneyMarker } from "../src/journey.js";

function snapshot(): StateSnapshot {
  return {
    capturedAt: "2026-09-08T12:00:00.000Z",
    location: { status: "available", value: "https://example.test/profile" },
    focusedElement: { status: "available", value: { stableId: "play", role: "button", name: "Play" } },
    uiTree: {
      status: "available",
      value: [{
        stableId: "play",
        role: "button",
        name: "Play",
        text: null,
        bounds: null,
        visible: true,
        enabled: true,
        focusable: true,
        focused: true,
        modal: false,
        selectionState: null,
        valueNow: null,
        children: [],
      }],
    },
  };
}

describe("safe custom journeys", () => {
  it("only authorizes a visible marker on an explicitly asserted terminal route", () => {
    const route = { action: "expect-route", path: "/profile" };
    const visible = { action: "expect-ui", role: "heading", name: "Profile", state: "visible" };
    const marker = (steps: readonly unknown[]) => terminalJourneyMarker(parseJourney({
      schemaVersion: "tvdoctor.journey/v1", name: "Terminal proof", steps,
    }));
    expect(marker([route, visible])).toEqual({ path: "/profile", role: "heading", name: "Profile" });
    expect(marker([route, visible, { action: "press", key: "SELECT" }])).toBeNull();
    expect(marker([route, visible, { ...visible, state: "hidden" }])).toBeNull();
    expect(marker([route, visible, { ...route, path: "/other" }])).toBeNull();
    expect(marker([visible, route])).toBeNull();
  });

  it("uses environment-only text, counts every input, and retains no secret", async () => {
    const typed: string[] = [];
    const pressed: RemoteKey[] = [];
    const driver = {
      async press(key: RemoteKey): Promise<ActionResult> {
        pressed.push(key);
        return { key, outcome: "applied", timing: { inputSentAtMs: 0 } };
      },
      async snapshot() { return snapshot(); },
      getPage() {
        return { url: () => "https://example.test/profile", async evaluate(_fn: unknown, args: { value: string }) { typed.push(args.value); return true; } };
      },
    } as unknown as PlaywrightWebDriver;
    const journey = parseJourney({
      schemaVersion: "tvdoctor.journey/v1",
      name: "Sign in and open profile",
      maxDurationMs: 10_000,
      steps: [
        { action: "type-from-env", env: "TVDOCTOR_JOURNEY_USERNAME" },
        { action: "press", key: "SELECT", repeat: 2 },
        { action: "expect-focus", role: "button", name: "Play" },
      ],
    });
    const result = await executeJourney(driver, journey, {
      TVDOCTOR_JOURNEY_USERNAME: "private-user",
    }, undefined, "https://example.test");
    expect(typed).toEqual(["private-user"]);
    expect(pressed).toEqual(["SELECT", "SELECT"]);
    expect(result).toMatchObject({ actions: 3, maxActions: 256, snapshots: 1, maxDurationMs: 10_000 });
    expect(JSON.stringify({ journey, result })).not.toContain("private-user");
    expect(journey.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("rejects inline values, unscoped environment names, and over-budget secrets", async () => {
    expect(() => parseJourney({
      schemaVersion: "tvdoctor.journey/v1",
      name: "Unsafe",
      steps: [{ action: "type-from-env", env: "PASSWORD", value: "secret" }],
    })).toThrow(/value is not supported/u);
    expect(() => parseJourney({
      schemaVersion: "tvdoctor.journey/v1",
      name: "Unsafe",
      steps: [{ action: "type-from-env", env: "PASSWORD" }],
    })).toThrow(/TVDOCTOR_JOURNEY_/u);
    const journey = parseJourney({
      schemaVersion: "tvdoctor.journey/v1",
      name: "Bounded",
      steps: [{ action: "type-from-env", env: "TVDOCTOR_JOURNEY_SECRET" }],
    });
    const driver = {} as PlaywrightWebDriver;
    await expect(executeJourney(driver, journey, {
      TVDOCTOR_JOURNEY_SECRET: "x".repeat(257),
    }, undefined, "https://example.test")).rejects.toThrow(/1 through 256/u);
  });

  function journey(steps: readonly Record<string, unknown>[]) {
    return parseJourney({
      schemaVersion: "tvdoctor.journey/v1", name: "Secure SPA setup",
      maxDurationMs: 10_000, steps,
    });
  }

  function stateful(options: {
    readonly start?: string;
    readonly uiCount?: number;
    readonly uiVisibleAfter?: number;
    readonly navigateRequests?: readonly { method: string; url: string; navigation?: boolean }[];
    readonly serviceWorkers?: number;
  } = {}) {
    let location = options.start ?? "https://example.test/login";
    let probes = 0;
    let guard: ((route: {
      request(): { method(): string; url(): string; isNavigationRequest(): boolean };
      abort(reason: string): Promise<void>; continue(): Promise<void>;
    }) => Promise<void>) | null = null;
    const aborted: string[] = [];
    const page = {
      url: () => location,
      context: () => ({
        serviceWorkers: () => Array.from({ length: options.serviceWorkers ?? 0 }, () => ({})),
      }),
      route: vi.fn(async (_pattern: string, callback: typeof guard) => { guard = callback; }),
      unroute: vi.fn(async () => { guard = null; }),
      goto: vi.fn(async (url: string) => {
        for (const request of options.navigateRequests ?? [
          { method: "GET", url, navigation: true },
        ]) {
          if (guard === null) throw new Error("The mock navigation guard was not installed.");
          await guard({
            request: () => ({
              method: () => request.method, url: () => request.url,
              isNavigationRequest: () => request.navigation === true,
            }),
            async abort(reason: string) { aborted.push(reason); },
            async continue() { /* safe read-only request */ },
          });
        }
        location = url;
        return null;
      }),
      getByRole: vi.fn((role: string, lookup: unknown) => {
        void role;
        void lookup;
        return {
          count: async () => options.uiCount ?? 1,
          isVisible: async () => ++probes >= (options.uiVisibleAfter ?? 1),
        };
      }),
      evaluate: vi.fn(async (_fn: unknown, args: { approvedOrigin: string; value: string }) => { void args; return true; }),
    };
    const driver = {
      getPage: () => page,
      press: vi.fn(async (key: RemoteKey): Promise<ActionResult> => ({
        key, outcome: "applied", timing: { inputSentAtMs: 0 },
      })),
      snapshot: async () => snapshot(),
    } as unknown as PlaywrightWebDriver;
    return { driver, page, aborted, setLocation: (url: string) => { location = url; } };
  }

  it("preserves the canonical v1 hash for existing journey steps", () => {
    const configuration = {
      schemaVersion: "tvdoctor.journey/v1", name: "Original login",
      maxDurationMs: 30000,
      steps: [
        { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
        { action: "press", key: "SELECT", repeat: 1 },
        { action: "expect-focus", role: "button", name: "Play" },
      ],
    };
    const normalized = parseJourney(configuration);
    const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, sorted(item)]))
        : value;
    const originalHash = createHash("sha256")
      .update(JSON.stringify(sorted(configuration))).digest("hex");
    expect(normalized.sha256).toBe(originalHash);
    expect(normalized.steps).toEqual(configuration.steps);
  });

  it.each([
    "/profile?token=secret", "/profile#secret", "//foreign.test", "/../admin",
    "/a/./b", "/profile/%2Fsecret", "/a//b", "https://foreign.test/profile",
  ])("rejects unsafe or ambiguous route input %s", (path) => {
    expect(() => journey([{ action: "navigate-route", path }])).toThrow();
    expect(() => journey([{ action: "expect-route", path }])).toThrow();
    expect(() => journey([{ action: "wait-for-route", path }])).toThrow();
  });

  it("rejects inline credentials and unsupported UI states, names, roles and wait durations", () => {
    expect(() => journey([{ action: "expect-ui", role: "dialog", name: "Login", state: "visible",
      password: "do-not-store" }])).toThrow(/password is not supported/u);
    expect(() => journey([{ action: "expect-ui", role: "link", name: "Submit", state: "visible" }]))
      .toThrow(/role must be/u);
    expect(() => journey([{ action: "expect-ui", role: "region", state: "visible" }]))
      .toThrow(/name must be/u);
    expect(() => journey([{ action: "wait-for-ui", role: "dialog", name: "Login",
      state: "enabled" }])).toThrow(/state must be/u);
    expect(() => journey([{ action: "wait-for-route", path: "/profile", timeoutMs: 999_999 }]))
      .toThrow(/bounded wait/u);
  });

  it("enforces same-origin route matching and rejects unreviewed queries", async () => {
    const original = stateful();
    await expect(executeJourney(original.driver, journey([
      { action: "expect-route", path: "/profile" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/current route does not match/u);
    const sensitive = stateful({ start: "https://example.test/login?code=PRIVATE_TOKEN" });
    await expect(executeJourney(sensitive.driver, journey([
      { action: "expect-route", path: "/login" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/current route does not match/u);
    const different = stateful();
    const initialPress = different.driver.press.bind(different.driver);
    different.driver.press = async (key) => {
      const result = await initialPress(key);
      different.setLocation("https://other.test/profile");
      return result;
    };
    await expect(executeJourney(different.driver, journey([
      { action: "expect-route", path: "/login" }, { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/profile" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/left its original HTTP/u);
  });

  it("blocks a stateless journey after a cross-origin key redirect before private input", async () => {
    const mock = stateful();
    const signal = new AbortController().signal;
    const originalPress = mock.driver.press.bind(mock.driver);
    mock.driver.press = vi.fn(async (key, options) => {
      expect(options?.signal).toBe(signal);
      const result = await originalPress(key);
      mock.setLocation("https://foreign.test/login");
      return result;
    });
    await expect(executeJourney(mock.driver, journey([
      { action: "press", key: "SELECT", repeat: 2 },
      { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
    ]), { TVDOCTOR_JOURNEY_PASSWORD: "synthetic-secret" }, signal, "https://example.test"))
      .rejects.toThrow(/left its original HTTP/u);
    expect(mock.driver.press).toHaveBeenCalledOnce();
    expect(mock.page.evaluate).not.toHaveBeenCalled();
  });

  it("rejects an initially redirected document before any secret or key dispatch", async () => {
    const mock = stateful({ start: "https://foreign.test/login" });
    await expect(executeJourney(mock.driver, journey([
      { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
    ]), { TVDOCTOR_JOURNEY_PASSWORD: "synthetic-secret" }, undefined, "https://example.test"))
      .rejects.toThrow(/left its original HTTP/u);
    expect(mock.page.evaluate).not.toHaveBeenCalled();
    expect(mock.driver.press).not.toHaveBeenCalled();
  });

  it("navigates an exact safe same-origin route and confirms a uniquely named dialog", async () => {
    const mock = stateful();
    const config = journey([
      { action: "expect-route", path: "/login" },
      { action: "navigate-route", path: "/dashboard" },
      { action: "wait-for-ui", role: "dialog", name: "Workspace", state: "visible", timeoutMs: 1500 },
      { action: "expect-ui", role: "region", name: "Main panel", state: "visible" },
    ]);
    const result = await executeJourney(mock.driver, config, {}, undefined, "https://example.test");
    expect(result.actions).toBe(1);
    expect(mock.page.url()).toBe("https://example.test/dashboard");
    expect(mock.page.goto).toHaveBeenCalledOnce();
    expect(mock.page.unroute).toHaveBeenCalledOnce();
    expect(mock.aborted).toEqual([]);
    expect(mock.page.getByRole).toHaveBeenCalledWith("dialog",
      { name: "Workspace", exact: true, includeHidden: true });
  });

  it("supports an authored bounded wait for delayed protected headings and buttons", async () => {
    const mock = stateful({ start: "https://example.test/profile", uiVisibleAfter: 4 });
    const config = journey([
      { action: "expect-route", path: "/profile" },
      { action: "wait-for-ui", role: "heading", name: "Protected workspace",
        state: "visible", timeoutMs: 2_000 },
      { action: "expect-ui", role: "button", name: "Review export", state: "visible" },
    ]);
    const result = await executeJourney(mock.driver, config, {}, undefined, "https://example.test");
    expect(result.actions).toBe(0);
    expect(mock.page.getByRole).toHaveBeenCalledWith("heading",
      { name: "Protected workspace", exact: true, includeHidden: true });
    expect(mock.page.getByRole).toHaveBeenCalledWith("button",
      { name: "Review export", exact: true, includeHidden: true });
    expect(mock.page.goto).not.toHaveBeenCalled();
  });

  it("binds longer protected readiness only to the final authorised route and exact visible landmark", () => {
    const steps = [
      { action: "wait-for-route", path: "/account", timeoutMs: 1_000 },
      { action: "wait-for-ui", role: "heading", name: "Account overview",
        state: "visible", timeoutMs: 8_000 },
      { action: "expect-route", path: "/account" },
    ];
    const parameters = { path: "/account", role: "heading" as const, name: "Account overview" };
    expect(authoredProtectedContentWaitMs(journey(steps), parameters)).toBe(8_000);
    expect(authoredProtectedContentWaitMs(journey(steps), { ...parameters, name: "Sign in" }))
      .toBeNull();
    expect(authoredProtectedContentWaitMs(journey(steps), { ...parameters, path: "/login" }))
      .toBeNull();
    expect(authoredProtectedContentWaitMs(journey([
      ...steps, { action: "navigate-route", path: "/login" },
    ]), parameters)).toBeNull();
    expect(authoredProtectedContentWaitMs(journey([
      ...steps, { action: "press", key: "SELECT" },
      { action: "expect-route", path: "/account" },
    ]), parameters)).toBeNull();
    expect(authoredProtectedContentWaitMs(journey([
      ...steps, { action: "type-from-env", env: "TVDOCTOR_JOURNEY_TOKEN" },
      { action: "expect-route", path: "/account" },
    ]), parameters)).toBeNull();
    expect(authoredProtectedContentWaitMs(journey([
      { action: "wait-for-route", path: "/account", timeoutMs: 1_000 },
      { action: "wait-for-ui", role: "heading", name: "Account overview",
        state: "hidden", timeoutMs: 8_000 },
      { action: "expect-route", path: "/account" },
    ]), parameters)).toBeNull();
  });

  it("fails closed for duplicate protected headings instead of accepting a matching name", async () => {
    const mock = stateful({ start: "https://example.test/profile", uiCount: 2 });
    await expect(executeJourney(mock.driver, journey([
      { action: "wait-for-ui", role: "heading", name: "Protected workspace",
        state: "visible", timeoutMs: 2_000 },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/ambiguous/u);
  });

  it("waits for an observed route change after stateful key navigation", async () => {
    const mock = stateful();
    const originalPress = mock.driver.press.bind(mock.driver);
    mock.driver.press = async (key) => {
      const result = await originalPress(key);
      mock.setLocation("https://example.test/dashboard");
      return result;
    };
    const result = await executeJourney(mock.driver, journey([
      { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/dashboard", timeoutMs: 1500 },
      { action: "expect-route", path: "/dashboard" },
    ]), {}, undefined, "https://example.test");
    expect(result.actions).toBe(1);
  });

  it("rejects ambiguous UI state even while waiting", async () => {
    const mock = stateful({ uiCount: 2 });
    await expect(executeJourney(mock.driver, journey([
      { action: "wait-for-ui", role: "dialog", name: "Workspace", state: "visible", timeoutMs: 1500 },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/ambiguous/u);
  });

  it("checks hidden panels and refuses a visible panel when hidden was required", async () => {
    const mock = stateful();
    await expect(executeJourney(mock.driver, journey([
      { action: "expect-ui", role: "tabpanel", name: "Settings", state: "hidden" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/does not match/u);
    const invisible = stateful({ uiCount: 0 });
    await expect(executeJourney(invisible.driver, journey([
      { action: "expect-ui", role: "tabpanel", name: "Settings", state: "hidden" },
    ]), {}, undefined, "https://example.test")).resolves.toMatchObject({ actions: 0 });
  });

  it("fails a wait that never reaches its explicit condition rather than sleeping and passing", async () => {
    const mock = stateful({ uiCount: 0 });
    await expect(executeJourney(mock.driver, journey([
      { action: "wait-for-ui", role: "dialog", name: "Workspace",
        state: "visible", timeoutMs: 350 },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/stable expected state/u);
  });

  it("blocks mutating requests and does not leave the navigation guard installed", async () => {
    const mock = stateful({
      navigateRequests: [{ method: "POST", url: "https://example.test/api/change" }],
    });
    await expect(executeJourney(mock.driver, journey([
      { action: "navigate-route", path: "/dashboard" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/safe same-origin route navigation/u);
    expect(mock.aborted).toEqual(["blockedbyclient"]);
    expect(mock.page.unroute).toHaveBeenCalledOnce();
  });

  it("blocks a cross-origin document redirect during route navigation", async () => {
    const mock = stateful({
      navigateRequests: [{ method: "GET", url: "https://foreign.test/account", navigation: true }],
    });
    await expect(executeJourney(mock.driver, journey([
      { action: "navigate-route", path: "/dashboard" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/safe same-origin route navigation/u);
    expect(mock.aborted).toEqual(["blockedbyclient"]);
  });

  it("refuses network route navigation controlled by service workers", async () => {
    const mock = stateful({ serviceWorkers: 1 });
    await expect(executeJourney(mock.driver, journey([
      { action: "navigate-route", path: "/dashboard" },
    ]), {}, undefined, "https://example.test")).rejects.toThrow(/safe same-origin route navigation/u);
    expect(mock.page.goto).not.toHaveBeenCalled();
    expect(mock.page.route).not.toHaveBeenCalled();
  });

  it("redacts browser errors thrown while typing secrets", async () => {
    const secret = "MY-PRIVATE-PASSWORD";
    const mock = stateful();
    mock.page.evaluate.mockImplementation(async () => { throw new Error(secret); });
    const config = journey([
      { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
      { action: "expect-ui", role: "dialog", name: "Login", state: "visible" },
    ]);
    await expect(executeJourney(mock.driver, config, {
      TVDOCTOR_JOURNEY_PASSWORD: secret,
    }, undefined, "https://example.test")).rejects.toThrow(/could not input its private/u);
    expect(JSON.stringify(config)).not.toContain(secret);
  });
});
