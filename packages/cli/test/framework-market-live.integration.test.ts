import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1 } from "@tvdoctor/protocol";
import { describe, expect, it } from "vitest";

import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { parseProjectManifest, type ProjectManifestV1 } from "../src/project-check.js";
import { validateProjectAuthReady } from "../src/node-audit-project-readiness.js";
import {
  FRAMEWORKS, installedFramework, startFramework,
} from "../../../fixtures/framework-market/shared/runner.mjs";

type Name = "react" | "next" | "vue" | "svelte";
const SECRET_ENV = "TVDOCTOR_JOURNEY_MARKET_LOGIN_SECRET";
const INVOICE_JOURNEY = "TVDOCTOR_JOURNEY_MARKET_INVOICE_FILE";
const SETTINGS_JOURNEY = "TVDOCTOR_JOURNEY_MARKET_SETTINGS_FILE";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const EVIDENCE_ROOT = fileURLToPath(new URL("../../../fixtures/framework-market/artifacts/", import.meta.url));

/** Exact, framework-authored protected-page headings, not login/loading text. */
const FRAMEWORK_HEADINGS = {
  react: "React workspace",
  next: "Next.js workspace",
  vue: "Vue workspace",
  svelte: "Svelte workspace",
} as const satisfies Record<Name, string>;

/** The same manifest is used by original capture, verification and fresh scanning. */
function manifestForFramework(name: Name, baseUrl: string): ProjectManifestV1 {
  const authReady = { role: "heading" as const, name: FRAMEWORK_HEADINGS[name] };
  return parseProjectManifest({
    schemaVersion: "tvdoctor.project/v1", baseUrl, mode: "quick", failOn: "any",
    interactions: false,
    routes: [
      { id: "invoices", path: "/app/invoices", journeyEnv: INVOICE_JOURNEY, authReady },
      { id: "settings", path: "/app/settings", journeyEnv: SETTINGS_JOURNEY, authReady },
    ],
  });
}

interface PublicResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Actual public runCli + real node/Chromium adapters. No fake report injection. */
function publicCli(): (args: readonly string[]) => Promise<PublicResult> {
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
    const exit = await runCli(args, context);
    return { exit, stdout, stderr };
  };
}

/** Auth happens through browser-visible input; secrets live only in env. */
function journey(path: "/app/invoices" | "/app/settings") {
  return { schemaVersion: "tvdoctor.journey/v1", name: "Sign into protected market routes",
    maxDurationMs: 45_000,
    steps: [
      { action: "expect-focus", role: "textbox", name: "Workspace passphrase" },
      { action: "type-from-env", env: SECRET_ENV },
      { action: "press", key: "TAB" },
      { action: "expect-focus", role: "button", name: "Sign in" },
      { action: "press", key: "SELECT" },
      { action: "wait-for-route", path: "/app/invoices", timeoutMs: 12_000 },
      { action: "expect-focus", role: "button", name: "Review export" },
      ...(path === "/app/settings" ? [
        { action: "navigate-route", path: "/app/settings" },
        { action: "wait-for-route", path: "/app/settings", timeoutMs: 12_000 },
      ] : []),
      { action: "expect-route", path },
      { action: "expect-focus", role: "button",
        name: path === "/app/invoices" ? "Review export" : "View preferences" },
    ],
  };
}

interface ProjectRow {
  readonly id: string;
  readonly status: string;
  readonly reportRelativePath: string | null;
  readonly verified: number;
  readonly reason?: string | null;
}
interface ProjectResult {
  readonly schemaVersion: string;
  readonly status: string;
  readonly shouldFail: boolean;
  readonly exitCode: number;
  readonly summaryPath: string | null;
  readonly reason: string | null;
  readonly summary: { readonly routes: number; readonly verified: number;
    readonly review: number; readonly partial: number };
  readonly routes: readonly ProjectRow[];
}
interface AcceptResult {
  readonly schemaVersion: string;
  readonly status: string;
  readonly exitCode: number;
  readonly shouldFail: boolean;
  readonly reason: string | null;
  readonly verification: { readonly status: string; readonly fixed: number;
    readonly reproduced: number; readonly inconclusive: number;
    readonly summaryPath: string | null };
  readonly regression: { readonly status: string; readonly verified: number;
    readonly summaryPath: string | null };
}

function safeProjectDiagnostic(value: ProjectResult) {
  return JSON.stringify({ status: value.status, reason: value.reason,
    routes: value.routes.map(({ id, status, verified, reason }) => ({ id, status, verified, reason })),
    summary: value.summary });
}

function safeAcceptanceDiagnostic(value: AcceptResult) {
  return JSON.stringify({ status: value.status, reason: value.reason,
    verification: { status: value.verification.status, fixed: value.verification.fixed,
      reproduced: value.verification.reproduced,
      inconclusive: value.verification.inconclusive },
    regression: { status: value.regression.status, verified: value.regression.verified } });
}

async function runJson<T>(cli: (args: readonly string[]) => Promise<PublicResult>,
  args: readonly string[]): Promise<{ raw: PublicResult; value: T }> {
  const raw = await cli(args);
  if (raw.stderr !== "") throw new Error("Public CLI reported a nonempty error; inspect redacted local test logs.");
  let value: T;
  try { value = JSON.parse(raw.stdout) as T; }
  catch { throw new Error("Public CLI did not emit one JSON result."); }
  return { raw, value };
}

async function originalDigests(output: string, routes: readonly ProjectRow[]) {
  const digest = {} as Record<string, string>;
  for (const route of routes) {
    if (route.reportRelativePath === null) continue;
    digest[route.id] = sha(await readFile(join(output, route.id, "report.json")));
  }
  digest["summary"] = sha(await readFile(join(output, "summary.json")));
  return digest;
}

const LIVE = process.env["TVDOCTOR_FRAMEWORK_MARKET_LIVE"] === "1";

describe("framework-market fixture readiness (never creates a browser)", () => {
  it("pins an exact real framework-authored protected heading on each authenticated route", async () => {
    const sourcePath = {
      react: "react/src/main.jsx",
      next: "next/components/Workspace.jsx",
      vue: "vue/src/main.js",
      svelte: "svelte/src/App.svelte",
    } as const satisfies Record<Name, string>;
    for (const name of ["react", "next", "vue", "svelte"] as const) {
      const expectedHeading = FRAMEWORK_HEADINGS[name];
      const source = await readFile(new URL(`../../../fixtures/framework-market/${sourcePath[name]}`,
        import.meta.url), "utf8");
      expect(source, `${name}: fixture must actually author its configured heading`)
        .toContain(expectedHeading);
      const manifest = manifestForFramework(name, "http://127.0.0.1:38085");
      expect(manifest.routes).toHaveLength(2);
      for (const route of manifest.routes) {
        expect(route).toMatchObject({
          authReady: { role: "heading", name: expectedHeading },
        });
        expect(route.journeyEnv).toMatch(/^TVDOCTOR_JOURNEY_MARKET_/u);
      }
      expect(JSON.stringify(manifest)).not.toContain("passphrase");
    }
  });

  it("same-path access-denied content fails the protected landmark check even with a matching URL", async () => {
    const url = "http://127.0.0.1:38085/app/settings";
    const result = await validateProjectAuthReady({
      url: () => url,
      getByRole: () => ({ count: async () => 0, isVisible: async () => false }),
    } as unknown as Parameters<typeof validateProjectAuthReady>[0], {
      expectedUrl: url, role: "heading", name: FRAMEWORK_HEADINGS.next,
    });
    expect(result).toBe(false);
  });

  it("has isolated authentic framework dependency resolutions", () => {
    expect(FRAMEWORKS).toEqual(["react", "next", "vue", "svelte"]);
    for (const framework of FRAMEWORKS) {
      expect(installedFramework(framework),
        `${framework} dependencies must exist under isolated fixtures/framework-market`).toBe(true);
    }
  });
  it("serves real framework pages behind redirects, cookies, and independently controlled healthy/broken states", async () => {
    for (const name of FRAMEWORKS) {
      const secret = `no-browser-market-${randomUUID()}`;
      const app = await startFramework(name, secret);
      try {
        const login = await fetch(`${app.origin}/login`);
        expect(login.status, `${name} must serve its own login page`).toBe(200);
        const html = await login.text();
        expect(html.toLowerCase()).toContain(name === "next" ? "next" : name);
        const unauth = await fetch(`${app.origin}/app/invoices`, { redirect: "manual" });
        expect(unauth.status).toBe(302);
        expect(unauth.headers.get("location")).toBe("/login");
        const rejected = await fetch(`${app.origin}/__market-login`, {
          method: "POST", body: "wrong-credential", redirect: "manual" });
        expect(rejected.status).toBe(403);
        const approved = await fetch(`${app.origin}/__market-login`, {
          method: "POST", body: secret, redirect: "manual" });
        expect(approved.status).toBe(204);
        const cookie = approved.headers.get("set-cookie")?.split(";")[0];
        if (!cookie) throw new Error(`${name}: HttpOnly login cookie was not set.`);
        const protectedRoute = await fetch(`${app.origin}/app/invoices`, { headers: { cookie } });
        expect(protectedRoute.status, `${name} should serve a protected framework page`).toBe(200);
        app.repairInvoice();
        app.introduceSettingsRegression();
        const state = await (await fetch(`${app.origin}/__market-state`)).json() as {
          invoiceRepaired: boolean; settingsRegressed: boolean };
        expect(state).toMatchObject({ invoiceRepaired: true, settingsRegressed: true });
        app.denySettings();
        const denied = await fetch(`${app.origin}/app/settings`, { headers: { cookie }, redirect: "manual" });
        expect(denied.status).toBe(403);
        expect(new URL(denied.url).pathname).toBe("/app/settings");
        const deniedContent = await denied.text();
        expect(deniedContent).not.toContain(FRAMEWORK_HEADINGS[name]);
      } finally { await app.close(); }
    }
  }, 120_000);
});

describe.skipIf(!LIVE)("four genuine authenticated framework apps via PUBLIC tvdoctor CLI", () => {
  for (const name of ["react", "next", "vue", "svelte"] as const satisfies readonly Name[]) {
    it(`${name}: denied redirect, original VERIFIED defects, real replay FIXED, new VERIFIED and inaccessible-route fail-closed`,
      async () => {
        const secret = `framework-secret-${randomUUID()}`;
        const keys = [SECRET_ENV, INVOICE_JOURNEY, SETTINGS_JOURNEY] as const;
        const originalEnvironment = keys.map((key) => process.env[key]);
        const work = await mkdtemp(join(tmpdir(), `tvdoctor-market-${name}-`));
        const began = Date.now();
        let completed = false;
        const stages: Record<string, string> = {};
        const cli = publicCli();
        let app: Awaited<ReturnType<typeof startFramework>> | undefined;
        try {
          process.env[SECRET_ENV] = secret;
          app = await startFramework(name, secret);
          const startedMs = Date.now() - began;
          stages["startup"] = `READY:${String(startedMs)}ms`;
          const unauthenticated = await fetch(`${app.origin}/app/invoices`, { redirect: "manual" });
          expect(unauthenticated.status).toBe(302);
          expect(unauthenticated.headers.get("location")).toBe("/login");
          const landing = await fetch(`${app.origin}/login`);
          expect(landing.status).toBe(200);

          const invoiceJourneyPath = join(work, "invoice-journey.json");
          const settingsJourneyPath = join(work, "settings-journey.json");
          await writeFile(invoiceJourneyPath, JSON.stringify(journey("/app/invoices")));
          await writeFile(settingsJourneyPath, JSON.stringify(journey("/app/settings")));
          process.env[INVOICE_JOURNEY] = invoiceJourneyPath;
          process.env[SETTINGS_JOURNEY] = settingsJourneyPath;
          const manifest = join(work, "project.json");
          await writeFile(manifest, JSON.stringify(manifestForFramework(name, app.origin)));
          const originalOutput = join(work, "original-project");
          const capture = await runJson<ProjectResult>(cli, ["project", "--config", manifest,
            "--authorized", "--output", originalOutput, "--json"]);
          stages["original"] = `${capture.value.status}:${String(capture.raw.exit)}`;
          expect(capture.raw.exit, `${name}: original CLI ${safeProjectDiagnostic(capture.value)}`)
            .toBe(1);
          expect(capture.value).toMatchObject({ schemaVersion: "tvdoctor.project-check/v1",
            status: "FINDINGS", shouldFail: true,
            summary: { routes: 2, partial: 0 } });
          expect(capture.value.routes.map((row) => row.id)).toEqual(["invoices", "settings"]);
          expect(capture.value.routes[0]?.verified).toBeGreaterThan(0);
          expect(app.events).toContain("protected-route-redirected");
          expect(app.events).toContain("login-approved");
          const originalReportPath = join(originalOutput, "invoices", "report.json");
          const report = parseTVDoctorReportJson(await readFile(originalReportPath, "utf8"));
          expect(report.schemaVersion).toBe(REPORT_SCHEMA_VERSION_V1);
          if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) {
            throw new Error("Framework original was not a v1 report with independent replays.");
          }
          expect(report.run.status).toBe("completed");
          expect(report.target.environment["journeyConfigSha256"]).toMatch(/^[0-9a-f]{64}$/u);
          const observed = report.issues.filter((issue) => issue.rule === "keyboard.modal-focus-escape"
            && issue.confidence === "deterministic" && report.replays.some((replay) => replay.issueId === issue.id));
          expect(observed.length, `${name} must expose a real deterministic broken modal`).toBeGreaterThan(0);
          const digests = await originalDigests(originalOutput, capture.value.routes);

          app.repairInvoice();
          const acceptanceOutput = join(work, "accepted-project");
          const fixed = await runJson<AcceptResult>(cli, ["project-accept", "--config", manifest,
            "--original", join(originalOutput, "summary.json"), "--authorized",
            "--output", acceptanceOutput, "--json"]);
          stages["postRepair"] = `${fixed.value.status}:${String(fixed.raw.exit)}`;
          expect(fixed.raw.exit, `${name}: independently repaired acceptance ${safeAcceptanceDiagnostic(fixed.value)}`)
            .toBe(0);
          expect(fixed.value).toMatchObject({ schemaVersion: "tvdoctor.project-accept/v1",
            status: "PASS", shouldFail: false, verification: { status: "PASS", reproduced: 0,
              inconclusive: 0 }, regression: { status: "COMPLETED", verified: 0 } });
          expect(fixed.value.verification.fixed).toBeGreaterThan(0);
          expect(await readFile(join(acceptanceOutput, "verification", "summary.json"), "utf8"))
            .toContain("tvdoctor.project-verify/v1");
          expect(await readFile(join(acceptanceOutput, "regression", "summary.json"), "utf8"))
            .toContain("tvdoctor.project-check/v1");
          expect(await originalDigests(originalOutput, capture.value.routes)).toEqual(digests);

          app.introduceSettingsRegression();
          const regression = await runJson<AcceptResult>(cli, ["project-accept", "--config", manifest,
            "--original", join(originalOutput, "summary.json"), "--authorized",
            "--output", join(work, "introduced-regression"), "--json"]);
          stages["newFailure"] = `${regression.value.status}:${String(regression.raw.exit)}`;
          expect(regression.raw.exit, `${name}: new regression ${safeAcceptanceDiagnostic(regression.value)}`)
            .toBe(1);
          expect(regression.value.status).toBe("NEW_VERIFIED");
          expect(regression.value.verification.reproduced).toBe(0);
          expect(regression.value.regression.verified).toBeGreaterThan(0);
          expect(await originalDigests(originalOutput, capture.value.routes)).toEqual(digests);

          app.denySettings();
          const denialLogin = await fetch(`${app.origin}/__market-login`, { method: "POST", body: secret });
          expect(denialLogin.status).toBe(204);
          const denialCookie = denialLogin.headers.get("set-cookie")?.split(";")[0];
          if (!denialCookie) throw new Error("Denial verification requires an authenticated session.");
          const deniedHttp = await fetch(`${app.origin}/app/settings`, {
            headers: { cookie: denialCookie }, redirect: "manual",
          });
          expect(deniedHttp.status).toBe(403);
          expect(new URL(deniedHttp.url).pathname).toBe("/app/settings");
          expect(await deniedHttp.text()).not.toContain(FRAMEWORK_HEADINGS[name]);
          const denied = await runJson<ProjectResult>(cli, ["project", "--config", manifest,
            "--authorized", "--output", join(work, "denied-project"), "--json"]);
          stages["deniedRoute"] = `${denied.value.status}:${String(denied.raw.exit)}`;
          expect(denied.raw.exit, `${name}: unavailable protected route is not clean`).toBe(3);
          expect(denied.value.status).toBe("INCONCLUSIVE");
          expect(denied.value.shouldFail).toBe(true);
          expect(denied.value.summary.partial).toBeGreaterThan(0);
          expect(denied.value.routes.find((route) => route.id === "settings")).toMatchObject({
            status: "INCONCLUSIVE", exitCode: 3, verified: 0, reportRelativePath: null,
          });
          expect(await originalDigests(originalOutput, capture.value.routes)).toEqual(digests);
          process.stdout.write(`FRAMEWORK_MARKET ${JSON.stringify({ framework: name,
            startupMs: startedMs, elapsedMs: Date.now() - began,
            original: capture.value.status, fixed: fixed.value.status,
            regression: regression.value.status, denied: denied.value.status,
            verifiedOriginal: capture.value.summary.verified,
            verifiedNew: regression.value.regression.verified })}\n`);
          completed = true;
        } finally {
          process.stdout.write(`FRAMEWORK_MARKET_OBSERVED ${JSON.stringify({ framework: name,
            elapsedMs: Date.now() - began, stages })}\n`);
          await app?.close();
          for (const [index, key] of keys.entries()) {
            const original = originalEnvironment[index];
            if (original === undefined) Reflect.deleteProperty(process.env, key);
            else process.env[key] = original;
          }
          if (!completed) {
            const destination = join(EVIDENCE_ROOT,
              `${name}-${String(Date.now())}-${randomUUID().slice(0, 8)}`);
            await mkdir(dirname(destination), { recursive: true });
            try {
              await cp(work, destination, { recursive: true, force: false, errorOnExist: true });
              process.stdout.write(`FRAMEWORK_MARKET_ARTIFACT preserved-failing-${name}\n`);
            } catch {
              process.stdout.write(`FRAMEWORK_MARKET_ARTIFACT preservation-failed-${name}\n`);
            }
          }
          await rm(work, { recursive: true, force: true });
        }
      }, 240_000);
  }

  it("real Next.js hydrated protected heading becomes ready after journey without false INCONCLUSIVE", async () => {
    const secret = `hydrated-next-${randomUUID()}`;
    const keys = [SECRET_ENV, INVOICE_JOURNEY] as const;
    const originals = keys.map((key) => process.env[key]);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-next-hydration-"));
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      process.env[SECRET_ENV] = secret;
      app = await startFramework("next", secret, { markerDelayMs: 1_200 });
      const state = await (await fetch(`${app.origin}/__market-state`)).json() as {
        markerDelayMs: number;
      };
      expect(state.markerDelayMs).toBe(1_200);
      const journeyPath = join(root, "invoice-journey.json");
      await writeFile(journeyPath, JSON.stringify(journey("/app/invoices")));
      process.env[INVOICE_JOURNEY] = journeyPath;
      const config = manifestForFramework("next", app.origin);
      const manifestPath = join(root, "project.json");
      await writeFile(manifestPath, JSON.stringify({ ...config,
        routes: config.routes.filter((route) => route.id === "invoices"),
      }));
      const output = join(root, "hydrated-project");
      const scan = await runJson<ProjectResult>(publicCli(), ["project", "--config", manifestPath,
        "--authorized", "--output", output, "--json"]);
      expect(scan.raw.exit, safeProjectDiagnostic(scan.value)).toBe(1);
      expect(scan.value).toMatchObject({ status: "FINDINGS", shouldFail: true,
        summary: { routes: 1, partial: 0 },
        routes: [{ id: "invoices", status: "FINDINGS", exitCode: 1 }],
      });
      expect(scan.value.routes[0]?.verified).toBeGreaterThan(0);
      expect(app.events).toContain("login-approved");
      const bytes = await readFile(join(output, "invoices", "report.json"));
      const digest = sha(bytes);
      const report = parseTVDoctorReportJson(bytes.toString("utf8"));
      expect(report.schemaVersion).toBe(REPORT_SCHEMA_VERSION_V1);
      expect(report.run.status).toBe("completed");
      expect(report.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(true);
      expect(sha(await readFile(join(output, "invoices", "report.json")))).toBe(digest);
    } finally {
      await app?.close();
      for (const [index, key] of keys.entries()) {
        const previous = originals[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = previous;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 150_000);

  it("public Next.js project gives a private, typed failed-login diagnosis instead of a generic empty route", async () => {
    const approvedSecret = `approved-next-${randomUUID()}`;
    const wrongSecret = `wrong-next-${randomUUID()}`;
    const keys = [SECRET_ENV, INVOICE_JOURNEY] as const;
    const originals = keys.map((key) => process.env[key]);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-next-rejected-login-"));
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      process.env[SECRET_ENV] = wrongSecret;
      app = await startFramework("next", approvedSecret);
      const journeyPath = join(root, "login-journey.json");
      await writeFile(journeyPath, JSON.stringify(journey("/app/invoices")));
      process.env[INVOICE_JOURNEY] = journeyPath;
      const manifest = manifestForFramework("next", app.origin);
      const manifestPath = join(root, "project.json");
      await writeFile(manifestPath, JSON.stringify({ ...manifest,
        routes: manifest.routes.filter((route) => route.id === "invoices"),
      }));
      const output = join(root, "rejected-login-output");
      const scan = await runJson<ProjectResult>(publicCli(), ["project", "--config", manifestPath,
        "--authorized", "--output", output, "--json"]);
      expect(scan.raw.exit, safeProjectDiagnostic(scan.value)).toBe(3);
      expect(scan.value).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true,
        summary: { routes: 1, verified: 0, partial: 1 },
        routes: [{ id: "invoices", status: "INCONCLUSIVE", verified: 0,
          reportRelativePath: null, reason: "authentication-journey-failed" }],
      });
      expect(app.events).toContain("login-rejected");
      const [reportBytes, debugBytes] = await Promise.all([
        readFile(join(output, "invoices", "report.json")),
        readFile(join(output, "invoices", "failure-debug.json")),
      ]);
      const report = parseTVDoctorReportJson(reportBytes.toString("utf8"));
      expect(report.run.status).toBe("failed");
      expect(report.issues).toHaveLength(0);
      const privateCanary = [approvedSecret, wrongSecret, journeyPath];
      for (const value of privateCanary) {
        expect(scan.raw.stdout + scan.raw.stderr + debugBytes.toString("utf8")
          + reportBytes.toString("utf8")).not.toContain(value);
      }
      expect(sha(await readFile(join(output, "invoices", "report.json"))))
        .toBe(sha(reportBytes));
    } finally {
      await app?.close();
      for (const [index, key] of keys.entries()) {
        const previous = originals[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = previous;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("authored heading wait handles real Next.js hydration beyond automatic readiness without relaxing the gate", async () => {
    const secret = `authored-next-${randomUUID()}`;
    const keys = [SECRET_ENV, INVOICE_JOURNEY] as const;
    const originals = keys.map((key) => process.env[key]);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-authored-heading-"));
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      process.env[SECRET_ENV] = secret;
      app = await startFramework("next", secret, { markerDelayMs: 3_400 });
      // A 3.4s restoration cannot fit a useful multi-state scan into the
      // quick profile's 30s navigation budget; use the supported standard
      // profile, while preserving identical policy in both comparisons.
      const manifest = { ...manifestForFramework("next", app.origin), mode: "standard" as const };
      const manifestPath = join(root, "project.json");
      await writeFile(manifestPath, JSON.stringify({ ...manifest,
        routes: manifest.routes.filter((route) => route.id === "invoices"),
      }));
      const originalJourney = journey("/app/invoices");
      const noWaitPath = join(root, "no-wait.json");
      await writeFile(noWaitPath, JSON.stringify(originalJourney));
      process.env[INVOICE_JOURNEY] = noWaitPath;
      const failed = await runJson<ProjectResult>(publicCli(), ["project", "--config", manifestPath,
        "--authorized", "--output", join(root, "no-wait-output"), "--json"]);
      expect(failed.raw.exit, safeProjectDiagnostic(failed.value)).toBe(3);
      expect(failed.value).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true,
        summary: { routes: 1, verified: 0, partial: 1 } });
      expect(failed.value.routes[0]?.reportRelativePath).toBeNull();

      const authoredWaitPath = join(root, "heading-wait.json");
      await writeFile(authoredWaitPath, JSON.stringify({ ...originalJourney,
        steps: [
          ...originalJourney.steps.slice(0, -1),
          { action: "wait-for-ui", role: "heading", name: FRAMEWORK_HEADINGS.next,
            state: "visible", timeoutMs: 9_000 },
          originalJourney.steps.at(-1),
        ],
      }));
      process.env[INVOICE_JOURNEY] = authoredWaitPath;
      const output = join(root, "authored-wait-output");
      const scan = await runJson<ProjectResult>(publicCli(), ["project", "--config", manifestPath,
        "--authorized", "--output", output, "--json"]);
      const diagnostic = await readFile(join(output, "invoices", "report.json"), "utf8")
        .then((value) => {
          const source = parseTVDoctorReportJson(value);
          return source.schemaVersion === REPORT_SCHEMA_VERSION_V1 ? {
            run: source.run.status,
            outcome: source.target.environment["outcome"] ?? null,
            budgets: source.coverage.budget.exhausted,
            packs: source.coverage.packs.map((entry) => ({ pack: entry.pack, status: entry.status })),
            issues: source.issues.map((entry) => ({ id: entry.id, rule: entry.rule,
              reproduction: entry.reproduction,
              reasons: entry.evidence.map((e) => ({ kind: e.kind, summary: e.summary })) })),
            evidence: source.artifacts.filter((entry) => entry.id.includes(":ui-excerpt")
              || entry.id.includes(":transition")).map((entry) => ({ id: entry.id,
              status: entry.status, reason: entry.status === "available" ? null : entry.reason })),
            replays: source.replays.length,
          } : { run: "unexpected-version" };
        }).catch(() => ({ run: "missing-report" }));
      expect(scan.raw.exit, `${safeProjectDiagnostic(scan.value)} ${JSON.stringify(diagnostic)}`).toBe(1);
      expect(scan.value).toMatchObject({ status: "FINDINGS", shouldFail: true,
        summary: { routes: 1, partial: 0 } });
      expect(scan.value.routes[0]?.verified).toBeGreaterThan(0);
      const bytes = await readFile(join(output, "invoices", "report.json"));
      const report = parseTVDoctorReportJson(bytes.toString("utf8"));
      expect(report.schemaVersion).toBe(REPORT_SCHEMA_VERSION_V1);
      expect(report.run.status).toBe("completed");
      expect(report.target.environment["journeyConfigSha256"]).toMatch(/^[0-9a-f]{64}$/u);
      expect(report.issues.some((issue) => issue.rule === "keyboard.modal-focus-escape"
        && issue.confidence === "deterministic")).toBe(true);
      expect(sha(await readFile(join(output, "invoices", "report.json")))).toBe(sha(bytes));
      const pinnedOriginals = await originalDigests(output, scan.value.routes);
      app.repairInvoice();
      const accepted = await runJson<AcceptResult>(publicCli(), ["project-accept",
        "--config", manifestPath, "--original", join(output, "summary.json"),
        "--authorized", "--output", join(root, "repaired-standard-project"), "--json"]);
      expect(accepted.raw.exit, safeAcceptanceDiagnostic(accepted.value)).toBe(0);
      expect(accepted.value).toMatchObject({ status: "PASS", shouldFail: false,
        verification: { status: "PASS", reproduced: 0, inconclusive: 0 },
        regression: { status: "COMPLETED", verified: 0 },
      });
      expect(accepted.value.verification.fixed).toBeGreaterThan(0);
      expect(await originalDigests(output, scan.value.routes)).toEqual(pinnedOriginals);
    } finally {
      await app?.close();
      for (const [index, key] of keys.entries()) {
        const previous = originals[index];
        if (previous === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = previous;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 300_000);

  it("denied protected settings stays on the same 403 URL but public project is INCONCLUSIVE", async () => {
    const secret = `same-path-403-${randomUUID()}`;
    const keys = [SECRET_ENV, SETTINGS_JOURNEY] as const;
    const originals = keys.map((key) => process.env[key]);
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-same-path-403-"));
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      process.env[SECRET_ENV] = secret;
      app = await startFramework("next", secret);
      app.denySettings();
      const login = await fetch(`${app.origin}/__market-login`, { method: "POST", body: secret });
      expect(login.status).toBe(204);
      const sessionCookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!sessionCookie) throw new Error("Authenticated 403 fixture did not create a session cookie.");
      const target = `${app.origin}/app/settings`;
      const denied = await fetch(target, { headers: { cookie: sessionCookie }, redirect: "manual" });
      expect(denied.status).toBe(403);
      expect(denied.url).toBe(target);
      expect(await denied.text()).not.toContain(FRAMEWORK_HEADINGS.next);

      const deniedJourney = journey("/app/settings");
      // Reach the denied same-path document and assert its actual URL. Do NOT
      // add a content assertion to the journey: authReady must independently
      // reject a URL-identical 403 page whose protected heading is absent.
      const journeyPath = join(root, "denied-settings-journey.json");
      await writeFile(journeyPath, JSON.stringify({ ...deniedJourney,
        steps: deniedJourney.steps.slice(0, -1),
      }));
      process.env[SETTINGS_JOURNEY] = journeyPath;
      const manifestPath = join(root, "denied-project.json");
      const expected = manifestForFramework("next", app.origin);
      await writeFile(manifestPath, JSON.stringify({ ...expected,
        routes: expected.routes.filter((route) => route.id === "settings"),
      }));
      const scan = await runJson<ProjectResult>(publicCli(), ["project", "--config", manifestPath,
        "--authorized", "--output", join(root, "denied-scan"), "--json"]);
      expect(scan.raw.exit, safeProjectDiagnostic(scan.value)).toBe(3);
      expect(scan.value).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true,
        summary: { routes: 1, verified: 0, partial: 1 },
        routes: [{ id: "settings", status: "INCONCLUSIVE", exitCode: 3, verified: 0,
          reportRelativePath: null }],
      });
    } finally {
      await app?.close();
      for (const [index, key] of keys.entries()) {
        const original = originals[index];
        if (original === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = original;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("public qa must not report successful protected-route coverage after unauthenticated redirect", async () => {
    const secret = `framework-qa-secret-${randomUUID()}`;
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-market-qa-redirect-"));
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      app = await startFramework("react", secret);
      const check = await runJson<{ status: string; shouldFail: boolean; source: string }>(
        publicCli(), ["qa", `${app.origin}/app/invoices`, "--output",
          join(root, "unauthenticated-project-qa"), "--json"]);
      expect(check.raw.exit,
        `Protected React route 302 -> login was not authenticated; qa status=${check.value.status}`)
        .toBe(3);
      expect(check.value.status).toBe("INCONCLUSIVE");
      expect(check.value.shouldFail).toBe(true);
      expect(app.events).toContain("protected-route-redirected");
    } finally {
      await app?.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
