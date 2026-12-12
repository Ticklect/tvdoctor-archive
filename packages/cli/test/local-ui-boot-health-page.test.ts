import { createHash, webcrypto } from "node:crypto";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderLocalUiPage } from "../src/local-ui-page.js";

const SHA = "a".repeat(64);
const ORIGINAL = "11111111-1111-4111-8111-111111111111";
const ACCEPT = "22222222-2222-4222-8222-222222222222";

class Node {
  readonly children: Node[] = [];
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  id = "";
  tag = "";
  type = "";
  className = "";
  value = "";
  href = "";
  rel = "";
  textContent = "";
  hidden = false;
  disabled = false;
  required = false;
  checked = false;
  focused = false;
  parent?: Node;
  appendChild(node: Node): Node { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...nodes: Node[]): void {
    this.children.splice(0);
    nodes.forEach((node) => this.appendChild(node));
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  focus(): void { this.focused = true; }
  pause(): void { /* no browser */ }
  addEventListener(kind: string, handler: (...args: unknown[]) => unknown): void {
    this.listeners.set(kind, handler);
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  querySelectorAll(selector: string): Node[] {
    const matches = (node: Node) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2) : node.tag === selector;
    const result: Node[] = [];
    const walk = (node: Node) => {
      node.children.forEach((child) => {
        if (matches(child)) result.push(child);
        walk(child);
      });
    };
    walk(this);
    return result;
  }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] ?? null; }
}

interface Request { readonly url: string; readonly options: Record<string, unknown> }
type Job = Record<string, unknown>;
const original = (ready = true): Job => ({
  id: ORIGINAL, type: "boot-health", state: "completed", message: "PRIVATE https://private.example/access",
  bootHealth: { status: "VERIFIED_ORIGINAL", originalSha256: SHA, acceptReady: ready,
    links: { original: "/reports/" + ORIGINAL + "/original.json" },
    configDownloadUrl: "/api/boot-health/" + ORIGINAL + "/config" },
});
const acceptance = (status = "INCONCLUSIVE", state = "completed",
  override: Record<string, unknown> = {}): Job => ({
  id: ACCEPT, type: "boot-health-accept", state, bootHealthOriginalId: ORIGINAL,
  bootHealthAcceptance: {
    status, reason: null,
    verification: { status: "INCONCLUSIVE" },
    regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 },
    postRegressionVerification: { status: "NOT_RUN" }, ...override,
  },
});

function harness(reply: (request: Request) => Job = () => original(),
  code: (request: Request) => number = () => 200,
  options: { readonly crypto?: boolean } = {}) {
  const page = renderLocalUiPage("csrf-boot", true, true, true, true, true);
  const script = /<script nonce="csrf-boot">([\s\S]*?)<\/script>/u.exec(page)?.[1];
  if (!script) throw new Error("Expected inline dashboard script");
  const nodes = new Map<string, Node>();
  const get = (id: string): Node => {
    let result = nodes.get(id);
    if (!result) { result = new Node(); result.id = id; nodes.set(id, result); }
    return result;
  };
  get("workflow-qa").checked = true;
  get("workflow-legacy").checked = false;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "quick";
  get("target").value = "http://127.0.0.1:4173";
  get("boot-health-path").value = "/dashboard";
  get("boot-health-heading").value = "Dashboard";
  get("boot-health-sha").value = SHA;
  get("boot-health-authorized").checked = true;
  const sent: Request[] = [];
  const scheduled: (() => unknown)[] = [];
  const document = {
    getElementById: get, querySelector: () => ({ content: "csrf-boot" }),
    createElement: (tag: string) => {
      const node = new Node(); node.tag = tag; node.type = tag; return node;
    },
  };
  new Script(script.replace("void refresh();", ""), { filename: "boot-ui-inline.js" }).runInNewContext({
    document, URL, Date, TextEncoder,
    crypto: options.crypto === false ? undefined : webcrypto,
    setInterval: (callback: () => unknown) => { scheduled.push(callback); return 1; },
    fetch: async (url: string, init?: Record<string, unknown>) => {
      const request = { url, options: init || {} };
      sent.push(request);
      const status = code(request);
      return { ok: status >= 200 && status < 300, status, json: async () => reply(request) };
    },
  });
  const dispatch = async (id: string, name: string, ...params: unknown[]): Promise<void> => {
    await get(id).listeners.get(name)?.(...params);
  };
  const submit = async (): Promise<void> => dispatch("scan-form", "submit", {
    preventDefault: () => undefined,
  });
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const poll = async (): Promise<void> => {
    scheduled.forEach((callback) => callback());
    await flush();
  };
  return { page, get, sent, dispatch, submit, poll, flush };
}

describe("problem-first boot-health dashboard", () => {
  it("preserves old five arguments and expert controls while exposing a sixth opt-in workflow", () => {
    const old = renderLocalUiPage("csrf-boot", true, true, true, true);
    expect(old).toContain('id="workflow-boot-health" type="radio" name="workflow" value="boot-health" hidden disabled');
    const fresh = renderLocalUiPage("csrf-boot", true, true, true, true, true);
    expect(fresh).toContain('id="workflow-boot-health" type="radio" name="workflow" value="boot-health"');
    for (const id of ["problem-chooser", "problem-choice-status", "expert-workflows",
      "boot-health-options", "boot-health-path", "boot-health-heading", "boot-health-sha",
      "boot-health-authorized", "boot-health-summary", "boot-health-accept-summary"]) {
      expect(fresh).toContain('id="' + id + '"');
    }
    for (const label of ["Page loads blank", "Broken public page", "Blank after SPA link",
      "General bugs / JavaScript errors", "Multiple routes"]) {
      expect(fresh).toContain(label);
    }
    for (const oldId of ["workflow-qa", "workflow-project", "workflow-legacy",
      "workflow-route-health", "workflow-spa-route-health", "scan-form", "start"]) {
      expect(fresh).toContain('id="' + oldId + '"');
    }
    expect(fresh).toContain("intentional empty state");
    expect(fresh).toContain("hydration/loading delay");
    expect(fresh).toContain("A GET can cause side effects");
    expect(fresh).toContain("role=\"alert\"");
  });

  it("chooses exactly the existing expert workflow for each symptom without network or interaction opt-in", async () => {
    const h = harness();
    const cases = [
      ["boot-health", "workflow-boot-health", "boot-health-options"],
      ["route-health", "workflow-route-health", "route-health-options"],
      ["spa-route-health", "workflow-spa-route-health", "spa-route-health-options"],
      ["qa", "workflow-qa", "qa-options"],
      ["project", "workflow-project", "project-options"],
    ] as const;
    for (const [value, radio, area] of cases) {
      h.get("problem-chooser").value = value;
      await h.dispatch("problem-chooser", "change");
      expect(h.get(radio).checked).toBe(true);
      expect(h.get(area).hidden).toBe(false);
      expect([h.get("workflow-qa"), h.get("workflow-project"), h.get("workflow-legacy"),
        h.get("workflow-route-health"), h.get("workflow-spa-route-health"),
        h.get("workflow-boot-health")].filter((input) => input.checked)).toHaveLength(1);
      expect(h.get("target").focused).toBe(true);
    }
    expect(h.sent).toHaveLength(0);
    expect(h.get("qa-links").checked).toBe(false);
    expect(h.get("explore-spa").checked).toBe(false);
    expect(h.get("problem-choice-status").textContent).toContain("multiple explicit paths");
  });

  it("requires explicit permission and exact canonical authored fields and sends no secrets", async () => {
    const h = harness();
    h.get("problem-chooser").value = "boot-health";
    await h.dispatch("problem-chooser", "change");
    for (const id of ["boot-health-path", "boot-health-heading", "boot-health-sha",
      "boot-health-authorized"]) expect(h.get(id).required).toBe(true);
    expect(h.get("route-health-path").required).toBe(false);
    expect(h.get("spa-source-path").required).toBe(false);
    expect(h.get("scan-mode-field").hidden).toBe(true);
    h.get("boot-health-authorized").checked = false;
    await h.submit();
    expect(h.sent).toHaveLength(0);
    expect(h.get("form-error").focused).toBe(true);
    h.get("boot-health-authorized").checked = true;
    for (const [id, invalid] of [
      ["boot-health-path", "/api/delete"], ["boot-health-path", "/dashboard?secret=1"],
      ["boot-health-path", "/../admin"], ["boot-health-heading", "token=secret"],
      ["boot-health-heading", "<svg/onload=1>"], ["boot-health-sha", "A".repeat(64)],
      ["target", "http://user:password@127.0.0.1:4173"],
    ] as const) {
      const element = h.get(id);
      const previous = element.value;
      element.value = invalid;
      await h.submit();
      expect(h.sent).toHaveLength(0);
      element.value = previous;
    }
    await h.submit();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("/api/boot-health");
    expect(h.sent[0]?.options["method"]).toBe("POST");
    expect(h.sent[0]?.options["credentials"]).toBe("same-origin");
    expect(h.sent[0]?.options["headers"]).toMatchObject({ "X-TVDoctor-CSRF": "csrf-boot" });
    expect(JSON.parse(String(h.sent[0]?.options["body"]))).toEqual({
      authorized: true, baseUrl: "http://127.0.0.1:4173", path: "/dashboard",
      heading: "Dashboard", expectedMainTextSha256: SHA,
    });
    expect(JSON.stringify(h.sent)).not.toContain("password");
  });

  it("computes a local-only normalized MAIN SHA and clears plaintext", async () => {
    const h = harness();
    h.get("boot-health-main-text").value = "  Hello \n  World!  ";
    await h.dispatch("boot-health-compute-sha", "click");
    const expected = createHash("sha256").update("Hello World!").digest("hex");
    expect(h.get("boot-health-sha").value).toBe(expected);
    expect(h.get("boot-health-main-text").value).toBe("");
    expect(h.get("boot-health-compute-status").textContent).toContain("cleared");
    expect(h.sent).toHaveLength(0);
    const absent = harness(undefined, undefined, { crypto: false });
    absent.get("boot-health-main-text").value = "Text";
    await absent.dispatch("boot-health-compute-sha", "click");
    expect(absent.get("boot-health-compute-status").textContent).toContain("unavailable");
  });

  it("gates original-only acceptance and private links on pinned source witness", async () => {
    let ready = false;
    const h = harness(() => original(ready));
    await h.submit();
    expect(h.get("boot-health-accept").hidden).toBe(true);
    expect(h.get("report-links").children).toHaveLength(0);
    ready = true;
    await h.submit();
    expect(h.get("boot-health-summary").hidden).toBe(false);
    expect(h.get("boot-health-accept").hidden).toBe(false);
    expect(h.get("boot-health-original-pin").textContent).toBe(SHA);
    expect(h.get("boot-health-detail").textContent).toContain("not a repaired-state verdict");
    expect(h.get("report-links").children.map((node) => node.href)).toEqual([
      "/reports/" + ORIGINAL + "/original.json",
      "/api/boot-health/" + ORIGINAL + "/config",
    ]);
    expect(h.get("report-links").children[1]?.attributes.get("download")).toBe("tvdoctor.boot-health.json");
    expect(h.get("run-message").textContent).not.toContain("private.example");
  });

  it("sends a bodyless exact-original accept, supports safe retry and rejects forged source ids", async () => {
    const h = harness((request) => request.url.endsWith("/accept")
      ? acceptance("INCONCLUSIVE", "running") : original());
    await h.submit();
    await h.dispatch("boot-health-accept", "click");
    expect(h.sent[1]?.url).toBe("/api/boot-health/" + ORIGINAL + "/accept");
    expect(h.sent[1]?.options["method"]).toBe("POST");
    expect(h.sent[1]?.options["body"]).toBeUndefined();
    expect(h.get("boot-health-accept-summary").hidden).toBe(false);
    expect(h.get("boot-health-accept-detail").textContent).toContain("Acceptance in progress");
    const retry = harness((request) => request.url.endsWith("/accept")
      ? acceptance("INCONCLUSIVE", "running") : acceptance("INCONCLUSIVE", "failed"));
    await retry.submit();
    expect(retry.get("boot-health-retry").hidden).toBe(false);
    await retry.dispatch("boot-health-retry", "click");
    expect(retry.sent[1]?.url).toBe("/api/boot-health/" + ORIGINAL + "/accept");
    const forged = harness(() => ({ ...acceptance("INCONCLUSIVE", "failed"),
      bootHealthOriginalId: "../" + ORIGINAL }));
    await forged.submit();
    expect(forged.get("boot-health-retry").hidden).toBe(true);
    await forged.dispatch("boot-health-retry", "click");
    expect(forged.sent).toHaveLength(1);
  });

  it("never labels a partial or forged success FIXED; restores only both checks plus completed fresh QA", async () => {
    const incomplete = harness(() => acceptance("PAGE_CONTENT_RESTORED", "completed", {
      verification: { status: "PAGE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "NOT_RUN" },
      regression: { status: "COMPLETED", verified: 0, review: 2, untested: 1 },
    }));
    await incomplete.submit();
    expect(incomplete.get("scan-status").textContent).toBe("INCONCLUSIVE");
    expect(incomplete.get("scan-status").dataset["qaStatus"]).toBe("INCONCLUSIVE");
    expect(incomplete.get("boot-health-accept-detail").textContent).toContain("never certifies FIXED");
    const badRegression = harness(() => acceptance("PAGE_CONTENT_RESTORED", "completed", {
      verification: { status: "PAGE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "PAGE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 1, review: 0, untested: 0 },
    }));
    await badRegression.submit();
    expect(badRegression.get("scan-status").textContent).toBe("INCONCLUSIVE");
    const complete = harness(() => acceptance("PAGE_CONTENT_RESTORED", "completed", {
      verification: { status: "PAGE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "PAGE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0, review: 4, untested: 2 },
    }));
    await complete.submit();
    expect(complete.get("scan-status").textContent).toBe("PAGE CONTENT RESTORED");
    expect(complete.get("boot-health-accept-detail").textContent).toContain("two independent checks");
    expect(complete.get("boot-health-review").textContent).toBe("4");
    expect(complete.get("boot-health-untested").textContent).toBe("2");
    expect(complete.page).toContain("NOT FULL APP SAFE");
  });

  it("does not reflect hostile app-authored text, URLs, status or cross-job evidence links", async () => {
    const malicious = "<img src=x onerror=alert(1)> https://private.example/?password=1";
    const h = harness(() => ({ id: ORIGINAL, type: "boot-health", state: "completed", message: malicious,
      bootHealth: { status: malicious, originalSha256: malicious, acceptReady: true,
        links: { original: "https://private.example/evidence" },
        configDownloadUrl: "/api/boot-health/" + ACCEPT + "/config" } }));
    await h.submit();
    expect(h.get("boot-health-accept").hidden).toBe(true);
    expect(h.get("report-links").children).toHaveLength(0);
    for (const id of ["scan-status", "run-message", "boot-health-detail", "boot-health-original-pin"]) {
      expect(h.get(id).textContent).not.toContain(malicious);
      expect(h.get(id).textContent).not.toContain("private.example");
    }
    const result = harness(() => acceptance("INCONCLUSIVE", "completed", {
      reason: malicious,
      links: { summary: "/reports/" + ORIGINAL + "/boot-health-accept.json",
        verification: "https://private.example/other",
        regression: "/reports/" + ACCEPT + "/regression/qa-summary.json?token=secret" },
    }));
    await result.submit();
    expect(result.get("report-links").children).toHaveLength(0);
    expect(result.get("boot-health-accept-detail").textContent).not.toContain(malicious);
  });

  it("preserves read-only boot result history while a live scan advances", async () => {
    let current: Job = acceptance("INCONCLUSIVE", "running");
    const h = harness((request) => {
      if (request.url === "/api/status") return current;
      if (request.url === "/api/history") return {
        schemaVersion: "tvdoctor.local-history/v1",
        jobs: [{ id: ORIGINAL, type: "boot-health", state: "completed",
          startedAt: "2026-11-03T22:00:00.000Z", status: "VERIFIED_ORIGINAL" }],
      };
      if (request.url === "/api/jobs/" + ORIGINAL) return original();
      return original();
    });
    await h.poll();
    const row = h.get("history-list").children[0];
    expect(row?.children[0]?.textContent).toBe("Initial blank-page capture");
    await row?.listeners.get("click")?.();
    await h.flush();
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    expect(h.get("boot-health-accept").hidden).toBe(true);
    const before = h.sent.length;
    await h.dispatch("boot-health-accept", "click");
    expect(h.sent).toHaveLength(before);
    current = acceptance("PAGE_CONTENT_RESTORED", "completed", {
      verification: { status: "PAGE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "PAGE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0, review: 1, untested: 1 },
    });
    await h.poll();
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    await h.dispatch("history-back-live", "click");
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("scan-status").textContent).toBe("PAGE CONTENT RESTORED");
    expect(h.get("boot-health-accept-summary").hidden).toBe(false);
  });
});
