import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { readLocalTriage } from "../src/local-ui-triage.js";

async function startApp(idless = false): Promise<{ target: string; visited: string[]; close(): Promise<void> }> {
  const visited: string[] = [];
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    visited.push(path);
    if (path === "/help") {
      response.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        .end("<!doctype html><html><body><main><h1>Help page missing</h1></main></body></html>");
      return;
    }
    if (path === "/delete-account") {
      response.writeHead(200).end("Dangerous route must never open");
      return;
    }
    if (path !== "/workspace") {
      response.writeHead(404).end("Missing fixture route");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Help dashboard</title></head>
      <body><main><h1>Product support</h1><nav aria-label="Help navigation">
      <a ${idless ? "" : 'id="help-route"'} href="/help">Help</a>
      <a id="delete-route" href="/delete-account">Delete account</a></nav></main>
      <script>document.querySelector('a[href="/help"]').focus();</script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No test server port.");
  return {
    target: `http://127.0.0.1:${String(address.port)}/workspace`, visited,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

describe("public QA opt-in functional link failures", () => {
  it.each([false, true])("records an actual failed %s-ID document GET as REVIEW without unsafe navigation or FIXED", async (idless) => {
    const app = await startApp(idless);
    const base = await mkdtemp(join(tmpdir(), "tvdoctor-qa-safe-link-live-"));
    const output = join(base, "qa");
    try {
      const operations = createNodeCliOperations();
      let stdout = "";
      let stderr = "";
      const context: CliContext = {
        environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
        io: { writeStdout: (part) => { stdout += part; }, writeStderr: (part) => { stderr += part; } },
        operations: { ...operations, inspectReport },
      };
      const exit = await runCli(["qa", app.target, "--safe-links", "--mode", "standard", "--output", output, "--json"], context);
      const response = JSON.parse(stdout) as {
        schemaVersion: string; status: string; exitCode: number;
        originalPath: string | null; summary: { review: number; verified: number } | null;
      };
      const report = parseTVDoctorReportJson(await readFile(join(output, "original", "report.json"), "utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("QA report must be V1.");
      const observed = report.issues.filter((issue) => issue.rule === "web.safe-link-document-failure");
      process.stdout.write(`LIVE_QA_LINK_OBSERVATION ${JSON.stringify({ exit, status: response.status,
        run: report.run.status, visited: app.visited, observed: observed.map((issue) =>
          ({ rule: issue.rule, observed: issue.observed, confidence: issue.confidence,
            reproduction: issue.reproduction.status })) })}\n`);
      expect(stderr).toBe("");
      expect(response.schemaVersion).toBe("tvdoctor.qa/v1");
      expect(response.originalPath).toBe(join(output, "original", "report.json"));
      expect(app.visited).toContain("/help");
      expect(app.visited).not.toContain("/delete-account");
      expect(observed.length).toBeGreaterThan(0);
      for (const issue of observed) {
        expect(issue).toMatchObject({
          rule: "web.safe-link-document-failure", confidence: "heuristic",
          reproduction: { status: "unavailable" }, transition: null,
        });
        expect(issue.observed).toContain("HTTP 404");
        expect(JSON.stringify(issue)).not.toContain(app.target);
        expect(report.replays.some((replay) => replay.issueId === issue.id)).toBe(false);
      }
      const cards = await readLocalTriage(output,
        "00000000-0000-0000-0000-000000000000", "qa", report.run.status);
      const card = cards.findings.find((finding) => finding.rule === "web.safe-link-document-failure");
      expect(card).toMatchObject({
        guidance: {
          impact: expect.stringContaining("HTTP error page"),
          investigate: expect.stringContaining("route"),
          verification: expect.stringContaining("REVIEW only"),
        },
      });
      expect(JSON.stringify(cards)).not.toContain(app.target);
      expect(JSON.stringify(cards)).not.toContain("Help page missing");
      expect(response.summary?.review).toBeGreaterThanOrEqual(1);
      expect([0, 3]).toContain(exit);
      if (exit === 0) {
        expect(response.status).toBe("REVIEW_REQUIRED");
        expect(response.summary?.verified).toBe(0);
      } else expect(response.status).toBe("INCONCLUSIVE");
      const brief = await readFile(join(output, "AGENT_REPAIR_BRIEF.md"), "utf8");
      expect(brief).not.toContain("independently FIXED");
      expect(brief).not.toContain(app.target);
    } finally {
      await app.close();
      await rm(base, { recursive: true, force: true });
    }
  }, 180_000);
});
