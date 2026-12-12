import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaywrightWebDriver } from "../src/web-driver.js";

const INITIAL = "http://127.0.0.1/initial";
const CHANGED = "http://127.0.0.1/private/new-route";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

class FakePage extends EventEmitter {
  private evaluations = 0;
  route = INITIAL;
  closed = false;
  closeCount = 0;
  gotoCount = 0;
  driftOnSnapshot = false;
  redirectTo: string | null = null;

  isClosed() { return this.closed; }
  url() { return this.route; }
  video() { return null; }
  async close() { this.closeCount += 1; this.closed = true; }
  async addInitScript() { /* No renderer is started. */ }
  setDefaultNavigationTimeout() { /* Fake navigation has no timeout. */ }
  async goto(location: string) { this.gotoCount += 1; this.route = this.redirectTo ?? location; }
  async reload() { this.route = this.redirectTo ?? this.route; }
  async waitForFunction() { /* Initial settling succeeded. */ }

  async evaluate(): Promise<unknown> {
    this.evaluations += 1;
    if (this.evaluations === 1) return {
      capturedAtEpochMs: 1, focusKey: "", focusVersion: 0,
      location: this.route, mutationVersion: 0, screen: "",
    };
    if (this.evaluations === 2) return undefined;
    if (this.evaluations === 3) return {
      firstResponseAtMs: null, focusChanged: false, focusSettledAtMs: null,
      screenSettledAtMs: 2, timedOut: false, boundedByAmbientChurn: false,
    };

    if (this.driftOnSnapshot) this.route = CHANGED;
    const id = this.driftOnSnapshot ? "new-route-control" : "old-route-control";
    return JSON.stringify({
      focus: { stableId: id, role: "button", name: id },
      uiTree: [{ stableId: id, role: "button", name: id, text: id,
        attributes: {}, children: [], focused: true, visible: true,
        enabled: true, focusable: true, tagName: "button" }],
      uiTreeMetadata: { truncated: false, truncationReasons: [], capturedNodeCount: 1 },
      viewport: { width: 800, height: 600, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 },
      mediaElements: [], performance: { navigation: null, resourceCount: 0 },
      timings: { browserEvaluationMs: 1, domEnumerationMs: 1,
        semanticAnalysisMs: 1, auxiliaryObservationMs: 1 },
    });
  }
}

function fakeResources(page = new FakePage()) {
  let browserClosed = false;
  let contextClosed = false;
  let contextsCreated = 0;
  let pagesCreated = 0;
  const context = {
    clearCookies: async () => undefined,
    newPage: async () => { pagesCreated += 1; return page as unknown as Page; },
    close: async () => { contextClosed = true; await page.close(); },
  } as unknown as BrowserContext;
  const browser = {
    isConnected: () => !browserClosed,
    newContext: async () => { contextsCreated += 1; return context; },
    close: async () => { browserClosed = true; },
  } as unknown as Browser;
  return {
    page, context, browser,
    browserClosed: () => browserClosed,
    contextClosed: () => contextClosed,
    contextsCreated: () => contextsCreated,
    pagesCreated: () => pagesCreated,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("exact reset destination binding without a browser", () => {
  const settled = `${INITIAL}?view=login`;
  function setup() {
    const resource = fakeResources();
    resource.page.redirectTo = settled;
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const driver = new PlaywrightWebDriver();
    return { ...resource, driver };
  }
  function mockSettle(page: FakePage) {
    return vi.spyOn(page, "evaluate")
      .mockResolvedValueOnce({ capturedAtEpochMs: 1, focusKey: "", focusVersion: 0, location: page.route, mutationVersion: 0, screen: "" })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ firstResponseAtMs: null, focusChanged: false, focusSettledAtMs: null, screenSettledAtMs: 2, timedOut: false });
  }

  it("pins a legitimate initial same-origin redirect and permits exact relaunch", async () => {
    const { driver, page } = setup();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      expect(page.url()).toBe(settled);
      page.route = CHANGED;
      mockSettle(page);
      await driver.reset("relaunch");
      expect(page.url()).toBe(settled);
    } finally { await driver.close(); }
  });

  it.each([CHANGED, `${INITIAL}?view=other`, `${settled}#different`])("rejects unapproved relaunch destination %s", async (destination) => {
    const { driver, page } = setup();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      page.redirectTo = destination;
      mockSettle(page);
      await expect(driver.reset("relaunch")).rejects.toThrow(/unverified/u);
      await expect(driver.snapshot()).rejects.toThrow(/unusable/u);
    } finally { await driver.close(); }
  });

  it("authorizes an exact current prepared route for relaunch only", async () => {
    const { driver, page } = setup();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      page.route = CHANGED;
      driver.authorizePreparedResetDestination(CHANGED);
      page.redirectTo = CHANGED;
      const goto = vi.spyOn(page, "goto");
      mockSettle(page);
      await driver.reset("relaunch");
      expect(goto).toHaveBeenCalledWith(INITIAL, expect.anything());
      page.redirectTo = settled;
      mockSettle(page).mockReset();
      vi.spyOn(page, "evaluate").mockResolvedValueOnce(undefined);
      mockSettle(page);
      await driver.reset("clear-data");
      expect(page.url()).toBe(settled);
    } finally { await driver.close(); }
  });

  it("rejects wrong route, wrong origin, credentials and noncanonical authorization", async () => {
    const { driver, page } = setup();
    expect(() => driver.authorizePreparedResetDestination(settled)).toThrow();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      expect(() => driver.authorizePreparedResetDestination(CHANGED)).toThrow();
      for (const invalid of ["http://localhost/other", "http://user:pass@127.0.0.1/initial", "http://127.0.0.1:80/initial", "about:blank"]) {
        page.route = invalid;
        expect(() => driver.authorizePreparedResetDestination(invalid)).toThrow();
      }
      await driver.close();
      expect(() => driver.authorizePreparedResetDestination(settled)).toThrow();
    } finally { await driver.close(); }
  });

  it("rejects an initial cross-origin redirect and closes its resources", async () => {
    const { driver, page, browserClosed } = setup();
    page.redirectTo = "http://localhost/login";
    await expect(driver.launch({ id: "fixture", launchUri: INITIAL })).rejects.toThrow(/authorized origin/u);
    expect(browserClosed()).toBe(true);
  });

  it("reload binds the current route rather than either relaunch pin", async () => {
    const { driver, page } = setup();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      page.route = CHANGED;
      page.redirectTo = null;
      mockSettle(page);
      await driver.reset("reload");
      expect(page.url()).toBe(CHANGED);
      page.redirectTo = settled;
      mockSettle(page);
      await expect(driver.reset("reload")).rejects.toThrow(/unverified/u);
    } finally { await driver.close(); }
  });

  it.each(["close", "abort"] as const)("cannot publish a reset after %s during settle", async (kind) => {
    const { driver, page } = setup();
    await driver.launch({ id: "fixture", launchUri: INITIAL });
    const entered = deferred<undefined>();
    const finish = deferred<unknown>();
    const controller = new AbortController();
    vi.spyOn(page, "evaluate")
      .mockResolvedValueOnce({ capturedAtEpochMs: 1, focusKey: "", focusVersion: 0, location: page.route, mutationVersion: 0, screen: "" })
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => { entered.resolve(undefined); return finish.promise; });
    const reset = driver.reset("relaunch", { signal: controller.signal });
    const checked = expect(reset).rejects.toThrow();
    await entered.promise;
    expect(() => driver.authorizePreparedResetDestination(settled)).toThrow();
    if (kind === "abort") controller.abort(new Error("cancel reset"));
    else await driver.close();
    finish.resolve({ timedOut: false });
    await checked;
    expect(() => driver.authorizePreparedResetDestination(settled)).toThrow();
    await driver.close();
  });
});

describe("web driver resource retirement without a browser", () => {
  it("closes the browser and preserves context failure without waiting on unfinished video", async () => {
    const resource = fakeResources();
    const directory = await mkdtemp(join(tmpdir(), "tvdoctor-video-cleanup-"));
    const failure = new Error("context close failed");
    const saveAs = vi.fn(async () => undefined);
    const deleteVideo = vi.fn(async () => undefined);
    vi.spyOn(resource.page, "video").mockReturnValue({ saveAs, delete: deleteVideo } as never);
    vi.spyOn(resource.context, "close").mockRejectedValue(failure);
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const driver = new PlaywrightWebDriver({ recordVideoDirectory: directory });
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      await expect(driver.close()).rejects.toBe(failure);
      expect(resource.browserClosed()).toBe(true);
      expect(saveAs).not.toHaveBeenCalled();
      expect(deleteVideo).not.toHaveBeenCalled();
      expect(driver.getRecordedVideoPath()).toBeNull();
    } finally {
      await driver.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("disposes a browser acquired after explicit close during launch", async () => {
    const resource = fakeResources();
    const started = deferred<undefined>();
    const late = deferred<Browser>();
    vi.spyOn(chromium, "launch").mockImplementation(() => {
      started.resolve(undefined);
      return late.promise;
    });
    const driver = new PlaywrightWebDriver();
    const pending = driver.launch({ id: "fixture", launchUri: INITIAL });
    try {
      await started.promise;
      await driver.close();
      late.resolve(resource.browser);
      await expect(pending).rejects.toThrow();
      expect(resource.browserClosed()).toBe(true);
      expect(resource.contextsCreated()).toBe(0);
      expect(resource.page.gotoCount).toBe(0);
    } finally { await driver.close(); }
  });

  it("reports attempted but unconfirmed native input as inconclusive, not failed", async () => {
    const resource = fakeResources();
    const press = vi.fn(async () => { throw new Error("transport disconnected"); });
    Object.assign(resource.page, { keyboard: { press } });
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const driver = new PlaywrightWebDriver();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      const evaluate = vi.spyOn(resource.page, "evaluate").mockRejectedValueOnce(new Error("baseline unavailable"));
      expect((await driver.press("SELECT")).outcome).toBe("failed");
      expect(press).not.toHaveBeenCalled();
      evaluate.mockResolvedValueOnce({});
      expect((await driver.press("SELECT")).outcome).toBe("inconclusive");
      expect(press).toHaveBeenCalledTimes(1);
      expect(driver.getLastActionRuntimeEvidence()).toBeNull();
      expect(driver.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    } finally { await driver.close(); }
  });

  it("does not dispatch input after cancellation during the settling baseline and waits for retirement", async () => {
    const resource = fakeResources();
    const baselineStarted = deferred<undefined>();
    const lateBaseline = deferred<unknown>();
    const releaseClose = deferred<undefined>();
    const press = vi.fn(async () => undefined);
    Object.assign(resource.page, { keyboard: { press } });
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const originalClose = resource.context.close.bind(resource.context);
    vi.spyOn(resource.context, "close").mockImplementation(async () => {
      await releaseClose.promise;
      await originalClose();
    });
    const driver = new PlaywrightWebDriver();
    await driver.launch({ id: "fixture", launchUri: INITIAL });
    vi.spyOn(resource.page, "evaluate").mockImplementation(() => {
      baselineStarted.resolve(undefined);
      return lateBaseline.promise;
    });
    const controller = new AbortController();
    const reason = new Error("cancel before input dispatch");
    let finished = false;
    const pending = driver.press("SELECT", { signal: controller.signal });
    const checked = expect(pending).rejects.toBe(reason).then(() => { finished = true; });
    try {
      await baselineStarted.promise;
      controller.abort(reason);
      lateBaseline.resolve({});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(press).not.toHaveBeenCalled();
      expect(finished).toBe(false);
    } finally {
      releaseClose.resolve(undefined);
      await checked;
      await driver.close();
    }
    expect(resource.contextClosed()).toBe(true);
    expect(resource.browserClosed()).toBe(true);
    expect(press).not.toHaveBeenCalled();
  });

  it("closes a browser acquired after cancellation and caller cleanup, without navigating", async () => {
    const resource = fakeResources();
    const launchStarted = deferred<undefined>();
    const lateBrowser = deferred<Browser>();
    vi.spyOn(chromium, "launch").mockImplementation(() => {
      launchStarted.resolve(undefined);
      return lateBrowser.promise;
    });

    const driver = new PlaywrightWebDriver();
    const controller = new AbortController();
    const reason = new Error("cancel fixture");
    const pending = driver.launch({ id: "fixture", launchUri: INITIAL }, { signal: controller.signal });
    await launchStarted.promise;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await driver.close(); // Matches the caller's finally block.
    lateBrowser.resolve(resource.browser);

    await vi.waitFor(() => expect(resource.browserClosed()).toBe(true));
    expect(resource.contextsCreated()).toBe(0);
    expect(resource.page.gotoCount).toBe(0);
    await expect(driver.snapshot()).rejects.toThrow(/unusable/u);
  });

  it("disposes a context acquired after cancellation without creating a page", async () => {
    const resource = fakeResources();
    const contextStarted = deferred<undefined>();
    const lateContext = deferred<BrowserContext>();
    vi.spyOn(chromium, "launch").mockResolvedValue({
      ...resource.browser,
      isConnected: () => true,
      newContext: () => {
        contextStarted.resolve(undefined);
        return lateContext.promise;
      },
      close: async () => undefined,
    } as Browser);

    const driver = new PlaywrightWebDriver();
    const controller = new AbortController();
    const reason = new Error("context cancellation");
    const pending = driver.launch({ id: "fixture", launchUri: INITIAL }, { signal: controller.signal });
    await contextStarted.promise;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await driver.close();
    lateContext.resolve(resource.context);

    await vi.waitFor(() => expect(resource.contextClosed()).toBe(true));
    expect(resource.pagesCreated()).toBe(0);
    expect(resource.page.gotoCount).toBe(0);
  });

  it("closes a late-created page before it can navigate", async () => {
    const resource = fakeResources();
    const pageStarted = deferred<undefined>();
    const latePage = deferred<Page>();
    const context = {
      newPage: () => { pageStarted.resolve(undefined); return latePage.promise; },
      close: async () => undefined,
    } as unknown as BrowserContext;
    vi.spyOn(chromium, "launch").mockResolvedValue({
      isConnected: () => true,
      newContext: async () => context,
      close: async () => undefined,
    } as unknown as Browser);

    const driver = new PlaywrightWebDriver();
    const controller = new AbortController();
    const pending = driver.launch({ id: "fixture", launchUri: INITIAL }, { signal: controller.signal });
    await pageStarted.promise;
    controller.abort(new Error("page cancellation"));
    await expect(pending).rejects.toThrow("page cancellation");
    await driver.close();
    latePage.resolve(resource.page as unknown as Page);

    await vi.waitFor(() => expect(resource.page.closeCount).toBeGreaterThan(0));
    expect(resource.page.gotoCount).toBe(0);
  });
});

describe("web snapshot route coherence without a browser", () => {
  it("keeps a stable route and its UI available", async () => {
    const resource = fakeResources();
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const driver = new PlaywrightWebDriver();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      const state = await driver.snapshot();
      expect(state.location.status).toBe("available");
      expect(state.focusedElement).toMatchObject({
        status: "available", value: { stableId: "old-route-control" },
      });
    } finally { await driver.close(); }
  });

  it("refuses to combine a previous route identity with new-route UI", async () => {
    const resource = fakeResources();
    vi.spyOn(chromium, "launch").mockResolvedValue(resource.browser);
    const driver = new PlaywrightWebDriver();
    try {
      await driver.launch({ id: "fixture", launchUri: INITIAL });
      resource.page.driftOnSnapshot = true;
      const state = await driver.snapshot();
      expect(resource.page.url()).toBe(CHANGED);
      expect(state.location.status).toBe("unavailable");
      expect(state.focusedElement.status).toBe("unavailable");
      expect(state.uiTree.status).toBe("unavailable");
      expect(state.uiTreeMetadata.status).toBe("unavailable");
      expect(JSON.stringify(state)).not.toContain("private/new-route");
    } finally { await driver.close(); }
  });
});
