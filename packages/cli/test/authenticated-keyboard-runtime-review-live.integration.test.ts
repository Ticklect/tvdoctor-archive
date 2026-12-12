import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson } from "@tvdoctor/protocol";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";

const SECRET = "TVDOCTOR_JOURNEY_RUNTIME_REVIEW_SECRET";
async function serverFor(drift: boolean, secret: string) {
  const session = randomUUID();
  let flipped = false;
  const events: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    events.push(path);
    if (path === "/flip") {
      flipped = true;
      res.writeHead(204).end();
      return;
    }
    if (path === "/auth" && req.method === "POST") {
      let body = "";
      req.on("data", (value: Buffer) => { if (body.length < 100) body += value.toString("utf8"); });
      req.on("end", () => {
        if (body !== secret) { res.writeHead(403).end(); return; }
        res.writeHead(204, { "set-cookie": `runtime-session=${session}; HttpOnly; Path=/` }).end();
      });
      return;
    }
    const authorized = (req.headers.cookie ?? "").includes(`runtime-session=${session}`);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    if (path !== "/work") { res.writeHead(404).end(); return; }
    if (!authorized) {
      res.end(`<!doctype html><html lang="en"><body><h1>Sign in</h1>
      <form id="login"><label for="pin">Workspace passphrase</label>
      <input id="pin" type="password" autofocus><button type="submit">Sign in</button></form>
      <script>
      document.getElementById("pin").focus();
      document.getElementById("login").onsubmit = async e => {
        e.preventDefault(); const result = await fetch("/auth", {
          method:"POST", body:document.getElementById("pin").value
        }); if(result.ok) location.reload();
      };
      </script></body></html>`);
      return;
    }
    if (flipped) {
      // Same authorized URL, but the restored protected application shell is
      // substantively different. Its prior exception cannot be confirmed.
      res.end('<!doctype html><html><body><main><h1>Session changed</h1><button id="expired">Retry login</button></main><script>document.getElementById("expired").focus()</script></body></html>');
      return;
    }
    res.end(`<!doctype html><html lang="en"><body>
      <main><section role="region" aria-label="Workspace ready"><h1>Authenticated workspace</h1>
      <button id="first">First control</button><button id="next">Next control</button></section></main>
      <script>
        document.getElementById("first").focus();
        addEventListener("keydown", event => {
          if (event.key !== "Tab") return;
          ${drift ? 'void fetch("/flip", {method:"POST"});' : ""}
          throw new TypeError("PRIVATE_RUNTIME_MESSAGE_NOT_FOR_REPORT");
        });
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No server address");
  return {
    target: `http://127.0.0.1:${String(address.port)}/work`, events,
    close: () => new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

function journey() {
  return {
    schemaVersion: "tvdoctor.journey/v1", name: "Private authorized workspace sign-in",
    maxDurationMs: 30_000, steps: [
      { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
      { action: "type-from-env", env: SECRET }, { action: "press", key: "TAB" },
      { action: "expect-focus", role: "button", name: "Sign in" },
      { action: "press", key: "SELECT" },
      { action: "wait-for-ui", role: "region", name: "Workspace ready", state: "visible", timeoutMs: 8_000 },
      { action: "expect-focus", role: "button", name: "First control" },
      { action: "expect-route", path: "/work" },
    ],
  };
}

describe("authenticated REVIEW-only safe-keyboard exception witness", () => {
  it("never confirms an old exception when a same-path authenticated shell changes on restore", async () => {
    const secret = randomUUID();
    const previous = process.env[SECRET];
    process.env[SECRET] = secret;
    const app = await serverFor(true, secret);
    const base = await mkdtemp(join(tmpdir(), "tvdoctor-auth-runtime-review-"));
    try {
      const journeyPath = join(base, "auth-journey.json");
      await writeFile(journeyPath, JSON.stringify(journey()));
      const operations = createNodeCliOperations();
      let stdout = "";
      let stderr = "";
      const context: CliContext = {
        environment: { nodeVersion: process.version, platform: process.platform,
          architecture: process.arch },
        io: { writeStdout: (value) => { stdout += value; },
          writeStderr: (value) => { stderr += value; } },
        operations: { ...operations, inspectReport },
      };
      const output = join(base, "check");
      const exit = await runCli(["check", app.target, "--journey", journeyPath,
        "--mode", "quick", "--require-target-route", "--json", "--output", output], context);
      expect(exit).toBe(3);
      expect(stderr).not.toContain(secret);
      const report = parseTVDoctorReportJson(await readFile(join(output, "report.json"), "utf8"));
      expect(report.run.status).toBe("partial");
      expect(app.events).toContain("/auth");
      expect(app.events).toContain("/flip");
      const witnessed = report.issues.filter((issue) => issue.rule === "web.safe-keyboard-page-error");
      // A same-path but structurally different protected shell is not a
      // repeated original action, even if the first navigation threw.
      expect(witnessed).toHaveLength(0);
      expect(JSON.stringify(report)).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain("PRIVATE_RUNTIME_MESSAGE_NOT_FOR_REPORT");
      expect(stdout).not.toContain(secret);
      process.stdout.write(`AUTH_RUNTIME_CHANGED_SHELL ${JSON.stringify({
        exit, report: report.run.status, confirmed: witnessed.length,
        shellChanged: app.events.includes("/flip"),
      })}\n`);
    } finally {
      await app.close();
      await rm(base, { recursive: true, force: true });
      if (previous === undefined) Reflect.deleteProperty(process.env, SECRET);
      else process.env[SECRET] = previous;
    }
  }, 180_000);
});
