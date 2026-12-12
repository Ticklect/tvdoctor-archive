import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1 } from "@tvdoctor/reporters";
import { sampleReportInput } from "../../reporters/test/sample.js";
import { serveLocalUi, type LocalUiServer } from "../src/local-ui.js";
import { renderLocalUiPage } from "../src/local-ui-page.js";
import { prepareLocalProjectManifest, inspectLocalProjectCapture } from "../src/local-ui-project.js";
import type { ProjectCheckResult } from "../src/project-check.js";

const folders: string[] = [];
const servers: LocalUiServer[] = [];
const originalEnv = new Map<string, string | undefined>();
function envSet(key: string, value: string | undefined): void {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const [key, previous] of originalEnv) {
    if (previous === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = previous;
  }
  originalEnv.clear();
  for (const dir of folders.splice(0)) await rm(dir, { force: true, recursive: true });
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), "tvdoctor-local-auth-ready-"));
  folders.push(dir);
  return dir;
}
async function journey(rootPath: string) {
  const id = randomUUID().replaceAll("-", "").toUpperCase();
  const fileEnv = "TVDOCTOR_JOURNEY_AUTH_FILE_" + id;
  const secretEnv = "TVDOCTOR_JOURNEY_AUTH_SECRET_" + id;
  const privateFile = join(rootPath, "private-auth.json");
  await writeFile(privateFile, JSON.stringify({ schemaVersion: "tvdoctor.journey/v1",
    name: "Disposable account setup", steps: [
      { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
      { action: "type-from-env", env: secretEnv },
      { action: "press", key: "TAB" },
      { action: "expect-focus", role: "button", name: "Sign in" },
      { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/workspace" },
    ] }));
  envSet(fileEnv, privateFile);
  envSet(secretEnv, "PRIVATE_DISPOSABLE_CREDENTIAL_DO_NOT_EXPOSE");
  return { fileEnv, secretEnv, privateFile };
}
const marker = { role: "heading", name: "Workspace dashboard" } as const;
function payload(fileEnv: string, authReady?: unknown) {
  return { baseUrl: "http://127.0.0.1:4173/private-workspace", mode: "quick", failOn: "any",
    interactions: false, authorized: true, routes: [{ id: "workspace", path: "/workspace",
      journeyEnv: fileEnv, ...(authReady === undefined ? {} : { authReady }) }] };
}
async function localServer(rootPath: string, runProject: NonNullable<Parameters<typeof serveLocalUi>[0]["runProject"]>) {
  const server = await serveLocalUi({ outputRoot: join(rootPath, "ui"),
    runScan: async () => { throw new Error("No browser allowed"); },
    runProject,
    runProjectAccept: async () => { throw new Error("No acceptance allowed"); } });
  servers.push(server);
  const homepage = await fetch(server.url);
  const html = await homepage.text();
  const csrf = /name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
  if (!csrf) throw new Error("Missing CSRF token");
  return { server, csrf, html };
}
async function post(server: LocalUiServer, csrf: string, body: unknown, origin = server.url) {
  const response = await fetch(server.url + "/api/project", { method: "POST",
    headers: { Origin: origin, "X-TVDoctor-CSRF": csrf, "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, text };
}

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, (...args: unknown[]) => unknown>();
  readonly options = [{ textContent: "" }, { textContent: "" }, { textContent: "" }];
  className = "";
  textContent = "";
  value = "";
  type = "";
  tag = "";
  id = "";
  hidden = false;
  required = false;
  disabled = false;
  checked = false;
  parent: FakeNode | undefined;
  appendChild(node: FakeNode) { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...nodes: FakeNode[]) { this.children.splice(0, this.children.length); nodes.forEach((n) => this.appendChild(n)); }
  remove() { const index = this.parent?.children.indexOf(this) ?? -1; if (index >= 0) this.parent?.children.splice(index, 1); }
  addEventListener(type: string, callback: (...args: unknown[]) => unknown) { this.listeners.set(type, callback); }
  setAttribute() { /* inert */ }
  removeAttribute() { /* inert */ }
  pause() { /* inert */ }
  querySelectorAll(selector: string): FakeNode[] {
    const results: FakeNode[] = [];
    const matches = (node: FakeNode) => selector.startsWith(".")
      ? node.className.split(" ").includes(selector.slice(1))
      : selector.startsWith('[data-field="')
        ? node.dataset["field"] === selector.slice(13, -2)
        : node.tag === selector;
    const walk = (node: FakeNode) => { for (const child of node.children) {
      if (matches(child)) results.push(child);
      walk(child);
    } };
    walk(this);
    return results;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}
function pageHarness() {
  const source = /<script nonce="csrf-test">([\s\S]*?)<\/script>/u
    .exec(renderLocalUiPage("csrf-test", true, true))?.[1];
  if (!source) throw new Error("Script missing");
  const nodes = new Map<string, FakeNode>();
  const get = (id: string) => {
    let node = nodes.get(id);
    if (!node) { node = new FakeNode(); nodes.set(id, node); }
    return node;
  };
  get("workflow-project").checked = true;
  get("scan-type").value = "navigation";
  get("scan-mode").value = "quick";
  get("target").value = "http://127.0.0.1:4173/";
  get("project-fail-on").value = "any";
  get("project-authorized").checked = true;
  const sent: { path: string; request: Record<string, unknown> }[] = [];
  const document = { getElementById: get,
    querySelector: () => ({ content: "csrf-test" }),
    createElement: (type: string) => {
      const node = new FakeNode();
      node.tag = type;
      node.type = type;
      return node;
    } };
  new Script(source.replace("void refresh();", "")).runInNewContext({
    document, URL, setInterval: () => 0,
    fetch: async (path: string, request: Record<string, unknown>) => {
      sent.push({ path, request });
      return { ok: true, json: async () => ({ type: "project", state: "running" }) };
    },
  });
  const dispatch = async (id: string, event: string, ...args: unknown[]) =>
    await get(id).listeners.get(event)?.(...args);
  return { get, sent, dispatch };
}

describe("local protected-content authReady onboarding", () => {
  it("renders a role/name marker only for protected journeys and submits only the approved schema", async () => {
    const h = pageHarness();
    const route = h.get("project-route-editor").querySelector(".project-route");
    if (!route) throw new Error("No project route");
    const named = (name: string) => route.querySelector('[data-field="' + name + '"]');
    const env = named("journeyEnv");
    const role = named("authReadyRole");
    const name = named("authReadyName");
    if (!env || !role || !name) throw new Error("Incomplete marker form");
    expect(role.required).toBe(false);
    expect(name.required).toBe(false);
    env.value = "TVDOCTOR_JOURNEY_WORKSPACE";
    await env.listeners.get("input")?.();
    expect(role.required).toBe(true);
    expect(name.required).toBe(true);
    await h.dispatch("scan-form", "submit", { preventDefault: () => undefined });
    expect(h.sent).toHaveLength(0);
    expect(h.get("project-route-error").textContent).toContain("visible signed-in");
    role.value = "heading";
    name.value = "Workspace dashboard";
    await h.dispatch("scan-form", "submit", { preventDefault: () => undefined });
    expect(h.sent).toHaveLength(1);
    const sent = h.sent[0];
    expect(sent?.path).toBe("/api/project");
    expect(JSON.parse(String(sent?.request["body"]))).toMatchObject({
      routes: [{ id: "home", path: "/", journeyEnv: "TVDOCTOR_JOURNEY_WORKSPACE",
        authReady: { role: "heading", name: "Workspace dashboard" } }],
    });
    expect(JSON.stringify(sent)).not.toContain("PRIVATE_DISPOSABLE");
    expect(JSON.stringify(sent)).not.toContain("<script>");
  });

  it("rejects missing authReady with HTTP 422 and no scanner, without echoing URLs or environment names", async () => {
    const dir = await root();
    const privateJourney = await journey(dir);
    let callbacks = 0;
    const session = await localServer(dir, async () => {
      callbacks++;
      throw new Error("must not run");
    });
    const response = await post(session.server, session.csrf, payload(privateJourney.fileEnv));
    expect(response.status).toBe(422);
    expect(response.text).toContain("exact accessible content marker");
    expect(response.text).toContain("No browser scan was started");
    for (const value of [privateJourney.fileEnv, privateJourney.secretEnv,
      privateJourney.privateFile, "private-workspace", "PRIVATE_DISPOSABLE"]) {
      expect(response.text).not.toContain(value);
    }
    expect(callbacks).toBe(0);
    expect(await (await fetch(session.server.url + "/api/status")).json())
      .toMatchObject({ state: "idle" });
  });

  it("persists valid role/name in a server-owned private manifest and rejects unsupported, unsafe values", async () => {
    const dir = await root();
    const privateJourney = await journey(dir);
    let called = 0;
    let resolveManifest: (value: unknown) => void = () => undefined;
    const manifestRead = new Promise<unknown>((resolve) => { resolveManifest = resolve; });
    const session = await localServer(dir, async (request) => {
      called++;
      resolveManifest(JSON.parse(await readFile(request.manifestPath, "utf8")) as unknown);
      throw new Error("Injected harmless callback; no browser");
    });
    const accepted = await post(session.server, session.csrf, payload(privateJourney.fileEnv, marker));
    expect(accepted.status).toBe(202);
    expect(called).toBe(1);
    expect(await manifestRead).toMatchObject({ schemaVersion: "tvdoctor.project/v1",
      routes: [{ id: "workspace", journeyEnv: privateJourney.fileEnv, authReady: marker }] });
    expect(accepted.text).not.toContain(privateJourney.fileEnv);
    expect(accepted.text).not.toContain(marker.name);
    for (const invalid of [
      { role: "textbox", name: "Workspace dashboard" },
      { role: "heading", name: "<script>CANARY</script>" },
      { role: "heading", name: "https://private.example/path" },
      { role: "heading", name: " C:\\secret\\session.json " },
    ]) {
      const response = await post(session.server, session.csrf, payload(privateJourney.fileEnv, invalid));
      expect(response.status).toBe(400);
      expect(response.text).not.toContain(invalid.name);
      expect(called).toBe(1);
    }
    const forbidden = await post(session.server, session.csrf,
      { ...payload(privateJourney.fileEnv, marker), authorized: false });
    expect(forbidden.status).toBe(403);
    const wrongOrigin = await post(session.server, session.csrf,
      payload(privateJourney.fileEnv, marker), "http://evil.example.test");
    expect(wrongOrigin.status).toBe(403);
  });

  it("publishes same-path auth failure only from matching saved partial report, never from child text", async () => {
    const dir = await root();
    const jobId = randomUUID();
    const input = { baseUrl: "http://127.0.0.1:4173", mode: "quick", failOn: "any",
      interactions: false, routes: [{ id: "workspace", path: "/workspace",
        journeyEnv: "TVDOCTOR_JOURNEY_WORKSPACE", authReady: marker }] };
    await prepareLocalProjectManifest(input, dir, jobId);
    const output = join(dir, jobId);
    await mkdir(join(output, "workspace"), { recursive: true });
    const sample = sampleReportInput();
    const original = buildTVDoctorReportV1({ ...sample,
      run: { ...sample.run, status: "partial", mode: "quick" },
      target: { ...sample.target, location: "http://127.0.0.1:4173/workspace",
        platform: "web", environment: { browser: "chromium", inputMode: "keyboard",
          outcome: "project-content-inconclusive" } },
      coverage: { ...sample.coverage, screenStatesDiscovered: 0, focusStatesDiscovered: 0,
        transitionsTested: 0, actionsSent: 0,
        packs: [{ pack: "navigation", status: "partial" }],
        budget: { ...sample.coverage.budget, exhausted: [] } },
      issues: [], replays: [], artifacts: [],
    });
    const reportPath = join(output, "workspace", "report.json");
    await writeFile(reportPath, JSON.stringify(original));
    const result: ProjectCheckResult = {
      schemaVersion: "tvdoctor.project-check/v1", status: "INCONCLUSIVE", shouldFail: true,
      exitCode: 3, reason: "one-or-more-routes-inconclusive",
      summaryPath: join(output, "summary.json"),
      summary: { routes: 1, verified: 0, review: 0, untested: 0, partial: 1 },
      routes: [{ id: "workspace", status: "INCONCLUSIVE", exitCode: 3,
        verified: 0, review: 0, untested: 0, reportRelativePath: null,
        reason: "protected-content-unproven" }],
      caveat: "No complete scan or repair verdict.",
    };
    if (result.summaryPath === null) throw new Error("Expected saved project path.");
    await writeFile(result.summaryPath, JSON.stringify(result));
    const published = await inspectLocalProjectCapture(output, jobId, result);
    expect(published).toMatchObject({ status: "INCONCLUSIVE", acceptReady: false,
      routes: [{ id: "workspace", status: "INCONCLUSIVE", verified: 0,
        reason: "protected-content-unproven", remediation: "inspect-auth-ready-marker" }] });
    expect(JSON.stringify(published)).not.toContain(marker.name);
    expect(JSON.stringify(published)).not.toContain(input.baseUrl);
    await writeFile(reportPath, JSON.stringify({
      ...original, target: { ...original.target,
        environment: { ...original.target.environment, outcome: "generic-partial" } },
    }));
    expect(await inspectLocalProjectCapture(output, jobId, result)).toBeNull();
  });
});
