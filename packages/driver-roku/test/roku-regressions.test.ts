import { describe, expect, it, vi } from "vitest";
import { FetchRokuWebDriverTransport, parseRokuSource, RokuTvDriver, type RokuWebDriverTransport } from "../src/index.js";

const encode = (xml: string): string => Buffer.from(xml).toString("base64");
const reply = (value: unknown, status = 0, sessionId = "s1"): unknown => ({ value, status, sessionId });
const element = (id: string): unknown => ({ XMLName: { Local: "Button" }, Attr: [{ Name: { Local: "id" }, Value: id }] });

function fixture(overrides: Record<string, () => unknown | Promise<unknown>> = {}) {
  const request = vi.fn<RokuWebDriverTransport["request"]>(async (method, path) => {
    const op = method === "DELETE" ? "delete" : path.split("/").at(-1) ?? "";
    if (Object.hasOwn(overrides, op)) return overrides[op]?.();
    if (op === "current_app") return reply([{ ID: "dev" }]);
    if (op === "active") return reply(element("a"));
    if (op === "source") return reply(encode('<Scene><Button id="a" focused="true"/></Scene>'));
    return reply(null);
  });
  return { driver: new RokuTvDriver({ deviceIp: "192.0.2.10", transport: { request } }), request };
}

describe("Roku regression boundaries", () => {
  it("serializes session creation, launch and close without leaking a session", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { driver, request } = fixture({ session: async () => { await pending; return reply(null); } });
    const first = driver.launch({ id: "a" });
    const second = driver.launch({ id: "b" });
    const closing = driver.close();
    release();
    await Promise.all([first, second, closing]);
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ["POST", "/v1/session"], ["POST", "/v1/session/s1/launch"], ["POST", "/v1/session/s1/launch"], ["DELETE", "/v1/session/s1"],
    ]);
  });

  it("distinguishes failed session creation from uncertain input delivery", async () => {
    const before = fixture({ session: () => { throw new Error("session failed"); } });
    expect((await before.driver.press("RIGHT")).outcome).toBe("failed");
    expect(before.request).toHaveBeenCalledTimes(1);
    const after = fixture({ press: () => { throw new Error("lost acknowledgement"); } });
    expect((await after.driver.press("RIGHT")).outcome).toBe("inconclusive");
    expect(after.request.mock.calls.filter(([, path]) => path.endsWith("/press"))).toHaveLength(1);
  });

  it("reports acknowledgement without claiming the screen settled", async () => {
    const { driver } = fixture();
    const action = await driver.press("RIGHT");
    expect(action.outcome).toBe("applied");
    expect(action.timing.firstResponseAtMs).toBeDefined();
    expect(action.timing.screenSettledAtMs).toBeUndefined();
    expect(action.timing.profile?.captureCount).toBe(0);
  });

  it("preserves other observations when the current app envelope is malformed", async () => {
    const { driver } = fixture({ current_app: () => ({ value: [] }) });
    const snapshot = await driver.snapshot();
    expect(snapshot.location.status).toBe("unavailable");
    expect(snapshot.focusedElement.status).toBe("available");
    expect(snapshot.uiTree.status).toBe("available");
  });

  it("rejects malformed focus and source without fabricating available empty observations", async () => {
    const { driver } = fixture({ active: () => reply(42), source: () => reply("!!!!") });
    const snapshot = await driver.snapshot();
    expect(snapshot.focusedElement.status).toBe("unavailable");
    expect(snapshot.uiTree.status).toBe("unavailable");
    const noFocus = fixture({ active: () => reply(null), source: () => reply(encode("<Scene/>")) });
    expect((await noFocus.driver.snapshot()).focusedElement).toEqual({ status: "available", value: null });
  });

  it("rejects explicitly mismatched sessions in commands and observations", async () => {
    const { driver } = fixture({
      launch: () => reply(null, 0, "s2"), press: () => reply(null, 0, "s2"),
      current_app: () => reply([{ ID: "other" }], 0, "s2"),
      active: () => reply(element("a"), 0, "s2"), source: () => reply(encode("<Scene/>"), 0, "s2"),
    });
    await expect(driver.launch({ id: "dev" })).rejects.toThrow(/different session/u);
    expect((await driver.press("RIGHT")).outcome).toBe("inconclusive");
    const snapshot = await driver.snapshot();
    expect([snapshot.location.status, snapshot.focusedElement.status, snapshot.uiTree.status]).toEqual(["unavailable", "unavailable", "unavailable"]);
  });

  it("rejects contradictory observed focus identities", async () => {
    const { driver } = fixture({ active: () => reply(element("old")) });
    const snapshot = await driver.snapshot();
    expect(snapshot.focusedElement.status).toBe("unavailable");
    expect(snapshot.uiTree.status).toBe("unavailable");
  });

  it.each(["status", "transport"])("retains session ownership after %s cleanup failure", async (failure) => {
    let attempts = 0;
    const { driver, request } = fixture({ delete: () => {
      if (++attempts > 1) return reply(null);
      if (failure === "transport") throw new Error("lost cleanup acknowledgement");
      return reply(null, 9);
    } });
    await driver.launch({ id: "dev" });
    await expect(driver.close()).rejects.toThrow();
    await expect(driver.snapshot()).rejects.toThrow(/cleanup/u);
    await driver.close();
    await driver.close();
    expect(request.mock.calls.filter(([method]) => method === "DELETE")).toHaveLength(2);
  });

  it("disables redirects and rejects normalized paths outside the API without network", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("redirect rejected"));
    vi.stubGlobal("fetch", fetch);
    try {
      const transport = new FetchRokuWebDriverTransport("http://127.0.0.1:8080/prefix");
      await expect(transport.request("POST", "/v1/session", {})).rejects.toThrow(/redirect/u);
      expect(fetch).toHaveBeenCalledWith(new URL("http://127.0.0.1:8080/prefix/v1/session"), expect.objectContaining({ redirect: "error" }));
      await expect(transport.request("GET", "/v1/../outside")).rejects.toThrow(/prefix/u);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("parses greater-than characters inside quoted attributes", () => {
    expect(parseRokuSource(encode('<Root text="a > b"/>'))[0]?.name).toBe("a > b");
    expect(parseRokuSource(encode("<Root text='a &gt; b'/>"))[0]?.name).toBe("a > b");
  });

  it.each(["plain text", "<Root/><Other/>", '<Root id="a" id="b"/>', "<Root>&bogus;</Root>", "<Root/>tail"])("rejects malformed XML: %s", (xml) => {
    expect(() => parseRokuSource(encode(xml))).toThrow();
  });
});
