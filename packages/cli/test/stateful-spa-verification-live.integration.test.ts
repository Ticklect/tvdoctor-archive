import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPORT_SCHEMA_VERSION_V1, parseTVDoctorReportJson } from "@tvdoctor/protocol";
import { runCli, EXIT_CODES, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport, type ReportTriage } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";

const SECRET_ENV = "TVDOCTOR_JOURNEY_SPA_TEST_SECRET";

type Behavior = "broken" | "repaired" | "replaced";

/** All state changes are served by the same real HTTP application. */
async function createWorkspace(secret: string) {
  const token = randomUUID();
  let behavior: Behavior = "broken";
  let allowLogin = true;
  let sessionValid = true;
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (route === "/event") {
      const kind = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("kind");
      if (kind !== null) events.push(kind);
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    if (route === "/auth" && request.method === "POST") {
      let bytes = 0;
      let value = "";
      request.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes <= 1_024) value += chunk.toString("utf8");
      });
      request.on("end", () => {
        if (bytes > 1_024 || value !== secret || !allowLogin) {
          events.push("login-rejected");
          response.writeHead(403, { "cache-control": "no-store" }).end();
          return;
        }
        sessionValid = true;
        events.push("login-approved");
        response.writeHead(204, {
          "set-cookie": `workspace-session=${token}; HttpOnly; SameSite=Lax; Path=/`,
          "cache-control": "no-store",
        }).end();
      });
      return;
    }
    if (route === "/workspace" && (!sessionValid
      || !(request.headers.cookie ?? "").includes(`workspace-session=${token}`))) {
      events.push("workspace-denied");
      response.writeHead(302, { location: "/login", "cache-control": "no-store" }).end();
      return;
    }
    // Browser root restoration revisits the launch route. Normal authenticated
    // apps redirect logged-in users instead of showing the sign-in form again.
    if (route === "/login" && sessionValid
      && (request.headers.cookie ?? "").includes(`workspace-session=${token}`)) {
      events.push("authenticated-root-redirect");
      response.writeHead(302, { location: "/workspace", "cache-control": "no-store" }).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    if (route === "/login") {
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
        <title>Acme admin sign in</title></head><body>
        <main><h1>Acme admin</h1><form id="sign-in">
          <label for="secret">Workspace passphrase</label>
          <input id="secret" type="password" autocomplete="off" autofocus>
          <button id="submit" type="submit">Sign in</button>
        </form><p id="error" aria-live="polite"></p></main>
        <script>
          document.getElementById("secret").focus();
          document.getElementById("sign-in").addEventListener("submit", async (event) => {
            event.preventDefault();
            const reply = await fetch("/auth", {
              method: "POST",
              body: document.getElementById("secret").value,
            });
            if (!reply.ok) {
              document.getElementById("error").textContent = "Sign in failed";
              return;
            }
            location.assign("/workspace");
          });
        </script></body></html>`);
      return;
    }
    if (route !== "/workspace") {
      response.end("<!doctype html><title>Not found</title>");
      return;
    }
    events.push("workspace-served");
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <title>Acme admin | Invoices</title>
      <style>
        body{font:16px system-ui;margin:0;background:#f4f6fa;color:#142537}
        header{background:#203b65;color:white;padding:12px 24px}
        .layout{display:grid;grid-template-columns:200px 1fr;min-height:85vh}
        nav{grid-column:1;grid-row:1;background:white;padding:20px}
        main{grid-column:2;grid-row:1;padding:28px}
        nav button,nav a{display:block;margin:8px 0;padding:9px}
        #offscreen-link{position:fixed;left:-2400px;top:60px;width:130px;height:44px}
        [role=dialog]{position:fixed;top:28%;left:37%;z-index:5;
          background:white;border:2px solid #375b93;padding:26px;width:320px}
      </style></head><body>
      <header><h1>Acme admin</h1></header>
      <div class="layout"><main><h2>Invoices</h2><p>Export your monthly invoice.</p></main>
        <section id="export-dialog" role="dialog" aria-label="Export invoice" aria-modal="true">
          <h2>Export invoice</h2><button id="review-export" type="button">Review export</button>
        </section>
        <nav aria-label="Workspace sidebar">
          <button id="menu-toggle" aria-expanded="false" type="button">Open menu</button>
          <div id="menu" hidden><a href="#settings">Workspace settings</a></div>
          <a id="offscreen-link" href="#support">Hidden-away support</a>
          <a id="invoices-link" href="#invoices">All invoices</a>
        </nav>
      </div>
      <script>
        const dialog = document.getElementById("export-dialog");
        const review = document.getElementById("review-export");
        const toggle = document.getElementById("menu-toggle");
        const mark = (kind) => {
          const beacon = new Image();
          beacon.src = "/event?kind=" + encodeURIComponent(kind) + "&n=" + Math.random();
        };
        review.focus();
        addEventListener("focusin", (event) => {
          if (event.target.closest("nav")) mark("sidebar-focused");
          if (event.target.id === "offscreen-link") mark("offscreen-focused");
        });
        toggle.addEventListener("click", () => {
          const open = toggle.getAttribute("aria-expanded") !== "true";
          toggle.setAttribute("aria-expanded", String(open));
          document.getElementById("menu").hidden = !open;
          mark("menu-opened");
        });
        addEventListener("keydown", (event) => {
          if (event.key === "Escape" && dialog.isConnected) {
            event.preventDefault();
            dialog.remove();
            if (${JSON.stringify(behavior)} === "broken") {
              document.activeElement.blur();
              mark("escape-lost-focus");
            } else {
              toggle.focus();
              mark("escape-restored-focus");
            }
          }
          if (event.key !== "Tab" || !dialog.isConnected) return;
          if (${JSON.stringify(behavior)} === "broken") {
            if (event.shiftKey && dialog.contains(document.activeElement)) {
              event.preventDefault();
              document.activeElement.blur();
              mark("reverse-tab-lost-focus");
            }
            return;
          }
          event.preventDefault();
          review.focus();
          if (${JSON.stringify(behavior)} === "replaced") {
            setTimeout(() => {
              dialog.outerHTML = '<section id="export-dialog" role="dialog" aria-modal="true" aria-label="Different invoice">'
                + '<button id="replacement-button">Replaced action</button></section>';
              document.getElementById("replacement-button").focus();
              mark("modal-replaced");
            }, 260);
          }
        });
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("SPA HTTP fixture failed to bind.");
  return {
    url: `http://127.0.0.1:${String(address.port)}/login`,
    events,
    setBehavior(value: Behavior) { behavior = value; },
    revokeAuth() { sessionValid = false; allowLogin = false; },
    restoreAuth() { sessionValid = true; allowLogin = true; },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)));
    },
  };
}

function cliHost() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: { writeStdout: (value) => { stdout += value; }, writeStderr: (value) => { stderr += value; } },
      operations: {
        ...operations,
        inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }),
      },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

const journey = {
  schemaVersion: "tvdoctor.journey/v1",
  name: "Sign in and inspect invoice modal",
  maxDurationMs: 30_000,
  steps: [
    { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
    { action: "type-from-env", env: SECRET_ENV },
    { action: "press", key: "TAB" },
    { action: "expect-focus", role: "button", name: "Sign in" },
    { action: "press", key: "SELECT" },
    { action: "wait-for-route", path: "/workspace", timeoutMs: 8_000 },
    { action: "expect-route", path: "/workspace" },
    { action: "expect-ui", role: "dialog", name: "Export invoice", state: "visible" },
    { action: "expect-focus", role: "button", name: "Review export" },
  ],
};

describe("real Chromium stateful authenticated SPA verification", () => {
  it("discovers independent keyboard defects after login and verifies changes fail closed on adversarial state", async () => {
    const secret = `private-${randomUUID()}`;
    const previous = process.env[SECRET_ENV];
    process.env[SECRET_ENV] = secret;
    const app = await createWorkspace(secret);
    const outputRoot = await mkdtemp(join(tmpdir(), "tvdoctor-stateful-spa-"));
    const cli = cliHost();
    const original = join(outputRoot, "original");
    const journeyPath = join(outputRoot, "journey.json");
    const changedJourneyPath = join(outputRoot, "changed-journey.json");
    const limited = join(outputRoot, "limited");
    const freshCompared = join(outputRoot, "fresh-compared");
    await writeFile(journeyPath, JSON.stringify(journey));
    await writeFile(changedJourneyPath, JSON.stringify({ ...journey, name: "Altered login journey" }));
    try {
      const checked = await cli(["check", app.url, "--journey", journeyPath,
        "--mode", "standard", "--output", original, "--json",
        "--max-actions", "400", "--max-duration-ms", "60000"]);
      const payload = JSON.parse(checked.stdout) as {
        schemaVersion: string; status: string; shouldFail: boolean;
        triage: ReportTriage | null; scan: { reportPath: string | null; status: string };
      };
      const reportPath = join(original, "report.json");
      const reportBytes = await readFile(reportPath);
      const digest = createHash("sha256").update(reportBytes).digest("hex");
      const report = parseTVDoctorReportJson(reportBytes.toString("utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected a real V1 SPA scan.");
      const rules = report.issues.map((issue) => ({
        id: issue.id, rule: issue.rule, confidence: issue.confidence,
        replay: report.replays.some((replay) => replay.issueId === issue.id),
      }));
      process.stdout.write(`LIVE_STATEFUL_ORIGINAL ${JSON.stringify({
        checkExit: checked.exit, checkStatus: payload.status, runStatus: report.run.status,
        exhausted: report.coverage.budget.exhausted, rules, eventCounts: {
          logins: app.events.filter((value) => value === "login-approved").length,
          sidebar: app.events.filter((value) => value === "sidebar-focused").length,
          offscreen: app.events.filter((value) => value === "offscreen-focused").length,
          reverseTabFocusLoss: app.events.filter((value) => value === "reverse-tab-lost-focus").length,
        },
        journeyHashPresent: typeof report.target.environment["journeyConfigSha256"] === "string",
      })}\n`);
      expect(checked.exit, JSON.stringify({ status: payload.status, exhausted: report.coverage.budget.exhausted, rules })).toBe(EXIT_CODES.environmentFailure);
      expect(payload).toMatchObject({
        schemaVersion: "tvdoctor.developer-check/v1", status: "FINDINGS", shouldFail: true,
        scan: { status: "completed", reportPath },
      });
      expect(report.run.status).toBe("completed");
      expect(report.target.environment["journeyConfigSha256"]).toMatch(/^[0-9a-f]{64}$/u);
      expect(app.events).toContain("login-approved");
      expect(app.events).toContain("workspace-served");
      expect(app.events).toContain("authenticated-root-redirect");
      expect(app.events).toContain("sidebar-focused");
      expect(JSON.stringify(report)).not.toContain(secret);
      const modal = report.issues.find((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === issue.id));
      expect(modal, JSON.stringify(rules)).toBeDefined();
      if (modal === undefined) throw new Error("Authenticated modal did not yield a real deterministic replay.");
      const modalLostFocus = report.issues.find((issue) => issue.rule === "keyboard.modal-tab-focus-loss"
        && issue.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === issue.id));
      expect(modalLostFocus, JSON.stringify(rules)).toBeDefined();
      if (modalLostFocus === undefined) throw new Error("Reverse Tab focus-loss was not independently replayable.");
      expect(app.events).toContain("reverse-tab-lost-focus");
      const second = report.issues.find((issue) => issue.rule === "keyboard.focus-offscreen"
        && issue.confidence === "heuristic");
      expect(second, JSON.stringify(rules)).toBeDefined();
      expect(payload.triage?.findings.some((issue) => issue.id === modal.id
        && issue.classification === "VERIFIED")).toBe(true);
      expect(payload.triage?.findings.some((issue) => issue.id === modalLostFocus.id
        && issue.classification === "VERIFIED")).toBe(true);
      expect(payload.triage?.findings.some((issue) => issue.id === second?.id
        && issue.classification === "REVIEW")).toBe(true);

      const verify = async (issueId: string, args: readonly string[] = []) => {
        const execution = await cli(["verify-fix", issueId, "--report", reportPath, "--sha256", digest,
          "--authorized", "--target", app.url, "--journey", journeyPath, ...args]);
        return { ...execution, verdict: JSON.parse(execution.stdout) as {
          classification: string; shouldFail: boolean; reason: string | null;
          replay: { status: string | null; originalSequenceReused: boolean };
          original: { runId: string | null; reportSha256: string | null };
          freshScan: { status: string; runId: string | null; reportSha256: string | null } | null;
          comparison: { status: string; reason: string | null;
            baselineRunId: string | null; currentRunId: string | null;
            noLongerObservedMeansFixed: boolean; blockers: string[];
            newFindings: number | null; noLongerObserved: number | null } | null;
        } };
      };
      const reproduced = await verify(modal.id);
      expect(reproduced.exit, JSON.stringify(reproduced.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(reproduced.verdict).toMatchObject({ classification: "REPRODUCED", shouldFail: true });
      const lostReproduced = await verify(modalLostFocus.id);
      expect(lostReproduced.exit, JSON.stringify(lostReproduced.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(lostReproduced.verdict).toMatchObject({ classification: "REPRODUCED", shouldFail: true });

      // The second defect is a real observation but geometry-based evidence
      // remains REVIEW until there is a trustworthy independent fix oracle.
      if (second === undefined) throw new Error("No real offscreen focus observation.");
      const heuristicVerification = await verify(second.id);
      expect(heuristicVerification.exit).toBe(EXIT_CODES.inconclusive);
      expect(heuristicVerification.verdict).toMatchObject({
        classification: "INCONCLUSIVE", shouldFail: true,
        reason: "unsupported-rule-or-reproduction",
      });
      const missingJourney = await cli(["verify-fix", modal.id, "--report", reportPath,
        "--authorized", "--target", app.url]);
      expect(missingJourney.exit).toBe(EXIT_CODES.inconclusive);
      expect(JSON.parse(missingJourney.stdout)).toMatchObject({
        classification: "INCONCLUSIVE", reason: "original-journey-required",
      });

      app.setBehavior("repaired");
      const fixed = await verify(modal.id);
      expect(fixed.exit, JSON.stringify(fixed.verdict)).toBe(EXIT_CODES.success);
      expect(fixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false });
      const lostFixed = await verify(modalLostFocus.id);
      expect(lostFixed.exit, JSON.stringify(lostFixed.verdict)).toBe(EXIT_CODES.success);
      expect(lostFixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false });

      // The developer's final workflow also runs a NEW independently acquired
      // authenticated scan with the original journey and exact navigation
      // limits. A successful replay alone must never certify baseline parity.
      const compared = await verify(modal.id, ["--scan-output", freshCompared,
        "--compare", "--max-actions", "400", "--max-duration-ms", "60000"]);
      const freshReportPath = join(freshCompared, "report.json");
      const freshBytes = await readFile(freshReportPath);
      const freshReport = parseTVDoctorReportJson(freshBytes.toString("utf8"));
      if (freshReport.schemaVersion !== REPORT_SCHEMA_VERSION_V1) {
        throw new Error("Expected a real V1 fresh authenticated report.");
      }
      const inventoryStatus = async (directory: string, reportForInventory: typeof report) => {
        const bytes = await readFile(join(directory, "inventory.json"));
        const inventory = JSON.parse(bytes.toString("utf8")) as {
          status: string; screens: unknown[]; focusTargets: unknown[];
        };
        const descriptors = reportForInventory.artifacts.filter((entry) => entry.id === "run:inventory");
        const artifact = descriptors[0];
        const sealed = descriptors.length === 1 && artifact?.status === "available"
          && artifact.path === "inventory.json"
          && artifact.byteLength === bytes.byteLength
          && artifact.sha256 === createHash("sha256").update(bytes).digest("hex");
        const complete = sealed && inventory.status === "complete"
          && Array.isArray(inventory.screens) && Array.isArray(inventory.focusTargets)
          && inventory.screens.length === reportForInventory.coverage.screenStatesDiscovered
          && inventory.focusTargets.length === reportForInventory.coverage.focusStatesDiscovered;
        return { status: inventory.status, sealed, complete,
          screenCount: inventory.screens.length, focusCount: inventory.focusTargets.length };
      };
      const beforeInventory = await inventoryStatus(original, report);
      const afterInventory = await inventoryStatus(freshCompared, freshReport);
      expect(compared.verdict).toMatchObject({
        schemaVersion: "tvdoctor.verify-workflow/v1",
        replay: { status: "fixed", originalSequenceReused: true },
        original: { runId: report.run.id, reportSha256: digest },
        freshScan: { status: "completed", runId: freshReport.run.id,
          reportSha256: createHash("sha256").update(freshBytes).digest("hex") },
      });
      expect(freshReport.run.status).toBe("completed");
      expect(freshReport.run.id).not.toBe(report.run.id);
      expect(freshReport.coverage.budget.exhausted).toEqual([]);
      expect(freshReport.target.environment["journeyConfigSha256"])
        .toBe(report.target.environment["journeyConfigSha256"]);
      expect(freshReport.coverage.budget).toMatchObject({
        maxActions: report.coverage.budget.maxActions,
        maxStates: report.coverage.budget.maxStates,
        maxDepth: report.coverage.budget.maxDepth,
        maxDurationMs: report.coverage.budget.maxDurationMs,
        maxRepetitiveItems: report.coverage.budget.maxRepetitiveItems,
      });
      expect(freshReport.issues.some((finding) => finding.rule === modal.rule
        && finding.confidence === "deterministic")).toBe(false);
      expect(freshReport.issues.some((finding) => finding.rule === modalLostFocus.rule
        && finding.confidence === "deterministic")).toBe(false);
      expect(JSON.stringify(freshReport)).not.toContain(secret);
      expect(compared.verdict.comparison).not.toBeNull();
      expect(compared.verdict.comparison).toMatchObject({
        baselineRunId: report.run.id, currentRunId: freshReport.run.id,
        noLongerObservedMeansFixed: false,
      });
      if (!beforeInventory.complete || !afterInventory.complete) {
        // Incomplete/mismatched artifacts are observed evidence, not a
        // fabricated baseline. No broad regression-free claim is permissible.
        expect(compared.exit, JSON.stringify(compared.verdict)).toBe(EXIT_CODES.inconclusive);
        expect(compared.verdict).toMatchObject({
          classification: "INCONCLUSIVE", shouldFail: true,
          reason: "comparison-inconclusive",
          comparison: { status: "inconclusive", noLongerObservedMeansFixed: false },
        });
        expect(compared.verdict.comparison?.blockers.length).toBeGreaterThan(0);
      } else {
        // Even with complete inventory, changed conditions or a semantic
        // identity ambiguity may still correctly force an inconclusive result.
        if (compared.verdict.comparison?.status === "inconclusive") {
          expect(compared.exit).toBe(EXIT_CODES.inconclusive);
          expect(compared.verdict).toMatchObject({
            classification: "INCONCLUSIVE", shouldFail: true,
            reason: "comparison-inconclusive",
          });
          expect(compared.verdict.comparison.blockers.length).toBeGreaterThan(0);
        } else {
          expect(["no-regressions", "regressed"]).toContain(compared.verdict.comparison?.status);
          expect(compared.verdict).toMatchObject({ classification: "FIXED" });
          expect(compared.exit).toBe(compared.verdict.comparison?.status === "regressed"
            ? EXIT_CODES.environmentFailure : EXIT_CODES.success);
        }
      }
      // The standalone replay already proved the specific fix; comparison
      // uncertainty may only affect the broader regression-check verdict.
      expect(fixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false });
      expect(lostFixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false });
      process.stdout.write(`LIVE_STATEFUL_FRESH_COMPARE ${JSON.stringify({
        exit: compared.exit, classification: compared.verdict.classification,
        reason: compared.verdict.reason, replay: compared.verdict.replay.status,
        originalRun: report.run.status, freshRun: freshReport.run.status,
        originalInventory: beforeInventory, freshInventory: afterInventory,
        comparison: compared.verdict.comparison,
        freshIssueRules: freshReport.issues.map((issue) => issue.rule),
        originalReportSha256Unchanged: createHash("sha256").update(await readFile(reportPath)).digest("hex") === digest,
      })}\n`);

      const changed = await cli(["verify-fix", modal.id, "--report", reportPath,
        "--authorized", "--target", app.url, "--journey", changedJourneyPath]);
      expect(changed.exit).toBe(EXIT_CODES.inconclusive);
      expect(JSON.parse(changed.stdout)).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });

      app.setBehavior("replaced");
      const before = app.events.length;
      const replaced = await verify(modal.id);
      expect(replaced.exit, JSON.stringify(replaced.verdict)).toBe(EXIT_CODES.inconclusive);
      expect(replaced.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      expect(app.events.slice(before)).toContain("modal-replaced");

      app.setBehavior("repaired");
      const partial = await cli(["check", app.url, "--journey", journeyPath,
        "--mode", "standard", "--output", limited, "--json", "--max-actions", "1"]);
      const partialReport = parseTVDoctorReportJson(await readFile(join(limited, "report.json"), "utf8"));
      if (partialReport.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Expected V1 partial report.");
      expect(partial.exit).toBe(EXIT_CODES.inconclusive);
      expect(partialReport.run.status).toBe("partial");
      const incomplete = await cli(["verify-fix", modal.id, "--report", join(limited, "report.json"),
        "--authorized", "--target", app.url, "--journey", journeyPath]);
      expect(incomplete.exit).toBe(EXIT_CODES.inconclusive);
      expect(JSON.parse(incomplete.stdout)).toMatchObject({
        classification: "INCONCLUSIVE", reason: "unsupported-or-incomplete-original-scan",
      });

      app.revokeAuth();
      const authLost = await verify(modal.id);
      expect(authLost.exit, JSON.stringify(authLost.verdict)).toBe(EXIT_CODES.inconclusive);
      expect(authLost.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      expect(app.events).toContain("login-rejected");
      expect(createHash("sha256").update(await readFile(reportPath)).digest("hex")).toBe(digest);
      process.stdout.write(`LIVE_STATEFUL_VERIFICATION ${JSON.stringify({
        modalRule: modal.rule, lostFocusRule: modalLostFocus.rule,
        reviewRule: second?.rule, reviewConfidence: second?.confidence,
        original: reproduced.verdict.classification, repaired: fixed.verdict.classification,
        lostFocusOriginal: lostReproduced.verdict.classification,
        lostFocusRepaired: lostFixed.verdict.classification,
        changedJourney: JSON.parse(changed.stdout).classification,
        replacedModal: replaced.verdict.classification,
        partialRun: partialReport.run.status, authLost: authLost.verdict.classification,
      })}\n`);
    } finally {
      app.restoreAuth();
      await app.close();
      await rm(outputRoot, { recursive: true, force: true });
      if (previous === undefined) Reflect.deleteProperty(process.env, SECRET_ENV);
      else process.env[SECRET_ENV] = previous;
    }
  }, 240_000);
});
