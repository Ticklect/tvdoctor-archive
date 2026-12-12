import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderLocalUiPage } from "../src/local-ui-page.js";

const SHA = "a".repeat(64);
const ORIGINAL = "11111111-1111-4111-8111-111111111111";
const ACCEPT = "22222222-2222-4222-8222-222222222222";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  tag = "";
  type = "";
  className = "";
  textContent = "";
  value = "";
  href = "";
  rel = "";
  hidden = false;
  disabled = false;
  checked = false;
  required = false;
  focused = false;
  parent?: FakeNode;
  appendChild(node: FakeNode): FakeNode { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...items: FakeNode[]): void {
    this.children.splice(0);
    items.forEach((item) => this.appendChild(item));
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  addEventListener(name: string, handler: (...args: unknown[]) => unknown): void {
    this.listeners.set(name, handler);
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  focus(): void { this.focused = true; }
  pause(): void { /* no real browser */ }
  querySelectorAll(selector: string): FakeNode[] {
    const matches = (node: FakeNode) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2) : node.tag === selector;
    const result: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (matches(child)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] ?? null; }
}

interface Request { readonly url: string; readonly options: Record<string, unknown> }
type Job = Record<string, unknown>;
const original = (ready = true): Job => ({
  id: ORIGINAL, type: "spa-route-health", state: "completed",
  spaRouteHealth: { status: "VERIFIED_ORIGINAL", originalSha256: SHA, acceptReady: ready,
    links: { original: "/reports/" + ORIGINAL + "/original.json" },
    configDownloadUrl: "/api/spa-route-health/" + ORIGINAL + "/config" },
});
const acceptance = (status = "INCONCLUSIVE", state = "completed",
  override: Record<string, unknown> = {}): Job => ({
  id: ACCEPT, type: "spa-route-health-accept", state, spaRouteHealthOriginalId: ORIGINAL,
  spaRouteHealthAcceptance: {
    status, originalSha256: SHA,
    verification: { status: "INCONCLUSIVE" },
    postRegressionVerification: { status: "NOT_RUN" },
    regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 }, ...override,
  },
});

function harness(response: (request: Request) => Job = (request) => request.url.endsWith("/accept")
  ? acceptance("INCONCLUSIVE", "running") : original(), status: (request: Request) => number = () => 200) {
  const page = renderLocalUiPage("csrf-spa", true, true, true, true);
  const script = /<script nonce="csrf-spa">([\s\S]*?)<\/script>/u.exec(page)?.[1];
  if (!script) throw new Error("Dashboard script missing");
  const nodes = new Map<string, FakeNode>();
  const get = (id: string): FakeNode => {
    let node = nodes.get(id);
    if (!node) { node = new FakeNode(); nodes.set(id, node); }
    return node;
  };
  get("workflow-qa").checked = false;
  get("workflow-project").checked = false;
  get("workflow-legacy").checked = false;
  get("workflow-route-health").checked = false;
  get("workflow-spa-route-health").checked = true;
  get("target").value = "http://127.0.0.1:4173";
  get("spa-source-path").value = "/help";
  get("spa-destination-path").value = "/help/articles";
  get("spa-link-name").value = "Browse articles";
  get("spa-expected-heading").value = "Help articles";
  get("spa-expected-sha").value = SHA;
  get("spa-route-health-authorized").checked = true;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "quick";
  const document = {
    getElementById: get,
    querySelector: () => ({ content: "csrf-spa" }),
    createElement: (tag: string) => {
      const node = new FakeNode(); node.tag = tag; node.type = tag; return node;
    },
  };
  const sent: Request[] = [];
  const scheduled: (() => unknown)[] = [];
  new Script(script.replace("void refresh();", ""), { filename: "local-ui-spa-route-health-inline.js" })
    .runInNewContext({ document, URL, Date,
      setInterval: (callback: () => unknown) => { scheduled.push(callback); return 1; },
      fetch: async (url: string, options?: Record<string, unknown>) => {
        const request = { url, options: options || {} };
        sent.push(request);
        const code = status(request);
        return { ok: code >= 200 && code < 300, status: code, json: async () => response(request) };
      },
    });
  const dispatch = async (id: string, event: string, ...params: unknown[]): Promise<unknown> =>
    await get(id).listeners.get(event)?.(...params);
  const submit = async (): Promise<unknown> => await dispatch("scan-form", "submit", {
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

describe("SPA route-content repair in local dashboard", () => {
  it("exposes a fifth separate available workflow without changing the earlier public route workflow", () => {
    const old = renderLocalUiPage("csrf-spa", true, true, true);
    expect(old).toContain('id="workflow-spa-route-health" type="radio" name="workflow" value="spa-route-health" hidden disabled');
    const both = renderLocalUiPage("csrf-spa", true, true, true, true);
    expect(both).toContain("SPA route-content repair");
    expect(both).toContain("Public route repair");
    expect(both).toContain('id="spa-route-health-options"');
    expect(both).toContain('id="spa-source-path"');
    expect(both).toContain('id="spa-destination-path"');
    expect(both).toContain('id="spa-link-name"');
    expect(both).toContain('id="spa-expected-heading"');
    expect(both).toContain('id="spa-expected-sha"');
    expect(both).toContain("Intentional empty pages, loading and delayed hydration");
    expect(both).toContain("even GET or link activation may have side effects");
    expect(both).toContain("REVIEW is not FIXED");
    expect(both).not.toMatch(/<script[^>]+src=/u);
  });

  it("requires opt-in and exact source/destination/link/heading/authored hash and submits only allowed fields", async () => {
    const h = harness();
    for (const id of ["spa-source-path", "spa-destination-path", "spa-link-name",
      "spa-expected-heading", "spa-expected-sha", "spa-route-health-authorized"]) {
      expect(h.get(id).required).toBe(true);
    }
    expect(h.get("route-health-path").required).toBe(false);
    expect(h.get("scan-mode-field").hidden).toBe(true);
    expect(h.page).toContain('id="spa-source-path" type="text" maxlength="512" placeholder="/help" autocomplete="off" spellcheck="false" aria-describedby="spa-source-help"');
    expect(h.page).toContain('id="spa-expected-sha" type="text" maxlength="64" minlength="64" pattern="[0-9a-f]{64}"');
    expect(h.page).toContain('id="form-error" class="error" role="alert" tabindex="-1"');
    h.get("spa-route-health-authorized").checked = false;
    await h.submit();
    expect(h.sent).toHaveLength(0);
    expect(h.get("form-error").focused).toBe(true);
    h.get("spa-route-health-authorized").checked = true;
    for (const [id, value] of [
      ["spa-source-path", "/api/delete"], ["spa-destination-path", "/help?token=secret"],
      ["spa-destination-path", "/help"], ["spa-link-name", "<script>"],
      ["spa-link-name", "Confirm delete"], ["spa-link-name", "Download report"],
      ["spa-link-name", "help@private.example"], ["spa-link-name", "www.example.org"],
      ["spa-expected-heading", "bad\nname"], ["spa-expected-heading", "token=password"],
      ["spa-expected-sha", "f".repeat(63) + "G"],
    ] as const) {
      const field = h.get(id);
      const originalValue = field.value;
      field.value = value;
      await h.submit();
      expect(h.sent).toHaveLength(0);
      field.value = originalValue;
    }
    const target = h.get("target");
    const originalTarget = target.value;
    target.value = "http://user:secret@127.0.0.1:4173";
    await h.submit();
    expect(h.sent).toHaveLength(0);
    target.value = originalTarget;
    await h.submit();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("/api/spa-route-health");
    expect(h.sent[0]?.options["method"]).toBe("POST");
    expect(h.sent[0]?.options["credentials"]).toBe("same-origin");
    expect(h.sent[0]?.options["headers"]).toMatchObject({ "X-TVDoctor-CSRF": "csrf-spa" });
    expect(JSON.parse(String(h.sent[0]?.options["body"]))).toEqual({
      baseUrl: "http://127.0.0.1:4173", sourcePath: "/help", destinationPath: "/help/articles",
      linkName: "Browse articles", heading: "Help articles", expectedMainTextSha256: SHA, authorized: true,
    });
    expect(JSON.stringify(h.sent)).not.toContain("user:secret");
  });

  it("gates original acceptance on server proof and allows only exact session-owned private links", async () => {
    let ready = false;
    const h = harness(() => original(ready));
    await h.submit();
    expect(h.get("spa-route-health-accept").hidden).toBe(true);
    expect(h.get("spa-route-health-original-pin").textContent).toBe(SHA);
    await h.dispatch("spa-route-health-accept", "click");
    expect(h.sent).toHaveLength(1);
    ready = true;
    await h.submit();
    expect(h.get("spa-route-health-accept").hidden).toBe(false);
    expect(h.get("report-links").children.map((node) => node.href)).toEqual([
      "/reports/" + ORIGINAL + "/original.json",
      "/api/spa-route-health/" + ORIGINAL + "/config",
    ]);
    expect(h.get("report-links").children[1]?.attributes.get("download"))
      .toBe("tvdoctor.spa-route-health.json");
    expect(h.get("spa-route-health-detail").textContent).toContain("not that it was defective or is now fixed");
  });

  it("POSTs bodyless acceptance against the original capture, and never automatically re-captures", async () => {
    const h = harness();
    await h.submit();
    await h.dispatch("spa-route-health-accept", "click");
    expect(h.sent[1]?.url).toBe("/api/spa-route-health/" + ORIGINAL + "/accept");
    expect(h.sent[1]?.options["method"]).toBe("POST");
    expect(h.sent[1]?.options["body"]).toBeUndefined();
    expect(h.get("spa-route-health-summary").hidden).toBe(true);
    expect(h.get("spa-route-health-accept-summary").hidden).toBe(false);
    expect(h.get("spa-route-health-accept-detail").textContent).toContain("Acceptance underway");
  });

  it("requires two independent positive confirmations plus complete zero-VERIFIED QA before restored verdict", async () => {
    const h = harness(() => acceptance("ROUTE_CONTENT_RESTORED", "completed", {
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "NOT_RUN" },
      regression: { status: "COMPLETED", verified: 0, review: 2, untested: 1 },
    }));
    await h.submit();
    expect(h.get("spa-route-health-accept-detail").textContent).toContain("No FIXED verdict");
    expect(h.get("scan-status").textContent).toBe("INCONCLUSIVE");
    expect(h.get("scan-status").dataset["qaStatus"]).toBe("INCONCLUSIVE");
    expect(h.get("spa-route-health-final-status").textContent).toContain("NOT RUN");
    const good = harness(() => acceptance("ROUTE_CONTENT_RESTORED", "completed", {
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "ROUTE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0, review: 2, untested: 1 },
    }));
    await good.submit();
    expect(good.get("spa-route-health-accept-detail").textContent).toContain("ROUTE CONTENT RESTORED");
    expect(good.get("scan-status").textContent).toBe("ROUTE CONTENT RESTORED");
    expect(good.get("spa-route-health-verified").textContent).toBe("0");
    expect(good.get("spa-route-health-review").textContent).toBe("2");
    expect(good.page).toContain("NOT FULL APP SAFE");
  });

  it("safely rejects malicious status, original SHA, report links and source ID", async () => {
    const malicious = "<img src=x onerror=alert(1)> https://private.example/?token=s";
    const h = harness(() => ({ id: ORIGINAL, type: "spa-route-health", state: "completed",
      message: undefined, spaRouteHealth: { status: malicious, originalSha256: malicious,
        acceptReady: true, configDownloadUrl: "/api/spa-route-health/" + ACCEPT + "/config",
        links: { original: "https://private.example/report" } },
    }));
    await h.submit();
    expect(h.get("spa-route-health-accept").hidden).toBe(true);
    expect(h.get("report-links").children).toHaveLength(0);
    expect(h.get("spa-route-health-original-pin").textContent).not.toContain(malicious);
    expect(h.get("spa-route-health-detail").textContent).not.toContain(malicious);
    expect(h.get("scan-status").dataset["qaStatus"]).toBe("INCONCLUSIVE");
    expect(h.get("scan-status").textContent).not.toContain(malicious);
    expect(JSON.stringify(h.sent)).not.toContain("private.example");
    const retry = harness(() => ({ ...acceptance("INCONCLUSIVE", "failed"),
      spaRouteHealthOriginalId: "../" + malicious }));
    await retry.submit();
    expect(retry.get("spa-route-health-retry").hidden).toBe(true);
    await retry.dispatch("spa-route-health-retry", "click");
    expect(retry.sent).toHaveLength(1);
  });

  it("offers only exact same-job evidence routes without reflecting private URLs, reasons or app text", async () => {
    const links = {
      summary: "/reports/" + ACCEPT + "/spa-route-health-accept.json",
      verification: "/reports/" + ACCEPT + "/verification/verification.json",
      regression: "/reports/" + ACCEPT + "/regression/qa-summary.json",
      postRegressionVerification: "/reports/" + ACCEPT + "/post-regression-verification/verification.json",
    };
    const legitimate = harness(() => acceptance("INCONCLUSIVE", "completed", { links }));
    await legitimate.submit();
    expect(legitimate.get("report-links").children.map((element) => element.href))
      .toEqual(Object.values(links));
    expect(legitimate.get("report-links").children.every((element) =>
      element.rel === "noopener noreferrer")).toBe(true);
    const hostile = "<svg onload=alert(1)> https://private.example/?secret=1";
    const malicious = harness(() => acceptance("INCONCLUSIVE", "completed", {
      reason: hostile,
      caveat: hostile,
      links: {
        ...links,
        summary: "https://private.example/summary",
        verification: "/reports/" + ORIGINAL + "/verification/verification.json",
        regression: links.regression + "?secret=1",
        postRegressionVerification: "/reports/" + ACCEPT + "/../verification/verification.json",
      },
    }));
    await malicious.submit();
    expect(malicious.get("report-links").children).toHaveLength(0);
    for (const id of ["spa-route-health-accept-detail", "scan-status", "run-message",
      "spa-route-health-verification-status"]) {
      expect(malicious.get(id).textContent).not.toContain(hostile);
      expect(malicious.get(id).textContent).not.toContain("private.example");
    }
    expect(malicious.sent.every((request) => !request.url.includes("private.example"))).toBe(true);
  });

  it("keeps a selected SPA history result read-only during live polling and restores live on Back", async () => {
    const secret = "PRIVATE PAGE COPY https://private.example/secret";
    let current: Job = acceptance("INCONCLUSIVE", "running");
    const past: Job = { ...original(), message: secret };
    const h = harness((request) => {
      if (request.url === "/api/status") return current;
      if (request.url === "/api/history") return {
        schemaVersion: "tvdoctor.local-history/v1",
        jobs: [{ id: ORIGINAL, type: "spa-route-health", state: "completed",
          startedAt: "2026-11-03T22:00:00.000Z", status: "VERIFIED_ORIGINAL" }],
      };
      if (request.url === "/api/jobs/" + ORIGINAL) return past;
      return original();
    });
    await h.poll();
    await h.flush();
    const historyRow = h.get("history-list").children[0];
    expect(historyRow).toBeDefined();
    expect(historyRow?.children[0]?.textContent).toBe("SPA route-content capture");
    await historyRow?.listeners.get("click")?.();
    await h.flush();
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    expect(h.get("spa-route-health-accept").hidden).toBe(true);
    expect(h.get("start").disabled).toBe(true);
    expect(h.get("run-message").textContent).not.toContain(secret);
    const sentBefore = h.sent.length;
    await h.dispatch("spa-route-health-accept", "click");
    expect(h.sent).toHaveLength(sentBefore);
    current = acceptance("ROUTE_CONTENT_RESTORED", "completed", {
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "ROUTE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0, review: 1, untested: 2 },
    });
    await h.poll();
    expect(h.get("results-heading").textContent).toBe("Previous run result");
    expect(h.get("spa-route-health-accept-summary").hidden).toBe(true);
    await h.dispatch("history-back-live", "click");
    expect(h.get("results-heading").textContent).toBe("Latest result");
    expect(h.get("scan-status").textContent).toBe("ROUTE CONTENT RESTORED");
    expect(h.get("spa-route-health-accept-summary").hidden).toBe(false);
    expect(h.get("history-back-live").hidden).toBe(true);
  });

  it("retries a failed acceptance from the original UUID and keeps historical results read-only", async () => {
    const h = harness((request) => request.url.endsWith("/accept") ? acceptance("INCONCLUSIVE", "running")
      : acceptance("INCONCLUSIVE", "failed"));
    await h.submit();
    expect(h.get("spa-route-health-retry").hidden).toBe(false);
    await h.dispatch("spa-route-health-retry", "click");
    expect(h.sent[1]?.url).toBe("/api/spa-route-health/" + ORIGINAL + "/accept");
    expect(h.sent[1]?.url).not.toContain(ACCEPT);
    expect(h.get("spa-route-health-retry").hidden).toBe(true);
  });
});
