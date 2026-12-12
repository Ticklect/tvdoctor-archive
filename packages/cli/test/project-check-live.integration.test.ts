import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";

async function fixture(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path !== "/healthy" && path !== "/broken") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (path === "/healthy") {
      response.end(`<!doctype html><html lang="en"><title>Healthy UI</title><body>
        <button id="first" type="button" autofocus>Start</button>
        <button id="second" type="button">Next</button>
        <script>document.getElementById('first').focus()</script></body></html>`);
    } else {
      response.end(`<!doctype html><html lang="en"><title>Broken modal</title><body>
        <section id="settings" role="dialog" aria-modal="true" aria-label="Settings">
          <button id="confirm" type="button">Confirm</button>
        </section><button id="background" type="button">Background action</button>
        <script>document.getElementById('confirm').focus()</script></body></html>`);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture failed to bind.");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

describe("real Chromium multi-route project check", () => {
  it("reuses production check twice, saves original route reports and fails policy on a real defect", async () => {
    const app = await fixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-project-live-"));
    const path = join(root, "project.json");
    const output = join(root, "reports");
    const operations = createNodeCliOperations();
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform,
        architecture: process.arch },
      io: {
        writeStdout: () => { /* The command overrides stdout for this test. */ },
        writeStderr: () => { /* The command overrides stderr for this test. */ },
      },
      operations: { ...operations, inspectReport },
    };
    await writeFile(path, JSON.stringify({
      schemaVersion: "tvdoctor.project/v1", baseUrl: app.origin,
      mode: "quick", failOn: "any", interactions: false,
      routes: [{ id: "healthy", path: "/healthy" }, { id: "broken", path: "/broken" }],
    }));
    let stdout = "";
    let stderr = "";
    try {
      const result = await runCli(["project", "--config", path, "--output", output,
        "--authorized", "--json"], {
        ...context,
        io: { writeStdout: (value) => { stdout += value; },
          writeStderr: (value) => { stderr += value; } },
      });
      const summary = JSON.parse(stdout) as {
        schemaVersion: string; status: string; exitCode: number; shouldFail: boolean;
        summary: { routes: number; verified: number; partial: number };
        routes: { id: string; status: string; reportRelativePath: string | null }[];
      };
      const persisted = JSON.parse(await readFile(join(output, "summary.json"), "utf8")) as typeof summary;
      expect(stderr).toBe("");
      expect(result).toBe(EXIT_CODES.environmentFailure);
      expect(summary).toMatchObject({
        schemaVersion: "tvdoctor.project-check/v1", status: "FINDINGS", exitCode: 1,
        shouldFail: true, summary: { routes: 2, partial: 0 },
      });
      expect(summary.summary.verified).toBeGreaterThanOrEqual(1);
      expect(summary.routes.map((entry) => entry.id)).toEqual(["healthy", "broken"]);
      expect(summary.routes.find((entry) => entry.id === "broken")).toMatchObject({
        status: "FINDINGS", reportRelativePath: "broken/report.json",
      });
      expect(persisted).toEqual(summary);
      const broken = JSON.parse(await readFile(join(output, "broken", "report.json"), "utf8")) as {
        issues: { rule: string; confidence: string }[];
      };
      expect(broken.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(true);
      // The aggregate cannot silently turn two audited routes into all-app certification.
      expect(JSON.stringify(summary)).toContain("bounded audit");
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 150_000);
});
