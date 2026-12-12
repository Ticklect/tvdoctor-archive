import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { serveLocalUi } from "../src/local-ui.js";
import type { QaWorkflowResult } from "../src/qa-workflow.js";

const PRIVATE_BROWSER_EXCEPTION = "PRIVATE-QA-EXCEPTION-MUST-NOT-LEAK-3f8c";

/** Inert navigation action opens a modal but incorrectly leaves focus outside. */
async function startApp(options: { errorsInsideModal?: boolean } = {}): Promise<{ url: string; events: string[]; close(): Promise<void> }> {
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/event") {
      const kind = url.searchParams.get("kind");
      if (kind !== null) events.push(kind);
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    if (url.pathname !== "/workspace") {
      response.writeHead(404, { "cache-control": "no-store" }).end("Not found");
      return;
    }
    events.push("workspace-served");
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    });
    response.end([
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workspace QA</title>',
      '<style>body{font:16px system-ui;background:#f5f7fa;margin:0}main{padding:24px}',
      'nav{padding:16px;background:#fff}button{padding:14px}#dialog-host{min-height:1px}',
      '[role=dialog]{position:fixed;top:25%;left:28%;width:40%;padding:26px;',
      'background:#fff;border:2px solid #476ba5}</style></head><body>',
      '<main><h1>Invoice workspace</h1><nav aria-label="Primary navigation">',
      '<button id="open-preferences" type="button">Open menu</button></nav>',
      '<div id="dialog-host"></div></main><script>',
      'const opener=document.getElementById("open-preferences");',
      'const host=document.getElementById("dialog-host");',
      'const beacon=(kind)=>{new Image().src="/event?kind="+encodeURIComponent(kind)+"&n="+Math.random()};',
      'opener.focus();opener.addEventListener("click",()=>{',
      'beacon("safe-opener-clicked");',
      'host.innerHTML=\'<section id="preferences-modal" role="dialog" aria-modal="true" ',
      'aria-label="Preferences"><h2>Preferences</h2>',
      '<button id="save-preferences" type="button">Keep preferences</button></section>\';',
      '/* Functional defect: focus stays on the opener, outside modal. */',
      '});document.addEventListener("keydown",(event)=>{',
      'if(event.key==="Tab" && document.activeElement===opener' +
        (options.errorsInsideModal === true ? '' : ' && !host.firstElementChild') + '){',
      'throw new TypeError(' + JSON.stringify(PRIVATE_BROWSER_EXCEPTION) + ');',
      '}});</script></body></html>',
    ].join(""));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("QA fixture failed to bind.");
  return {
    url: "http://127.0.0.1:" + String(address.port) + "/workspace", events,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

/** Public CLI with actual Node/Chromium operations; no fake scan/reports. */
function productionCli() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: { writeStdout: (part) => { stdout += part; }, writeStderr: (part) => { stderr += part; } },
      operations: {
        ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }),
      },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

async function savedFiles(root: string): Promise<{ path: string; content: Buffer }[]> {
  const files: { path: string; content: Buffer }[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) await visit(path);
      else if (item.isFile()) files.push({ path, content: await readFile(path) });
      else throw new Error("QA bundle contains a symbolic link or special file.");
    }
  };
  await visit(root);
  return files;
}

describe("public one-command QA first run, real Chromium", () => {
  it("finds an actual safe modal functional defect, preserves evidence and produces a private-safe agent handoff", async () => {
    const app = await startApp();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-first-run-live-"));
    const output = join(root, "original");
    try {
      const cli = productionCli();
      // No --interactions or framework setup: the first-run QA command must
      // perform strictly safe keyboard interactions by default.
      const run = await cli(["qa", app.url, "--output", output, "--json"]);
      const payload = JSON.parse(run.stdout) as {
        schemaVersion: string; source: string; status: string;
        shouldFail: boolean; exitCode: number; reason: string | null;
        originalPath: string | null; handoffPath: string | null;
        agentBriefPath: string | null; summaryPath: string | null;
        summary: {
          routes: number; verified: number; review: number; untested: number;
          incompleteRoutes: number; selected: number;
        } | null;
        caveat: string;
      };
      const reportPath = join(output, "original", "report.json");
      const handoffPath = join(output, "handoff.json");
      const agentBriefPath = join(output, "AGENT_REPAIR_BRIEF.md");
      const summaryPath = join(output, "qa-summary.json");
      const originalBytes = await readFile(reportPath);
      const digest = createHash("sha256").update(originalBytes).digest("hex");
      const report = parseTVDoctorReportJson(originalBytes.toString("utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Not a genuine report v1.");
      const modal = report.issues.find((issue) =>
        issue.rule === "keyboard.modal-open-focus-not-transferred"
        && issue.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === issue.id));
      const runtime = report.issues.filter((issue) => issue.rule === "web.safe-keyboard-page-error");
      process.stdout.write("LIVE_QA_FIRST_RUN " + JSON.stringify({
        exit: run.exit, status: payload.status, summary: payload.summary,
        reportStatus: report.run.status,
        exhausted: report.coverage.budget.exhausted,
        actions: report.coverage.actionsSent,
        states: report.coverage.focusStatesDiscovered,
        packs: report.coverage.packs,
        rules: report.issues.map((issue) => [issue.rule, issue.confidence]),
        runtimeErrors: runtime.length,
        modalId: modal?.id ?? null,
        openerClicks: app.events.filter((event) => event === "safe-opener-clicked").length,
      }) + "\n");
      expect(run.stderr).toBe("");
      expect(run.exit, JSON.stringify(payload)).toBe(1);
      expect(payload).toMatchObject({
        schemaVersion: "tvdoctor.qa/v1", source: "url", status: "ACTION_REQUIRED",
        shouldFail: true, exitCode: 1, reason: null,
        originalPath: reportPath, handoffPath, agentBriefPath, summaryPath,
        summary: { routes: 1, incompleteRoutes: 0 },
      });
      expect(payload.summary?.verified).toBeGreaterThanOrEqual(1);
      expect(payload.summary?.selected).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(await readFile(summaryPath, "utf8"))).toEqual(payload);
      expect((await readFile(join(output, "original", "report.html"), "utf8")).length)
        .toBeGreaterThan(100);
      expect(report.run.status).toBe("completed");
      expect(report.coverage.budget.exhausted).toEqual([]);
      if (modal === undefined) throw new Error("QA did not discover a real deterministic modal-open defect.");
      expect(modal.transition).toEqual({
        fromElement: "open-preferences", action: "SELECT",
        expectedElement: "preferences-modal", observedElement: "open-preferences",
      });
      expect(modal.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "deterministic-failure" }),
        expect.objectContaining({ kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1" }),
      ]));
      expect(report.replays.find((replay) => replay.issueId === modal.id)?.steps)
        .toEqual([{ key: "SELECT", repeat: 1 }]);
      // Genuine browser exceptions may also be observed. They are diagnostic
      // REVIEW only until an independent FIXED oracle exists.
      for (const issue of runtime) {
        expect(issue.reproduction.status).toBe("unavailable");
        expect(report.replays.some((replay) => replay.issueId === issue.id)).toBe(false);
      }
      expect(app.events).toContain("safe-opener-clicked");
      const handoff = JSON.parse(await readFile(handoffPath, "utf8")) as {
        schemaVersion: string; source: string; status: string;
        findings: {
          issueId: string; rule: string; classification: string;
          reproduction: { stored: boolean; freshlyVerified: boolean };
          commands: { inspect: string; reproduce: string | null; verifyFix: string | null };
        }[];
      };
      const action = handoff.findings.find((finding) => finding.issueId === modal.id);
      expect(handoff).toMatchObject({
        schemaVersion: "tvdoctor.first-run-handoff/v1",
        source: "report", status: "ACTION_REQUIRED",
      });
      expect(action).toMatchObject({
        issueId: modal.id, rule: modal.rule, classification: "VERIFIED_ORIGINAL",
        reproduction: { stored: true, freshlyVerified: false },
      });
      expect(action?.commands.inspect).toContain("uiproof findings");
      expect(action?.commands.reproduce).toContain("uiproof replay");
      expect(action?.commands.verifyFix).toContain("uiproof verify-fix");
      const brief = await readFile(agentBriefPath, "utf8");
      expect(brief).toContain("# UIProof — coding-agent repair brief");
      expect(brief).toContain("## Instructions for the coding agent");
      expect(brief).toContain("## Required completion report");
      expect(brief).toContain(modal.id);
      expect(brief).toContain("Opening a modal did not transfer keyboard focus into it");
      expect(brief).not.toMatch(/(?:independently verified|confirmed) fixed/iu);
      expect(brief).not.toContain(app.url);
      expect(brief).not.toContain(reportPath);
      const triage = await cli(["findings", "--report", reportPath, "--json"]);
      expect(triage.exit).toBe(0);
      const findings = JSON.parse(triage.stdout) as {
        schemaVersion: string; summary: { VERIFIED: number };
        findings: { id: string; rule: string; classification: string }[];
      };
      expect(findings.schemaVersion).toBe("tvdoctor.triage/v1");
      expect(findings.summary.VERIFIED).toBeGreaterThanOrEqual(1);
      expect(findings.findings).toContainEqual(expect.objectContaining({
        id: modal.id, rule: modal.rule, classification: "VERIFIED",
      }));
      for (const issue of runtime) {
        expect(findings.findings).toContainEqual(expect.objectContaining({
          id: issue.id, rule: issue.rule, classification: "REVIEW",
        }));
      }
      expect(createHash("sha256").update(await readFile(reportPath)).digest("hex")).toBe(digest);
      const leakedArtifacts = (await savedFiles(output))
        .filter(({ content }) => content.includes(Buffer.from(PRIVATE_BROWSER_EXCEPTION)))
        .map(({ path }) => relative(output, path).replaceAll("\\", "/"));
      process.stdout.write("LIVE_QA_PRIVATE_ARTIFACTS " + JSON.stringify(leakedArtifacts) + "\n");
      expect(leakedArtifacts).toEqual([]);
      expect(run.stdout + run.stderr + triage.stdout).not.toContain(PRIVATE_BROWSER_EXCEPTION);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("preserves verified findings but reports incomplete QA when distinct runtime witnesses exceed the confirmation limit", async () => {
    const app = await startApp({ errorsInsideModal: true });
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-runtime-limit-"));
    try {
      const output = join(root, "qa");
      const result = await productionCli()(["qa", app.url, "--output", output, "--json"]);
      const ledger = JSON.parse(await readFile(join(output, "original", "stage-ledger.json"), "utf8")) as {
        runtimeWitnesses: { unresolvedCount: number; unresolvedReasons: Record<string, number> };
      };
      expect(ledger.runtimeWitnesses.unresolvedCount).toBeGreaterThan(0);
      expect(result.exit).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "INCONCLUSIVE", summary: { incompleteRoutes: 1 } });
      const report = parseTVDoctorReportJson(await readFile(join(output, "original", "report.json"), "utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Not a report v1.");
      expect(report.run.status).toBe("partial");
      expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({
        rule: "keyboard.modal-open-focus-not-transferred", confidence: "deterministic",
      })]));
      expect(report.issues.filter((issue) => issue.rule === "web.safe-keyboard-page-error").length).toBeGreaterThan(0);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("runs genuine public Chromium QA through localhost dashboard source/policy verification", async () => {
    const app = await startApp();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-ui-live-"));
    let ui: Awaited<ReturnType<typeof serveLocalUi>> | undefined;
    try {
      const cli = productionCli();
      let launches = 0;
      ui = await serveLocalUi({ outputRoot: join(root, "ui"),
        runScan: async () => { throw new Error("Unexpected legacy scan"); },
        runQa: async ({ target, mode, safeInteractions, safeLinks, outputPath, signal }) => {
          if (signal.aborted) throw new Error("Unexpected cancellation");
          launches += 1;
          const args = ["qa", target, "--mode", mode, "--output", outputPath, "--json",
            ...(safeInteractions ? [] : ["--no-interactions"]),
            ...(safeLinks ? ["--safe-links"] : [])];
          const result = await cli(args);
          expect(result.stderr).toBe("");
          return JSON.parse(result.stdout) as QaWorkflowResult;
        },
      });
      const html = await (await fetch(ui.url)).text();
      const csrf = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
      if (csrf === undefined) throw new Error("Dashboard token missing.");
      const started = await fetch(`${ui.url}/api/qa`, { method: "POST",
        headers: { Origin: ui.url, "X-TVDoctor-CSRF": csrf, "Content-Type": "application/json" },
        body: JSON.stringify({ url: app.url, mode: "standard",
          safeInteractions: true, safeLinks: false }),
      });
      expect(started.status).toBe(202);
      let job: Record<string, unknown> = {};
      for (let index = 0; index < 250; index += 1) {
        job = await (await fetch(`${ui.url}/api/status`)).json() as Record<string, unknown>;
        if (["completed", "partial", "failed"].includes(String(job["state"]))) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(job["state"], JSON.stringify(job)).toBe("completed");
      expect(job).toMatchObject({ type: "qa", qa: { status: "ACTION_REQUIRED",
        summary: { routes: 1, incompleteRoutes: 0 } } });
      const publicQa = job["qa"] as { links: { report: string; brief: string };
        summary: { verified: number } };
      expect(publicQa.summary.verified).toBeGreaterThan(0);
      expect((await fetch(ui.url + publicQa.links.report)).status).toBe(200);
      expect((await fetch(ui.url + publicQa.links.brief)).status).toBe(200);
      expect(launches).toBe(1);
      const reportPath = join(root, "ui", String(job["id"]), "original", "report.json");
      const summary = JSON.parse(await readFile(join(root, "ui", String(job["id"]),
        "qa-summary.json"), "utf8")) as QaWorkflowResult;
      expect(summary.scanPolicy?.reportSha256)
        .toBe(createHash("sha256").update(await readFile(reportPath)).digest("hex"));
      expect(JSON.stringify(job)).not.toContain(PRIVATE_BROWSER_EXCEPTION);
      expect(JSON.stringify(job)).not.toContain(app.url);
    } finally {
      await ui?.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
