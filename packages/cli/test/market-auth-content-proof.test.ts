import { describe, expect, it, vi } from "vitest";
import {
  validateProjectAuthReady, type ProjectAuthReadyAssertion, type ProjectAuthReadyPage,
} from "../src/node-audit-project-readiness.js";

const url = "https://workspace.example.test/account";
const ready: ProjectAuthReadyAssertion = {
  expectedUrl: url, role: "heading", name: "Account overview",
};

function mockedPage(options: {
  readonly urls?: readonly string[];
  readonly counts?: readonly number[];
  readonly visible?: readonly boolean[];
  readonly throwCountOn?: number;
  readonly throwVisibilityOn?: number;
  readonly throwUrlOn?: number;
} = {}) {
  const counts = options.counts ?? [1, 1];
  const visible = options.visible ?? [true, true];
  const locations = options.urls ?? [url];
  let urlRead = 0;
  let observation = 0;
  const getByRole = vi.fn(() => {
    const index = observation++;
    return {
      count: vi.fn(async () => {
        if (options.throwCountOn === index) throw new Error("PRIVATE_AUTH_COOKIE_IN_LOCATOR_ERROR");
        return counts[Math.min(index, counts.length - 1)];
      }),
      isVisible: vi.fn(async () => {
        if (options.throwVisibilityOn === index) throw new Error("SECRET_DOM_TEXT_ON_SCREEN");
        return visible[Math.min(index, visible.length - 1)];
      }),
    };
  });
  const readUrl = vi.fn(() => {
    if (options.throwUrlOn === urlRead) throw new Error("URL_INCLUDES_PRIVATE_QUERY_TOKEN");
    const result = locations[Math.min(urlRead, locations.length - 1)];
    urlRead++;
    return result;
  });
  const page = { url: readUrl, getByRole } as unknown as ProjectAuthReadyPage;
  return { page, getByRole, readUrl };
}

describe("explicit protected-route readiness proof without Chromium", () => {
  it("passes only with two distinct exact-URL, unique, visible role/name observations", async () => {
    const mock = mockedPage();
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(true);
    expect(mock.getByRole).toHaveBeenCalledTimes(2);
    expect(mock.getByRole).toHaveBeenNthCalledWith(1, "heading",
      { name: "Account overview", exact: true, includeHidden: true });
    expect(mock.getByRole).toHaveBeenNthCalledWith(2, "heading",
      { name: "Account overview", exact: true, includeHidden: true });
    expect(mock.readUrl).toHaveBeenCalledTimes(4);
  });

  it("rejects a login/403 shell that retains the SAME requested pathname", async () => {
    const mock = mockedPage({ counts: [0, 0] });
    vi.useFakeTimers();
    try {
      const result = validateProjectAuthReady(mock.page, ready);
      await vi.advanceTimersByTimeAsync(2_300);
      await expect(result).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
    expect(mock.readUrl).toHaveBeenCalledWith();
    expect(mock.getByRole.mock.calls.length).toBeGreaterThan(1);
  });

  it("rejects a hidden exact match", async () => {
    vi.useFakeTimers();
    try {
      const result = validateProjectAuthReady(mockedPage({ visible: [false, false] }).page, ready);
      await vi.advanceTimersByTimeAsync(2_300);
      await expect(result).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("rejects duplicate exact matches even if one of them might be visible", async () => {
    const mock = mockedPage({ counts: [2, 2] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(1);
  });

  it("accepts asynchronous hydration only after two stable protected-heading observations", async () => {
    const mock = mockedPage({ counts: [0, 0, 0, 1, 1] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(true);
    expect(mock.getByRole).toHaveBeenCalledTimes(5);
  });
  it("allows an exact authored longer wait, but not an implicit longer wait", async () => {
    const counts = [...Array<number>(23).fill(0), 1, 1];
    vi.useFakeTimers();
    try {
      const explicit = validateProjectAuthReady(mockedPage({ counts }).page,
        { ...ready, authoredWaitMs: 5_000 });
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(explicit).resolves.toBe(true);
      const implicit = validateProjectAuthReady(mockedPage({ counts }).page, ready);
      await vi.advanceTimersByTimeAsync(2_300);
      await expect(implicit).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("refuses invalid authored wait budgets instead of silently widening checks", async () => {
    for (const value of [1_999, 30_001, NaN, 3_500.5]) {
      const mock = mockedPage();
      await expect(validateProjectAuthReady(mock.page, { ...ready, authoredWaitMs: value }))
        .resolves.toBe(false);
      expect(mock.getByRole).not.toHaveBeenCalled();
    }
  });
  it("does not accept a heading that arrives after the hydration deadline", async () => {
    const mock = mockedPage({ counts: Array(15).fill(0).concat(1, 1) as number[] });
    vi.useFakeTimers();
    try {
      const result = validateProjectAuthReady(mock.page, ready);
      await vi.advanceTimersByTimeAsync(2_300);
      await expect(result).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
    expect(mock.getByRole.mock.calls.length).toBeLessThan(16);
  });
  it("rejects an ambiguity during hydration, without waiting for a later valid marker", async () => {
    const mock = mockedPage({ counts: [0, 2, 1, 1] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(2);
  });
  it("rejects a redirect while hydration is pending", async () => {
    const mock = mockedPage({ urls: [url, url, "https://workspace.example.test/login", url], counts: [0, 1] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["removed", { counts: [1, 0] }],
    ["hidden after first proof", { visible: [true, false] }],
    ["duplicated after first proof", { counts: [1, 2] }],
  ] as const)("rejects an unstable %s content marker during repeated proof", async (_name, config) => {
    const mock = mockedPage(config);
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed accessible name despite the same page URL and a still-visible heading", async () => {
    const headings = ["Account overview", "Sign in to continue"];
    let observation = 0;
    const page = {
      url: () => url,
      getByRole: (...args: [string, { readonly name: string }]) => {
        const heading = headings[observation++];
        return {
          count: async () => Number(heading === args[1].name),
          isVisible: async () => true,
        };
      },
    } as unknown as ProjectAuthReadyPage;
    await expect(validateProjectAuthReady(page, ready)).resolves.toBe(false);
    expect(observation).toBe(2);
  });

  it("rejects an SPA redirect between successful-looking content checks", async () => {
    const mock = mockedPage({ urls: [url, url, "https://workspace.example.test/login", url] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(1);
  });

  it("rejects a redirect during a single apparently successful element observation", async () => {
    const mock = mockedPage({ urls: [url, "https://workspace.example.test/login"] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).toHaveBeenCalledTimes(1);
  });

  it("rechecks after each restored state: an earlier PASS cannot certify a later login shell", async () => {
    const original = mockedPage();
    const restored = mockedPage({ counts: [0, 0] });
    await expect(validateProjectAuthReady(original.page, ready)).resolves.toBe(true);
    await expect(validateProjectAuthReady(restored.page, ready)).resolves.toBe(false);
    expect(restored.getByRole.mock.calls.length).toBeGreaterThan(1);
  });

  it("rejects a different requested route without reading its UI", async () => {
    const mock = mockedPage({ urls: ["https://workspace.example.test/settings"] });
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
    expect(mock.getByRole).not.toHaveBeenCalled();
  });

  it.each([
    ["query token", { expectedUrl: url + "?session=PRIVATE_TOKEN" }],
    ["URL credentials", { expectedUrl: "https://secret:pass@workspace.example.test/account" }],
    ["fragment", { expectedUrl: url + "#PRIVATE_TOKEN" }],
    ["noncanonical route", { expectedUrl: "https://workspace.example.test/account/../account" }],
    ["scheme", { expectedUrl: "file:///PRIVATE_PATH" }],
    ["unknown role", { role: "textbox" }],
    ["empty name", { name: "" }],
    ["control in name", { name: "Account\nPRIVATE_TOKEN" }],
    ["bidi override", { name: "Account\u202esecret" }],
    ["oversized name", { name: "A".repeat(129) }],
  ] as const)("fails closed for invalid private assertion input: %s", async (_name, fragment) => {
    const mock = mockedPage();
    const untrusted = { ...ready, ...fragment } as ProjectAuthReadyAssertion;
    await expect(validateProjectAuthReady(mock.page, untrusted)).resolves.toBe(false);
    expect(mock.getByRole).not.toHaveBeenCalled();
  });

  it.each([
    ["count failure", { throwCountOn: 0 }],
    ["visibility failure", { throwVisibilityOn: 1 }],
    ["URL failure", { throwUrlOn: 2 }],
  ] as const)("swallows application/browser-authored %s with no sensitive diagnostics", async (_name, options) => {
    const mock = mockedPage(options);
    await expect(validateProjectAuthReady(mock.page, ready)).resolves.toBe(false);
  });

  it("refuses a malformed page object without throwing", async () => {
    const missing = {} as ProjectAuthReadyPage;
    await expect(validateProjectAuthReady(missing, ready)).resolves.toBe(false);
    await expect(validateProjectAuthReady(null as unknown as ProjectAuthReadyPage, ready))
      .resolves.toBe(false);
  });
});
