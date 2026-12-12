import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPORT_SCHEMA_VERSION_V1, parseTVDoctorReportJson } from "@tvdoctor/protocol";
import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport, type ReportTriage } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import type { ProjectVerifyResult } from "../src/project-verify.js";

const LOGIN_SECRET_ENV = "TVDOCTOR_JOURNEY_PROJECT_AUTH_SECRET";
const INVOICE_JOURNEY_ENV = "TVDOCTOR_JOURNEY_PROJECT_INVOICE_FILE";
const SETTINGS_JOURNEY_ENV = "TVDOCTOR_JOURNEY_PROJECT_SETTINGS_FILE";

type InvoiceBehavior = "broken" | "repaired" | "replaced";

/** Same-origin authenticated SPA: both routes are inaccessible without a session. */
async function startApp(secret: string) {
  const session = randomUUID();
  let behavior: InvoiceBehavior = "broken";
  let blockSettings = false;
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/auth" && request.method === "POST") {
      let length = 0;
      let posted = "";
      request.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length <= 512) posted += chunk.toString("utf8");
      });
      request.on("end", () => {
        if (length > 512 || posted !== secret) {
          events.push("login-denied");
          response.writeHead(403, { "cache-control": "no-store" }).end();
        } else {
          events.push("login-approved");
          response.writeHead(204, {
            "set-cookie": `workspace-session=${session}; HttpOnly; SameSite=Lax; Path=/`,
            "cache-control": "no-store",
          }).end();
        }
      });
      return;
    }
    if (pathname === "/event") {
      const kind = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("kind");
      if (kind !== null) events.push(kind);
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    const authorized = (request.headers.cookie ?? "").includes(`workspace-session=${session}`);
    if ((pathname === "/app/invoices" || pathname === "/app/settings")
      && (!authorized || (pathname === "/app/settings" && blockSettings))) {
      events.push(pathname === "/app/settings" ? "settings-denied" : "invoices-denied");
      response.writeHead(302, { location: "/login", "cache-control": "no-store" }).end();
      return;
    }
    if (pathname === "/login" && authorized) {
      // Browser restoration may revisit the login route with an active cookie.
      response.writeHead(302, { location: "/app/invoices", "cache-control": "no-store" }).end();
      return;
    }
    if (pathname !== "/login" && pathname !== "/app/invoices" && pathname !== "/app/settings") {
      response.writeHead(404).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (pathname === "/login") {
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workspace sign in</title></head>
        <body><main><h1>Workspace sign in</h1><form id="sign-in">
          <label for="credential">Workspace passphrase</label>
          <input id="credential" type="password" autocomplete="off" autofocus>
          <button id="submit" type="submit">Sign in</button>
        </form><p id="error" aria-live="polite"></p></main>
        <script>
          document.getElementById("credential").focus();
          document.getElementById("sign-in").addEventListener("submit", async (event) => {
            event.preventDefault();
            const result = await fetch("/auth", {
              method: "POST", body: document.getElementById("credential").value,
            });
            if (!result.ok) { document.getElementById("error").textContent = "Sign in failed"; return; }
            location.assign("/app/invoices");
          });
        </script></body></html>`);
      return;
    }
    events.push(pathname === "/app/invoices" ? "invoices-served" : "settings-served");
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme workspace</title>
      <style>
        body{font:16px system-ui;margin:0;background:#f5f7fa;color:#123}
        header{padding:14px 24px;background:#20436a;color:white}
        .layout{display:grid;grid-template-columns:210px 1fr;min-height:70vh}
        nav{grid-column:1;grid-row:1;background:white;padding:22px}
        main{grid-column:2;grid-row:1;padding:24px}
        nav a,nav button{display:block;padding:11px;margin-bottom:10px}
        [role=dialog]{position:fixed;left:42%;top:22%;padding:24px;background:white;
          border:2px solid #325a8f;box-shadow:0 8px 25px #8888}
      </style></head><body><header><h1>Acme workspace</h1></header>
      <div class="layout"><main id="view"></main><nav aria-label="Workspace navigation">
        <a href="/app/invoices" id="invoices-nav">Invoices</a>
        <a href="/app/settings" id="settings-nav">Settings</a>
      </nav></div>
      <script>
        const behavior = ${JSON.stringify(behavior)};
        const view = document.getElementById("view");
        const mark = (kind) => {
          const image = new Image();
          image.src = "/event?kind=" + encodeURIComponent(kind) + "&nonce=" + Math.random();
        };
        function render() {
          if (location.pathname === "/app/settings") {
            view.innerHTML = '<h2>Settings</h2><p>Review your workspace preferences.</p>' +
              '<button id="settings-action" type="button">View preferences</button>';
            document.getElementById("settings-action").focus();
            return;
          }
          view.innerHTML = '<h2>Invoices</h2><p>Export your monthly invoice.</p>' +
            '<section id="invoice-dialog" role="dialog" aria-modal="true" aria-label="Export invoice">' +
            '<button type="button" id="review-export">Review export</button></section>';
          const dialog = document.getElementById("invoice-dialog");
          const review = document.getElementById("review-export");
          review.focus();
          document.addEventListener("keydown", (event) => {
            if (event.key !== "Tab" || !dialog.isConnected || behavior === "broken") return;
            event.preventDefault();
            review.focus();
            if (behavior === "replaced") setTimeout(() => {
              dialog.outerHTML = '<section id="invoice-dialog" role="dialog" aria-modal="true" ' +
                'aria-label="Unrelated invoice"><button id="replacement">Different control</button></section>';
              document.getElementById("replacement").focus();
              mark("dialog-replaced");
            }, 260);
          });
        }
        document.querySelectorAll('nav a').forEach((link) => link.addEventListener("click", (event) => {
          event.preventDefault();
          history.pushState({}, "", link.getAttribute("href"));
          mark("spa-route-changed");
          render();
        }));
        addEventListener("popstate", render);
        addEventListener("focusin", (event) => {
          if (event.target.closest("nav")) mark("sidebar-focused");
        });
        render();
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Authenticated SPA failed to bind.");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    sessionToken: session,
    events,
    behavior: (value: InvoiceBehavior) => { behavior = value; },
    denySettings: () => { blockSettings = true; },
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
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
        ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }),
      },
    };
    const exit = await runCli(args, context);
    return { exit, stdout, stderr };
  };
}

function journeyFor(path: "/app/invoices" | "/app/settings") {
  return {
    schemaVersion: "tvdoctor.journey/v1", name: "Authenticate and open workspace route", maxDurationMs: 40_000,
    steps: [
      { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
      { action: "type-from-env", env: LOGIN_SECRET_ENV },
      { action: "press", key: "TAB" },
      { action: "expect-focus", role: "button", name: "Sign in" },
      { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/app/invoices", timeoutMs: 8_000 },
      ...(path === "/app/invoices"
        ? [{ action: "navigate-route", path }]
        : [
          // Enter the second route via real client-side pushState navigation,
          // rather than manufacturing a route via page.goto or a mocked UI.
          { action: "expect-focus", role: "button", name: "Review export" },
          { action: "press", key: "TAB" },
          { action: "expect-focus", role: "link", name: "Invoices" },
          { action: "press", key: "TAB" },
          { action: "expect-focus", role: "link", name: "Settings" },
          { action: "press", key: "SELECT" },
          { action: "wait-for-route", path, timeoutMs: 8_000 },
        ]),
      { action: "expect-route", path },
      { action: "expect-focus", role: "button", name: path === "/app/invoices" ? "Review export" : "View preferences" },
    ],
  };
}

async function allFileBytes(root: string): Promise<readonly Buffer[]> {
  const data: Buffer[] = [];
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) data.push(await readFile(path));
      else throw new Error("Project output unexpectedly contains a symlink or special file.");
    }
  };
  await visit(root);
  return data;
}

describe("public authenticated multi-route project command in Chromium", () => {
  it("audits two protected SPA routes, exports trustworthy findings, and independently verifies one original modal issue", async () => {
    const secret = `secret-${randomUUID()}`;
    const originals = [LOGIN_SECRET_ENV, INVOICE_JOURNEY_ENV, SETTINGS_JOURNEY_ENV].map((name) => process.env[name]);
    process.env[LOGIN_SECRET_ENV] = secret;
    const app = await startApp(secret);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-authenticated-project-live-"));
    const cli = cliHost();
    const manifest = join(root, "project.json");
    const invoicesJourneyPath = join(root, "invoice-journey.json");
    const settingsJourneyPath = join(root, "settings-journey.json");
    const output = join(root, "project-output");
    try {
      await writeFile(invoicesJourneyPath, JSON.stringify(journeyFor("/app/invoices")));
      await writeFile(settingsJourneyPath, JSON.stringify(journeyFor("/app/settings")));
      process.env[INVOICE_JOURNEY_ENV] = invoicesJourneyPath;
      process.env[SETTINGS_JOURNEY_ENV] = settingsJourneyPath;
      await writeFile(manifest, JSON.stringify({
        schemaVersion: "tvdoctor.project/v1", baseUrl: app.origin,
        mode: "standard", failOn: "any", interactions: false,
        routes: [
          { id: "invoices", path: "/app/invoices", journeyEnv: INVOICE_JOURNEY_ENV, authReady: { role: "heading", name: "Invoices" } },
          { id: "settings", path: "/app/settings", journeyEnv: SETTINGS_JOURNEY_ENV, authReady: { role: "heading", name: "Settings" } },
        ],
      }));
      const project = await cli(["project", "--config", manifest, "--authorized", "--output", output, "--json"]);
      const summary = JSON.parse(project.stdout) as {
        schemaVersion: string; status: string; shouldFail: boolean; exitCode: number;
        summary: { routes: number; verified: number; review: number; partial: number };
        routes: { id: string; status: string; reportRelativePath: string | null; verified: number }[];
      };
      const reportPath = join(output, "invoices", "report.json");
      const invoicesBytes = await readFile(reportPath);
      const report = parseTVDoctorReportJson(invoicesBytes.toString("utf8"));
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Actual original report is not v1.");
      const issue = report.issues.find((entry) => entry.rule === "keyboard.modal-focus-escape"
        && entry.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === entry.id));
      const secondaryRaw = await readFile(join(output, "settings", "report.json"), "utf8").catch(() => null);
      const secondaryReport = secondaryRaw === null ? null : parseTVDoctorReportJson(secondaryRaw);
      process.stdout.write(`LIVE_PROJECT_AUTH_CHECK ${JSON.stringify({
        exit: project.exit, status: summary.status, routes: summary.routes,
        originalStatus: report.run.status, exhausted: report.coverage.budget.exhausted,
        discovered: report.issues.map((entry) => ({ rule: entry.rule, confidence: entry.confidence })),
        modalIssueId: issue?.id ?? null, loginCount: app.events.filter((event) => event === "login-approved").length,
        secondary: secondaryReport === null ? null : {
          run: secondaryReport.run.status, exhausted: secondaryReport.coverage.budget.exhausted,
          coverage: secondaryReport.coverage.packs, issues: secondaryReport.issues.map((entry) => entry.rule),
        },
        spaEvents: app.events.filter((event) => event === "spa-route-changed").length,
        recentEvents: app.events.slice(-12),
      })}\n`);
      expect(project.stderr).toBe("");
      expect(project.exit, JSON.stringify(summary)).toBe(EXIT_CODES.environmentFailure);
      expect(summary).toMatchObject({
        schemaVersion: "tvdoctor.project-check/v1", status: "FINDINGS", exitCode: 1,
        shouldFail: true, summary: { routes: 2, partial: 0 },
      });
      expect(summary.routes.map((route) => route.id)).toEqual(["invoices", "settings"]);
      expect(summary.routes[0]).toMatchObject({ status: "FINDINGS", reportRelativePath: "invoices/report.json" });
      expect(["PASS", "REVIEW_REQUIRED"]).toContain(summary.routes[1]?.status);
      expect(summary.routes[1]?.reportRelativePath).toBe("settings/report.json");
      expect(summary.summary.verified).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(await readFile(join(output, "summary.json"), "utf8"))).toEqual(summary);
      expect(report.run.status).toBe("completed");
      expect(report.coverage.budget.exhausted).toEqual([]);
      expect(report.target.environment["journeyConfigSha256"]).toMatch(/^[a-f0-9]{64}$/u);
      expect(app.events.filter((event) => event === "login-approved").length).toBeGreaterThanOrEqual(2);
      expect(app.events).toContain("invoices-served");
      expect(app.events).toContain("settings-served");
      expect(app.events).toContain("spa-route-changed");
      expect(app.events).toContain("sidebar-focused");
      expect(issue).toBeDefined();
      if (issue === undefined) throw new Error("Genuine authenticated modal replay was not detected.");
      const settingsBytes = await readFile(join(output, "settings", "report.json"));
      const settingsReport = parseTVDoctorReportJson(settingsBytes.toString("utf8"));
      if (settingsReport.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Second real report is not v1.");
      expect(settingsReport.run.status).toBe("completed");
      expect(settingsReport.coverage.budget.exhausted).toEqual([]);
      expect(settingsReport.target.environment["journeyConfigSha256"]).toMatch(/^[a-f0-9]{64}$/u);
      expect(settingsReport.run.id).not.toBe(report.run.id);
      const findings = await cli(["findings", "--report", reportPath, "--json"]);
      const triage = JSON.parse(findings.stdout) as ReportTriage;
      expect(findings.exit, findings.stderr).toBe(EXIT_CODES.success);
      expect(triage).toMatchObject({
        schemaVersion: "tvdoctor.triage/v1", run: { id: report.run.id, status: "completed" },
        coverage: { incomplete: false, observedOnly: true, noFindingsMeansFixed: false },
        integrity: { report: "validated" },
      });
      expect(triage.findings.find((entry) => entry.id === issue.id)).toMatchObject({
        classification: "VERIFIED", rule: "keyboard.modal-focus-escape", confidence: "deterministic",
        reproduction: { status: "deterministic", freshlyVerified: false },
      });
      const settingsFindings = await cli(["findings", "--report", join(output, "settings", "report.json"), "--json"]);
      const settingsTriage = JSON.parse(settingsFindings.stdout) as ReportTriage;
      expect(settingsFindings.exit).toBe(EXIT_CODES.success);
      expect(settingsTriage.coverage.incomplete).toBe(false);
      const digest = createHash("sha256").update(invoicesBytes).digest("hex");
      const summaryPath = join(output, "summary.json");
      const originalProjectBytes = await readFile(summaryPath);
      const originalSettingsDigest = createHash("sha256").update(settingsBytes).digest("hex");
      const eligible = report.issues.filter((entry) =>
        (entry.rule === "keyboard.modal-focus-escape" || entry.rule === "keyboard.modal-tab-focus-loss")
        && entry.confidence === "deterministic"
        && report.replays.some((replay) => replay.issueId === entry.id));
      expect(eligible.map((entry) => entry.rule).sort()).toEqual([
        "keyboard.modal-focus-escape", "keyboard.modal-tab-focus-loss",
      ]);
      const eligibleIds = new Set(eligible.map((entry) => entry.id));
      const projectVerifyOutputs: string[] = [];
      const verifyProject = async (name: string, preflightFailure = false) => {
        const fresh = join(root, "project-verify-" + name);
        const invocation = await cli(["project-verify", "--config", manifest,
          "--original", summaryPath, "--authorized", "--output", fresh, "--json"]);
        const verdict = JSON.parse(invocation.stdout) as ProjectVerifyResult;
        projectVerifyOutputs.push(invocation.stdout);
        process.stdout.write("LIVE_PROJECT_BATCH_VERIFY " + JSON.stringify({
          scenario: name, exit: invocation.exit, status: verdict.status,
          shouldFail: verdict.shouldFail, counts: verdict.summary,
          routes: verdict.routes.map((route) => ({
            id: route.id, reason: route.reason,
            findings: route.findings.map((finding) => ({
              id: finding.id, rule: finding.rule,
              classification: finding.classification, reason: finding.reason,
            })),
          })),
        }) + "\n");
        expect(invocation.stderr).toBe("");
        expect(verdict.schemaVersion).toBe("tvdoctor.project-verify/v1");
        if (preflightFailure) return { ...invocation, verdict, output: fresh };
        expect(verdict.summary.routes).toBe(2);
        expect(verdict.summary.verifiedOriginal).toBe(2);
        expect(verdict.routes.map((route) => route.id)).toEqual(["invoices", "settings"]);
        expect(verdict.routes[0]?.originalReportSha256).toBe(digest);
        expect(verdict.routes[1]?.originalReportSha256).toBe(originalSettingsDigest);
        expect(verdict.routes[1]?.findings).toEqual([]);
        expect(new Set(verdict.routes[0]?.findings.map((finding) => finding.id))).toEqual(eligibleIds);
        expect(verdict.summaryPath).toBe(join(fresh, "summary.json"));
        expect(JSON.parse(await readFile(join(fresh, "summary.json"), "utf8"))).toEqual(verdict);
        return { ...invocation, verdict, output: fresh };
      };
      const originalBatch = await verifyProject("broken");
      expect(originalBatch.exit, JSON.stringify(originalBatch.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(originalBatch.verdict).toMatchObject({
        status: "REPRODUCED", shouldFail: true, exitCode: 1,
        summary: { routes: 2, verifiedOriginal: 2, fixed: 0, reproduced: 2, inconclusive: 0 },
      });
      expect(originalBatch.verdict.routes[0]?.findings.every((finding) =>
        finding.classification === "REPRODUCED" && finding.reason === null)).toBe(true);
      const verify = async (extra: readonly string[] = []) => {
        const result = await cli(["verify-fix", issue.id, "--report", reportPath,
          "--sha256", digest, "--target", `${app.origin}/app/invoices`,
          "--journey", invoicesJourneyPath, "--auth-ready-role", "heading",
          "--auth-ready-name", "Invoices", "--authorized", ...extra]);
        return { ...result, verdict: JSON.parse(result.stdout) as {
          classification: string; reason: string | null; shouldFail: boolean;
          replay: { status: string | null; originalSequenceReused: boolean };
        } };
      };
      const reproduced = await verify();
      expect(reproduced.exit, JSON.stringify(reproduced.verdict)).toBe(EXIT_CODES.environmentFailure);
      expect(reproduced.verdict).toMatchObject({ classification: "REPRODUCED", shouldFail: true,
        replay: { status: "reproduced", originalSequenceReused: true } });
      app.behavior("repaired");
      const repairedBatch = await verifyProject("repaired");
      expect(repairedBatch.exit, JSON.stringify(repairedBatch.verdict)).toBe(EXIT_CODES.success);
      expect(repairedBatch.verdict).toMatchObject({
        status: "PASS", shouldFail: false, exitCode: 0,
        summary: { routes: 2, verifiedOriginal: 2, fixed: 2, reproduced: 0, inconclusive: 0 },
      });
      expect(repairedBatch.verdict.routes[0]?.findings.every((finding) =>
        finding.classification === "FIXED" && finding.reason === null)).toBe(true);
      const changedJourneyPath = join(root, "changed-invoice-journey.json");
      await writeFile(changedJourneyPath, JSON.stringify({
        ...journeyFor("/app/invoices"), name: "Different authenticated journey identity",
      }));
      process.env[INVOICE_JOURNEY_ENV] = changedJourneyPath;
      const eventsBeforeChangedJourney = app.events.length;
      let changedIdentityBatch: Awaited<ReturnType<typeof verifyProject>>;
      try {
        changedIdentityBatch = await verifyProject("changed-journey", true);
      } finally {
        process.env[INVOICE_JOURNEY_ENV] = invoicesJourneyPath;
      }
      expect(changedIdentityBatch.exit, JSON.stringify(changedIdentityBatch.verdict)).toBe(EXIT_CODES.inconclusive);
      expect(changedIdentityBatch.verdict).toMatchObject({
        status: "INCONCLUSIVE", shouldFail: true, exitCode: 3,
        reason: "original-project-evidence-incomplete-or-invalid",
        summaryPath: null, routes: [],
      });
      expect(app.events).toHaveLength(eventsBeforeChangedJourney);
      const fixed = await verify();
      expect(fixed.exit, JSON.stringify(fixed.verdict)).toBe(EXIT_CODES.success);
      expect(fixed.verdict).toMatchObject({ classification: "FIXED", shouldFail: false,
        replay: { status: "fixed", originalSequenceReused: true } });
      app.behavior("replaced");
      const replaced = await verify();
      expect(replaced.exit, JSON.stringify(replaced.verdict)).toBe(EXIT_CODES.inconclusive);
      expect(replaced.verdict).toMatchObject({ classification: "INCONCLUSIVE", shouldFail: true });
      expect(app.events).toContain("dialog-replaced");
      expect(createHash("sha256").update(await readFile(reportPath)).digest("hex")).toBe(digest);
      expect(await readFile(summaryPath)).toEqual(originalProjectBytes);
      expect(createHash("sha256").update(await readFile(join(output, "settings", "report.json"))).digest("hex"))
        .toBe(originalSettingsDigest);
      // CI must not report project success when one authenticated route becomes
      // inaccessible, even if the other route still has trustworthy findings.
      app.behavior("broken");
      app.denySettings();
      const partialOutput = join(root, "project-denied-output");
      const partialRun = await cli(["project", "--config", manifest, "--authorized",
        "--output", partialOutput, "--json"]);
      const incomplete = JSON.parse(partialRun.stdout) as typeof summary;
      const deniedRouteBytes = await readFile(join(partialOutput, "settings", "report.json")).catch(() => null);
      const deniedRouteReport = deniedRouteBytes === null
        ? null : parseTVDoctorReportJson(deniedRouteBytes.toString("utf8"));
      process.stdout.write(`LIVE_PROJECT_AUTH_INCOMPLETE ${JSON.stringify({
        exit: partialRun.exit, status: incomplete.status, shouldFail: incomplete.shouldFail,
        routes: incomplete.routes, denied: app.events.filter((event) => event === "settings-denied").length,
        savedSettings: deniedRouteReport === null ? null : {
          run: deniedRouteReport.run.status,
          target: deniedRouteReport.target.location,
          issues: deniedRouteReport.issues.map((entry) => entry.rule),
        },
      })}\n`);
      expect(partialRun.exit, partialRun.stdout + partialRun.stderr).toBe(EXIT_CODES.inconclusive);
      expect(incomplete).toMatchObject({
        schemaVersion: "tvdoctor.project-check/v1", status: "INCONCLUSIVE",
        exitCode: 3, shouldFail: true, summary: { routes: 2, partial: 1 },
      });
      expect(incomplete.routes[0]).toMatchObject({
        id: "invoices", status: "FINDINGS", reportRelativePath: "invoices/report.json",
      });
      expect(incomplete.routes[1]).toMatchObject({
        id: "settings", status: "INCONCLUSIVE", reportRelativePath: null,
      });
      // It is equally unsafe to preserve an apparently completed *invoices*
      // report beneath settings/ even if the aggregate correctly fails CI.
      if (deniedRouteReport !== null) {
        expect(deniedRouteReport.run.status).not.toBe("completed");
        expect(deniedRouteReport.issues.some((entry) =>
          entry.rule === "keyboard.modal-focus-escape"
          || entry.rule === "keyboard.modal-tab-focus-loss")).toBe(false);
      }
      expect(app.events).toContain("settings-denied");
      expect(JSON.parse(await readFile(join(partialOutput, "summary.json"), "utf8"))).toEqual(incomplete);
      const unauthorizedEvents = app.events.length;
      const unauthorized = await cli(["project", "--config", manifest, "--output",
        join(root, "unauthorized-output"), "--json"]);
      expect(unauthorized.exit).toBe(EXIT_CODES.usageError);
      expect(app.events).toHaveLength(unauthorizedEvents);
      for (const bytes of await allFileBytes(output)) {
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
        expect(bytes.includes(Buffer.from(app.sessionToken))).toBe(false);
      }
      for (const bytes of await allFileBytes(partialOutput)) {
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
        expect(bytes.includes(Buffer.from(app.sessionToken))).toBe(false);
      }
      for (const batch of ["broken", "repaired"]) {
        for (const bytes of await allFileBytes(join(root, "project-verify-" + batch))) {
          expect(bytes.includes(Buffer.from(secret))).toBe(false);
          expect(bytes.includes(Buffer.from(app.sessionToken))).toBe(false);
        }
      }
      const publicOutput = JSON.stringify(summary) + JSON.stringify(incomplete)
        + findings.stdout + settingsFindings.stdout + project.stderr + partialRun.stderr
        + projectVerifyOutputs.join("");
      for (const privateValue of [secret, app.sessionToken, invoicesJourneyPath, settingsJourneyPath]) {
        expect(publicOutput).not.toContain(privateValue);
      }
      process.stdout.write(`LIVE_PROJECT_AUTH_VERIFY ${JSON.stringify({
        original: reproduced.verdict.classification, repaired: fixed.verdict.classification,
        replaced: replaced.verdict.classification, reportUnchanged: true,
        verified: triage.summary.VERIFIED, review: settingsTriage.summary.REVIEW,
        deniedRouteAggregate: incomplete.status,
        originalBatch: originalBatch.verdict.status, repairedBatch: repairedBatch.verdict.status,
        changedJourneyBatch: changedIdentityBatch.verdict.status,
      })}\n`);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
      for (const [index, name] of [LOGIN_SECRET_ENV, INVOICE_JOURNEY_ENV, SETTINGS_JOURNEY_ENV].entries()) {
        const previous = originals[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = previous;
      }
    }
  }, 240_000);
});
