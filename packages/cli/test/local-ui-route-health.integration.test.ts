import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  serveLocalUi, type LocalUiServer, type LocalUiRouteHealthRequest,
  type LocalUiRouteHealthCommandResult,
} from "../src/local-ui.js";
import { capturePublicRouteHealthOriginal, hashExpectedPublicMainText,
  type PublicRouteHealthRoute } from "../src/public-route-health.js";

const roots: string[] = [];
const servers: LocalUiServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const baseUrl = "http://127.0.0.1:41842/";
const heading = "Private manuscript NOT FOR JSON";
const route = "/docs/reference";
const contentHash = hashExpectedPublicMainText(`${heading} This documentation is available after repair.`);
const privateFields = { baseUrl, path: route, heading,
  expectedMainTextSha256: contentHash, authorized: true };

async function start(runRouteHealth?: (request: LocalUiRouteHealthRequest) =>
  Promise<LocalUiRouteHealthCommandResult>) {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-route-"));
  roots.push(root);
  const server = await serveLocalUi({ outputRoot: root,
    async runScan() { throw new Error("legacy scan must never run"); },
    ...(runRouteHealth === undefined ? {} : { runRouteHealth }),
  });
  servers.push(server);
  const html = await (await fetch(server.url)).text();
  const token = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
  if (token === undefined) throw new Error("Missing CSRF token");
  const send = (body: object, csrf = token, origin = server.url) => fetch(`${server.url}/api/route-health`, {
    method: "POST", headers: { "Content-Type": "application/json",
      "X-TVDoctor-CSRF": csrf, Origin: origin }, body: JSON.stringify(body),
  });
  const accept = (id: string, extra?: string) => fetch(`${server.url}/api/route-health/${id}/accept`, {
    method: "POST", headers: { Origin: server.url, "X-TVDoctor-CSRF": token,
      ...(extra === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(extra === undefined ? {} : { body: extra }),
  });
  const status = async () => await (await fetch(`${server.url}/api/status`)).json() as Record<string, unknown>;
  const terminal = async (): Promise<Record<string, unknown>> => {
    for (let index = 0; index < 150; index += 1) {
      const job = await status();
      if (["completed", "partial", "failed", "cancelled"].includes(String(job["state"]))) return job;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("Route capture did not finish.");
  };
  return { root, server, html, send, accept, status, terminal };
}

describe("localhost public route recovery security and evidence-backed workflow", () => {
  it("does not offer unavailable route recovery in a scanner-only dashboard", async () => {
    const app = await start();
    expect(app.html).toContain("route-health");
    expect(app.html).toContain("disabled");
    expect((await app.send(privateFields)).status).toBe(503);
  });

  it("rejects missing consent, private URL/heading, unknown options and CSRF before Chromium", async () => {
    let calls = 0;
    const app = await start(async () => { calls += 1; throw new Error("not expected"); });
    const cases = [
      { ...privateFields, authorized: false },
      { ...privateFields, baseUrl: "http://user:password@127.0.0.1:41842/" },
      { ...privateFields, path: "/docs/reference?token=private" },
      { ...privateFields, heading: "https://private.example/profile" },
      { ...privateFields, expectedMainTextSha256: "unknown" },
      { ...privateFields, arbitraryConfigPath: "C:\\private\\secret.json" },
    ];
    for (const body of cases) {
      const response = await app.send(body);
      expect([400, 403]).toContain(response.status);
      const result = await response.text();
      expect(result).not.toContain("password@127.0.0.1");
      expect(result).not.toContain("C:\\private");
    }
    expect((await app.send(privateFields, "invalid-token")).status).toBe(403);
    expect((await app.send(privateFields, undefined, "http://127.0.0.1:33333")).status).toBe(403);
    expect(calls).toBe(0);
  });

  it("captures a source-bound original, redacts authored text and refuses acceptance after witness tampering", async () => {
    let captures = 0;
    let accepts = 0;
    const app = await start(async (request) => {
      if (request.action === "accept") {
        accepts += 1;
        throw new Error("tampered original should never reach public verifier");
      }
      captures += 1;
      const config = JSON.parse(await readFile(request.configPath, "utf8")) as PublicRouteHealthRoute;
      const target = new URL(config.path, config.baseUrl).href;
      const original = await capturePublicRouteHealthOriginal({
        authorized: true, route: config, outputRoot: request.outputPath,
        createBrowser: async () => ({
          async navigate(url) {
            expect(url).toBe(target);
            return { requestUrl: url, responseUrl: url, finalUrl: url,
              status: 404, method: "GET", mainFrameDocument: true,
              redirectCount: 0, navigationCount: 1, contentType: "text/html" };
          },
          async inspect() { throw new Error("original capture must not inspect repaired content"); },
          async close() { return; },
        }),
      });
      return { schemaVersion: "tvdoctor.public-route-health-command/v1",
        status: original.classification, originalSha256: original.originalSha256,
        exitCode: 1, shouldFail: true, regressionChecked: false, reason: original.reason };
    });
    const response = await app.send(privateFields);
    expect(response.status).toBe(202);
    const job = await app.terminal();
    expect(job).toMatchObject({ type: "route-health", state: "completed",
      routeHealth: { status: "VERIFIED_ORIGINAL", acceptReady: true } });
    const id = String(job["id"]);
    const sha = (job["routeHealth"] as { originalSha256: string }).originalSha256;
    expect(sha).toMatch(/^[a-f0-9]{64}$/u);
    const configUrl = (job["routeHealth"] as { configDownloadUrl: string }).configDownloadUrl;
    expect(configUrl).toBe(`/api/route-health/${id}/config`);
    const configDownload = await fetch(app.server.url + configUrl);
    expect(configDownload.status).toBe(200);
    expect(configDownload.headers.get("content-disposition"))
      .toContain("attachment; filename=tvdoctor-public-route-private.json");
    expect(configDownload.headers.get("cache-control")).toBe("no-store");
    expect(await configDownload.json()).toEqual({
      schemaVersion: "tvdoctor.public-route-health-config/v1",
      baseUrl, path: route, heading, expectedMainTextSha256: contentHash,
    });
    expect((await fetch(app.server.url + "/api/route-health/00000000-0000-4000-8000-000000000000/config")).status)
      .toBe(404);
    const originalPath = join(app.root, id, "original.json");
    expect(createHash("sha256").update(await readFile(originalPath)).digest("hex")).toBe(sha);
    const api = JSON.stringify(job);
    expect(api).not.toContain(heading);
    expect(api).not.toContain(baseUrl);
    expect(api).not.toContain(route);
    expect(api).not.toContain(app.root);
    expect((await app.accept(id, "{}" )).status).toBe(413);
    await writeFile(originalPath, '{"tampered":"original same file"}');
    expect((await app.accept(id)).status).toBe(409);
    expect((await fetch(app.server.url + configUrl)).status).toBe(409);
    expect(captures).toBe(1);
    expect(accepts).toBe(0);
  });
});
