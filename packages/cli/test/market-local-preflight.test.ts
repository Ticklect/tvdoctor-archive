import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveLocalUi, type LocalUiServer } from "../src/local-ui.js";

const created: string[] = [];
const servers: LocalUiServer[] = [];
const touched = new Map<string, string | undefined>();
function setEnv(name: string, value?: string): void {
  if (!touched.has(name)) touched.set(name, process.env[name]);
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const [key, old] of touched) {
    if (old === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = old;
  }
  touched.clear();
  for (const path of created.splice(0)) await rm(path, { recursive: true, force: true });
});

async function localSession() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-preflight-"));
  created.push(root);
  let callbackCount = 0;
  const server = await serveLocalUi({
    outputRoot: join(root, "ui"),
    runScan: async () => { throw new Error("A scanner must not run in preflight tests."); },
    runProject: async () => {
      callbackCount++;
      throw new Error("No browser callback should run in invalid preflight.");
    },
    runProjectAccept: async () => { throw new Error("Acceptance not expected."); },
  });
  servers.push(server);
  const response = await fetch(server.url);
  expect(response.status).toBe(200);
  const csrf = /name="tvdoctor-csrf" content="([a-zA-Z0-9_-]+)"/u.exec(await response.text())?.[1];
  if (!csrf) throw new Error("No local form token.");
  return { server, root, csrf, callbacks: () => callbackCount };
}

async function submit(session: Awaited<ReturnType<typeof localSession>>, env: string) {
  const secretUrl = `http://127.0.0.1:4173/private-${randomUUID()}`;
  const response = await fetch(`${session.server.url}/api/project`, {
    method: "POST",
    headers: { Origin: session.server.url, "X-TVDoctor-CSRF": session.csrf,
      "Content-Type": "application/json" },
    body: JSON.stringify({ baseUrl: secretUrl, mode: "quick", failOn: "any",
      interactions: false, authorized: true, routes: [{ id: "workspace", path: "/workspace", journeyEnv: env }] }),
  });
  const text = await response.text();
  expect(text).not.toContain(secretUrl);
  expect(text).not.toContain(env);
  expect(response.status).toBe(422);
  expect(session.callbacks()).toBe(0);
  const current = await fetch(`${session.server.url}/api/status`);
  expect(await current.json()).toMatchObject({ state: "idle" });
  return text;
}

describe("localhost protected project onboarding fail-closed preflight", () => {
  it("returns actionable missing journey environment without opening Chromium", async () => {
    const session = await localSession();
    const name = "TVDOCTOR_JOURNEY_MARKET_MISSING_FILE_" + randomUUID().replaceAll("-", "").toUpperCase();
    setEnv(name);
    const text = await submit(session, name);
    expect(text).toContain("environment variable is not configured");
    expect(text).toContain("No browser scan was started");
  });

  it("rejects malformed journey files without echoing private contents or paths", async () => {
    const session = await localSession();
    const name = "TVDOCTOR_JOURNEY_MARKET_FILE_" + randomUUID().replaceAll("-", "").toUpperCase();
    const path = join(session.root, "private.json");
    await writeFile(path, '{"secret":"CANARY_DO_NOT_ECHO"}\n');
    setEnv(name, path);
    const text = await submit(session, name);
    expect(text).toContain("journey JSON file is missing, unsafe or invalid");
    expect(text).not.toContain(path);
    expect(text).not.toContain("CANARY_DO_NOT_ECHO");
  });

  it("rejects an otherwise valid journey with missing private credential input", async () => {
    const session = await localSession();
    const suffix = randomUUID().replaceAll("-", "").toUpperCase();
    const fileEnv = "TVDOCTOR_JOURNEY_MARKET_FILE_" + suffix;
    const secretEnv = "TVDOCTOR_JOURNEY_MARKET_SECRET_" + suffix;
    const path = join(session.root, "journey.json");
    await writeFile(path, JSON.stringify({ schemaVersion: "tvdoctor.journey/v1",
      name: "Disposable test account", steps: [{ action: "type-from-env", env: secretEnv }] }));
    setEnv(fileEnv, path);
    setEnv(secretEnv);
    const text = await submit(session, fileEnv);
    expect(text).toContain("secret variable is missing");
    expect(text).not.toContain(path);
    expect(text).not.toContain(secretEnv);
  });
});
