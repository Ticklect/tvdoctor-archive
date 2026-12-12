import { describe, expect, it, vi } from "vitest";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { launchAuditWithStartupReview } from "../src/node-audit-startup-runtime.js";

describe("startup runtime review launch boundaries", () => {
  it("uses the original launch once for a keyboard test driver without complete Chromium telemetry", async () => {
    const launch = vi.fn(async () => undefined);
    const getPage = vi.fn(() => { throw new Error("untrusted mock page"); });
    const driver = { launch, getPage } as unknown as PlaywrightWebDriver;
    const controller = new AbortController();
    const app = { id: "mock", launchUri: "https://example.test/" };

    const findings = await launchAuditWithStartupReview(driver, app,
      { inputMode: "keyboard", navigation: true, signal: controller.signal });
    expect(findings).toEqual([]);
    expect(launch).toHaveBeenCalledExactlyOnceWith(app, { signal: controller.signal });
    expect(getPage).not.toHaveBeenCalled();
  });

  it.each([
    { inputMode: "remote", navigation: true },
    { inputMode: "keyboard", navigation: false },
  ])("preserves a single launch for non-browser audit scope %j", async (options) => {
    const launch = vi.fn(async () => undefined);
    const driver = { launch } as unknown as PlaywrightWebDriver;
    const app = { id: "mock", launchUri: "https://example.test/" };
    await expect(launchAuditWithStartupReview(driver, app, options)).resolves.toEqual([]);
    expect(launch).toHaveBeenCalledExactlyOnceWith(app, undefined);
  });
});
