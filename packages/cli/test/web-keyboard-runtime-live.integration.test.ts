import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson } from "@tvdoctor/protocol";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";

async function fixture(): Promise<{ url: string; keyCount(): number; close(): Promise<void> }> {
  let keys = 0;
  const server: Server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/count-key") {
      keys += 1;
      response.writeHead(204).end();
      return;
    }
    const broken = new URL(request.url ?? "/", "http://127.0.0.1").pathname === "/broken";
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><html lang="en"><title>Keyboard runtime</title><body>
      <button id="first" type="button">Start</button>
      <button id="second" type="button">Next</button>
      <script>
        const first=document.getElementById('first');first.focus();
        document.addEventListener('keydown',(event)=>{
          if(event.key==='Tab') navigator.sendBeacon('/count-key', '');
          if(event.key==='Tab' && document.activeElement===first && ${JSON.stringify(broken)}){
            throw new TypeError('PRIVATE-APP-MESSAGE-NEVER-STORE');
          }
          if(event.key==='Tab' && document.activeElement===first && !${JSON.stringify(broken)}){
            console.error('PRIVATE-CONSOLE-ONLY-NEVER-STORE');
          }
        });
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Browser fixture failed to bind.");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    keyCount: () => keys,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

describe("real Chromium repeated safe-input pageerror discovery", () => {
  it("distinguishes independently recurring pageerror from console warnings, with no fake FIXED replay", async () => {
    const app = await fixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-runtime-live-"));
    const operations = createNodeCliOperations();
    const reports: string[] = [];
    try {
      for (const kind of ["broken", "healthy"] as const) {
        let stdout = "";
        const destination = join(root, kind);
        const context: CliContext = {
          environment: { nodeVersion: process.version, platform: process.platform,
            architecture: process.arch },
          io: {
            writeStdout: (value) => { stdout += value; },
            writeStderr: () => { /* Errors are asserted via the report and CLI JSON. */ },
          },
          operations: { ...operations, inspectReport },
        };
        const exit = await runCli(["check", `${app.url}/${kind}`, "--json", "--output", destination,
          "--mode", "quick", "--max-actions", "100", "--max-duration-ms", "30000"], context);
        const check = JSON.parse(stdout) as { status: string; scan: { status: string } };
        const reportBytes = await readFile(join(destination, "report.json"), "utf8");
        const report = parseTVDoctorReportJson(reportBytes);
        if (report.schemaVersion !== "tvdoctor.report/v1") throw new Error("Expected actual browser V1 report.");
        reports.push(reportBytes);
        const runtime = report.issues.filter((issue) => issue.rule === "web.safe-keyboard-page-error");
        if (kind === "broken") {
          process.stdout.write(`LIVE_RUNTIME_PROOF ${JSON.stringify(runtime.map((entry) => ({ id: entry.id,
            observed: entry.observed, reproduction: entry.reproduction.status })))}\n`);
          expect(runtime.length).toBeGreaterThanOrEqual(1);
          expect(runtime[0]).toMatchObject({ confidence: "deterministic", severity: "high",
            reproduction: { status: "unavailable" }, pack: "navigation" });
          expect(runtime[0]?.evidence.some((entry) => entry.kind === "deterministic-failure"
            && entry.artifact === null)).toBe(true);
          expect(report.replays.some((replay) => replay.issueId === runtime[0]?.id)).toBe(false);
          // The original runtime observation is REVIEW-only without a proven fix oracle.
          expect(check.status).toBe("REVIEW_REQUIRED");
          expect(exit).toBe(0);
        } else {
          expect(runtime).toHaveLength(0);
        }
        expect(check.scan.status).toBe("completed");
        expect(report.run.status).toBe("completed");
      }
      const combined = reports.join("\n");
      expect(combined).not.toContain("PRIVATE-APP-MESSAGE-NEVER-STORE");
      expect(combined).not.toContain("PRIVATE-CONSOLE-ONLY-NEVER-STORE");
      expect(combined).toContain("web.safe-keyboard-page-error");
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("counts browser inputs across traversal and fresh recurrence within a shared cap", async () => {
    const app = await fixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-runtime-budget-"));
    const operations = createNodeCliOperations();
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: { writeStdout: () => undefined, writeStderr: () => undefined },
      operations: { ...operations, inspectReport },
    };
    try {
      // Verified-local traversal completes this two-button fixture within a
      // handful of presses, so the binding-cap leg uses 3 (below the minimum
      // exploration + recurrence presses) to keep proving partial exhaustion.
      for (const cap of [3, 100]) {
        const before = app.keyCount();
        const destination = join(root, String(cap));
        await runCli(["check", `${app.url}/broken`, "--json", "--output", destination,
          "--mode", "quick", "--max-actions", String(cap), "--max-duration-ms", "30000"], context);
        const report = parseTVDoctorReportJson(await readFile(join(destination, "report.json"), "utf8"));
        if (report.schemaVersion !== "tvdoctor.report/v1") throw new Error("Expected V1 report.");
        expect(report.coverage.actionsSent).toBeLessThanOrEqual(cap);
        expect(report.coverage.budget.maxActions).toBe(cap);
        await expect.poll(() => app.keyCount() - before, { timeout: 3_000 }).toBe(report.coverage.actionsSent);
        if (cap === 3) expect(report.run.status).toBe("partial");
        else expect(report.issues.some((issue) => issue.rule === "web.safe-keyboard-page-error")).toBe(true);
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
