import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";

interface Acceptance {
  readonly schemaVersion: string;
  readonly status: string;
  readonly exitCode: number;
  readonly shouldFail: boolean;
  readonly reason: string | null;
  readonly original: { readonly sha256: string | null; readonly verified: number };
  readonly verification: {
    readonly status: string; readonly fixed: number;
    readonly reproduced: number; readonly inconclusive: number;
    readonly summaryPath: string | null;
  };
  readonly regression: {
    readonly status: string; readonly verified: number; readonly review: number;
    readonly verifiedIssueIds: string[]; readonly summaryPath: string | null;
  };
  readonly acceptancePath: string | null;
}

/** This mutable localhost fixture simulates a genuine app-code repair, then a
 * separate newly broken feature. The scanner may use only harmless keyboard
 * navigation; the test controls the app state outside browser operations. */
async function appFixture(): Promise<{
  url: string;
  repair(): void;
  addRegression(): void;
  close(): Promise<void>;
}> {
  let repaired = false;
  let regression = false;
  const server: Server = createServer((request, response) => {
    if (request.url !== "/workspace" || request.method !== "GET") {
      response.writeHead(404, { "cache-control": "no-store" }).end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    }).end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <title>Agent-repaired workspace</title></head><body>
      <main><h1>Invoice dashboard</h1><nav aria-label="Workspace controls">
        ${regression ? '<button type="button" id="filters">Open navigation</button>' : ""}
        <button type="button" id="menu">Open menu</button>
      </nav><div id="modal-host"></div></main><script>
        const opener = document.getElementById('menu');
        const host = document.getElementById('modal-host');
        opener.focus();
        opener.addEventListener('click', () => {
          host.innerHTML = '<section role="dialog" aria-modal="true" id="prefs" aria-label="Preferences">' +
            '<button type="button" id="keep">Keep preferences</button></section>';
          ${repaired ? "document.getElementById('keep').focus();" : "/* original focus defect */"}
        });
        ${repaired ? `document.addEventListener('keydown', event => {
          if (event.key === 'Escape' && document.getElementById('prefs')) {
            document.getElementById('prefs').remove(); opener.focus();
          }
          if (event.key === 'Tab' && document.getElementById('prefs') &&
            document.getElementById('prefs').contains(document.activeElement)) {
            event.preventDefault(); document.getElementById('keep').focus();
          }
        });` : ""}
        ${regression ? `document.getElementById('filters').addEventListener('click', () => {
          host.innerHTML = '<section id="filter-modal" role="dialog" aria-modal="true" ' +
            'aria-label="Filters"><button type="button" id="filter-view">View filters</button></section>';
          /* newly introduced defect: the focused opener stays outside dialog */
        });` : ""}
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture has no address.");
  return {
    url: `http://127.0.0.1:${String(address.port)}/workspace`,
    repair() { repaired = true; },
    addRegression() { regression = true; },
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

function productionCli(): (args: readonly string[]) => Promise<{ exit: number; stdout: string; stderr: string }> {
  const operations = createNodeCliOperations();
  return async (args) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform,
        architecture: process.arch },
      io: { writeStdout: (value) => { stdout += value; },
        writeStderr: (value) => { stderr += value; } },
      operations: { ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }) },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

describe("public post-repair acceptance, real local Chromium", () => {
  it("keeps original evidence immutable and independently gates original repair and fresh regressions", async () => {
    const app = await appFixture();
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-accept-live-"));
    try {
      const cli = productionCli();
      const initial = join(root, "initial");
      const captured = await cli(["qa", app.url, "--output", initial, "--json"]);
      const initialSummary = JSON.parse(captured.stdout) as { status: string; summary: { verified: number } };
      expect(captured.exit, captured.stdout + captured.stderr).toBe(1);
      expect(initialSummary.status).toBe("ACTION_REQUIRED");
      expect(initialSummary.summary.verified).toBeGreaterThan(0);
      const originalPath = join(initial, "original", "report.json");
      const originalBytes = await readFile(originalPath);
      const digest = createHash("sha256").update(originalBytes).digest("hex");

      const accept = async (name: string) => {
        const dir = join(root, name);
        const out = await cli(["qa-accept", "--original", initial, "--target", app.url,
          "--authorized", "--output", dir, "--json"]);
        const value = JSON.parse(out.stdout) as Acceptance;
        expect(value.schemaVersion).toBe("tvdoctor.qa-accept/v1");
        expect(out.exit, JSON.stringify(value)).toBe(value.exitCode);
        expect(value.shouldFail).toBe(out.exit !== 0);
        expect(value.original.sha256).toBe(digest);
        expect(value.original.verified).toBe(initialSummary.summary.verified);
        expect(value.acceptancePath).toBe("qa-accept.json");
        expect(JSON.parse(await readFile(join(dir, "qa-accept.json"), "utf8"))).toEqual(value);
        expect(await readFile(originalPath)).toEqual(originalBytes);
        return { out, value, dir };
      };

      const broken = await accept("still-broken");
      expect(broken.out.exit).toBe(1);
      expect(broken.value.status).toBe("REPRODUCED");
      expect(broken.value.verification.reproduced).toBeGreaterThan(0);
      expect(broken.value.regression.status).toBe("COMPLETED");
      expect(broken.value.regression.verified).toBeGreaterThan(0);

      app.repair();
      const repaired = await accept("repaired");
      expect(repaired.out.exit).toBe(0);
      expect(repaired.value.status).toBe("PASS");
      expect(repaired.value.verification).toMatchObject({ status: "FIXED",
        fixed: initialSummary.summary.verified, reproduced: 0, inconclusive: 0,
        summaryPath: "verification/qa-verification.json" });
      expect(repaired.value.regression).toMatchObject({ status: "COMPLETED",
        verified: 0, summaryPath: "regression/qa-summary.json" });

      app.addRegression();
      const regressed = await accept("new-feature-regression");
      const afterRegressionReport = JSON.parse(await readFile(
        join(regressed.dir, "regression", "original", "report.json"), "utf8")) as {
        issues: { rule: string; confidence: string }[];
        coverage: { actionsSent: number; budget: { exhausted: string[] } };
      };
      process.stdout.write(`LIVE_QA_ACCEPTANCE_REGRESSION ${JSON.stringify({
        code: regressed.out.exit, status: regressed.value.status,
        originalFixed: regressed.value.verification.fixed,
        regression: regressed.value.regression,
        rules: afterRegressionReport.issues.map((issue) => [issue.rule, issue.confidence]),
        actions: afterRegressionReport.coverage.actionsSent,
        exhausted: afterRegressionReport.coverage.budget.exhausted,
      })}\n`);
      expect(regressed.out.exit).toBe(1);
      expect(regressed.value.status).toBe("REGRESSION_FOUND");
      expect(regressed.value.verification.status).toBe("FIXED");
      expect(regressed.value.regression.status).toBe("COMPLETED");
      expect(regressed.value.regression.verified).toBeGreaterThan(0);
      expect(regressed.value.regression.verifiedIssueIds).not.toHaveLength(0);
      process.stdout.write(`LIVE_QA_ACCEPTANCE ${JSON.stringify({
        initialVerified: initialSummary.summary.verified,
        broken: { status: broken.value.status, originalReproduced: broken.value.verification.reproduced },
        repaired: { status: repaired.value.status, originalFixed: repaired.value.verification.fixed,
          freshVerified: repaired.value.regression.verified },
        newFailure: { status: regressed.value.status, originalFixed: regressed.value.verification.fixed,
          freshVerified: regressed.value.regression.verified },
        originalUnchanged: true,
      })}\n`);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
