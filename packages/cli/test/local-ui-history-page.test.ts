import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderLocalUiPage } from "../src/local-ui-page.js";

const LIVE_ID = "11111111-1111-4111-8111-111111111111";
const OLD_ID = "22222222-2222-4222-8222-222222222222";
const ANOTHER_ID = "33333333-3333-4333-8333-333333333333";
const startedAt = "2026-11-02T21:00:00.000Z";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  tag = "";
  type = "";
  id = "";
  className = "";
  textContent = "";
  value = "";
  href = "";
  checked = false;
  disabled = false;
  hidden = false;
  required = false;
  parent?: FakeNode;
  appendChild(node: FakeNode): FakeNode { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children.splice(0);
    nodes.forEach((node) => this.appendChild(node));
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  addEventListener(type: string, callback: (...args: unknown[]) => unknown): void {
    this.listeners.set(type, callback);
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  pause(): void { /* inert video element */ }
  querySelectorAll(selector: string): FakeNode[] {
    const matches = (node: FakeNode) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2)
        : node.tag === selector;
    const result: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (matches(child)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] ?? null; }
}

type Job = Record<string, unknown>;
type HistoryRow = Record<string, unknown>;
const entry = (id: string, type = "qa", state = "completed", status = "ACTION_REQUIRED"): HistoryRow => ({
  id, type, state, startedAt, finishedAt: startedAt, status,
  summary: { verified: 2, review: 1, untested: 3 },
});

function harness() {
  const html = renderLocalUiPage("csrf-history", true, true, true);
  const source = /<script nonce="csrf-history">([\s\S]*?)<\/script>/u.exec(html)?.[1];
  if (!source) throw new Error("Missing dashboard script");
  const nodes = new Map<string, FakeNode>();
  const get = (id: string): FakeNode => {
    let node = nodes.get(id);
    if (!node) { node = new FakeNode(); nodes.set(id, node); }
    return node;
  };
  get("workflow-qa").checked = true;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "quick";
  get("target").value = "http://localhost:3000/";
  const document = {
    getElementById: get,
    querySelector: () => ({ content: "csrf-history" }),
    createElement: (tag: string) => {
      const node = new FakeNode();
      node.tag = tag;
      node.type = tag;
      return node;
    },
  };
  const server: { live: Job; rows: HistoryRow[]; jobs: Map<string, Job>;
    historyOk: boolean; jobOk: boolean; statusOk: boolean; historySchema: string;
    jobHold: Promise<void> | null } = {
    live: { id: LIVE_ID, type: "qa", state: "running", message: "Current scan running" },
    rows: [entry(OLD_ID)],
    jobs: new Map([[OLD_ID, { id: OLD_ID, type: "qa", state: "completed",
      message: "Previous application SECRET URL https://private.example/a",
      qa: { status: "ACTION_REQUIRED", summary: { verified: 2, review: 1, untested: 3 } },
    }]]),
    historyOk: true, jobOk: true, statusOk: true, historySchema: "tvdoctor.local-history/v1",
    jobHold: null,
  };
  const requests: string[] = [];
  const scheduled: (() => unknown)[] = [];
  new Script(source, { filename: "local-ui-page.history.js" }).runInNewContext({
    document, URL, Date,
    setInterval: (callback: () => unknown) => { scheduled.push(callback); return 1; },
    fetch: async (path: string) => {
      requests.push(path);
      if (path === "/api/status") return { ok: server.statusOk,
        json: async () => server.live };
      if (path === "/api/history") return { ok: server.historyOk,
        json: async () => ({ schemaVersion: server.historySchema, jobs: server.rows }) };
      if (path.startsWith("/api/jobs/")) return { ok: server.jobOk,
        json: async () => {
          if (server.jobHold) await server.jobHold;
          return server.jobs.get(path.slice("/api/jobs/".length));
        } };
      return { ok: false, json: async () => ({ error: "Unhandled" }) };
    },
  });
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const dispatch = async (id: string, event: string): Promise<void> => {
    await get(id).listeners.get(event)?.();
    await flush();
  };
  const clickRow = async (id: string): Promise<void> => {
    const row = get("history-list").children.find((node) => node.dataset["jobId"] === id);
    if (!row) throw new Error("History row missing");
    await row.listeners.get("click")?.();
    await flush();
  };
  return { html, get, server, requests, flush, dispatch, clickRow,
    poll: async () => { scheduled.forEach((callback) => callback()); await flush(); } };
}

describe("local session history dashboard", () => {
  it("offers an accessible responsive session history and limits entries to ten validated jobs", async () => {
    const h = harness();
    expect(h.html).toContain("Recent runs (this local session)");
    expect(h.html).toContain('aria-labelledby="history-heading"');
    expect(h.html).toContain("Back to live/current");
    expect(h.html).toContain(".history-list { max-height: 320px; }");
    h.server.rows = Array.from({ length: 16 }, (_, index) => entry(
      `${String(index + 20).padStart(8, "0")}-1111-4111-8111-111111111111`,
    ));
    await h.flush();
    await h.dispatch("history-refresh", "click");
    expect(h.get("history-list").children).toHaveLength(10);
    expect(h.get("history-list").children[0]?.tag).toBe("button");
    expect(h.get("history-list").children[0]?.attributes.get("aria-label"))
      .toBe("Open previous result: Website QA, Completed, run 00000020");
    expect(h.get("history-list").children[0]?.children.map((n) => n.textContent))
      .toContain("VERIFIED 2 · REVIEW 1 · UNTESTED 3");
    expect(h.get("history-status").textContent).toContain("10 recent run");
  });

  it("ignores hostile metadata, unknown job types, invalid IDs and user-authored URLs or paths", async () => {
    const h = harness();
    const hostile = "<img src=x onerror=alert(1)> https://private.example/password";
    h.server.rows = [
      { ...entry(OLD_ID), status: hostile, message: hostile, url: hostile, route: hostile,
        summary: { verified: 2, review: -1, untested: hostile, secret: hostile } },
      { ...entry(ANOTHER_ID, "<script>alert(1)</script>") },
      { ...entry("javascript:alert(1)") },
      { ...entry(OLD_ID) },
    ];
    await h.flush();
    await h.dispatch("history-refresh", "click");
    const rows = h.get("history-list").children;
    expect(rows).toHaveLength(1);
    const text = JSON.stringify(rows.map((row) => row.children.map((node) => node.textContent)));
    expect(text).not.toContain(hostile);
    expect(text).not.toContain("secret");
    expect(text).toContain("VERIFIED 2");
    expect(text).not.toContain("REVIEW -1");
    expect(h.requests.every((path) => !path.includes("private.example"))).toBe(true);
  });

  it("opens a saved QA result read-only, retains the selected result across live polling and returns to current", async () => {
    const h = harness();
    await h.flush();
    await h.clickRow(OLD_ID);
    expect(h.requests).toContain("/api/jobs/" + OLD_ID);
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    expect(h.get("history-view-note").hidden).toBe(false);
    expect(h.get("history-back-live").hidden).toBe(false);
    expect(h.get("qa-verified").textContent).toBe("2");
    expect(h.get("qa-accept").hidden).toBe(true);
    expect(h.get("cancel").hidden).toBe(true);
    expect(h.get("start").disabled).toBe(true);
    const requestCount = h.requests.length;
    await h.dispatch("cancel", "click");
    await h.dispatch("qa-accept", "click");
    await h.dispatch("project-accept", "click");
    await h.dispatch("route-health-accept", "click");
    await h.dispatch("route-health-retry", "click");
    expect(h.requests).toHaveLength(requestCount);
    expect(h.get("run-message").textContent).not.toContain("PRIVATE");
    expect(h.get("run-message").textContent).not.toContain("private.example");
    expect(h.get("history-list").children[0]?.attributes.get("aria-current")).toBe("true");
    h.server.live = { id: LIVE_ID, type: "qa", state: "completed",
      qa: { status: "REVIEW_REQUIRED", summary: { verified: 0, review: 3, untested: 1 } },
      message: "Current scan completed" };
    await h.poll();
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    expect(h.get("qa-verified").textContent).toBe("2");
    expect(h.get("start").disabled).toBe(true); // Historical controls cannot influence the live scan.
    await h.dispatch("history-back-live", "click");
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("history-back-live").hidden).toBe(true);
    expect(h.get("start").disabled).toBe(false);
    expect(h.get("qa-verified").textContent).toBe("0");
    expect(h.get("run-message").textContent).toBe("Current scan completed");
    expect(h.get("history-list").children[0]?.attributes.get("aria-current")).toBe("false");
  });

  it("handles history and saved-detail API failures without interrupting the current scan", async () => {
    const h = harness();
    await h.flush();
    h.server.jobOk = false;
    await h.clickRow(OLD_ID);
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("scan-status").dataset["state"]).toBe("running");
    expect(h.get("history-status").textContent).toContain("unavailable in this session");
    h.server.historyOk = false;
    await h.dispatch("history-refresh", "click");
    expect(h.get("history-status").textContent).toContain("Recent runs unavailable");
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("cancel").hidden).toBe(false);
    expect(h.get("history-list").children).toHaveLength(1);
  });

  it("rejects malformed history payloads and mismatched saved result identifiers", async () => {
    const h = harness();
    await h.flush();
    h.server.historySchema = "unexpected";
    await h.dispatch("history-refresh", "click");
    expect(h.get("history-status").textContent).toContain("unavailable");
    h.server.historySchema = "tvdoctor.local-history/v1";
    await h.dispatch("history-refresh", "click");
    h.server.jobs.set(OLD_ID, { id: ANOTHER_ID, type: "qa", state: "completed" });
    await h.clickRow(OLD_ID);
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("history-back-live").hidden).toBe(true);
    expect(h.get("history-status").textContent).toContain("unavailable");
  });

  it("ignores a delayed historical response when Back to live/current was pressed first", async () => {
    const h = harness();
    await h.flush();
    await h.clickRow(OLD_ID);
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    h.server.rows = [entry(ANOTHER_ID), entry(OLD_ID)];
    h.server.jobs.set(ANOTHER_ID, { id: ANOTHER_ID, type: "qa", state: "completed",
      qa: { status: "ACTION_REQUIRED", summary: { verified: 9, review: 0, untested: 0 } } });
    await h.dispatch("history-refresh", "click");
    let release!: () => void;
    h.server.jobHold = new Promise<void>((resolve) => { release = resolve; });
    await h.clickRow(ANOTHER_ID);
    await h.dispatch("history-back-live", "click");
    expect(h.get("results-heading").textContent).toBe("Latest result");
    release();
    await h.flush();
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("history-back-live").hidden).toBe(true);
    expect(h.get("qa-verified").textContent).not.toBe("9");
  });

  it("offers only the captured original's source-backed private config download URL", async () => {
    const h = harness();
    await h.flush();
    const original = {
      id: LIVE_ID, type: "route-health", state: "completed",
      routeHealth: { status: "VERIFIED_ORIGINAL", originalSha256: "a".repeat(64),
        acceptReady: true, links: { original: "/reports/" + LIVE_ID + "/original.json" },
        configDownloadUrl: "/api/route-health/" + LIVE_ID + "/config" },
    };
    h.server.live = original;
    await h.poll();
    const config = h.get("report-links").children.find((node) => node.href.includes("/config"));
    expect(config?.href).toBe("/api/route-health/" + LIVE_ID + "/config");
    expect(config?.attributes.get("download")).toBe("tvdoctor.route-health.json");
    expect(config?.textContent).toContain("contains route URL");
    expect(h.html).toContain("do not share it without checking its contents");
    for (const forged of ["https://evil.example/a", "javascript:alert(1)",
      "/api/route-health/" + OLD_ID + "/config",
      "/api/route-health/" + LIVE_ID + "/config?url=secret",
      "/api/route-health/" + LIVE_ID + "/../config"]) {
      h.server.live = { ...original, routeHealth: { ...original.routeHealth,
        configDownloadUrl: forged } };
      await h.poll();
      expect(h.get("report-links").children.some((node) => node.href.includes("/config"))).toBe(false);
    }
    h.server.live = { ...original, routeHealth: { ...original.routeHealth,
      status: "INCONCLUSIVE", configDownloadUrl: "/api/route-health/" + LIVE_ID + "/config" } };
    await h.poll();
    expect(h.get("report-links").children.some((node) => node.href.includes("/config"))).toBe(false);
  });
});
