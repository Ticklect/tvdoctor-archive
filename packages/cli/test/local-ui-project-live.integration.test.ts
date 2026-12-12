import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { serveLocalUi } from "../src/local-ui.js";
import type { ProjectCheckResult } from "../src/project-check.js";
import type { ProjectAcceptResult } from "../src/project-accept.js";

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

interface UiStatus {
  readonly id?: string;
  readonly type?: string;
  readonly state: string;
  readonly acceptReady?: boolean;
  readonly project?: {
    readonly status: string;
    readonly summary: { readonly routes: number; readonly verified: number;
      readonly review: number; readonly partial: number };
    readonly summaryUrl: string;
    readonly routes: readonly { id: string; status: string; verified: number; reportUrl?: string }[];
  };
  readonly projectAcceptance?: {
    readonly status: string;
    readonly verification: {
      readonly status: string; readonly fixed: number; readonly reproduced: number;
      readonly inconclusive: number; readonly routes: readonly { id: string; fixed: number }[];
    };
    readonly regression: {
      readonly status: string; readonly verified: number;
      readonly routes: readonly { id: string; status: string; verified: number }[];
    };
    readonly links: { summary?: string; verification?: string; regression?: string };
    readonly originalLinks: { summary?: string };
  };
}

async function terminalUi(base: string, type: string): Promise<UiStatus> {
  const deadline = Date.now() + 170_000;
  let last: UiStatus | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/api/status`, { cache: "no-store" });
    expect(response.status).toBe(200);
    const status = await response.json() as UiStatus;
    last = status;
    if (status.type === type && ["completed", "partial", "failed", "cancelled"].includes(status.state)) {
      return status;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Local UI ${type} did not finish: ${JSON.stringify({
    type: last?.type, state: last?.state,
  })}`);
}

async function publicCliResult<T extends { schemaVersion: string; exitCode: number; shouldFail: boolean }>(
  invoke: ReturnType<typeof productionCli>, args: readonly string[], schemaVersion: string,
): Promise<T> {
  const { exit, stdout, stderr } = await invoke(args);
  if (stdout.trim() === "") throw new Error("Public CLI returned no result.");
  const parsed = JSON.parse(stdout) as T;
  expect(parsed.schemaVersion).toBe(schemaVersion);
  expect(parsed.exitCode, stderr).toBe(exit);
  expect(parsed.shouldFail).toBe(exit !== 0);
  expect(exit).toBeGreaterThanOrEqual(0);
  expect(exit).toBeLessThanOrEqual(4);
  return parsed;
}

describe("localhost Project QA and acceptance via real Chromium UI and public CLI", () => {
  it("clicks authenticated two-route capture, independently accepts repairs, and rejects fresh issues and invalid journeys", async () => {
    const secret = `ui-private-${randomUUID()}`;
    const environmentNames = [SECRET_ENV, INVOICES_ENV, SETTINGS_ENV];
    const savedEnvironment = environmentNames.map((key) => process.env[key]);
    const app = await authenticatedSpa(secret);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-project-live-"));
    const privateInvoices = join(root, "private-invoice-journey.json");
    const privateSettings = join(root, "private-settings-journey.json");
    const outputRoot = join(root, "localhost-reports");
    const cli = productionCli();
    const publicCommands: string[] = [];
    let ui: Awaited<ReturnType<typeof serveLocalUi>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    process.env[SECRET_ENV] = secret;
    try {
      await writeFile(privateInvoices, JSON.stringify(journey("/app/invoices")));
      await writeFile(privateSettings, JSON.stringify(journey("/app/settings")));
      process.env[INVOICES_ENV] = privateInvoices;
      process.env[SETTINGS_ENV] = privateSettings;
      for (const route of ["/app/invoices", "/app/settings"]) {
        const response = await fetch(new URL(route, app.origin), { redirect: "manual" });
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/login");
      }

      ui = await serveLocalUi({
        outputRoot,
        runScan: async () => { throw new Error("Unexpected legacy scan"); },
        runProject: async ({ manifestPath, outputPath, signal }): Promise<ProjectCheckResult> => {
          if (signal.aborted) throw new Error("Capture unexpectedly aborted");
          publicCommands.push("project");
          return await publicCliResult<ProjectCheckResult>(cli,
            ["project", "--config", manifestPath, "--authorized", "--output", outputPath, "--json"],
            "tvdoctor.project-check/v1");
        },
        runProjectAccept: async ({ manifestPath, originalSummaryPath, outputPath, signal }):
          Promise<ProjectAcceptResult> => {
          if (signal.aborted) throw new Error("Acceptance unexpectedly aborted");
          publicCommands.push("project-accept");
          return await publicCliResult<ProjectAcceptResult>(cli,
            ["project-accept", "--config", manifestPath, "--original", originalSummaryPath,
              "--authorized", "--output", outputPath, "--json"], "tvdoctor.project-accept/v1");
        },
      });
      const index = await fetch(ui.url);
      expect(index.status).toBe(200);
      const csrf = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(await index.text())?.[1];
      if (!csrf) throw new Error("Local UI missing CSRF token.");
      const acceptSource = async (originalId: string) => await fetch(
        `${ui?.url ?? ""}/api/project/${originalId}/accept`,
        { method: "POST", headers: { Origin: ui?.url ?? "", "X-TVDoctor-CSRF": csrf } },
      );

      // A real dashboard page, not a hand-constructed HTTP-only request.
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(ui.url, { waitUntil: "domcontentloaded" });
      await page.locator("#workflow-project").check();
      await page.locator("#target").fill(app.origin);
      const editor = page.locator("#project-route-editor");
      const invoice = editor.locator(".project-route").nth(0);
      await invoice.locator('[data-field="id"]').fill("invoices");
      await invoice.locator('[data-field="path"]').fill("/app/invoices");
      await invoice.locator('[data-field="journeyEnv"]').fill(INVOICES_ENV);
      await invoice.locator('[data-field="authReadyRole"]').selectOption("heading");
      await invoice.locator('[data-field="authReadyName"]').fill("Invoices");
      await page.locator("#project-add-route").click();
      const settings = editor.locator(".project-route").nth(1);
      await settings.locator('[data-field="id"]').fill("settings");
      await settings.locator('[data-field="path"]').fill("/app/settings");
      await settings.locator('[data-field="journeyEnv"]').fill(SETTINGS_ENV);
      await settings.locator('[data-field="authReadyRole"]').selectOption("heading");
      await settings.locator('[data-field="authReadyName"]').fill("Settings");
      await page.locator("#project-authorized").check();
      expect(await editor.locator(".project-route").count()).toBe(2);

      // Authorization and browser-provided filesystem paths cannot trigger CLI operations.
      const forbidden = await page.evaluate(async ({ path, secretName }) => {
        const csrf = document.querySelector<HTMLMetaElement>('meta[name="tvdoctor-csrf"]')?.content;
        const request = { baseUrl: location.origin, authorized: false, routes: [
          { id: "invoices", path: "/app/invoices", journeyEnv: secretName },
        ] };
        const headers = { "content-type": "application/json", "x-tvdoctor-csrf": csrf ?? "" };
        const unauthorized = await fetch("/api/project", {
          method: "POST", headers, body: JSON.stringify(request),
        });
        const forgedPath = await fetch("/api/project", {
          method: "POST", headers,
          body: JSON.stringify({ ...request, authorized: true, originalSummaryPath: path }),
        });
        return [unauthorized.status, forgedPath.status];
      }, { path: join(root, "forged-original.json"), secretName: INVOICES_ENV });
      expect(forbidden).toEqual([403, 400]);
      expect(publicCommands).toEqual([]);

      await page.locator("#start").click();
      const original = await terminalUi(ui.url, "project");
      expect(original.state, JSON.stringify(original)).toBe("completed");
      expect(original.project).toBeDefined();
      expect(original.project?.status).toBe("FINDINGS");
      expect(original.project?.summary).toMatchObject({ routes: 2, partial: 0 });
      expect(original.project?.summary.verified).toBeGreaterThan(0);
      expect(original.project?.routes.map((route) => route.id)).toEqual(["invoices", "settings"]);
      expect(original.project?.routes[0]?.status).toBe("FINDINGS");
      expect(original.acceptReady).toBe(true);
      expect(publicCommands).toEqual(["project"]);
      if (original.id === undefined || original.project === undefined) {
        throw new Error("Server did not publish a complete original capture.");
      }
      const originalDir = join(outputRoot, original.id);
      const hashes = await fileHashes(originalDir);
      expect(await fetch(new URL(original.project.summaryUrl, ui.url)).then((res) => res.status)).toBe(200);
      for (const route of original.project.routes) {
        expect(route.reportUrl).toMatch(new RegExp(`^/reports/${original.id}/${route.id}/report\\.html$`, "u"));
        expect(await fetch(new URL(route.reportUrl ?? "", ui.url)).then((res) => res.status)).toBe(200);
      }
      await page.locator("#project-summary").waitFor({ state: "visible", timeout: 15_000 });
      await page.locator("#project-accept").waitFor({ state: "visible", timeout: 15_000 });
      expect(await page.locator("#project-verified").textContent())
        .toBe(String(original.project.summary.verified));
      expect(await page.locator("#project-route-results .route-result").count()).toBe(2);
      expect(await page.locator("#project-route-results .route-result a").count()).toBe(2);
      expect(await page.locator('#report-links a[href$="/summary.json"]').count()).toBeGreaterThan(0);
      expect(await page.locator("#project-accept").isVisible()).toBe(true);

      app.repairInvoice();
      await page.locator("#project-accept").click();
      const repaired = await terminalUi(ui.url, "project-accept");
      expect(repaired.state, JSON.stringify(repaired)).toBe("completed");
      expect(repaired.projectAcceptance?.status).toBe("PASS");
      expect(repaired.projectAcceptance?.verification).toMatchObject({
        status: "PASS", fixed: original.project.summary.verified, reproduced: 0, inconclusive: 0,
      });
      expect(repaired.projectAcceptance?.regression).toMatchObject({
        status: "COMPLETED", verified: 0,
      });
      await page.locator("#project-accept-summary").waitFor({ state: "visible", timeout: 15_000 });
      expect(await page.locator("#project-fixed").textContent())
        .toBe(String(original.project.summary.verified));
      expect(await page.locator("#project-fresh-verified").textContent()).toBe("0");
      expect(await page.locator("#project-verification-routes .route-result").count()).toBe(2);
      expect(await page.locator("#project-regression-routes .route-result").count()).toBe(2);
      expect(await fileHashes(originalDir)).toEqual(hashes);

      app.breakSettings();
      expect((await acceptSource(original.id)).status).toBe(202);
      const regressed = await terminalUi(ui.url, "project-accept");
      expect(regressed.state, JSON.stringify(regressed)).toBe("completed");
      expect(regressed.projectAcceptance?.status).toBe("NEW_VERIFIED");
      expect(regressed.projectAcceptance?.verification).toMatchObject({
        status: "PASS", fixed: original.project.summary.verified, reproduced: 0, inconclusive: 0,
      });
      expect(regressed.projectAcceptance?.regression.status).toBe("COMPLETED");
      expect(regressed.projectAcceptance?.regression.verified).toBeGreaterThan(0);
      expect(regressed.projectAcceptance?.regression.routes.map((route) => route.id))
        .toEqual(["invoices", "settings"]);
      expect(regressed.projectAcceptance?.regression.routes[0]?.verified).toBe(0);
      expect(regressed.projectAcceptance?.regression.routes[1]?.verified).toBeGreaterThan(0);
      await page.waitForFunction(() => document.querySelector("#project-accept-detail")
        ?.textContent?.includes("FRESH QA VERIFIED") === true, undefined, { timeout: 15_000 });
      expect(await fileHashes(originalDir)).toEqual(hashes);

      // Tampered and absent environment-owned journeys MUST NOT certify PASS.
      const beforeTamper = app.events.length;
      const baselineJourney = await readFile(privateSettings, "utf8");
      await writeFile(privateSettings, JSON.stringify({
        ...journey("/app/settings"), name: "Modified journey invalidates sealed original",
      }));
      try {
        expect((await acceptSource(original.id)).status).toBe(202);
        const altered = await terminalUi(ui.url, "project-accept");
        expect(altered.projectAcceptance?.status).not.toBe("PASS");
        expect(altered.state).not.toBe("completed");
        expect(app.events).toHaveLength(beforeTamper);
      } finally {
        await writeFile(privateSettings, baselineJourney);
      }
      const beforeMissing = app.events.length;
      process.env[SETTINGS_ENV] = "";
      try {
        expect((await acceptSource(original.id)).status).toBe(202);
        const missing = await terminalUi(ui.url, "project-accept");
        expect(missing.projectAcceptance?.status).not.toBe("PASS");
        expect(missing.state).not.toBe("completed");
        expect(app.events).toHaveLength(beforeMissing);
      } finally { process.env[SETTINGS_ENV] = privateSettings; }
      const withoutCsrf = await fetch(`${ui.url}/api/project/${original.id}/accept`, {
        method: "POST", headers: { Origin: ui.url },
      });
      expect(withoutCsrf.status).toBe(403);
      expect(await fileHashes(originalDir)).toEqual(hashes);

      for (const output of [originalDir, ...repaired.id ? [join(outputRoot, repaired.id)] : [],
        ...regressed.id ? [join(outputRoot, regressed.id)] : []]) {
        await assertPrivateDataAbsent(output, [secret, app.session, privateInvoices, privateSettings]);
      }
      const statusPayload = JSON.stringify(await fetch(`${ui.url}/api/status`).then((res) => res.json()));
      for (const value of [secret, app.session, privateInvoices, privateSettings, app.origin]) {
        expect(statusPayload).not.toContain(value);
      }
      expect(publicCommands).toEqual(["project", "project-accept", "project-accept",
        "project-accept", "project-accept"]);
      const repairedResult = repaired.projectAcceptance;
      const regressedResult = regressed.projectAcceptance;
      if (repairedResult === undefined || regressedResult === undefined) {
        throw new Error("The UI failed to publish both independently validated acceptance results.");
      }
      process.stdout.write(`LIVE_LOCAL_PROJECT_UI ${JSON.stringify({
        capture: original.project.status, routes: original.project.summary.routes,
        originalVerified: original.project.summary.verified,
        repaired: repairedResult.status, fixed: repairedResult.verification.fixed,
        newResult: regressedResult.status,
        freshVerified: regressedResult.regression.verified,
        originalUnchanged: true, privacyChecked: true,
      })}\n`);
    } finally {
      await browser?.close();
      await ui?.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
      for (const [index, key] of environmentNames.entries()) {
        const previous = savedEnvironment[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = previous;
      }
    }
  }, 600_000);
});
