import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  serveLocalUi, type LocalUiServer, type LocalUiBootHealthRequest,
  type LocalUiBootHealthCommandResult,
} from "../src/local-ui.js";
import { runBootHealthCapture, runBootHealthAccept,
  type BootHealthConfig, type BootHealthAcceptResult } from "../src/boot-health.js";
import type { PublicRouteHealthContent } from "../src/public-route-health.js";

const baseUrl = "http://127.0.0.1:41882/";
const path = "/documents/introduction";
const heading = "PRIVATE original chapter intro 4f2a";
const expectedMainTextSha256 = createHash("sha256")
  .update(`${heading} Authored expected repaired document with substantive main content.`)
  .digest("hex");
const form = { authorized: true, baseUrl, path, heading, expectedMainTextSha256 } as const;
const roots: string[] = [];
const servers: LocalUiServer[] = [];
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const uuid = "00000000-0000-4000-8000-000000000000";

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

type Adapter = (request: LocalUiBootHealthRequest) =>
  Promise<LocalUiBootHealthCommandResult | BootHealthAcceptResult>;

interface Harness {
  root: string;
  server: LocalUiServer;
  html: string;
  post: (body: unknown, token?: string, origin?: string) => Promise<Response>;
  accept: (id: string, body?: string, token?: string, origin?: string) => Promise<Response>;
  status: () => Promise<Record<string, unknown>>;
  job: (id: string) => Promise<Record<string, unknown>>;
  history: () => Promise<unknown>;
  terminal: (id: string) => Promise<Record<string, unknown>>;
}

async function start(adapter?: Adapter): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-boot-http-"));
  roots.push(root);
  const server = await serveLocalUi({
    outputRoot: root,
    async runScan() { throw new Error("Scanner must not run for boot-health contract tests"); },
    ...(adapter === undefined ? {} : { runBootHealth: adapter }),
  });
  servers.push(server);
  const html = await (await fetch(server.url)).text();
  const token = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
  if (token === undefined) throw new Error("Missing dashboard form CSRF token");
  const post = (body: unknown, csrf = token, origin = server.url) =>
    fetch(`${server.url}/api/boot-health`, {
      method: "POST", headers: {
        "Content-Type": "application/json", "X-TVDoctor-CSRF": csrf, Origin: origin,
      }, body: JSON.stringify(body),
    });
  const accept = (id: string, body?: string, csrf = token, origin = server.url) =>
    fetch(`${server.url}/api/boot-health/${id}/accept`, {
      method: "POST", headers: {
        "X-TVDoctor-CSRF": csrf, Origin: origin,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      }, ...(body === undefined ? {} : { body }),
    });
  const status = async () => await (await fetch(`${server.url}/api/status`)).json() as Record<string, unknown>;
  const job = async (id: string) =>
    await (await fetch(`${server.url}/api/jobs/${id}`)).json() as Record<string, unknown>;
  const history = async () => await (await fetch(`${server.url}/api/history`)).json() as unknown;
  const terminal = async (id: string) => {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      const result = await job(id);
      if (["completed", "partial", "failed", "cancelled"].includes(String(result["state"]))) return result;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("Boot health HTTP job did not settle within five seconds");
  };
  return { root, server, html, post, accept, status, job, history, terminal };
}

function expectPrivateFieldsRedacted(value: unknown, root: string): void {
  const text = JSON.stringify(value);
  for (const secret of [baseUrl, path, heading, root]) {
    expect(text, `Leaked private boot health field: ${secret}`).not.toContain(secret);
  }
}

interface BrowserCalls { created: number; inspected: number; closed: number; waited: number }
function fakeInitialBlankBrowser(calls: BrowserCalls) {
  const target = new URL(path, baseUrl).href;
  const content: PublicRouteHealthContent = {
    finalUrl: target, navigationCount: 1,
    headingCount: 0, headingVisible: false,
    mainCount: 1, headingInMainCount: 0, headingInMainVisible: false,
    headingContextSha256: null, sameHeadingNode: false,
    mainTextSha256: null, mainTextLength: 0, errorOrLoginShell: false,
  };
  return {
    async navigate(url: string) {
      expect(url).toBe(target);
      return { requestUrl: target, responseUrl: target, finalUrl: target, status: 200,
        method: "GET", mainFrameDocument: true, redirectCount: 0, navigationCount: 1,
        contentType: "text/html; charset=utf-8" };
    },
    async inspect(searchedHeading: string) {
      expect(searchedHeading).toBe(heading);
      calls.inspected++;
      return content;
    },
    async close() { calls.closed++; },
  };
}

function captureAdapter(calls: BrowserCalls) {
  return async (request: LocalUiBootHealthRequest): Promise<LocalUiBootHealthCommandResult> => {
    expect(request.action).toBe("capture");
    const saved = JSON.parse(await readFile(request.configPath, "utf8")) as
      BootHealthConfig & { schemaVersion: string };
    expect(saved).toEqual({
      schemaVersion: "tvdoctor.boot-health-config/v1",
      baseUrl, path, heading, expectedMainTextSha256,
    });
    const route: BootHealthConfig = {
      baseUrl: saved.baseUrl, path: saved.path,
      heading: saved.heading, expectedMainTextSha256: saved.expectedMainTextSha256,
    };
    const original = await runBootHealthCapture({
      authorized: true, route, outputRoot: request.outputPath,
      createBrowser: async () => {
        calls.created++;
        return fakeInitialBlankBrowser(calls);
      },
      pause: async (milliseconds) => {
        calls.waited++;
        expect(milliseconds).toBeGreaterThan(0);
      },
    });
    return {
      schemaVersion: "tvdoctor.boot-health-command/v1", status: original.classification,
      exitCode: original.classification === "VERIFIED_ORIGINAL" ? 1 : 3,
      shouldFail: true, regressionChecked: false,
      originalSha256: original.originalSha256, reason: original.reason,
      caveat: "Blank MAIN is a negative witness, not proof of a bug.",
    };
  };
}

async function captured(app: Harness): Promise<{
  id: string; original: string; config: string; pin: string; configUrl: string;
}> {
  const response = await app.post(form);
  expect(response.status).toBe(202);
  const { id } = await response.json() as { id: string };
  expect(id).toMatch(/^[0-9a-f-]{36}$/u);
  const job = await app.terminal(id);
  const proof = job["bootHealth"] as {
    status: string; originalSha256: string; acceptReady: boolean; configDownloadUrl: string;
  };
  expect(job).toMatchObject({ type: "boot-health", state: "completed" });
  expect(proof).toMatchObject({
    status: "VERIFIED_ORIGINAL", acceptReady: true,
    configDownloadUrl: `/api/boot-health/${id}/config`,
  });
  expect(proof.originalSha256).toMatch(/^[a-f0-9]{64}$/u);
  expectPrivateFieldsRedacted(job, app.root);
  expectPrivateFieldsRedacted(await app.history(), app.root);
  const original = join(app.root, id, "original.json");
  expect(sha256(await readFile(original))).toBe(proof.originalSha256);
  return {
    id, original, pin: proof.originalSha256, configUrl: proof.configDownloadUrl,
    config: join(app.root, ".boot-health-configs", `${id}.json`),
  };
}

describe("localhost boot-health HTTP contract", () => {
  it("returns unavailable status when no boot-health runner is installed", async () => {
    const app = await start();
    expect((await app.post(form)).status).toBe(503);
    expect((await app.accept(uuid)).status).toBe(503);
    expect((await fetch(`${app.server.url}/api/boot-health/${uuid}/config`)).status).toBe(404);
    expectPrivateFieldsRedacted(await app.history(), app.root);
  });

  it("requires exact authorized public GET content, CSRF and local origin before invoking the engine", async () => {
    let invoked = 0;
    const app = await start(async () => {
      invoked++;
      throw new Error("Untrusted request reached the boot engine");
    });
    const bad = [
      { ...form, authorized: false },
      { ...form, authorized: "true" },
      { ...form, unknown: "C:\\secrets\\private.json" },
      { ...form, baseUrl: "http://user:password@127.0.0.1:41882/" },
      { ...form, baseUrl: "http://127.0.0.1:41882/?token=private" },
      { ...form, path: "/documents/introduction?token=private" },
      { ...form, path: "/documents/introduction#target" },
      { ...form, path: "//private.example/secret" },
      { ...form, path: "/api/checkout" },
      { ...form, path: "/documents/../admin" },
      { ...form, heading: "<img onerror=alert(1)>" },
      { ...form, expectedMainTextSha256: "not-a-sha256" },
    ];
    for (const payload of bad) {
      const response = await app.post(payload);
      expect([400, 403], JSON.stringify(payload)).toContain(response.status);
      const body = await response.text();
      expect(body).not.toContain("password@127.0.0.1");
      expect(body).not.toContain("C:\\secrets");
      expect(body).not.toContain("<img");
    }
    expect((await app.post(form, "wrong")).status).toBe(403);
    expect((await app.post(form, undefined, "http://127.0.0.1:1")).status).toBe(403);
    expect((await fetch(`${app.server.url}/api/boot-health`, {
      method: "POST",
      headers: { Origin: app.server.url, "X-TVDoctor-CSRF":
        /name="tvdoctor-csrf" content="([^"]+)"/u.exec(app.html)?.[1] ?? "",
        "Content-Type": "text/plain" },
      body: JSON.stringify(form),
    })).status).toBe(415);
    expect(invoked).toBe(0);
    expectPrivateFieldsRedacted(await app.history(), app.root);
  });

  it("refuses unsupported or forged source results without a persisted browser witness", async () => {
    let calls = 0;
    const app = await start(async (request) => {
      calls++;
      expect(request.action).toBe("capture");
      return {
        schemaVersion: "tvdoctor.boot-health-command/v1", status: "VERIFIED_ORIGINAL",
        originalSha256: "a".repeat(64), exitCode: 1, shouldFail: true,
        regressionChecked: false, reason: null, caveat: "Unproven, forged capture",
      };
    });
    const response = await app.post(form);
    expect(response.status).toBe(202);
    const { id } = await response.json() as { id: string };
    const job = await app.terminal(id);
    expect(job["state"]).not.toBe("completed");
    expect(job["bootHealth"]).toBeUndefined();
    expect((await app.accept(id)).status).toBe(409);
    expect((await fetch(`${app.server.url}/api/boot-health/${id}/config`)).status).toBe(404);
    expect(calls).toBe(1);
    expectPrivateFieldsRedacted(job, app.root);
    expectPrivateFieldsRedacted(await app.history(), app.root);
  });

  it("creates an immutable original from an exact HTTP 200 fake-browser witness and privately exports the authored config", async () => {
    const calls: BrowserCalls = { created: 0, inspected: 0, closed: 0, waited: 0 };
    const app = await start(captureAdapter(calls));
    const source = await captured(app);
    expect(calls).toEqual({ created: 1, inspected: 3, closed: 1, waited: 2 });
    const original = JSON.parse(await readFile(source.original, "utf8")) as Record<string, unknown>;
    expect(original).toMatchObject({
      schemaVersion: "tvdoctor.boot-health-original/v1",
      browserAuthority: "isolated-chromium-exact-public-document-get",
      sourceDocumentStatus: 200, sourceDocumentNavigations: 1,
      blankMainObserved: true, settledSamples: 3,
      hydrationGraceMs: 1800, noRedirects: true,
    });
    expectPrivateFieldsRedacted(original, app.root);
    const download = await fetch(`${app.server.url}${source.configUrl}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition"))
      .toContain("attachment; filename=tvdoctor-boot-health-private.json");
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(download.headers.get("x-tvdoctor-source-status")).toBe("VERIFIED_ORIGINAL");
    expect(await download.json()).toEqual({
      schemaVersion: "tvdoctor.boot-health-config/v1",
      baseUrl, path, heading, expectedMainTextSha256,
    });
    expect((await fetch(`${app.server.url}/api/boot-health/${uuid}/config`)).status).toBe(404);
  });

  it("rejects body-bearing accepts, invalid origin and a tampered original before any verifier runs", async () => {
    let accepts = 0;
    const calls: BrowserCalls = { created: 0, inspected: 0, closed: 0, waited: 0 };
    const capture = captureAdapter(calls);
    const app = await start(async (request) => {
      if (request.action === "accept") {
        accepts++;
        throw new Error("Mutated witness must not reach acceptance engine");
      }
      return capture(request);
    });
    const source = await captured(app);
    expect((await app.accept(source.id, "{}")).status).toBe(413);
    expect((await app.accept(source.id, undefined, "wrong")).status).toBe(403);
    expect((await app.accept(source.id, undefined, undefined, "http://127.0.0.1:1")).status).toBe(403);
    const separateSession = await start(captureAdapter({ created: 0, inspected: 0, closed: 0, waited: 0 }));
    expect((await separateSession.accept(source.id)).status).toBe(409);
    expect((await fetch(`${separateSession.server.url}${source.configUrl}`)).status).toBe(404);
    await writeFile(source.original, '{"forged":"not browser evidence"}');
    expect((await app.accept(source.id)).status).toBe(409);
    expect((await fetch(`${app.server.url}${source.configUrl}`)).status).toBe(409);
    expect(accepts).toBe(0);
    expectPrivateFieldsRedacted(await app.history(), app.root);
  });

  it("refuses changed private configuration without silently rebaselining the source", async () => {
    let accepts = 0;
    const capture = captureAdapter({ created: 0, inspected: 0, closed: 0, waited: 0 });
    const app = await start(async (request) => {
      if (request.action === "accept") {
        accepts++;
        throw new Error("Changed private config must be rejected");
      }
      return capture(request);
    });
    const source = await captured(app);
    await writeFile(source.config, JSON.stringify({
      schemaVersion: "tvdoctor.boot-health-config/v1",
      baseUrl, path: "/changed-route", heading, expectedMainTextSha256,
    }));
    expect((await app.accept(source.id)).status).toBe(409);
    expect((await fetch(`${app.server.url}${source.configUrl}`)).status).toBe(409);
    expect(sha256(await readFile(source.original))).toBe(source.pin);
    expect(accepts).toBe(0);
  });

  it("keeps the same pinned original across separate inconclusive acceptance retries when the full MAIN text disagrees", async () => {
    let attempted = 0;
    let qaCalls = 0;
    let browserInstances = 0;
    const pins: string[] = [];
    const capture = captureAdapter({ created: 0, inspected: 0, closed: 0, waited: 0 });
    const app = await start(async (request) => {
      if (request.action === "capture") return capture(request);
      attempted++;
      pins.push(request.originalSha256 ?? "");
      const saved = JSON.parse(await readFile(request.configPath, "utf8")) as BootHealthConfig
        & { schemaVersion: string };
      const route: BootHealthConfig = { baseUrl: saved.baseUrl, path: saved.path,
        heading: saved.heading, expectedMainTextSha256: saved.expectedMainTextSha256 };
      const target = new URL(path, baseUrl).href;
      const result = await runBootHealthAccept({
        authorized: true, route, originalPath: request.originalPath ?? "",
        expectedOriginalSha256: request.originalSha256 ?? "",
        outputRoot: request.outputPath,
        createBrowser: async () => {
          browserInstances++;
          return {
            async navigate(url) {
              expect(url).toBe(target);
              return { requestUrl: url, responseUrl: url, finalUrl: url, status: 200,
                method: "GET", mainFrameDocument: true, redirectCount: 0, navigationCount: 1,
                contentType: "text/html" };
            },
            async inspect(searchedHeading) {
              expect(searchedHeading).toBe(heading);
              return {
                finalUrl: target, navigationCount: 1, mainCount: 1,
                headingCount: 1, headingVisible: true, headingInMainCount: 1,
                headingInMainVisible: true, headingContextSha256: "a".repeat(64),
                sameHeadingNode: true, mainTextLength: 120,
                mainTextSha256: "b".repeat(64), errorOrLoginShell: false,
              };
            },
            async close() { return; },
          };
        },
        pause: async () => undefined,
        executeQa: async () => {
          qaCalls++;
          throw new Error("Full MAIN content did not pass; QA must not certify repair");
        },
      });
      expect(result).toMatchObject({
        schemaVersion: "tvdoctor.boot-health-accept/v1",
        status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
        verification: { status: "INCONCLUSIVE" },
        regression: { status: "NOT_RUN" },
        postRegressionVerification: { status: "NOT_RUN" },
      });
      return result;
    });
    const source = await captured(app);
    for (let retry = 0; retry < 2; retry++) {
      const response = await app.accept(source.id);
      expect(response.status).toBe(202);
      const { id } = await response.json() as { id: string };
      expect(id).not.toBe(source.id);
      const acceptance = await app.terminal(id);
      expect(acceptance).toMatchObject({
        type: "boot-health-accept", state: "partial",
        bootHealthOriginalId: source.id,
        bootHealthAcceptance: {
          status: "INCONCLUSIVE",
          verification: { status: "INCONCLUSIVE" },
          regression: { status: "NOT_RUN" },
        },
      });
      expect(acceptance["bootHealthAcceptance"]).not.toMatchObject({
        status: "PAGE_CONTENT_RESTORED",
      });
      expectPrivateFieldsRedacted(acceptance, app.root);
      expect(sha256(await readFile(source.original))).toBe(source.pin);
    }
    expect(attempted).toBe(2);
    expect(browserInstances).toBe(2);
    expect(qaCalls).toBe(0);
    expect(pins).toEqual([source.pin, source.pin]);
    expect((await fetch(`${app.server.url}${source.configUrl}`)).status).toBe(200);
    expectPrivateFieldsRedacted(await app.history(), app.root);
  });

  it("does not publish a counterfeit PAGE_CONTENT_RESTORED without two verifications and complete QA artifacts", async () => {
    const capture = captureAdapter({ created: 0, inspected: 0, closed: 0, waited: 0 });
    const app = await start(async (request) => {
      if (request.action === "capture") return capture(request);
      return {
        schemaVersion: "tvdoctor.boot-health-accept/v1",
        status: "PAGE_CONTENT_RESTORED", exitCode: 0, shouldFail: false,
        originalSha256: request.originalSha256 ?? null, reason: null,
        verification: { status: "PAGE_CONTENT_RESTORED", artifact: "verification/verification.json" },
        postRegressionVerification: {
          status: "PAGE_CONTENT_RESTORED",
          artifact: "post-regression-verification/verification.json",
        },
        regression: { status: "COMPLETED", verified: 0, review: 0, untested: 0,
          reportSha256: "b".repeat(64), artifact: "regression/qa-summary.json" },
        caveat: "Claiming restored content without independent source evidence or completed REVIEW coverage is unsafe.",
      };
    });
    const source = await captured(app);
    const response = await app.accept(source.id);
    expect(response.status).toBe(202);
    const { id } = await response.json() as { id: string };
    const acceptance = await app.terminal(id);
    expect(acceptance).toMatchObject({ type: "boot-health-accept", state: "failed" });
    expect(acceptance["bootHealthAcceptance"]).toBeUndefined();
    expect(sha256(await readFile(source.original))).toBe(source.pin);
    expectPrivateFieldsRedacted(acceptance, app.root);
  });
});
