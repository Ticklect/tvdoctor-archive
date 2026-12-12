import { createHash, webcrypto } from "node:crypto";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderLocalUiPage } from "../src/local-ui-page.js";

const PIN = "a".repeat(64);
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const ORIGINAL_ID = "22222222-2222-4222-8222-222222222222";

class Node {
  readonly children: Node[] = [];
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly dataset: Record<string, string> = {};
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  className = "";
  id = "";
  tag = "";
  type = "";
  value = "";
  textContent = "";
  href = "";
  hidden = false;
  checked = false;
  disabled = false;
  required = false;
  parent?: Node;

  appendChild(node: Node): Node { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...nodes: Node[]): void {
    this.children.splice(0);
    nodes.forEach((node) => this.appendChild(node));
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  addEventListener(name: string, listener: (...args: unknown[]) => unknown): void {
    this.listeners.set(name, listener);
  }
  setAttribute(): void { /* fake element */ }
  removeAttribute(): void { /* fake element */ }
  pause(): void { /* fake media element */ }
  querySelectorAll(selector: string): Node[] {
    const matches = (node: Node) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2)
        : node.tag === selector;
    const result: Node[] = [];
    const walk = (node: Node) => {
      for (const child of node.children) {
        if (matches(child)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] ?? null; }
}

interface Request {
  readonly url: string;
  readonly options: Record<string, unknown>;
}

function harness(response: (request: Request) => Record<string, unknown> = () => ({
  id: JOB_ID, state: "running", type: "route-health",
}), responseStatus: (request: Request) => number = () => 200, cryptoAvailable = true) {
  const page = renderLocalUiPage("csrf-route", true, true, true);
  const script = /<script nonce="csrf-route">([\s\S]*?)<\/script>/u.exec(page)?.[1];
  if (!script) throw new Error("Missing local dashboard JS");
  const nodes = new Map<string, Node>();
  const get = (id: string): Node => {
    let node = nodes.get(id);
    if (!node) { node = new Node(); nodes.set(id, node); }
    return node;
  };
  get("workflow-qa").checked = false;
  get("workflow-project").checked = false;
  get("workflow-legacy").checked = false;
  get("workflow-route-health").checked = true;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "standard";
  get("target").value = "https://www.example.org/";
  get("route-health-path").value = "/help/missing";
  get("route-health-heading").value = "Help articles";
  get("route-health-sha").value = PIN;
  get("route-health-authorized").checked = true;
  const sent: Request[] = [];
  const document = {
    getElementById: get,
    querySelector: () => ({ content: "csrf-route" }),
    createElement: (tag: string) => {
      const node = new Node();
      node.tag = tag;
      node.type = tag;
      return node;
    },
  };
  new Script(script.replace("void refresh();", ""), { filename: "tvdoctor-dashboard-inline.js" })
    .runInNewContext({ document, URL, TextEncoder, crypto: cryptoAvailable ? webcrypto : undefined,
      setInterval: () => 0,
      fetch: async (url: string, options?: Record<string, unknown>) => {
        const call = { url, options: options || {} };
        sent.push(call);
        const status = responseStatus(call);
        return { ok: status >= 200 && status < 300, status, json: async () => response(call) };
      },
    });
  const dispatch = async (id: string, event: string, ...args: unknown[]): Promise<unknown> =>
    await get(id).listeners.get(event)?.(...args);
  const submit = async (): Promise<unknown> => await dispatch("scan-form", "submit", {
    preventDefault: () => undefined,
  });
  return { page, sent, get, submit, dispatch };
}

describe("local public route repair dashboard", () => {
  it("renders a fourth workflow only when supported, with specific public and evidence requirements", () => {
    const basic = renderLocalUiPage("csrf-route", true, true);
    expect(basic).not.toContain('id="workflow-route-health" type="radio" name="workflow" value="route-health">');
    const html = renderLocalUiPage("csrf-route", true, true, true);
    expect(html).toContain("Public route repair");
    expect(html).toContain("Capture original 404/410");
    expect(html).toContain("Verify repair and scan fresh");
    expect(html).toContain("Previously known expected MAIN text SHA-256");
    expect(html).toContain("NOT FULL APP SAFE");
    expect(html).toContain("Localhost is recommended");
    expect(html).toContain("real document GET can have side effects");
    expect(html).toContain("Compute SHA-256 locally");
    expect(html).toContain("Plaintext never goes to UIProof or any server");
    expect(html).toContain('id="route-health-authorized" type="checkbox"');
    expect(html).toContain('script nonce="csrf-route"');
    expect(html).not.toMatch(/<script[^>]+src=/u);
  });

  it("requires authorization, canonical public origin, safe route, heading and independently authored hash", async () => {
    const h = harness();
    expect(h.get("route-health-path").required).toBe(true);
    expect(h.get("route-health-authorized").required).toBe(true);
    expect(h.get("scan-mode-field").hidden).toBe(true);
    expect(h.get("start").textContent).toBe("Capture original 404/410");
    h.get("route-health-authorized").checked = false;
    await h.submit();
    expect(h.sent).toHaveLength(0);
    expect(h.get("form-error").textContent).toContain("authorised");
    h.get("route-health-authorized").checked = true;
    for (const input of ["https://www.example.org/private",
      "https://user:secret@www.example.org", "https://www.example.org/?token=secret"] ) {
      h.get("target").value = input;
      await h.submit();
      expect(h.sent).toHaveLength(0);
    }
    h.get("target").value = "http://127.0.0.1:4173";
    for (const path of ["//bad", "/bad?token=s", "/../private", "/bad%2fpath", "/bad#fragment"]) {
      h.get("route-health-path").value = path;
      await h.submit();
      expect(h.sent).toHaveLength(0);
    }
    h.get("route-health-path").value = "/help/missing";
    h.get("route-health-heading").value = " <script>alert(1)</script>";
    await h.submit();
    expect(h.sent).toHaveLength(0);
    h.get("route-health-heading").value = "Help articles";
    h.get("route-health-sha").value = "0".repeat(63) + "G";
    await h.submit();
    expect(h.sent).toHaveLength(0);
    h.get("route-health-sha").value = PIN;
    await h.submit();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe("/api/route-health");
    expect(h.sent[0]?.options["method"]).toBe("POST");
    expect(h.sent[0]?.options["credentials"]).toBe("same-origin");
    expect(h.sent[0]?.options["headers"]).toMatchObject({ "X-TVDoctor-CSRF": "csrf-route" });
    expect(JSON.parse(String(h.sent[0]?.options["body"]))).toEqual({
      baseUrl: "http://127.0.0.1:4173", path: "/help/missing", heading: "Help articles",
      expectedMainTextSha256: PIN, authorized: true,
    });
    expect(JSON.stringify(h.sent)).not.toContain("secret");
  });

  it("computes the source-authored MAIN text fingerprint locally with identical normalisation and never sends plaintext", async () => {
    const h = harness();
    const healthyMain = "  The   Cafe\u0301   Guide \n\nPublic   help  ";
    h.get("route-health-main-text").value = healthyMain;
    h.get("route-health-sha").value = "";
    await h.dispatch("route-health-compute-sha", "click");
    const expected = createHash("sha256").update("The Café Guide Public help").digest("hex");
    expect(h.get("route-health-sha").value).toBe(expected);
    expect(h.get("route-health-main-text").value).toBe("");
    expect(h.get("route-health-compute-status").textContent).toContain("computed locally");
    expect(h.sent).toHaveLength(0);
    await h.submit();
    expect(h.sent).toHaveLength(1);
    expect(JSON.parse(String(h.sent[0]?.options["body"]))).toMatchObject({
      expectedMainTextSha256: expected,
    });
    expect(JSON.stringify(h.sent)).not.toContain("Café");
    expect(JSON.stringify(h.sent)).not.toContain("Public help");
  });

  it("retains manual hash entry when Web Crypto is unavailable", async () => {
    const h = harness(undefined, undefined, false);
    h.get("route-health-main-text").value = "Known healthy MAIN content";
    h.get("route-health-sha").value = PIN;
    await h.dispatch("route-health-compute-sha", "click");
    expect(h.get("route-health-sha").value).toBe(PIN);
    expect(h.get("route-health-compute-status").textContent).toContain("Web Crypto is unavailable");
    expect(h.sent).toHaveLength(0);
  });

  it("permits acceptance only after server source-backed readiness and renders every independent stage", async () => {
    let ready = false;
    const h = harness((request) => request.url.endsWith("/accept") ? {
      id: JOB_ID, type: "route-health-accept", state: "completed",
      routeHealthAcceptance: {
        status: "ROUTE_RESTORED", verification: { status: "FIXED" },
        postRegressionVerification: { status: "FIXED" },
        regression: { status: "COMPLETED", verified: 0, review: 2, untested: 3 },
      },
    } : {
      id: JOB_ID, type: "route-health", state: "completed",
      routeHealth: { status: "VERIFIED_ORIGINAL", originalSha256: PIN, acceptReady: ready },
    });
    await h.submit();
    expect(h.get("route-health-summary").hidden).toBe(false);
    expect(h.get("route-health-accept").hidden).toBe(true);
    expect(h.get("route-health-original-pin").textContent).toBe(PIN);
    expect(h.get("route-health-detail").textContent).toContain("does not verify any repair");
    await h.dispatch("route-health-accept", "click");
    expect(h.sent).toHaveLength(1);
    ready = true;
    await h.submit();
    expect(h.get("route-health-accept").hidden).toBe(false);
    await h.dispatch("route-health-accept", "click");
    expect(h.sent[2]?.url).toBe("/api/route-health/" + JOB_ID + "/accept");
    expect(h.sent[2]?.options["body"]).toBeUndefined();
    expect(h.get("route-health-summary").hidden).toBe(true);
    expect(h.get("route-health-accept-summary").hidden).toBe(false);
    expect(h.get("route-health-accept-detail").textContent).toContain("ROUTE RESTORED");
    expect(h.get("route-health-verification-status").textContent).toContain("FIXED");
    expect(h.get("route-health-regression-status").textContent).toContain("COMPLETED");
    expect(h.get("route-health-final-status").textContent).toContain("FIXED");
    expect(h.get("route-health-verified").textContent).toBe("0");
    expect(h.get("route-health-review").textContent).toBe("2");
    expect(h.get("route-health-untested").textContent).toBe("3");
    expect(h.page).toContain("NOT FULL APP SAFE");
  });

  it("fails closed on malformed status/counts/pins and ignores unsafe artifact URLs", async () => {
    const h = harness(() => ({
      id: JOB_ID, type: "route-health", state: "completed", message: "Capture finished.",
      routeHealth: { status: "<script>alert(1)</script>", originalSha256: "<svg onload=alert(1)>",
        acceptReady: true, links: { original: "javascript:alert(1)",
          summary: "//evil.example/steal" } },
    }));
    await h.submit();
    expect(h.get("route-health-original-pin").textContent).toContain("Unavailable");
    expect(h.get("route-health-accept").hidden).toBe(true);
    expect(h.get("scan-status").textContent).toBe("Unknown");
    expect(h.get("report-links").children).toHaveLength(0);
    expect(h.get("route-health-detail").textContent).not.toContain("<script>");
  });

  it("shows an in-progress acceptance honestly and exposes only server-approved local report links", async () => {
    let finished = false;
    const h = harness(() => finished ? {
      id: JOB_ID, type: "route-health-accept", state: "partial",
      routeHealthAcceptance: {
        status: "INCONCLUSIVE", verification: { status: "INCONCLUSIVE" },
        postRegressionVerification: { status: "NOT_RUN" },
        regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 },
        links: { summary: "/reports/" + JOB_ID + "/route-health-accept.json",
          verification: "/reports/" + JOB_ID + "/verification/verification.json",
          regression: "javascript:alert(1)",
          postRegressionVerification: "//other.example/exfiltrate" },
      },
    } : { id: JOB_ID, type: "route-health-accept", state: "running" });
    await h.submit();
    expect(h.get("route-health-accept-summary").hidden).toBe(false);
    expect(h.get("route-health-accept-detail").textContent).toContain("is running");
    expect(h.get("route-health-verification-status").textContent).toContain("Pending");
    expect(h.get("route-health-verified").textContent).toBe("—");
    finished = true;
    await h.submit();
    expect(h.get("route-health-accept-detail").textContent).toContain("INCONCLUSIVE");
    expect(h.get("route-health-verified").textContent).toBe("—");
    expect(h.get("route-health-untested").textContent).toBe("—");
    expect(h.get("report-links").children.map((node) => node.href)).toEqual([
      "/reports/" + JOB_ID + "/route-health-accept.json",
      "/reports/" + JOB_ID + "/verification/verification.json",
    ]);
  });

  it.each([
    ["INCONCLUSIVE", "partial"],
    ["REPRODUCED", "completed"],
    ["NEW_VERIFIED", "completed"],
    ["ERROR", "failed"],
  ])("retries %s after repair using the preserved source UUID, never the acceptance ID", async (status, state) => {
    const h = harness((request) => request.url.endsWith("/accept") ? {
      id: "33333333-3333-4333-8333-333333333333", type: "route-health-accept",
      routeHealthOriginalId: ORIGINAL_ID, state: "running",
    } : {
      id: JOB_ID, type: "route-health-accept", state,
      routeHealthOriginalId: ORIGINAL_ID,
      routeHealthAcceptance: { status,
        verification: { status: "INCONCLUSIVE" },
        postRegressionVerification: { status: "NOT_RUN" },
        regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 },
      },
    });
    await h.submit();
    expect(h.get("route-health-retry").hidden).toBe(false);
    expect(h.get("route-health-retry").disabled).toBe(false);
    expect(h.get("route-health-retry-guidance").textContent).toContain("same pinned original");
    await h.dispatch("route-health-retry", "click");
    expect(h.sent[1]?.url).toBe("/api/route-health/" + ORIGINAL_ID + "/accept");
    expect(h.sent[1]?.options["method"]).toBe("POST");
    expect(h.sent[1]?.options["credentials"]).toBe("same-origin");
    expect(h.sent[1]?.options["headers"]).toMatchObject({ "X-TVDoctor-CSRF": "csrf-route" });
    expect(h.sent[1]?.options["body"]).toBeUndefined();
    expect(h.sent[1]?.url).not.toContain(JOB_ID);
    expect(h.get("route-health-retry").hidden).toBe(true);
    await h.dispatch("route-health-retry", "click");
    expect(h.sent).toHaveLength(2);
  });

  it("hides retry for success, running jobs, missing source, malformed source and unrelated jobs", async () => {
    const cases: [string, string, string | undefined, string][] = [
      ["INCONCLUSIVE", "running", ORIGINAL_ID, "route-health-accept"],
      ["ROUTE_RESTORED", "completed", ORIGINAL_ID, "route-health-accept"],
      ["INCONCLUSIVE", "partial", undefined, "route-health-accept"],
      ["REPRODUCED", "completed", JOB_ID + "/../../api/qa", "route-health-accept"],
      ["NEW_VERIFIED", "completed", "javascript:alert(1)", "route-health-accept"],
      ["INCONCLUSIVE", "completed", ORIGINAL_ID, "route-health"],
    ];
    for (const [status, state, source, type] of cases) {
      const h = harness(() => ({ id: JOB_ID, type, state,
        ...(source === undefined ? {} : { routeHealthOriginalId: source }),
        routeHealthAcceptance: { status, verification: { status: "NOT_RUN" },
          postRegressionVerification: { status: "NOT_RUN" },
          regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 } },
      }));
      await h.submit();
      expect(h.get("route-health-retry").hidden, `${status}:${state}:${source}:${type}`).toBe(true);
      await h.dispatch("route-health-retry", "click");
      expect(h.sent).toHaveLength(1);
      if (type === "route-health-accept" && state !== "running" && status !== "ROUTE_RESTORED") {
        expect(h.get("route-health-retry-guidance").textContent).toContain("missing or invalid");
      }
    }
  });

  it("displays safe HTTP 409 guidance and keeps the source retryable if the server rejects stale evidence", async () => {
    const h = harness(() => ({
      id: JOB_ID, type: "route-health-accept", state: "failed", routeHealthOriginalId: ORIGINAL_ID,
      routeHealthAcceptance: { status: "ERROR", verification: { status: "NOT_RUN" },
        postRegressionVerification: { status: "NOT_RUN" },
        regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0 } },
    }), (request) => request.url.endsWith("/accept") ? 409 : 200);
    await h.submit();
    await h.dispatch("route-health-retry", "click");
    expect(h.sent[1]?.url).toBe("/api/route-health/" + ORIGINAL_ID + "/accept");
    expect(h.get("route-health-retry-error").textContent).toContain("original evidence or configuration");
    expect(h.get("route-health-retry").hidden).toBe(false);
    expect(h.get("route-health-retry").disabled).toBe(false);
    expect(JSON.stringify(h.sent)).not.toContain("originalPath");
  });
});
