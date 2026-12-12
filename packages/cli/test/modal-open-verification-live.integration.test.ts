import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileReplay } from "@tvdoctor/core";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";

type Behavior = "broken" | "fixed" | "renamed" | "replaced";

/** A navigation-labelled menu control opens a harmless preferences dialog. */
async function startFixture(): Promise<{
  url: string; events: string[]; behavior: (next: Behavior) => void; close: () => Promise<void>;
}> {
  let behavior: Behavior = "broken";
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1");
    if (route.pathname === "/event") {
      events.push(route.searchParams.get("name") ?? "unknown");
      response.writeHead(204).end();
      return;
    }
    if (route.pathname !== "/preferences") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    }).end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Preferences</title>' +
      '<style>body{font:16px system-ui}main,nav{padding:14px}button{padding:12px}' +
      '#dialog-host{min-height:1px}[role=dialog]{position:fixed;top:25%;left:25%;width:45%;border:2px solid #4262a7;' +
      'background:white;padding:24px}</style></head><body><main><h1>Workspace</h1>' +
      '<nav aria-label="Primary navigation"><button type="button" id="open-preferences">' +
      'Open menu</button></nav><div id="dialog-host"></div></main><script>' +
      'const behavior=' + JSON.stringify(behavior) + ';' +
      'const opener=document.getElementById("open-preferences");' +
      'const host=document.getElementById("dialog-host");' +
      'const mark=(name)=>{const img=new Image();img.src="/event?name="+encodeURIComponent(name)+"&n="+Math.random()};' +
      'opener.focus();opener.addEventListener("click",()=>{' +
      'mark("opener-selected");' +
      'const modalName=behavior==="renamed"?"Different preferences":"Preferences";' +
      'host.innerHTML=\'<section role="dialog" aria-modal="true" id="preferences-modal" aria-label="\'+' +
      'modalName+\'"><button id="save-preferences" type="button">Keep preferences</button></section>\';' +
      'if(behavior==="fixed"||behavior==="replaced")document.getElementById("save-preferences").focus();' +
      'if(behavior==="replaced")setTimeout(()=>{' +
      'host.innerHTML=\'<section id="preferences-modal" role="dialog" aria-modal="true" ' +
      'aria-label="Unrelated dialog"><button id="other">Unrelated control</button></section>\';' +
      'document.getElementById("other").focus();mark("modal-replaced")},260);' +
      '});</script></body></html>');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture did not bind.");
  return {
    url: "http://127.0.0.1:" + String(address.port) + "/preferences", events,
    behavior: (next) => { behavior = next; },
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

function productionCli(): (args: readonly string[]) => Promise<{
  exit: number; stdout: string; stderr: string;
}> {
  const operations = createNodeCliOperations();
  return async (args) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: {
        writeStdout: (value) => { stdout += value; },
        writeStderr: (value) => { stderr += value; },
      },
      operations: {
        ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }),
      },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

function payload(output: string): Record<string, unknown> {
  const value = JSON.parse(output) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a real public CLI JSON response.");
  }
  return value as Record<string, unknown>;
}

describe("public check + independent modal-open verify-fix, real Chromium", () => {
  it("discovers the safe opener, reuses its saved replay, and rejects semantic replacements", async () => {
    const app = await startFixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-modal-open-cli-"));
    const output = join(root, "original");
    const reportPath = join(output, "report.json");
    const cli = productionCli();
    try {
      const check = await cli(["check", app.url, "--interactions", "--json",
        "--output", output, "--mode", "standard", "--max-actions", "400",
        "--max-duration-ms", "45000"]);
      const checked = payload(check.stdout);
      const bytes = await readFile(reportPath);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const report = parseTVDoctorReportJson(bytes.toString("utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected actual report/v1.");
      const issue = report.issues.find((candidate) =>
        candidate.rule === "keyboard.modal-open-focus-not-transferred"
        && candidate.confidence === "deterministic");
      const replay = report.replays.find((entry) => entry.issueId === issue?.id);
      const evidence = {
        exit: check.exit, status: checked["status"], run: report.run.status,
        budgets: report.coverage.budget.exhausted, packs: report.coverage.packs,
        actions: report.coverage.actionsSent, states: report.coverage.focusStatesDiscovered,
        rules: report.issues.map((entry) => [entry.rule, entry.confidence]),
        openerSelects: app.events.filter((event) => event === "opener-selected").length,
        issueId: issue?.id ?? null, replaySteps: replay?.steps ?? null,
        scan: checked["scan"],
      };
      process.stdout.write("LIVE_MODAL_OPEN_CLI_SCAN " + JSON.stringify(evidence) + "\n");
      expect(report.run.status, JSON.stringify(evidence)).toBe("completed");
      expect(report.coverage.budget.exhausted, JSON.stringify(evidence)).toEqual([]);
      expect(report.coverage.packs.some((pack) =>
        pack.pack === "navigation" && pack.status === "completed")).toBe(true);
      if (issue === undefined || replay === undefined) {
        throw new Error("Public --interactions did not discover a safe SELECT modal-open issue: " +
          JSON.stringify(evidence));
      }
      expect(issue.transition).toEqual({
        fromElement: "open-preferences", action: "SELECT",
        expectedElement: "preferences-modal", observedElement: "open-preferences",
      });
      expect(issue.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "deterministic-failure" }),
        expect.objectContaining({ kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1" }),
      ]));
      expect(replay.steps).toEqual([{ key: "SELECT", repeat: 1 }]);
      expect(report.target.environment["inputMode"]).toBe("keyboard");
      expect(app.events).toContain("opener-selected");
      const compiled = compileReplay(replay, { sourceIssue: issue });
      process.stdout.write("LIVE_MODAL_OPEN_COMPILED " + JSON.stringify(compiled.status === "compiled"
        ? {
          status: compiled.status, oracle: compiled.plan.keyboardOracle,
          identity: compiled.plan.keyboardModalOpenIdentity, confidence: compiled.plan.confidence,
        }
        : compiled) + "\n");
      const verify = async () => {
        const result = await cli(["verify-fix", issue.id, "--report", reportPath,
          "--sha256", digest, "--target", app.url, "--authorized"]);
        const verdict = payload(result.stdout);
        process.stdout.write("LIVE_MODAL_OPEN_CLI_VERIFY " +
          JSON.stringify({ exit: result.exit, classification: verdict["classification"],
            reason: verdict["reason"], replay: verdict["replay"] }) + "\n");
        return { ...result, verdict };
      };
      const reproduced = await verify();
      expect(reproduced.exit, JSON.stringify(reproduced.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(reproduced.verdict).toMatchObject({ classification: "REPRODUCED", shouldFail: true,
        replay: { status: "reproduced", originalSequenceReused: true } });
      app.behavior("fixed");
      const fixed = await verify();
      expect(fixed.exit, JSON.stringify(fixed.verdict)).toBe(EXIT_CODES.success);
      expect(fixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false,
        replay: { status: "fixed", originalSequenceReused: true } });
      app.behavior("renamed");
      const renamed = await verify();
      expect(renamed.exit).toBe(EXIT_CODES.inconclusive);
      expect(renamed.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      app.behavior("replaced");
      const replaced = await verify();
      expect(replaced.exit).toBe(EXIT_CODES.inconclusive);
      expect(replaced.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      expect(app.events).toContain("modal-replaced");
      // Preserve the real original report. Mutate a COPY so checksum pinning
      // must refuse altered evidence before any replay could claim a fix.
      const originalText = bytes.toString("utf8");
      const tamperedText = originalText.replace("Open menu", "Changed menu");
      if (tamperedText === originalText) throw new Error("Cannot locate original opener label in saved report.");
      const tamperedPath = join(root, "tampered-report.json");
      await writeFile(tamperedPath, tamperedText);
      const tamperedResponse = await cli(["verify-fix", issue.id, "--report", tamperedPath,
        "--sha256", digest, "--target", app.url, "--authorized"]);
      const tampered = payload(tamperedResponse.stdout);
      expect(tamperedResponse.exit, JSON.stringify(tampered)).toBe(EXIT_CODES.inconclusive);
      expect(tampered).toMatchObject({
        classification: "INCONCLUSIVE", fixed: null, shouldFail: true,
        reason: "original-report-sha256-mismatch",
      });
      expect(createHash("sha256").update(await readFile(reportPath)).digest("hex")).toBe(digest);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
