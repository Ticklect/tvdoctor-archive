import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPORT_SCHEMA_VERSION_V1, parseTVDoctorReportJson } from "@tvdoctor/protocol";
import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";

const SECRET_ENV = "TVDOCTOR_JOURNEY_ACCEPT_AUTH_SECRET";
const INVOICES_ENV = "TVDOCTOR_JOURNEY_ACCEPT_INVOICES_FILE";
const SETTINGS_ENV = "TVDOCTOR_JOURNEY_ACCEPT_SETTINGS_FILE";

/** Localhost serves two session-protected routes; the test changes app behavior
 * outside the browser, while the CLI follows only approved keyboard journeys. */
async function authenticatedSpa(secret: string) {
  const session = randomUUID();
  let invoiceRepaired = false;
  let settingsRegressed = false;
  const events: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = url.pathname;
    if (route === "/event") {
      const kind = url.searchParams.get("kind");
      if (kind !== null) events.push(kind);
      response.writeHead(204, { "cache-control": "no-store" }).end();
      return;
    }
    if (route === "/auth" && request.method === "POST") {
      let length = 0;
      let posted = "";
      request.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length <= 512) posted += chunk.toString("utf8");
      });
      request.on("end", () => {
        if (length > 512 || posted !== secret) {
          events.push("login-rejected");
          response.writeHead(403, { "cache-control": "no-store" }).end();
          return;
        }
        events.push("login-approved");
        response.writeHead(204, {
          "set-cookie": `accept-session=${session}; HttpOnly; SameSite=Lax; Path=/`,
          "cache-control": "no-store",
        }).end();
      });
      return;
    }
    const loggedIn = (request.headers.cookie ?? "").includes(`accept-session=${session}`);
    if (route === "/login" && loggedIn) {
      response.writeHead(302, { location: "/app/invoices", "cache-control": "no-store" }).end();
      return;
    }
    if (route === "/app/invoices" || route === "/app/settings") {
      if (!loggedIn) {
        events.push("protected-route-denied");
        response.writeHead(302, { location: "/login", "cache-control": "no-store" }).end();
        return;
      }
    } else if (route !== "/login") {
      response.writeHead(404, { "cache-control": "no-store" }).end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    });
    if (route === "/login") {
      events.push("login-served");
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
        <title>Workspace sign in</title></head><body><main>
        <h1>Workspace sign in</h1><form id="sign-in">
          <label for="credential">Workspace passphrase</label>
          <input id="credential" type="password" autocomplete="off" autofocus>
          <button type="submit">Sign in</button>
        </form><p id="error" aria-live="polite"></p></main><script>
          const credential = document.getElementById('credential');
          credential.focus();
          document.getElementById('sign-in').addEventListener('submit', async event => {
            event.preventDefault();
            const reply = await fetch('/auth', {method:'POST', body:credential.value});
            if (!reply.ok) { document.getElementById('error').textContent = 'Sign in failed'; return; }
            location.assign('/app/invoices');
          });
        </script></body></html>`);
      return;
    }
    events.push(route === "/app/invoices" ? "invoices-served" : "settings-served");
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <title>Workspace app</title><style>
        body{font:16px system-ui;background:#f5f7fa;color:#123}
        nav{display:flex;gap:24px;padding:10px}
        main{padding:20px}
        [role=dialog]{border:2px solid #345;padding:20px;background:#fff}
        [role=dialog]>*{display:block;margin:10px}
      </style></head><body><h1>Workspace</h1><main id="view"></main>
      <nav aria-label="Workspace navigation">
        <a href="/app/invoices">Invoices</a>
        <a href="/app/settings">Settings</a>
      </nav><script>
        const invoiceRepaired = ${JSON.stringify(invoiceRepaired)};
        const settingsRegressed = ${JSON.stringify(settingsRegressed)};
        const view = document.getElementById('view');
        function mark(kind) {
          const img = new Image(); img.src = '/event?kind=' + encodeURIComponent(kind) + '&id=' + Math.random();
        }
        function render() {
          if (location.pathname === '/app/settings') {
            view.innerHTML = settingsRegressed
              ? '<h2>Settings</h2><section role="dialog" aria-modal="true" aria-label="Account settings" id="settings-dialog">' +
                '<button type="button" id="preferences">View preferences</button></section>'
              : '<h2>Settings</h2><p>Your workspace preferences.</p>' +
                '<button type="button" id="preferences">View preferences</button>';
            document.getElementById('preferences').focus();
            return;
          }
          view.innerHTML = '<h2>Invoices</h2><p>Review your billing export.</p>' +
            '<section role="dialog" aria-modal="true" aria-label="Export invoice" id="invoice-dialog">' +
              '<button type="button" id="review">Review export</button></section>';
          document.getElementById('review').focus();
        }
        document.addEventListener('keydown', event => {
          const dialog = document.getElementById('invoice-dialog');
          if (event.key === 'Escape' && dialog) {
            event.preventDefault();
            dialog.remove();
            document.querySelector('nav a[href="/app/settings"]').focus();
            mark('dialog-dismissed');
            return;
          }
          if (!invoiceRepaired || event.key !== 'Tab' || !dialog ||
            !dialog.contains(document.activeElement)) return;
          event.preventDefault();
          document.getElementById('review').focus();
        });
        document.addEventListener('click', event => {
          const link = event.target.closest('a[href^="/app/"]');
          if (!link) return;
          event.preventDefault();
          history.pushState({}, '', link.getAttribute('href'));
          mark('spa-navigated');
          render();
        });
        addEventListener('popstate', render);
        addEventListener('focusin', event => {
          if (event.target.closest('nav')) mark('background-focused');
        });
        render();
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Authenticated fixture did not bind.");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    session,
    events,
    repairInvoice() { invoiceRepaired = true; },
    breakSettings() { settingsRegressed = true; },
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

function journey(path: "/app/invoices" | "/app/settings") {
  return {
    schemaVersion: "tvdoctor.journey/v1", name: `Authenticated ${path.slice(5)} route`,
    maxDurationMs: 40_000,
    steps: [
      { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
      { action: "type-from-env", env: SECRET_ENV },
      { action: "press", key: "TAB" },
      { action: "expect-focus", role: "button", name: "Sign in" },
      { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/app/invoices", timeoutMs: 8_000 },
      { action: "expect-focus", role: "button", name: "Review export" },
      ...(path === "/app/settings" ? [
        { action: "press", key: "BACK" },
        { action: "expect-focus", role: "link", name: "Settings" },
        { action: "press", key: "SELECT" },
        { action: "wait-for-route", path, timeoutMs: 8_000 },
      ] : []),
      { action: "expect-route", path },
      { action: "expect-focus", role: "button",
        name: path === "/app/invoices" ? "Review export" : "View preferences" },
    ],
  };
}

function productionCli() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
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
    const exit = await runCli(args, context);
    return { exit, stdout, stderr };
  };
}

async function fileHashes(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path, relative);
      else if (entry.isFile()) files[relative] = createHash("sha256").update(await readFile(path)).digest("hex");
      else throw new Error("Unexpected link or special file in audited evidence.");
    }
  };
  await visit(root, "");
  return files;
}

async function assertPrivateDataAbsent(root: string, privateValues: readonly string[]) {
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const bytes = await readFile(path);
        for (const value of privateValues) expect(bytes.includes(Buffer.from(value))).toBe(false);
      } else throw new Error("Unexpected special file in public output.");
    }
  };
  await visit(root);
}

interface ProjectAcceptance {
  readonly schemaVersion: string;
  readonly status: string;
  readonly exitCode: number;
  readonly shouldFail: boolean;
  readonly reason: string | null;
  readonly original: { readonly verified: number; readonly routes: number };
  readonly verification: { readonly status: string; readonly fixed: number;
    readonly reproduced: number; readonly inconclusive: number;
    readonly routes: { id: string; fixed: number; reproduced: number; inconclusive: number }[];
    readonly summaryPath: string | null };
  readonly regression: { readonly status: string; readonly verified: number;
    readonly review: number; readonly routes: {
      id: string; status: string; verified: number; verifiedIssueIds: string[];
    }[]; readonly summaryPath: string | null };
  readonly acceptancePath: string | null;
}

describe("public authenticated SPA project acceptance in real Chromium", () => {
  it("verifies repaired originals and independently rejects newly broken protected routes", async () => {
    const secret = `accept-${randomUUID()}`;
    const originalEnvironment = [SECRET_ENV, INVOICES_ENV, SETTINGS_ENV].map((key) => process.env[key]);
    process.env[SECRET_ENV] = secret;
    const app = await authenticatedSpa(secret);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-project-accept-live-"));
    const cli = productionCli();
    const manifestPath = join(root, "project.json");
    const invoicesPath = join(root, "invoices-journey.json");
    const settingsPath = join(root, "settings-journey.json");
    const initialDir = join(root, "original-project");
    const originalSummary = join(initialDir, "summary.json");
    try {
      for (const route of ["/app/invoices", "/app/settings"]) {
        const unauthenticated = await fetch(new URL(route, app.origin), { redirect: "manual" });
        expect(unauthenticated.status).toBe(302);
        expect(unauthenticated.headers.get("location")).toBe("/login");
      }
      await writeFile(invoicesPath, JSON.stringify(journey("/app/invoices")));
      await writeFile(settingsPath, JSON.stringify(journey("/app/settings")));
      process.env[INVOICES_ENV] = invoicesPath;
      process.env[SETTINGS_ENV] = settingsPath;
      await writeFile(manifestPath, JSON.stringify({
        schemaVersion: "tvdoctor.project/v1", baseUrl: app.origin,
        mode: "standard", failOn: "any", interactions: false,
        routes: [
          { id: "invoices", path: "/app/invoices", journeyEnv: INVOICES_ENV, authReady: { role: "heading", name: "Invoices" } },
          { id: "settings", path: "/app/settings", journeyEnv: SETTINGS_ENV, authReady: { role: "heading", name: "Settings" } },
        ],
      }));
      const captured = await cli(["project", "--config", manifestPath, "--authorized",
        "--output", initialDir, "--json"]);
      const initial = JSON.parse(captured.stdout) as {
        schemaVersion: string; status: string; summary: { verified: number; partial: number };
        routes: { id: string; status: string }[];
      };
      expect(captured.exit, captured.stdout + captured.stderr).toBe(EXIT_CODES.environmentFailure);
      expect(initial).toMatchObject({ schemaVersion: "tvdoctor.project-check/v1",
        status: "FINDINGS", summary: { partial: 0 } });
      expect(initial.summary.verified).toBeGreaterThan(0);
      expect(initial.routes.map((route) => route.id)).toEqual(["invoices", "settings"]);
      expect(initial.routes[0]?.status).toBe("FINDINGS");
      expect(["PASS", "REVIEW_REQUIRED"]).toContain(initial.routes[1]?.status);
      const originalInvoices = parseTVDoctorReportJson(await readFile(join(initialDir, "invoices", "report.json"), "utf8"));
      if (originalInvoices.schemaVersion !== REPORT_SCHEMA_VERSION_V1) {
        throw new Error("The original invoice report must use the V1 replay schema.");
      }
      expect(originalInvoices.run.status).toBe("completed");
      expect(originalInvoices.coverage.budget.exhausted).toEqual([]);
      expect(originalInvoices.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(true);
      const originalVerifiedModalIssues = originalInvoices.issues.filter((issue) =>
        issue.confidence === "deterministic" && (issue.rule === "keyboard.modal-focus-escape"
          || issue.rule === "keyboard.modal-tab-focus-loss"));
      expect(originalVerifiedModalIssues.length).toBeGreaterThan(0);
      expect(originalVerifiedModalIssues.every((issue) => originalInvoices.replays.some((replay) =>
        replay.issueId === issue.id))).toBe(true);
      const originalSettings = parseTVDoctorReportJson(await readFile(join(initialDir, "settings", "report.json"), "utf8"));
      expect(originalSettings.run.status).toBe("completed");
      expect(originalSettings.coverage.budget.exhausted).toEqual([]);
      expect(originalSettings.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(false);
      expect(app.events).toContain("spa-navigated");
      expect(app.events).toContain("invoices-served");
      expect(app.events).toContain("settings-served");
      expect(app.events.filter((event) => event === "login-approved").length).toBeGreaterThanOrEqual(2);
      const originalHashes = await fileHashes(initialDir);

      const accept = async (name: string) => {
        const output = join(root, name);
        const invocation = await cli(["project-accept", "--config", manifestPath,
          "--original", originalSummary, "--authorized", "--output", output, "--json"]);
        const value = JSON.parse(invocation.stdout) as ProjectAcceptance;
        process.stdout.write(`LIVE_PROJECT_ACCEPT_PHASE ${JSON.stringify({
          name, exit: invocation.exit, status: value.status, reason: value.reason,
          verification: { status: value.verification.status, fixed: value.verification.fixed,
            reproduced: value.verification.reproduced, inconclusive: value.verification.inconclusive,
            routes: value.verification.routes.map((route) => ({
              id: route.id, fixed: route.fixed, reproduced: route.reproduced,
              inconclusive: route.inconclusive,
            })) },
          regression: { status: value.regression.status, verified: value.regression.verified,
            review: value.regression.review, routes: value.regression.routes.map((route) => ({
              id: route.id, status: route.status, verified: route.verified,
            })) },
        })}\n`);
        expect(value.schemaVersion).toBe("tvdoctor.project-accept/v1");
        expect(value.exitCode).toBe(invocation.exit);
        expect(value.shouldFail).toBe(invocation.exit !== 0);
        expect(await fileHashes(initialDir)).toEqual(originalHashes);
        for (const privateValue of [secret, app.session, invoicesPath, settingsPath]) {
          expect(invocation.stdout + invocation.stderr).not.toContain(privateValue);
        }
        if (value.acceptancePath !== null) {
          expect(value.acceptancePath).toBe("project-accept.json");
          expect(JSON.parse(await readFile(join(output, value.acceptancePath), "utf8"))).toEqual(value);
          if (value.verification.summaryPath !== null) {
            const verify = JSON.parse(await readFile(join(output, value.verification.summaryPath), "utf8")) as {
              routes: { id: string; findings: {
                id: string; rule: string; reason: string | null; classification: string;
              }[] }[];
            };
            process.stdout.write(`LIVE_PROJECT_ACCEPT_VERIFY_DETAILS ${JSON.stringify({
              name, routes: verify.routes.map((route) => ({ id: route.id,
                findings: route.findings.map((finding) => ({
                  id: finding.id, rule: finding.rule,
                  reason: finding.reason, classification: finding.classification,
                })),
              })),
            })}\n`);
          }
          await assertPrivateDataAbsent(output, [secret, app.session, invoicesPath, settingsPath]);
        }
        return { invocation, value, output };
      };

      const stillBroken = await accept("accept-broken");
      expect(stillBroken.invocation.exit).toBe(EXIT_CODES.environmentFailure);
      expect(stillBroken.value.status).toBe("REPRODUCED");
      expect(stillBroken.value.verification.reproduced).toBeGreaterThan(0);
      expect(stillBroken.value.verification.summaryPath).toBe("verification/summary.json");
      expect(stillBroken.value.regression.summaryPath).toBe("regression/summary.json");

      app.repairInvoice();
      const repaired = await accept("accept-repaired");
      expect(repaired.invocation.exit).toBe(EXIT_CODES.success);
      expect(repaired.value.status).toBe("PASS");
      expect(repaired.value.original).toMatchObject({ verified: initial.summary.verified, routes: 2 });
      expect(repaired.value.verification).toMatchObject({
        fixed: initial.summary.verified, reproduced: 0, inconclusive: 0,
        summaryPath: "verification/summary.json",
      });
      expect(repaired.value.regression).toMatchObject({ status: "COMPLETED",
        verified: 0, summaryPath: "regression/summary.json" });
      expect(repaired.value.regression.routes.map((route) => route.id)).toEqual(["invoices", "settings"]);

      app.breakSettings();
      const regressed = await accept("accept-new-settings-defect");
      expect(regressed.invocation.exit).toBe(EXIT_CODES.environmentFailure);
      expect(regressed.value.status).toBe("NEW_VERIFIED");
      expect(regressed.value.verification).toMatchObject({
        fixed: initial.summary.verified, reproduced: 0, inconclusive: 0,
      });
      expect(regressed.value.regression.status).toBe("COMPLETED");
      expect(regressed.value.regression.routes).toHaveLength(2);
      expect(regressed.value.regression.routes[0]).toMatchObject({ id: "invoices", verified: 0 });
      expect(regressed.value.regression.routes[1]).toMatchObject({ id: "settings", status: "FINDINGS" });
      expect(regressed.value.regression.routes[1]?.verifiedIssueIds.length).toBeGreaterThan(0);
      expect(regressed.value.regression.verified).toBeGreaterThan(0);
      const freshSettings = parseTVDoctorReportJson(await readFile(
        join(regressed.output, "regression", "settings", "report.json"), "utf8"));
      expect(freshSettings.run.status).toBe("completed");
      expect(freshSettings.target.location).toBe(`${app.origin}/app/settings`);
      expect(freshSettings.coverage.budget.exhausted).toEqual([]);
      expect(freshSettings.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(true);

      // Changed journey identity must fail closed even when originals are repaired.
      const changedPath = join(root, "changed-settings-journey.json");
      await writeFile(changedPath, JSON.stringify({ ...journey("/app/settings"),
        name: "Different post-repair authentication path" }));
      const eventsBeforeChangedJourney = app.events.length;
      process.env[SETTINGS_ENV] = changedPath;
      let changed;
      try { changed = await accept("accept-changed-journey"); }
      finally { process.env[SETTINGS_ENV] = settingsPath; }
      expect(changed.invocation.exit).toBe(EXIT_CODES.inconclusive);
      expect(changed.value.status).toBe("INCONCLUSIVE");
      expect(changed.value.acceptancePath).toBeNull();
      expect(app.events).toHaveLength(eventsBeforeChangedJourney);

      const eventsBeforeUnauthorized = app.events.length;
      const missingAuthorization = await cli(["project-accept", "--config", manifestPath,
        "--original", originalSummary, "--output", join(root, "no-authorization"), "--json"]);
      expect(missingAuthorization.exit).toBe(EXIT_CODES.usageError);
      expect(app.events).toHaveLength(eventsBeforeUnauthorized);
      process.env[SETTINGS_ENV] = "";
      try {
        const missingJourney = await cli(["project-accept", "--config", manifestPath,
          "--original", originalSummary, "--authorized", "--output", join(root, "missing-journey"), "--json"]);
        expect(missingJourney.exit).toBe(EXIT_CODES.inconclusive);
        expect(app.events).toHaveLength(eventsBeforeUnauthorized);
      } finally { process.env[SETTINGS_ENV] = settingsPath; }

      const missingEvidence = await cli(["project-accept", "--config", manifestPath,
        "--original", join(root, "missing-original", "summary.json"), "--authorized",
        "--output", join(root, "missing-evidence"), "--json"]);
      expect(missingEvidence.exit).toBe(EXIT_CODES.inconclusive);
      expect(app.events).toHaveLength(eventsBeforeUnauthorized);
      expect(await fileHashes(initialDir)).toEqual(originalHashes);
      await assertPrivateDataAbsent(initialDir, [secret, app.session, invoicesPath, settingsPath]);
      process.stdout.write(`LIVE_PROJECT_ACCEPTANCE ${JSON.stringify({
        initialVerified: initial.summary.verified,
        broken: stillBroken.value.status,
        repaired: repaired.value.status,
        regression: regressed.value.status,
        newVerified: regressed.value.regression.verified,
        changedJourney: changed.value.status,
        originalUnchanged: true, routes: initial.routes.map((route) => route.id),
      })}\n`);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
      for (const [index, key] of [SECRET_ENV, INVOICES_ENV, SETTINGS_ENV].entries()) {
        const previous = originalEnvironment[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = previous;
      }
    }
  }, 600_000);
});
