import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";

const PRIVATE_ERROR = "PRIVATE-STARTUP-CANARY-secret-42a18b61";

async function startFixture(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    if (request.url !== "/app") {
      response.writeHead(404).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dashboard</title></head>
      <body><main><h1>Dashboard</h1><nav aria-label="Primary">
      <button type="button" id="menu-trigger">Open menu</button></nav></main>
      <script>document.getElementById("menu-trigger").focus();</script>
      <script>throw new TypeError(${JSON.stringify(PRIVATE_ERROR)});</script>
      </body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Test server port missing.");
  return {
    url: `http://127.0.0.1:${String(address.port)}/app`,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

async function everySavedByte(root: string): Promise<Buffer[]> {
  const result: Buffer[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) result.push(await readFile(path));
      else throw new Error("Unexpected symlink in QA output.");
    }
  };
  await visit(root);
  return result;
}

describe("public QA startup runtime failures, real Chromium", () => {
  it("exposes a genuine startup exception as REVIEW, without leaking its application-authored message", async () => {
    const app = await startFixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-startup-live-"));
    const output = join(root, "qa");
    try {
      let stdout = "";
      let stderr = "";
      const context: CliContext = {
        environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
        io: { writeStdout: (part) => { stdout += part; }, writeStderr: (part) => { stderr += part; } },
        operations: { ...createNodeCliOperations(), inspectReport },
      };
      const exit = await runCli(["qa", app.url, "--no-interactions", "--output", output, "--json"], context);
      const response = JSON.parse(stdout) as {
        schemaVersion: string; status: string; summary: { verified: number; review: number } | null;
      };
      const original = parseTVDoctorReportJson(await readFile(join(output, "original", "report.json"), "utf8"));
      if (original.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected original V1 report.");
      const startup = original.issues.filter((item) => item.rule === "web.startup-uncaught-page-error");
      process.stdout.write(`LIVE_QA_STARTUP ${JSON.stringify({ exit, status: response.status,
        originalStatus: original.run.status, ruleCount: startup.length,
        reviewCount: response.summary?.review, verifiedCount: response.summary?.verified })}\n`);
      expect(response.schemaVersion).toBe("tvdoctor.qa/v1");
      expect(startup).toHaveLength(1);
      expect(startup[0]).toMatchObject({
        confidence: "heuristic", severity: "high", pack: "navigation",
        reproduction: { status: "unavailable" }, transition: null,
      });
      expect(original.replays.some((entry) => entry.issueId === startup[0]?.id)).toBe(false);
      expect(response.summary?.review).toBeGreaterThanOrEqual(1);
      expect([0, 3]).toContain(exit);
      if (exit === 0) expect(response.status).toBe("REVIEW_REQUIRED");
      else expect(response.status).toBe("INCONCLUSIVE");
      expect(stdout + stderr).not.toContain(PRIVATE_ERROR);
      const marker = Buffer.from(PRIVATE_ERROR);
      for (const bytes of await everySavedByte(output)) {
        expect(bytes.includes(marker)).toBe(false);
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
