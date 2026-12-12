import { describe, expect, it } from "vitest";
import { Script } from "node:vm";

import { renderLocalUiPage } from "../src/local-ui-page.js";

type Handler = (...args: unknown[]) => unknown;
class NodeStub {
  readonly children: NodeStub[] = [];
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Handler>();
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  className = "";
  textContent = "";
  value = "";
  id = "";
  type = "";
  hidden = false;
  disabled = false;
  checked = false;
  required = false;
  href = "";
  rel = "";
  maxLength = 0;
  private parent: NodeStub | undefined;
  appendChild(child: NodeStub): NodeStub { child.parent = this; this.children.push(child); return child; }
  replaceChildren(...children: NodeStub[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children.splice(0, this.children.length);
    for (const child of children) this.appendChild(child);
  }
  remove(): void {
    const parent = this.parent;
    if (parent) {
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
    }
    this.parent = undefined;
  }
  addEventListener(type: string, handler: Handler): void { this.listeners.set(type, handler); }
  setAttribute(): void { /* inert DOM facade */ }
  removeAttribute(): void { /* inert DOM facade */ }
  pause(): void { /* inert DOM facade */ }
  load(): void { /* inert DOM facade */ }
  querySelectorAll(selector: string): NodeStub[] {
    const matches: NodeStub[] = [];
    const matchesSelector = (node: NodeStub) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2)
        : node.type === selector || (selector === "strong" && node.className === "strong");
    const visit = (node: NodeStub): void => {
      for (const child of node.children) {
        if (matchesSelector(child)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
  querySelector(selector: string): NodeStub | null { return this.querySelectorAll(selector)[0] ?? null; }
}

function projectHarness() {
  const html = renderLocalUiPage("testnonce", true, true);
  const source = /<script nonce="testnonce">([\s\S]*?)<\/script>/u.exec(html)?.[1];
  if (!source) throw new Error("Missing dashboard script.");
  const nodes = new Map<string, NodeStub>();
  const get = (id: string) => {
    let node = nodes.get(id);
    if (!node) { node = new NodeStub(); nodes.set(id, node); }
    return node;
  };
  get("workflow-qa").checked = true;
  get("workflow-project").checked = false;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "standard";
  get("target").value = "http://localhost:3000/";
  get("project-fail-on").value = "any";
  get("project-interactions").checked = false;
  const requests: { path: string; options: Record<string, unknown> }[] = [];
  const doc = {
    getElementById: get,
    querySelector: () => ({ content: "testnonce" }),
    createElement: (tag: string) => {
      const node = new NodeStub();
      node.type = tag;
      if (tag === "strong") node.className = "strong";
      return node;
    },
  };
  const scope: {
    document: typeof doc;
    URL: typeof URL;
    fetch: (path: string, options: Record<string, unknown>) => Promise<unknown>;
    setInterval: () => number;
    renderForTest?: (value: unknown) => void;
  } = {
    document: doc, URL,
    fetch: async (path, options) => {
      requests.push({ path, options });
      return { ok: true, json: async () => ({ type: "project", state: "running" }) };
    },
    setInterval: () => 1,
  };
  new Script(source.replace("void refresh();", "globalThis.renderForTest = render;")).runInNewContext(scope);
  return { html, source, get, scope, requests,
    dispatch: (id: string, event: string, arg?: unknown) => {
      const handler = get(id).listeners.get(event);
      if (!handler) throw new Error(`Missing ${event} handler on ${id}`);
      return handler(arg);
    },
  };
}

describe("local project QA page", () => {
  it("selects project mode without affecting the existing QA and legacy choices", () => {
    const h = projectHarness();
    expect(h.html).toContain('value="project"');
    expect(h.html).toContain("Project QA · multiple routes");
    expect(h.html).toContain("I am authorised to test every route");
    expect(h.html).not.toContain('type="password"');
    expect(() => new Script(h.source)).not.toThrow();
    h.get("workflow-qa").checked = false;
    h.get("workflow-project").checked = true;
    h.dispatch("workflow-project", "change");
    expect(h.get("project-options").hidden).toBe(false);
    expect(h.get("qa-options").hidden).toBe(true);
    expect(h.get("legacy-options").hidden).toBe(true);
    expect(h.get("project-authorized").required).toBe(true);
    expect(h.get("start").textContent).toBe("Run project QA");
    h.get("workflow-project").checked = false;
    h.get("workflow-qa").checked = true;
    h.dispatch("workflow-qa", "change");
    expect(h.get("project-options").hidden).toBe(true);
    expect(h.get("qa-options").hidden).toBe(false);
    h.get("workflow-qa").checked = false;
    h.get("workflow-legacy").checked = true;
    h.dispatch("workflow-legacy", "change");
    expect(h.get("legacy-options").hidden).toBe(false);
  });

  it("enforces explicit authorization, safe route names, path limits, and only sends environment variable names", async () => {
    const h = projectHarness();
    h.get("workflow-qa").checked = false;
    h.get("workflow-project").checked = true;
    h.dispatch("workflow-project", "change");
    const submit = async () => await h.dispatch("scan-form", "submit", { preventDefault: () => undefined });
    await submit();
    expect(h.requests).toHaveLength(0);
    expect(h.get("project-route-error").textContent).toContain("permission");
    h.get("project-authorized").checked = true;
    const first = h.get("project-route-editor").querySelector(".project-route");
    if (!first) throw new Error("No default route");
    const name = first.querySelector('[data-field="journeyEnv"]');
    if (!name) throw new Error("Missing journey environment field");
    name.value = "C:\\secret\\passwords.json";
    await submit();
    expect(h.requests).toHaveLength(0);
    name.value = "TVDOCTOR_JOURNEY_SIGNIN";
    const readyRole = first.querySelector('[data-field="authReadyRole"]');
    const readyName = first.querySelector('[data-field="authReadyName"]');
    if (!readyRole || !readyName) throw new Error("Missing protected content assertion fields");
    readyRole.value = "heading";
    readyName.value = "Workspace dashboard";
    h.dispatch("project-add-route", "click");
    const rows = h.get("project-route-editor").querySelectorAll(".project-route");
    expect(rows).toHaveLength(2);
    const other = rows[1];
    if (!other) throw new Error("Missing second route");
    const path = other.querySelector('[data-field="path"]');
    if (!path) throw new Error("Missing path");
    path.value = "/../private";
    await submit();
    expect(h.requests).toHaveLength(0);
    path.value = "/account";
    h.get("project-fail-on").value = "high";
    h.get("project-interactions").checked = true;
    await submit();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.path).toBe("/api/project");
    const payload = JSON.parse(String(h.requests[0]?.options["body"])) as Record<string, unknown>;
    expect(payload).toMatchObject({ baseUrl: "http://localhost:3000", mode: "standard",
      failOn: "high", interactions: true, authorized: true,
      routes: [{ id: "home", path: "/", journeyEnv: "TVDOCTOR_JOURNEY_SIGNIN",
        authReady: { role: "heading", name: "Workspace dashboard" } },
        { id: "route2", path: "/account" }] });
    expect(JSON.stringify(payload)).not.toContain("passwords.json");
  });

  it("enforces the eight-route ceiling and requires distinct IDs and paths", async () => {
    const h = projectHarness();
    h.get("workflow-qa").checked = false;
    h.get("workflow-project").checked = true;
    h.dispatch("workflow-project", "change");
    h.get("project-authorized").checked = true;
    for (let i = 0; i < 7; i += 1) h.dispatch("project-add-route", "click");
    expect(h.get("project-route-editor").querySelectorAll(".project-route")).toHaveLength(8);
    expect(h.get("project-add-route").disabled).toBe(true);
    h.dispatch("project-add-route", "click");
    expect(h.get("project-route-editor").querySelectorAll(".project-route")).toHaveLength(8);
    const second = h.get("project-route-editor").querySelectorAll(".project-route")[1];
    const id = second?.querySelector('[data-field="id"]');
    if (!id) throw new Error("Missing route ID input");
    id.value = "home";
    await h.dispatch("scan-form", "submit", { preventDefault: () => undefined });
    expect(h.requests).toHaveLength(0);
    expect(h.get("project-route-error").textContent).toContain("unique ID");
    id.value = "second";
    const path = second?.querySelector('[data-field="path"]');
    if (!path) throw new Error("Missing route path input");
    path.value = "/";
    await h.dispatch("scan-form", "submit", { preventDefault: () => undefined });
    expect(h.requests).toHaveLength(0);
    expect(h.get("project-route-error").textContent).toContain("unique absolute path");
  });

  it("only starts project acceptance after an explicit click with CSRF and no supplied paths", async () => {
    const h = projectHarness();
    const render = h.scope.renderForTest;
    if (!render) throw new Error("Missing render handler");
    const id = "00000000-0000-0000-0000-000000000001";
    render({ type: "project", id, state: "completed", acceptReady: true, project: {
      status: "FINDINGS", summary: { routes: 1, verified: 1, review: 0, untested: 0, partial: 0 },
      summaryUrl: `/reports/${id}/summary.json`, routes: [{ id: "home", status: "FINDINGS",
        verified: 1, review: 0, untested: 0 }],
    } });
    expect(h.get("project-accept").hidden).toBe(false);
    expect(h.requests).toHaveLength(0);
    await h.dispatch("project-accept", "click");
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.path).toBe(`/api/project/${id}/accept`);
    expect(h.requests[0]?.options).toMatchObject({ method: "POST", credentials: "same-origin",
      headers: { "X-TVDoctor-CSRF": "testnonce" } });
    expect(h.requests[0]?.options["body"]).toBeUndefined();
    expect(JSON.stringify(h.requests[0])).not.toContain("journeyEnv");
    expect(JSON.stringify(h.requests[0])).not.toContain("originalPath");
  });

  it("renders original project and post-repair evidence independently with inconclusive priority", () => {
    const h = projectHarness();
    const render = h.scope.renderForTest;
    if (!render) throw new Error("Missing render handler");
    const id = "00000000-0000-0000-0000-000000000001";
    const original = { type: "project", id, state: "completed", acceptReady: true,
      projectConfigUrl: `/api/project/${id}/manifest`,
      projectHandoffUrl: `/reports/${id}/AGENT_PROJECT_HANDOFF.txt`,
      project: { status: "FINDINGS", summary: { routes: 2, verified: 3, review: 1, untested: 2, partial: 0 },
        summaryUrl: `/reports/${id}/summary.json`, routes: [
          { id: "home", status: "FINDINGS", verified: 3, review: 1, untested: 0,
            reportUrl: `/reports/${id}/home/report.html` },
          { id: "account", status: "PASS", verified: 0, review: 0, untested: 2 },
        ] },
    };
    render(original);
    expect(h.get("project-summary").hidden).toBe(false);
    expect(h.get("project-accept").hidden).toBe(false);
    expect(h.get("project-verified").textContent).toBe("3");
    expect(h.get("project-route-results").children).toHaveLength(2);
    expect(h.get("report-links").children.some((node) => node.textContent ===
      "Download audited project configuration for CI")).toBe(true);
    expect(h.get("report-links").children.some((node) => node.textContent.includes("coding-agent handoff"))).toBe(true);
    expect(h.get("project-accept-summary").hidden).toBe(true);

    render({ ...original, state: "partial", acceptReady: false, project: {
      ...original.project, status: "INCONCLUSIVE", summary: {
        ...original.project.summary, partial: 1 }, routes: [
        ...original.project.routes.slice(0, 1),
        { id: "account", status: "INCONCLUSIVE", verified: 0, review: 0, untested: 0,
          reason: "scan-incomplete", remediation: "review-incomplete-coverage" },
      ],
    } });
    expect(h.get("project-accept").hidden).toBe(true);
    expect(h.get("report-links").children.some((node) => node.textContent ===
      "Download project configuration to correct and rerun (NOT verified)")).toBe(true);

    render({ type: "project-accept", id, state: "partial", projectAcceptance: {
      status: "INCONCLUSIVE", links: {}, originalLinks: { summary: `/reports/${id}/original/summary.json` },
      verification: { status: "INCONCLUSIVE", fixed: 1, reproduced: 1, inconclusive: 1,
        routes: [{ id: "home", fixed: 1, reproduced: 1, inconclusive: 1 }] },
      regression: { status: "INCOMPLETE", verified: 2, review: 1, untested: 4,
        routes: [{ id: "home", status: "INCONCLUSIVE", verified: 2, review: 1,
          untested: 4, omittedVerifiedIssueIds: 0 }] },
    } });
    expect(h.get("scan-status").textContent).toBe("INCONCLUSIVE");
    expect(h.get("metric-name").textContent).toBe("Original checks inconclusive");
    expect(h.get("findings").textContent).toBe("1");
    expect(h.get("project-summary").hidden).toBe(true);
    expect(h.get("project-accept-summary").hidden).toBe(false);
    expect(h.get("project-verification-routes").children).toHaveLength(1);
    expect(h.get("project-regression-routes").children).toHaveLength(1);
    expect(h.get("project-fixed").textContent).toBe("1");
    expect(h.get("project-fresh-verified").textContent).toBe("2");
    expect(h.get("project-accept-detail").textContent).toContain("No project-wide FIXED verdict");
  });

  it("explains source-validated failed authentication without showing browser errors or implying a repair", () => {
    const h = projectHarness();
    const render = h.scope.renderForTest;
    if (!render) throw new Error("Missing render handler");
    const id = "00000000-0000-0000-0000-000000000007";
    render({ type: "project", id, state: "partial", acceptReady: false,
      projectConfigUrl: `/api/project/${id}/manifest`,
      project: { status: "INCONCLUSIVE",
        summary: { routes: 1, verified: 0, review: 0, untested: 0, partial: 1 },
        summaryUrl: `/reports/${id}/summary.json`,
        routes: [{ id: "account", status: "INCONCLUSIVE", verified: 0,
          review: 0, untested: 0, reason: "authentication-journey-failed",
          remediation: "repair-auth-journey" }],
      },
    });
    expect(h.get("project-accept").hidden).toBe(true);
    const routeMessages = h.get("project-route-results").children
      .flatMap((card) => card.children.map((node) => node.textContent)).join(" ");
    expect(routeMessages).toContain("approved login journey did not finish");
    expect(routeMessages).toContain("No authenticated route was tested");
    expect(h.get("report-links").children.some((node) => node.textContent ===
      "Download project configuration to correct and rerun (NOT verified)")).toBe(true);
  });

  it("prioritizes unresolved acceptance findings, avoids causal regression claims, and preserves all six counters", () => {
    const h = projectHarness();
    const render = h.scope.renderForTest;
    if (!render) throw new Error("Missing render handler");
    for (const [status, label, count] of [
      ["REPRODUCED", "Original failures still reproduced", "2"],
      ["NEW_VERIFIED", "Fresh QA verified failures", "4"],
      ["PASS", "Original issues independently fixed", "3"],
    ] as const) {
      render({ type: "project-accept", state: "completed", projectAcceptance: {
        status, links: {}, originalLinks: {},
        verification: { status: "FIXED", fixed: 3, reproduced: 2, inconclusive: 0,
          routes: [{ id: "home", fixed: 3, reproduced: 2, inconclusive: 0 }] },
        regression: { status: "COMPLETED", verified: 4, review: 1, untested: 5,
          routes: [{ id: "home", status: "FINDINGS", verified: 4, review: 1,
            untested: 5, omittedVerifiedIssueIds: 0 }] },
      } });
      expect(h.get("scan-status").textContent).toBe(status.replaceAll("_", " "));
      expect(h.get("metric-name").textContent).toBe(label);
      expect(h.get("findings").textContent).toBe(count);
      expect(h.get("project-fixed").textContent).toBe("3");
      expect(h.get("project-reproduced").textContent).toBe("2");
      expect(h.get("project-inconclusive").textContent).toBe("0");
      expect(h.get("project-fresh-verified").textContent).toBe("4");
      expect(h.get("project-fresh-review").textContent).toBe("1");
      expect(h.get("project-fresh-untested").textContent).toBe("5");
      if (status === "NEW_VERIFIED") {
        expect(h.get("project-accept-detail").textContent).toContain("not automatically regressions");
      }
    }
    render({ type: "project-accept", state: "partial", projectAcceptance: {
      status: "INCONCLUSIVE", links: {}, originalLinks: {},
      verification: { status: "NOT_RUN", fixed: 0, reproduced: 0, inconclusive: 0, routes: [] },
      regression: { status: "NOT_RUN", verified: 0, review: 0, untested: 0, routes: [] },
    } });
    expect(h.get("findings").textContent).toBe("—");
    expect(h.get("project-fixed").textContent).toBe("—");
    expect(h.get("project-fresh-verified").textContent).toBe("—");
  });
});
