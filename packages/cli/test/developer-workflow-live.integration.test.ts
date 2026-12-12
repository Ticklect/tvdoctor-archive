import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { runCli, EXIT_CODES, type CliContext } from "../src/cli.js";
import { readLocalTriage } from "../src/local-ui-triage.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport, type ReportTriage } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";

/**
 * A server-owned, mutable web application. Its modal is open on the invoice
 * route, with a real account sidebar behind it. The same URL serves the patch
 * after repair so saved replay evidence must be reused unchanged.
 */
async function dashboardFixture(): Promise<{
  url: string;
  events: string[];
  repair(): void;
  close(): Promise<void>;
}> {
  let repaired = false;
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/focus-sidebar") {
      events.push("sidebar-focused");
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    if (pathname !== "/workspace") {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    }).end(`<!doctype html>
      <html lang="en"><head><meta charset="utf-8"><title>Accounts | Invoice export</title>
      <style>
        body{font:16px system-ui;margin:0;color:#17202f;background:#f2f5f9}
        header{padding:18px 32px;background:#17335e;color:white}
        main{display:grid;grid-template-columns:220px 1fr;min-height:70vh}
        nav{grid-column:1;grid-row:1;background:#fff;padding:28px}
        nav a{display:block;padding:12px;margin-bottom:8px}
        article{grid-column:2;grid-row:1;padding:28px}
        [role=dialog]{position:fixed;left:40%;top:25%;z-index:10;padding:28px;
          background:white;border:2px solid #31568c;box-shadow:0 5px 30px #5558}
      </style></head><body>
      <header><h1>Acme Accounts</h1></header>
      <main><article><h2>Invoices</h2><p>Review an export before downloading.</p></article>
        <div role="dialog" aria-modal="true" aria-label="Export invoice" id="invoice-dialog">
          <h2>Export invoice</h2><p>Review this invoice export.</p>
          <button id="review-invoice" type="button">Review export</button>
        </div>
        <nav aria-label="Account sidebar">
          <a href="#overview" id="overview-link">Overview</a>
          <a href="#invoices" id="invoices-link">Invoices</a>
        </nav>
      </main>
      <script>
        const dialogControl = document.getElementById("review-invoice");
        dialogControl.focus();
        document.addEventListener("focusin", (event) => {
          if (event.target.closest("nav")) {
            const marker = new Image();
            marker.src = "/focus-sidebar?nonce=" + Math.random();
          }
        });
        ${repaired ? `document.addEventListener("keydown", (event) => {
          if (event.key === "Tab") {
            event.preventDefault();
            dialogControl.focus();
          }
        });` : ""}
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Dashboard fixture did not bind.");
  return {
    url: `http://127.0.0.1:${String(address.port)}/workspace`,
    events,
    repair() { repaired = true; },
    async close() {
      await new Promise<void>((resolve, reject) => server.close((error) =>
        error === undefined ? resolve() : reject(error)));
    },
  };
}

function productionCli() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        architecture: process.arch,
      },
      io: {
        writeStdout: (message) => { stdout += message; },
        writeStderr: (message) => { stderr += message; },
      },
      operations: {
        ...operations,
        inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }),
      },
    };
    const exit = await runCli(args, context);
    return { exit, stdout, stderr };
  };
}

describe("real Chromium developer workflow through the public CLI", () => {
  it("checks a dashboard, gives offline repro instructions, verifies a patch, and refuses partial comparison", async () => {
    const app = await dashboardFixture();
    const directory = await mkdtemp(join(tmpdir(), "tvdoctor-developer-workflow-"));
    const cli = productionCli();
    const original = join(directory, "original");
    const limited = join(directory, "limited");
    const compared = join(directory, "compared");
    const scanArgs = ["--mode", "standard", "--max-actions", "400",
      "--max-duration-ms", "45000"];
    try {
      const check = await cli(["check", app.url, "--interactions", "--json",
        "--output", original, ...scanArgs]);
      expect(check.exit, check.stdout + check.stderr).toBe(EXIT_CODES.environmentFailure);
      expect(check.stdout.trim().split("\n")).toHaveLength(1);
      const checked = JSON.parse(check.stdout) as {
        schemaVersion: string;
        status: string;
        shouldFail: boolean;
        policy: { failOn: string; keyboardInteractions: boolean };
        scan: { status: string; reportPath: string; issueCount: number };
        triage: ReportTriage;
        nextActions: string[];
      };
      expect(checked).toMatchObject({
        schemaVersion: "tvdoctor.developer-check/v1", status: "FINDINGS", shouldFail: true,
        policy: { failOn: "any", keyboardInteractions: true },
        scan: { status: "completed", reportPath: join(original, "report.json") },
        triage: { schemaVersion: "tvdoctor.triage/v1", coverage: {
          incomplete: false, observedOnly: true, noFindingsMeansFixed: false,
        } },
      });
      const originalReportPath = join(original, "report.json");
      const originalBytes = await readFile(originalReportPath);
      const originalSha256 = createHash("sha256").update(originalBytes).digest("hex");
      const report = parseTVDoctorReportJson(originalBytes.toString("utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected a real v1 scan report.");
      expect(report.run.status).toBe("completed");
      expect(report.coverage.budget.exhausted).toEqual([]);
      expect(report.target.environment["inputMode"]).toBe("keyboard");
      const issue = report.issues.find((candidate) => candidate.rule === "keyboard.modal-focus-escape"
        && candidate.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === candidate.id));
      expect(issue, JSON.stringify(report.issues.map(({ rule, confidence }) => ({ rule, confidence })))).toBeDefined();
      if (issue === undefined) throw new Error("No independently replayable modal finding in Chromium scan.");
      expect(app.events).toContain("sidebar-focused");

      const actionable = checked.triage.findings.find((finding) => finding.id === issue.id);
      expect(actionable).toMatchObject({
        id: issue.id, rule: "keyboard.modal-focus-escape", pack: "navigation",
        classification: "VERIFIED", confidence: "deterministic",
        reproduction: { status: "deterministic", freshlyVerified: false, stepCount: 1 },
      });
      expect(actionable?.expected.length).toBeGreaterThan(0);
      expect(actionable?.observed.length).toBeGreaterThan(0);
      expect(checked.triage.summary.VERIFIED).toBeGreaterThanOrEqual(1);
      // More than one modal rule may be independently VERIFIED on this page.
      // `check` recommends the first prioritised replayable triage issue, not
      // necessarily the focus-escape issue selected above for the repair loop.
      // Verify its suggested commands resolve to a REAL, replayable original
      // finding instead of coupling to nondeterministic issue-ID ordering.
      const recommended = checked.triage.findings.find((finding) =>
        finding.classification === "VERIFIED" && finding.reproduction.status === "deterministic");
      expect(recommended).toBeDefined();
      if (recommended === undefined) throw new Error("Missing a recommended original replay.");
      expect(report.issues.some((candidate) => candidate.id === recommended.id
        && candidate.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === candidate.id))).toBe(true);
      expect(["keyboard.modal-focus-escape", "keyboard.modal-tab-focus-loss",
        "keyboard.modal-open-focus-not-transferred"]).toContain(recommended.rule);
      expect(checked.nextActions).toEqual(expect.arrayContaining([
        expect.stringContaining(`uiproof replay ${recommended.id}`),
        expect.stringContaining(`uiproof verify-fix ${recommended.id}`),
      ]));
      expect(checked.nextActions.some((action) =>
        action.includes(`--report ${JSON.stringify(originalReportPath)}`))).toBe(true);

      // `findings` consumes exactly the saved report. It neither scans nor
      // executes a reproduction when asked to return offline JSON evidence.
      const browserEvents = app.events.length;
      const findings = await cli(["findings", "--report", originalReportPath, "--json"]);
      expect(findings.exit, findings.stdout + findings.stderr).toBe(EXIT_CODES.success);
      expect(findings.stdout.trim().split("\n")).toHaveLength(1);
      const offline = JSON.parse(findings.stdout) as ReportTriage;
      expect(offline).toMatchObject({
        schemaVersion: "tvdoctor.triage/v1", run: { id: report.run.id, status: "completed" },
        summary: { VERIFIED: checked.triage.summary.VERIFIED },
      });
      expect(offline.findings.find((finding) => finding.id === issue.id)).toEqual(actionable);
      expect(app.events).toHaveLength(browserEvents);

      const triage = await readLocalTriage(original, "developer-session", "navigation", "completed");
      const surfaced = triage.findings.find((finding) => finding.id === issue.id);
      expect(surfaced).toMatchObject({
        rule: "keyboard.modal-focus-escape", confidence: "deterministic", source: "Navigation",
      });
      expect(surfaced?.recordedReplayActions).toBeGreaterThan(0);
      expect(surfaced?.reportUrl).toContain("/reports/developer-session/report.html#");
      expect(JSON.stringify(triage)).not.toContain(app.url);

      const verified = async (args: readonly string[] = []) => {
        const response = await cli(["verify-fix", issue.id, "--report", originalReportPath,
          "--sha256", originalSha256, "--target", app.url, "--authorized", ...args]);
        return { ...response, verdict: JSON.parse(response.stdout) as {
          classification: string; shouldFail: boolean; reason: string | null;
          replay: { status: string | null; originalSequenceReused: boolean };
          comparison: { status: string; noLongerObservedMeansFixed: boolean; blockers: string[] } | null;
        } };
      };

      const reproduced = await verified();
      expect(reproduced.exit, JSON.stringify(reproduced.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(reproduced.verdict).toMatchObject({ classification: "REPRODUCED", shouldFail: true,
        replay: { status: "reproduced", originalSequenceReused: true } });

      // A budget-limited audit is an independently produced partial report.
      // Even a valid issue ID from the full scan cannot make it a fixed oracle.
      const partialRun = await cli(["scan", app.url, "--output", limited,
        "--input", "keyboard", "--mode", "standard", "--max-actions", "1"]);
      const partialReport = parseTVDoctorReportJson(await readFile(join(limited, "report.json"), "utf8"));
      if (partialReport.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected v1 partial report.");
      expect(partialRun.exit, partialRun.stdout + partialRun.stderr).toBe(EXIT_CODES.inconclusive);
      expect(partialReport.run.status).toBe("partial");
      expect(partialReport.coverage.budget.exhausted).toContain("actions");
      const partialVerification = await cli(["verify-fix", issue.id, "--report", join(limited, "report.json"),
        "--target", app.url, "--authorized"]);
      expect(partialVerification.exit).toBe(EXIT_CODES.inconclusive);
      expect(JSON.parse(partialVerification.stdout)).toMatchObject({
        classification: "INCONCLUSIVE", shouldFail: true, reason: "unsupported-or-incomplete-original-scan",
      });

      app.repair();
      const fixed = await verified();
      expect(fixed.exit, JSON.stringify(fixed.verdict)).toBe(EXIT_CODES.success);
      expect(fixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false,
        replay: { status: "fixed", originalSequenceReused: true } });
      expect(createHash("sha256").update(await readFile(originalReportPath)).digest("hex"))
        .toBe(originalSha256);

      const fresh = await verified(["--scan-output", compared, "--compare", "--max-actions", "400",
        "--max-duration-ms", "45000"]);
      const inventory = JSON.parse(await readFile(join(original, "inventory.json"), "utf8")) as { status: string };
      // Replay can prove the exact dialog repaired. A graph-wide comparison
      // additionally requires complete, independently high-confidence inventories.
      if (inventory.status === "partial") {
        expect(fresh.exit, JSON.stringify(fresh.verdict)).toBe(EXIT_CODES.inconclusive);
        expect(fresh.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true,
          replay: { status: "fixed" },
          comparison: { status: "inconclusive", noLongerObservedMeansFixed: false } });
      } else {
        expect(fresh.verdict.comparison?.noLongerObservedMeansFixed).toBe(false);
        expect(fresh.verdict.comparison?.status).not.toBe("inconclusive");
      }
      process.stdout.write(`LIVE_DEVELOPER_WORKFLOW ${JSON.stringify({
        developerCheck: checked.status, offlineFindingsVerified: offline.summary.VERIFIED,
        originalStatus: report.run.status, issueRule: issue.rule, replayActions: surfaced?.recordedReplayActions,
        focusEscapedToSidebar: app.events.includes("sidebar-focused"),
        partialStatus: partialReport.run.status, partialExhausted: partialReport.coverage.budget.exhausted,
        originalReplay: reproduced.verdict.classification, repairedReplay: fixed.verdict.classification,
        originalInventoryStatus: inventory.status, comparisonStatus: fresh.verdict.comparison?.status ?? null,
        finalClassification: fresh.verdict.classification,
      })}\n`);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 240_000);
});
