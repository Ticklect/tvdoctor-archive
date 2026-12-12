import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderLocalUiPage } from "../src/local-ui-page.js";

const JOB = "11111111-1111-4111-8111-111111111111";
const OTHER_JOB = "22222222-2222-4222-8222-222222222222";
const SPA_RULE = "spa.route-content-missing";

class Node {
  readonly children: Node[] = [];
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  tag = "";
  type = "";
  className = "";
  value = "";
  textContent = "";
  href = "";
  hidden = false;
  disabled = false;
  checked = false;
  focused = false;
  open = false;
  parent?: Node;
  onclick?: () => void;
  appendChild(node: Node): Node { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...items: Node[]): void {
    this.children.splice(0);
    items.forEach((item) => this.appendChild(item));
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  addEventListener(name: string, callback: (...args: unknown[]) => unknown): void {
    this.listeners.set(name, callback);
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  focus(): void { this.focused = true; }
  pause(): void { /* video stub */ }
  querySelectorAll(selector: string): Node[] {
    const matches = (node: Node) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2) : node.tag === selector;
    const result: Node[] = [];
    const walk = (node: Node): void => {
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

type Finding = Record<string, unknown>;
const finding = (rule: string, severity: string, confidence: string,
  additional: Record<string, unknown> = {}): Finding => ({
  rule, severity, confidence, title: "untrusted finding title", source: "QA original", ...additional,
});
const spaGuidance = {
  impact: "An SPA route changed while its main content remained empty. A user may reach a blank workspace, but a deliberately empty screen can be valid.",
  investigate: "Open the recorded private route checkpoints on an authorised test instance. Inspect client-router matching, component render guards, data fetches, Suspense/loading boundaries, hydration timing and empty-state design. Do not infer cause from HTTP 200.",
  verification: "REVIEW only. Define the intended destination content independently, reproduce the exact client-side journey and assert visible main content in fresh Chromium after hydration, then run separate regression QA. A disappeared finding or HTTP 200 cannot certify FIXED.",
};
function triage(findings: Finding[]): Record<string, unknown> {
  return { status: "completed", findings, total: findings.length, omitted: 0,
    groups: [], coverage: ["Routes scanned: 3 / 8 cap", "Experimental SPA review leads: 1"], limits: [] };
}
function harness(initialFindings: Finding[]) {
  const html = renderLocalUiPage("csrf-triage", true, true, true);
  const script = /<script nonce="csrf-triage">([\s\S]*?)<\/script>/u.exec(html)?.[1];
  if (!script) throw new Error("Dashboard script unavailable");
  const nodes = new Map<string, Node>();
  const get = (id: string): Node => {
    let node = nodes.get(id);
    if (!node) { node = new Node(); nodes.set(id, node); }
    return node;
  };
  get("workflow-qa").checked = true;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "quick";
  const server: { current: Record<string, unknown> } = {
    current: { id: JOB, type: "qa", state: "completed", triage: triage(initialFindings),
      qa: { status: "REVIEW_REQUIRED", summary: { verified: 0, review: initialFindings.length, untested: 2 } } },
  };
  const requests: string[] = [];
  const document = {
    getElementById: get,
    querySelector: () => ({ content: "csrf-triage" }),
    createElement: (tag: string) => { const element = new Node(); element.tag = tag; element.type = tag; return element; },
  };
  const intervals: (() => unknown)[] = [];
  new Script(script, { filename: "triage-inline-script.js" }).runInNewContext({
    document, URL, Date,
    setInterval: (callback: () => unknown) => { intervals.push(callback); return 1; },
    fetch: async (path: string) => {
      requests.push(path);
      if (path === "/api/status") return { ok: true, json: async () => server.current };
      if (path === "/api/history") return { ok: true,
        json: async () => ({ schemaVersion: "tvdoctor.local-history/v1", jobs: [] }) };
      return { ok: false, status: 404, json: async () => ({ error: "Not available" }) };
    },
  });
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const poll = async (): Promise<void> => {
    intervals.forEach((callback) => callback());
    await flush();
  };
  const flatText = (element: Node): string => [element.textContent,
    ...element.children.map((item) => flatText(item))].join(" ");
  return { html, get, server, requests, flush, poll, flatText };
}

describe("triage discovery-to-repair dashboard journey", () => {
  it("ranks findings by severity and distinguishes deterministic originals from REVIEW leads", async () => {
    const h = harness([
      finding(SPA_RULE, "unrated", "heuristic", { source: "Experimental SPA · REVIEW", guidance: spaGuidance }),
      finding("keyboard.modal-focus-escape", "high", "deterministic"),
      finding("keyboard.modal-tab-wrap-failure", "low", "deterministic"),
    ]);
    await h.flush();
    expect(h.get("triage-section").hidden).toBe(false);
    expect(h.html).toContain("Prioritised findings and next steps");
    expect(h.html).toContain("VERIFIED</strong> means a supported original failure");
    const list = h.get("triage-list").children;
    expect(list).toHaveLength(3);
    expect(h.flatText(list[0] as Node)).toContain("Priority 1 · Focus escaped a modal dialog");
    expect(h.flatText(list[1] as Node)).toContain("Priority 2 · Modal keyboard focus did not wrap");
    expect(h.flatText(list[2] as Node)).toContain("Priority 3 · Possible missing MAIN content after SPA navigation");
    expect(list[2]?.dataset["review"]).toBe("review");
    expect(h.flatText(list[2] as Node)).toContain("REVIEW ONLY");
    expect(h.get("triage-priority-detail").textContent).toContain("HIGH");
    expect(h.flatText(list[0] as Node)).toContain("Verify after repair");
    expect(h.flatText(list[0] as Node)).not.toContain("is FIXED");
  });

  it("provides vetted SPA impact, diagnosis and fresh Chromium verification without claiming a repair", async () => {
    const h = harness([finding(SPA_RULE, "unrated", "heuristic", {
      source: "Experimental SPA · REVIEW", guidance: spaGuidance,
      spaReview: { reviewRequired: true, stateNumber: 2, stateDepth: 1, edgeNumber: 3,
        stateReplaySteps: 1, edgeReplaySteps: 1, verifiedCheckpoints: 1 },
      reportUrl: "/reports/" + JOB + "/spa/graph.html#issues",
    })]);
    await h.flush();
    const entry = h.get("triage-list").children[0] as Node;
    const text = h.flatText(entry);
    expect(text).toContain("blank workspace");
    expect(text).toContain("a deliberately empty screen can be valid");
    expect(text).toContain("hydration timing");
    expect(text).toContain("fresh Chromium after hydration");
    expect(text).toContain("separate regression QA");
    expect(text).toContain("independently author the expected healthy destination MAIN content and its SHA-256");
    expect(text).toContain("uiproof spa-route-health --help");
    expect(text).toContain("your own terminal");
    expect(text).toContain("A disappeared finding or HTTP 200 cannot certify FIXED");
    const links = entry.querySelectorAll("a");
    expect(links.map((link) => link.href)).toEqual(["/reports/" + JOB + "/spa/graph.html#issues"]);
    expect(h.requests.every((request) => !request.includes("/api/route-health/") && !request.includes("/accept"))).toBe(true);
  });

  it("ignores malicious app-authored title, source, guidance, metadata and URLs", async () => {
    const malicious = "<img src=x onerror=alert(1)> https://private.example/password";
    const h = harness([finding(SPA_RULE, "unrated", "heuristic", {
      title: malicious, source: malicious, rule: SPA_RULE,
      guidance: { impact: malicious, investigate: malicious, verification: malicious },
      reportUrl: "https://private.example/secret",
      imageUrl: "javascript:alert(1)",
      videoUrl: "/reports/" + OTHER_JOB + "/evidence/TVDOCTOR-123/issue-video.webm",
      testExportUrl: "/reports/" + OTHER_JOB + "/exports/TVDOCTOR-123.spec.js",
      freshContextVerification: { status: malicious, reason: malicious, replayStepsVerified: -1,
        durationMs: 8, actions: 1 },
    })]);
    await h.flush();
    const text = h.flatText(h.get("triage-list"));
    expect(text).not.toContain(malicious);
    expect(text).not.toContain("private.example");
    expect(text).toContain("scope and user impact have not been independently established");
    expect(h.get("triage-list").querySelectorAll("a")).toHaveLength(0);
    expect(h.get("triage-list").querySelectorAll("img")).toHaveLength(0);
    expect(h.get("triage-list").querySelectorAll("video")).toHaveLength(0);
    expect(h.requests.every((request) => !request.includes("private.example"))).toBe(true);
  });

  it("focuses and opens the highest-priority issue via keyboard and preserves filter pressed state", async () => {
    const h = harness([
      finding(SPA_RULE, "unrated", "heuristic", { guidance: spaGuidance }),
      finding("web.safe-keyboard-page-error", "high", "heuristic"),
    ]);
    await h.flush();
    const filter = h.get("triage-groups").children.find((element) => element.dataset["group"] === "unrated:heuristic");
    expect(filter).toBeDefined();
    filter?.listeners.get("click")?.();
    expect(filter?.attributes.get("aria-pressed")).toBe("true");
    expect(h.get("triage-list").children).toHaveLength(1);
    h.get("triage-open-priority").onclick?.();
    expect(h.get("triage-list").children).toHaveLength(2);
    expect(h.get("triage-groups").children[0]?.attributes.get("aria-pressed")).toBe("true");
    expect(h.get("triage-list").children[0]?.open).toBe(true);
    expect(h.get("triage-list").children[0]?.querySelector("summary")?.focused).toBe(true);
  });

  it("falls back safely for unknown/missing guidance and never treats an empty scan as FIXED", async () => {
    const h = harness([finding("invented.unknown", "medium", "inference", {
      title: "untrusted arbitrary page title", source: "injected source",
    })]);
    await h.flush();
    expect(h.flatText(h.get("triage-list"))).toContain("Recorded finding for manual review");
    expect(h.flatText(h.get("triage-list"))).toContain("Inspect the original local evidence");
    expect(h.flatText(h.get("triage-list"))).not.toContain("untrusted arbitrary page title");
    h.server.current = { id: OTHER_JOB, type: "qa", state: "partial",
      triage: triage([]), qa: { status: "INCONCLUSIVE", summary: { verified: 0, review: 0, untested: 1 } } };
    await h.poll();
    expect(h.get("triage-open-priority").disabled).toBe(true);
    const message = h.flatText(h.get("triage-list")) + " " + h.flatText(h.get("coverage-details"));
    expect(message).toContain("No findings recorded for observed coverage");
    expect(message).toContain("not a pass");
    expect(message).not.toContain("FIXED result");
  });
});
