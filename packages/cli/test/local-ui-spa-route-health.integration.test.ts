import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { serveLocalUi, type LocalUiServer, type LocalUiSpaRouteHealthRequest,
  type LocalUiSpaRouteHealthCommandResult } from "../src/local-ui.js";
import { runSpaRouteHealthAcceptance } from "../src/spa-route-health-accept.js";
import { captureSpaRouteHealthOriginal, hashExpectedSpaMainText, verifySpaRouteHealth,
  type SpaRouteHealthBrowserFactory, type SpaRouteHealthConfig,
  type SpaRouteHealthObservation } from "../src/spa-route-health.js";

const baseUrl = "http://127.0.0.1:48321/";
const sourcePath = "/workspace";
const destinationPath = "/library";
const linkName = "Open library";
const heading = "PRIVATE manuscript heading 7e3a";
const expectedMainTextSha256 = hashExpectedSpaMainText(
  `${heading} Independently authored repaired documentation with substantive content.`);
const input = { authorized: true, baseUrl, sourcePath, destinationPath,
  linkName, heading, expectedMainTextSha256 } as const;
const sourceUrl = new URL(sourcePath, baseUrl).href;
const destinationUrl = new URL(destinationPath, baseUrl).href;
const roots: string[] = [];
const servers: LocalUiServer[] = [];
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function observed(destination: boolean, invalidSource: boolean): SpaRouteHealthObservation {
  return { finalUrl: destination ? destinationUrl : sourceUrl, documentToken: "sourcedocument1",
    navigationCount: 1, historyTransitions: destination ? 1 : 0,
    historyPushes: destination ? 1 : 0, historyReplaces: 0, historyPops: 0,
    blockedRequests: 0, unexpectedPages: 0, mainCount: 1, mainVisible: true,
    mainIdentity: 1, mainTextLength: destination ? 0 : 142,
    mainTextSha256: destination ? null : hashExpectedSpaMainText("Source document is substantial"),
    contentCharacters: destination ? 0 : 110, contentInspectedCompletely: true,
    busy: false, authOrErrorShell: false, intentionalEmptyState: false,
    headingCount: 0, headingInMainCount: 0, headingVisible: false,
    linkCount: destination ? 0 : 1, linkSafe: !destination && !invalidSource };
}

interface Calls { created: number; activated: number; closed: number }
function authoredRoute(saved: SpaRouteHealthConfig & { schemaVersion: string }): SpaRouteHealthConfig {
  expect(saved.schemaVersion).toBe("tvdoctor.spa-route-health-config/v1");
  return { baseUrl: saved.baseUrl, sourcePath: saved.sourcePath,
    destinationPath: saved.destinationPath, linkName: saved.linkName,
    heading: saved.heading, expectedMainTextSha256: saved.expectedMainTextSha256 };
}
function fakeBrowser(invalidSource = false, calls?: Calls): SpaRouteHealthBrowserFactory {
  return async () => {
    if (calls !== undefined) calls.created++;
    let destination = false;
    return {
      async navigateSource(url) {
        expect(url).toBe(sourceUrl);
        return { requestUrl: sourceUrl, responseUrl: sourceUrl, finalUrl: sourceUrl,
          status: 200, method: "GET", mainFrameDocument: true,
          redirectCount: 0, navigationCount: 1, html: true };
      },
      async observe(args) {
        expect(args).toEqual({ destinationUrl, linkName, heading });
        return observed(destination, invalidSource);
      },
      async activateLink() {
        if (calls !== undefined) calls.activated++;
        destination = true;
        return true;
      },
      async pause(milliseconds) { expect(milliseconds).toBeGreaterThan(0); },
      async close() { if (calls !== undefined) calls.closed++; },
    };
  };
}

function captureAdapter(calls: Calls, invalidSource = false) {
  return async (request: LocalUiSpaRouteHealthRequest) => {
    if (request.action !== "capture") throw Error("Acceptance must be blocked before browser work");
    const saved = JSON.parse(await readFile(request.configPath, "utf8")) as SpaRouteHealthConfig
      & { schemaVersion: string };
    const config = authoredRoute(saved);
    expect(config).toMatchObject({ baseUrl, sourcePath, destinationPath, linkName,
      heading, expectedMainTextSha256 });
    const witness = await captureSpaRouteHealthOriginal({ authorized: true, route: config,
      outputRoot: request.outputPath, createBrowser: fakeBrowser(invalidSource, calls) });
    return { schemaVersion: "tvdoctor.spa-route-health-command/v1" as const,
      status: witness.classification, exitCode: witness.classification === "VERIFIED_ORIGINAL" ? 1 : 3,
      shouldFail: true, regressionChecked: false as const,
      originalSha256: witness.originalSha256, reason: witness.reason,
      caveat: "An observed blank route is REVIEW evidence, not a repaired application." };
  };
}

interface Harness {
  root: string; server: LocalUiServer; html: string;
  post: (body: object, csrf?: string, origin?: string) => Promise<Response>;
  accept: (id: string, body?: string, csrf?: string, origin?: string) => Promise<Response>;
  status: () => Promise<Record<string, unknown>>;
  history: () => Promise<unknown>;
  terminal: (id: string) => Promise<Record<string, unknown>>;
}
async function start(adapter?: (req: LocalUiSpaRouteHealthRequest) => Promise<
  LocalUiSpaRouteHealthCommandResult | Awaited<ReturnType<typeof runSpaRouteHealthAcceptance>>>): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-spa-http-contract-"));
  roots.push(root);
  const server = await serveLocalUi({ outputRoot: root,
    async runScan() { throw Error("Scanner must not be run by SPA HTTP contract tests"); },
    ...(adapter === undefined ? {} : { runSpaRouteHealth: adapter }) });
  servers.push(server);
  const html = await (await fetch(server.url)).text();
  const token = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
  if (token === undefined) throw Error("No dashboard CSRF token");
  const post = (body: object, csrf = token, origin = server.url) =>
    fetch(`${server.url}/api/spa-route-health`, { method: "POST", headers: {
      "Content-Type": "application/json", "X-TVDoctor-CSRF": csrf, Origin: origin,
    }, body: JSON.stringify(body) });
  const accept = (id: string, body?: string, csrf = token, origin = server.url) =>
    fetch(`${server.url}/api/spa-route-health/${id}/accept`, { method: "POST", headers: {
      "X-TVDoctor-CSRF": csrf, Origin: origin,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    }, ...(body === undefined ? {} : { body }) });
  const status = async () => await (await fetch(`${server.url}/api/status`)).json() as Record<string, unknown>;
  const history = async () => await (await fetch(`${server.url}/api/history`)).json() as unknown;
  const terminal = async (id: string) => {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      const job = await status();
      if (job["id"] === id && ["completed", "partial", "failed", "cancelled"].includes(String(job["state"]))) return job;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw Error("SPA job did not settle in five seconds");
  };
  return { root, server, html, post, accept, status, history, terminal };
}
function redacted(value: unknown, root: string) {
  const json = JSON.stringify(value);
  for (const secret of [baseUrl, sourceUrl, destinationUrl, sourcePath, destinationPath,
    linkName, heading, root]) expect(json, secret).not.toContain(secret);
}
async function successful(app: Harness) {
  const response = await app.post(input);
  expect(response.status).toBe(202);
  const submitted = await response.json() as { id: string };
  expect(submitted.id).toMatch(/^[a-f0-9-]{36}$/u);
  const job = await app.terminal(submitted.id);
  const spa = job["spaRouteHealth"] as { status: string; acceptReady: boolean;
    originalSha256: string; configDownloadUrl: string };
  expect(job).toMatchObject({ type: "spa-route-health", state: "completed" });
  expect(spa).toMatchObject({ status: "VERIFIED_ORIGINAL", acceptReady: true,
    configDownloadUrl: `/api/spa-route-health/${submitted.id}/config` });
  expect(spa.originalSha256).toMatch(/^[a-f0-9]{64}$/u);
  const original = join(app.root, submitted.id, "original.json");
  const witness = await readFile(original);
  expect(digest(witness)).toBe(spa.originalSha256);
  redacted(job, app.root);
  return { id: submitted.id, job, spa, original, witness,
    config: join(app.root, ".spa-route-health-configs", `${submitted.id}.json`) };
}

describe("localhost SPA route-health HTTP, evidence and privacy contract", () => {
  it("returns 503 when the engine is unavailable and hides private export", async () => {
    const app = await start();
    expect(app.html).toContain("spa-route-health");
    expect((await app.post(input)).status).toBe(503);
    expect((await app.accept("00000000-0000-4000-8000-000000000000")).status).toBe(503);
    expect((await fetch(`${app.server.url}/api/spa-route-health/00000000-0000-4000-8000-000000000000/config`)).status).toBe(404);
  });

  it("rejects CSRF, origin, unknown fields, credentials, unsafe paths and names before browser", async () => {
    let invoked = 0;
    const app = await start(async () => { invoked++; throw Error("Invalid request reached engine"); });
    const invalid = [
      { ...input, authorized: false }, { ...input, authorized: "true" },
      { ...input, debug: "C:\\private\\file.json" },
      { ...input, baseUrl: "http://user:pass@127.0.0.1:48321/" },
      { ...input, baseUrl: "http://127.0.0.1:48321/?token=secret" },
      { ...input, sourcePath: "/workspace?token=secret" },
      { ...input, destinationPath: "//other.test/" },
      { ...input, destinationPath: "/api/delete" },
      { ...input, destinationPath: "/workspace" },
      { ...input, sourcePath: "/workspace/../admin" },
      { ...input, linkName: "Delete all accounts" },
      { ...input, linkName: "https://private.example/login" },
      { ...input, heading: "<img src=x onerror=alert(1)>" },
      { ...input, expectedMainTextSha256: "A".repeat(64) },
    ];
    for (const body of invalid) {
      const response = await app.post(body);
      expect([400, 403], JSON.stringify(body)).toContain(response.status);
      redacted(await response.json(), app.root);
    }
    expect((await app.post(input, "invalid-csrf")).status).toBe(403);
    expect((await app.post(input, undefined, "http://127.0.0.1:33333")).status).toBe(403);
    const token = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(app.html)?.[1] ?? "";
    const requestHeaders = { "X-TVDoctor-CSRF": token, Origin: app.server.url };
    expect((await fetch(`${app.server.url}/api/spa-route-health`, {
      method: "POST", headers: { ...requestHeaders, "Content-Type": "application/json" },
      body: '{"authorized":true,broken',
    })).status).toBe(400);
    expect((await fetch(`${app.server.url}/api/spa-route-health`, {
      method: "POST", headers: { ...requestHeaders, "Content-Type": "text/plain" },
      body: JSON.stringify(input),
    })).status).toBe(415);
    expect(invoked).toBe(0);
    redacted(await app.history(), app.root);
  });

  it("pins a real-source-engine fake-browser original and exposes config only through explicit download", async () => {
    const calls: Calls = { created: 0, activated: 0, closed: 0 };
    const app = await start(captureAdapter(calls));
    const entry = await successful(app);
    expect(calls).toMatchObject({ created: 1, activated: 1, closed: 1 });
    expect(JSON.parse(entry.witness.toString("utf8"))).toMatchObject({
      schemaVersion: "tvdoctor.spa-route-health-original/v1", sourceDocumentStatus: 200,
      sourceDocumentNavigations: 1, sourceSubstantiveMainObserved: true,
      destinationBlankMainObserved: true, sameDocument: true,
      exactHistoryPushes: 1, noRedirectsOrBlockedRequests: true,
    });
    redacted(JSON.parse(entry.witness.toString("utf8")), app.root);
    const download = await fetch(`${app.server.url}${entry.spa.configDownloadUrl}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment; filename=tvdoctor-spa-route-private.json");
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(download.headers.get("x-tvdoctor-source-status")).toBe("VERIFIED_ORIGINAL");
    expect(await download.json()).toEqual({ schemaVersion: "tvdoctor.spa-route-health-config/v1",
      baseUrl, sourcePath, destinationPath, linkName, heading, expectedMainTextSha256 });
    redacted(await app.status(), app.root);
    redacted(await app.history(), app.root);
    expect((await fetch(`${app.server.url}/api/spa-route-health/00000000-0000-4000-8000-000000000000/config`)).status).toBe(404);
  });

  it("fails closed for a source-drift original and exposes no SHA or config", async () => {
    const calls: Calls = { created: 0, activated: 0, closed: 0 };
    const app = await start(captureAdapter(calls, true));
    const submitted = await app.post(input);
    expect(submitted.status).toBe(202);
    const job = await app.terminal(String((await submitted.json() as { id: string }).id));
    expect(["partial", "failed"]).toContain(job["state"]);
    expect(job["spaRouteHealth"]).toBeUndefined();
    expect(job["acceptReady"]).not.toBe(true);
    expect((await app.accept(String(job["id"]))).status).toBe(409);
    expect((await fetch(`${app.server.url}/api/spa-route-health/${String(job["id"])}/config`)).status).toBe(404);
    expect(calls).toMatchObject({ created: 1, activated: 0, closed: 1 });
    redacted(job, app.root);
    redacted(await app.history(), app.root);
  });

  it("denies forged witness, forbidden acceptance body and cross-session UUID before browser", async () => {
    let accepts = 0;
    const calls: Calls = { created: 0, activated: 0, closed: 0 };
    const capture = captureAdapter(calls);
    const app = await start(async (request) => {
      if (request.action === "accept") { accepts++; throw Error("Must not run verifier"); }
      return capture(request);
    });
    const entry = await successful(app);
    expect((await app.accept(entry.id, "{}")).status).toBe(413);
    expect((await app.accept(entry.id, undefined, "invalid-csrf")).status).toBe(403);
    expect((await app.accept(entry.id, undefined, undefined, "http://127.0.0.1:1")).status).toBe(403);
    const other = await start(captureAdapter({ created: 0, activated: 0, closed: 0 }));
    expect((await other.accept(entry.id)).status).toBe(409);
    expect((await fetch(`${other.server.url}/api/spa-route-health/${entry.id}/config`)).status).toBe(404);
    await writeFile(entry.original, '{"forged":"original"}');
    expect((await app.accept(entry.id)).status).toBe(409);
    expect((await fetch(`${app.server.url}${entry.spa.configDownloadUrl}`)).status).toBe(409);
    expect(accepts).toBe(0);
    redacted(await app.history(), app.root);
  });

  it("denies changed private config while leaving the captured original unchanged", async () => {
    let accepts = 0;
    const capture = captureAdapter({ created: 0, activated: 0, closed: 0 });
    const app = await start(async (request) => {
      if (request.action === "accept") { accepts++; throw Error("Must not run verifier"); }
      return capture(request);
    });
    const entry = await successful(app);
    await writeFile(entry.config, JSON.stringify({ schemaVersion: "tvdoctor.spa-route-health-config/v1",
      baseUrl, sourcePath, destinationPath: "/changed", linkName, heading, expectedMainTextSha256 }));
    expect((await app.accept(entry.id)).status).toBe(409);
    expect((await fetch(`${app.server.url}${entry.spa.configDownloadUrl}`)).status).toBe(409);
    expect(digest(await readFile(entry.original))).toBe(entry.spa.originalSha256);
    expect(accepts).toBe(0);
  });

  it("keeps the exact pinned source through a bodyless inconclusive acceptance without false FIXED", async () => {
    const calls: Calls = { created: 0, activated: 0, closed: 0 };
    const capturedShas: string[] = [];
    let qaCalls = 0;
    const capture = captureAdapter(calls);
    const app = await start(async (request) => {
      if (request.action === "capture") return capture(request);
      capturedShas.push(request.originalSha256 ?? "");
      const saved = JSON.parse(await readFile(request.configPath, "utf8")) as SpaRouteHealthConfig
        & { schemaVersion: string };
      const config = authoredRoute(saved);
      const result = await runSpaRouteHealthAcceptance({ authorized: true, route: config,
        originalPath: request.originalPath ?? "", expectedOriginalSha256: request.originalSha256 ?? "",
        outputRoot: request.outputPath,
        executeVerify: async (options) => await verifySpaRouteHealth({
          ...options, createBrowser: fakeBrowser(true, calls),
        }),
        executeQa: async () => { qaCalls++; throw Error("QA must not run after inconclusive verification"); },
      });
      expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
        verification: { status: "INCONCLUSIVE" }, regression: { status: "NOT_RUN" },
        postRegressionVerification: { status: "NOT_RUN" } });
      return result;
    });
    const entry = await successful(app);
    const response = await app.accept(entry.id);
    expect(response.status).toBe(202);
    const acceptanceId = String((await response.json() as { id: string }).id);
    expect(acceptanceId).not.toBe(entry.id);
    const job = await app.terminal(acceptanceId);
    expect(job["type"]).toBe("spa-route-health-accept");
    expect(job["state"]).not.toBe("completed");
    expect(JSON.stringify(job)).not.toContain("ROUTE_CONTENT_RESTORED");
    expect(capturedShas).toEqual([entry.spa.originalSha256]);
    expect(qaCalls).toBe(0);
    expect(digest(await readFile(entry.original))).toBe(entry.spa.originalSha256);
    expect((await fetch(`${app.server.url}${entry.spa.configDownloadUrl}`)).status).toBe(200);
    redacted(job, app.root);
    redacted(await app.history(), app.root);

    // A retry starts a distinct acceptance session but must not silently
    // recapture or rebaseline the original SHA after an inconclusive result.
    const retried = await app.accept(entry.id);
    expect(retried.status).toBe(202);
    const retryId = String((await retried.json() as { id: string }).id);
    expect(retryId).not.toBe(acceptanceId);
    expect(retryId).not.toBe(entry.id);
    const retryJob = await app.terminal(retryId);
    expect(retryJob["type"]).toBe("spa-route-health-accept");
    expect(retryJob["state"]).not.toBe("completed");
    expect(JSON.stringify(retryJob)).not.toContain("ROUTE_CONTENT_RESTORED");
    expect(capturedShas).toEqual([entry.spa.originalSha256, entry.spa.originalSha256]);
    expect(qaCalls).toBe(0);
    expect(digest(await readFile(entry.original))).toBe(entry.spa.originalSha256);
    redacted(retryJob, app.root);
    redacted(await app.history(), app.root);
  });
});
