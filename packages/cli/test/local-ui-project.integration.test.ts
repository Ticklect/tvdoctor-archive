import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1,
  type TVDoctorIssue, type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as handoffModule from "../src/first-run-handoff.js";

import { parseJourney } from "../src/journey.js";
import { inspectReport } from "../src/node-triage.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";
import {
  serveLocalUi,
  type LocalUiProjectRequest, type LocalUiProjectAcceptRequest, type LocalUiServer,
} from "../src/local-ui.js";
import {
  loadProjectManifest, runProjectCheck,
  type ProjectCheckExecution, type ProjectCheckResult,
} from "../src/project-check.js";
import { runProjectAccept, type ProjectAcceptResult } from "../src/project-accept.js";

const PRIVATE_TARGET = "http://127.0.0.1:4173/";
const SECRET = "PRIVATE_USER_PASSWORD_91_NOT_FOR_API";
const ROUTES = [{ id: "home", path: "/" }, { id: "account", path: "/account" }] as const;
const HEADERS = { "Content-Type": "application/json" } as const;
const transition = { fromElement: "dialog", action: "TAB" as const,
  expectedElement: "dialog", observedElement: "outside" };

interface Context {
  readonly root: string;
  readonly server: LocalUiServer;
  readonly csrf: string;
  readonly captured: LocalUiProjectRequest[];
  readonly accepted: LocalUiProjectAcceptRequest[];
  readonly acceptOutcomes: ProjectAcceptResult[];
  readonly projectOutcomes: ProjectCheckResult[];
}
interface SyntheticOptions {
  readonly pauseOriginal?: (request: LocalUiProjectRequest) => Promise<void>;
  readonly pauseAcceptance?: (request: LocalUiProjectAcceptRequest) => Promise<void>;
  readonly acceptStatus?: "PASS" | "REPRODUCED" | "NEW_VERIFIED" | "INCONCLUSIVE";
  readonly forgedAcceptance?: boolean;
  readonly mutateOriginal?: boolean;
  readonly partialRegression?: boolean;
  readonly partialOriginal?: boolean;
  readonly failedAuthJourney?: boolean;
  readonly includeJourney?: boolean;
  readonly corruptAcceptanceFile?: "summary" | "verification" | "regression-summary" | "regression-report";
}

const contexts: Context[] = [];
const tempRoots: string[] = [];
const undoEnvironment: (() => void)[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.server.close();
  for (const root of tempRoots.splice(0)) await rm(root, { force: true, recursive: true });
  for (const undo of undoEnvironment.splice(0)) undo();
});

function issue(id: string): TVDoctorIssue {
  return {
    id, rule: "keyboard.modal-focus-escape", title: SECRET,
    description: "Private focus contents", severity: "high", confidence: "deterministic",
    pack: "navigation", screen: SECRET, expected: "inside", observed: SECRET,
    transition,
    evidence: [{ kind: "deterministic-failure", summary: "Focus escaped", source: null, artifact: null }],
    reproduction: { status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
      confidence: "deterministic", artifact: null },
  };
}

function report(target: string, id: string, original = true, partial = false,
  journeyHash?: string, newVerified = false): TVDoctorReportV1 {
  const defects = original ? [issue(`TVDOCTOR-ORIGINAL-${id}`)]
    : newVerified ? [issue(`TVDOCTOR-NEW-${id}`)] : [];
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: `run-${randomUUID()}`, tvdoctorVersion: "0.1.0", mode: "quick",
      status: partial ? "partial" : "completed", startedAt: "2026-11-01T10:00:00.000Z",
      completedAt: "2026-11-01T10:00:01.000Z", durationMs: 1000 },
    target: { name: SECRET, platform: "web", location: target,
      environment: { inputMode: "keyboard",
        ...(journeyHash ? { journeyConfigSha256: journeyHash } : {}) } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2,
      transitionsTested: 1, actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: partial ? "partial" : "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20,
        maxDurationMs: 30_000, maxRepetitiveItems: null,
        exhausted: partial ? ["actions"] : [] } },
    issues: defects, artifacts: [],
    replays: defects.map((item) => ({ schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${item.id}`, issueId: item.id, reset: { strategy: "reload" as const },
      steps: [{ key: "TAB" as const, repeat: 1 }],
      assertion: { type: "transition" as const, ...transition } })),
  };
}

async function neverUseBrowser(): Promise<never> {
  throw new Error("Unexpected browser/scan callback called by project HTTP API.");
}

function hash(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

async function syntheticProject(manifestPath: string, outputRoot: string,
  original: boolean, options: SyntheticOptions,
  journeyHash?: string): Promise<ProjectCheckResult> {
  const manifest = await loadProjectManifest(manifestPath);
  return await runProjectCheck({ manifestPath, outputRoot,
    executeCheck: async (args): Promise<ProjectCheckExecution> => {
      expect(args[0]).toBe("check");
      const target = args[1] ?? "";
      const reportRoot = args[args.indexOf("--output") + 1];
      expect(typeof reportRoot).toBe("string");
      if (!reportRoot) throw new Error("Missing generated route output.");
      await mkdir(reportRoot);
      const route = manifest.routes.find((entry) => new URL(entry.path, manifest.baseUrl).href === target);
      if (!route) throw new Error("Unlisted route.");
      if (original && options.failedAuthJourney && route.id === "account"
        && route.journeyEnv !== undefined) {
        // Model the genuine runner's FAILED pre-scan report and fixed privacy-
        // safe sidecar, never a fabricated browser success or VERIFIED issue.
        const summary = "The approved login journey did not complete. Check the private journey, expected focus and protected route assertions. No authenticated scan was completed.";
        const before = report(target, route.id, true);
        await writeFile(join(reportRoot, "report.json"), JSON.stringify({ ...before,
          run: { ...before.run, id: "failed-testjourney", status: "failed" },
          target: { ...before.target, environment: { browser: "chromium",
            inputMode: "keyboard", failure: summary } },
          coverage: { screenStatesDiscovered: 0, focusStatesDiscovered: 0,
            transitionsTested: 0, actionsSent: 0, capabilitiesObserved: [],
            packs: [{ pack: "navigation", status: "skipped" }],
            budget: { maxActions: null, maxStates: null, maxDepth: null,
              maxDurationMs: null, maxRepetitiveItems: null, exhausted: [] } },
          issues: [], replays: [], artifacts: [],
        }));
        await writeFile(join(reportRoot, "failure-debug.json"), JSON.stringify({ schemaVersion: 1,
          code: "authentication-journey-failed", summary }));
        return { exitCode: 3, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1", status: "INCONCLUSIVE", shouldFail: true,
          scan: { status: "failed", reportPath: join(reportRoot, "report.json") },
          triage: { summary: { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 },
            coverage: { incomplete: true }, integrity: { report: "validated", evidence: "none" } },
        }) };
      }
      const partial = route.id === "account" && (original
        ? options.partialOriginal === true : options.partialRegression === true);
      const newVerified = !original && (options.acceptStatus === "NEW_VERIFIED"
        || options.forgedAcceptance === true) && route.id === "account";
      const draft = report(target, route.id, original, !!partial,
        route.journeyEnv ? journeyHash : undefined, !!newVerified);
      const source: TVDoctorReportV1 = { ...draft, run: { ...draft.run, mode: manifest.mode },
        target: { ...draft.target, environment: { ...draft.target.environment,
          browser: "chromium", keyboardInteractions: manifest.interactions ? "enabled" : "disabled",
          ...(route.authReady === undefined ? {} : { authReadySha256: projectAuthReadyDigest(route.authReady) }) } } };
      const reportPath = join(reportRoot, "report.json");
      await writeFile(reportPath, JSON.stringify(source));
      const triage = await inspectReport(reportPath);
      const status = partial ? "INCONCLUSIVE" : original || newVerified
        ? "FINDINGS" : "NO_VERIFIED_FAILURES_AT_THRESHOLD";
      const exitCode = partial ? 3 : original || newVerified ? 1 : 0;
      return {
        exitCode,
        stdout: JSON.stringify({ schemaVersion: "tvdoctor.developer-check/v1", status,
          shouldFail: exitCode !== 0,
          scan: { status: partial ? "partial" : "completed",
            reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage }),
      };
    },
  });
}

function independentVerifier(args: readonly string[], verdict: "FIXED" | "REPRODUCED" | "INCONCLUSIVE") {
  const reportPath = args[args.indexOf("--report") + 1] ?? "";
  const contents = readFileSync(reportPath);
  const original = JSON.parse(contents.toString("utf8")) as TVDoctorReportV1;
  const issueId = args[1] ?? "";
  const status = verdict === "FIXED" ? "fixed" : verdict === "REPRODUCED" ? "reproduced" : null;
  const exitCode = verdict === "FIXED" ? 0 : verdict === "REPRODUCED" ? 1 : 3;
  return { exitCode, stdout: JSON.stringify({
    schemaVersion: "tvdoctor.verify-workflow/v1", classification: verdict,
    fixed: verdict === "INCONCLUSIVE" ? null : verdict === "FIXED",
    shouldFail: verdict !== "FIXED", reason: verdict === "INCONCLUSIVE" ? "unrepeatable" : null,
    original: { issueId, rule: original.issues.find((item) => item.id === issueId)?.rule,
      runId: original.run.id, reportSha256: hash(contents), reportByteLength: contents.length,
      inputMode: "keyboard", targetOverridden: true },
    replay: { status, stableFixConfirmationRequested: verdict !== "INCONCLUSIVE",
      originalSequenceReused: verdict !== "INCONCLUSIVE" },
  }) };
}

async function start(options: SyntheticOptions = {}): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-project-http-"));
  tempRoots.push(root);
  const captured: LocalUiProjectRequest[] = [];
  const accepted: LocalUiProjectAcceptRequest[] = [];
  const acceptOutcomes: ProjectAcceptResult[] = [];
  const projectOutcomes: ProjectCheckResult[] = [];
  let journeyHash: string | undefined;
  if (options.includeJourney) {
    const path = join(root, "server-owned-journey.json");
    const data = { schemaVersion: "tvdoctor.journey/v1", name: "Private Login",
      steps: [{ action: "type-from-env", env: "TVDOCTOR_JOURNEY_LOGIN_SECRET" }] };
    await writeFile(path, JSON.stringify(data));
    journeyHash = parseJourney(data).sha256;
    // This is the server-side environment binding, NOT an HTTP request field.
    const key = "TVDOCTOR_JOURNEY_ACCOUNT_FILE";
    const previous = process.env[key];
    process.env[key] = path;
    undoEnvironment.push(() => {
      if (previous === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = previous;
    });
    // The UI now preflights all referenced journey inputs before starting a
    // browser. This disposable test fixture must supply its private typed
    // credential too; never bypass the production preflight to keep tests green.
    const secretKey = "TVDOCTOR_JOURNEY_LOGIN_SECRET";
    const previousSecret = process.env[secretKey];
    process.env[secretKey] = SECRET;
    undoEnvironment.push(() => {
      if (previousSecret === undefined) Reflect.deleteProperty(process.env, secretKey);
      else process.env[secretKey] = previousSecret;
    });
  }
  const server = await serveLocalUi({ outputRoot: join(root, "ui"),
    runScan: neverUseBrowser,
    runProject: async (request) => {
      captured.push(request);
      await options.pauseOriginal?.(request);
      const outcome = await syntheticProject(request.manifestPath, request.outputPath, true, options, journeyHash);
      projectOutcomes.push(outcome);
      return outcome;
    },
    runProjectAccept: async (request): Promise<ProjectAcceptResult> => {
      accepted.push(request);
      await options.pauseAcceptance?.(request);
      const verdict = options.acceptStatus === "REPRODUCED" ? "REPRODUCED"
        : options.acceptStatus === "INCONCLUSIVE" ? "INCONCLUSIVE" : "FIXED";
      const result = await runProjectAccept({
        manifestPath: request.manifestPath, originalSummaryPath: request.originalSummaryPath,
        outputRoot: request.outputPath, authorized: true,
        executeVerify: async (args) => independentVerifier(args, verdict),
        executeProject: async (args) => {
          const manifestPath = args[args.indexOf("--config") + 1] ?? "";
          const outputRoot = args[args.indexOf("--output") + 1] ?? "";
          const fresh = await syntheticProject(manifestPath, outputRoot, false, options, journeyHash);
          return { exitCode: fresh.exitCode, stdout: JSON.stringify(fresh) };
        },
      });
      acceptOutcomes.push(result);
      if (options.corruptAcceptanceFile !== undefined) {
        const suffix = options.corruptAcceptanceFile === "summary" ? "project-accept.json"
          : options.corruptAcceptanceFile === "verification" ? "verification/summary.json"
            : options.corruptAcceptanceFile === "regression-summary" ? "regression/summary.json"
              : "regression/account/report.json";
        await writeFile(join(request.outputPath, suffix), "{\"forged\":\"PASS\"}");
      }
      if (options.mutateOriginal) {
        const file = join(dirname(request.originalSummaryPath), "home", "report.json");
        await writeFile(file, JSON.stringify(report(PRIVATE_TARGET, "home", false)));
      }
      if (options.forgedAcceptance) {
        return { ...result, status: "PASS", exitCode: 0, shouldFail: false,
          verification: { ...result.verification, fixed: 2, reproduced: 0, inconclusive: 0 },
          regression: { ...result.regression, status: "COMPLETED", verified: 0 } };
      }
      return result;
    },
  });
  const index = await fetch(server.url);
  expect(index.status).toBe(200);
  const html = await index.text();
  const csrf = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
  if (!csrf) throw new Error("Missing local CSRF token.");
  const context = { root, server, csrf, captured, accepted, acceptOutcomes, projectOutcomes };
  contexts.push(context);
  return context;
}

function validRequest(journey = false) {
  return { baseUrl: PRIVATE_TARGET, mode: "quick", failOn: "any", interactions: true,
    authorized: true, routes: ROUTES.map((route) => route.id === "account" && journey
      ? { ...route, journeyEnv: "TVDOCTOR_JOURNEY_ACCOUNT_FILE",
        authReady: { role: "heading", name: "Account workspace" } } : { ...route }) };
}

async function post(context: Context, path: string, body: unknown,
  extras: Record<string, string> = {}): Promise<Response> {
  return await fetch(`${context.server.url}${path}`, {
    method: "POST", headers: { ...HEADERS, Origin: context.server.url,
      "X-TVDoctor-CSRF": context.csrf, ...extras }, body: JSON.stringify(body),
  });
}

async function emptyPost(context: Context, path: string,
  extras: Record<string, string> = {}): Promise<Response> {
  return await fetch(`${context.server.url}${path}`, { method: "POST",
    headers: { Origin: context.server.url, "X-TVDoctor-CSRF": context.csrf, ...extras },
  });
}

async function status(context: Context): Promise<Record<string, unknown>> {
  const result = await fetch(`${context.server.url}/api/status`);
  expect(result.status).toBe(200);
  const data = await result.json() as Record<string, unknown>;
  expect(JSON.stringify(data)).not.toContain(SECRET);
  expect(JSON.stringify(data)).not.toContain(PRIVATE_TARGET);
  expect(JSON.stringify(data)).not.toContain(context.root);
  return data;
}

async function terminal(context: Context) {
  for (let step = 0; step < 150; step++) {
    const latest = await status(context);
    if (["completed", "failed", "partial", "cancelled"].includes(String(latest["state"]))) {
      return latest;
    }
    await new Promise<void>((done) => setTimeout(done, 10));
  }
  throw new Error("Project HTTP job did not reach terminal state.");
}

async function capturedOriginal(context: Context, request = validRequest()) {
  const response = await post(context, "/api/project", request);
  expect(response.status).toBe(202);
  const started = await response.json() as Record<string, unknown>;
  expect(started["type"]).toBe("project");
  const finished = await terminal(context);
  expect(finished["type"]).toBe("project");
  return { id: String(started["id"]), finished };
}

describe("local project QA HTTP integration with genuine synthetic V1 project artifacts", () => {
  it("publishes project evidence and acceptance eligibility together after the handoff settles", async () => {
    const originalHandoff = handoffModule.createFirstRunHandoff;
    let entered!: () => void;
    let release!: () => void;
    const enteredHandoff = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(handoffModule, "createFirstRunHandoff").mockImplementation(async (request) => {
      entered();
      await gate;
      return await originalHandoff(request);
    });
    try {
      const context = await start();
      expect((await post(context, "/api/project", validRequest())).status).toBe(202);
      await enteredHandoff;
      const pending = await status(context);
      expect(pending["state"]).toBe("running");
      expect(pending["project"]).toBeUndefined();
      expect(pending["acceptReady"]).toBeUndefined();
      release();
      const finished = await terminal(context);
      expect(finished["state"]).toBe("completed");
      expect(finished["project"]).toBeDefined();
      expect(finished["acceptReady"]).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("accepts bounded routes, writes server-owned manifest, keeps private target and paths out of API", async () => {
    const context = await start();
    const { id, finished } = await capturedOriginal(context);
    expect(finished["state"]).toBe("completed");
    expect(finished["acceptReady"]).toBe(true);
    expect(context.captured).toHaveLength(1);
    const invoked = context.captured[0];
    if (!invoked) throw new Error("Project callback was not invoked.");
    expect(invoked.signal.aborted).toBe(false);
    expect(resolve(invoked.manifestPath).startsWith(join(context.root, "ui"))).toBe(true);
    expect(resolve(invoked.outputPath).startsWith(join(context.root, "ui"))).toBe(true);
    const manifest = await loadProjectManifest(invoked.manifestPath);
    expect(manifest.routes).toEqual(ROUTES);
    expect(manifest.baseUrl).toBe("http://127.0.0.1:4173");
    const capture = finished["project"] as Record<string, unknown>;
    expect(capture).toBeDefined();
    expect(JSON.stringify(capture)).not.toContain(PRIVATE_TARGET);
    expect(JSON.stringify(capture)).not.toContain(SECRET);
    expect(String(capture["summaryUrl"])).toMatch(new RegExp(`^/reports/${id}/`));
    const reportResponse = await fetch(`${context.server.url}/reports/${id}/summary.json`);
    expect(reportResponse.status).toBe(200);
    expect((await reportResponse.text())).toContain("tvdoctor.project-check/v1");
  });

  it("rejects Origin, Host and CSRF violations before calling either project callback", async () => {
    const context = await start();
    for (const extras of [
      { Origin: "http://evil.test" },
      { "X-TVDoctor-CSRF": "invalid" },
      { "Sec-Fetch-Site": "cross-site" },
    ]) {
      const response = await post(context, "/api/project", validRequest(), extras);
      expect(response.status).toBe(403);
    }
    const noOrigin = await fetch(`${context.server.url}/api/project`, {
      method: "POST", headers: { ...HEADERS, "X-TVDoctor-CSRF": context.csrf },
      body: JSON.stringify(validRequest()),
    });
    expect(noOrigin.status).toBe(403);
    const hostCode = await new Promise<number>((finish, reject) => {
      const raw = httpRequest(`${context.server.url}/api/project`, {
        method: "POST", headers: {
          Host: "evil.test", Origin: context.server.url, "Content-Type": "application/json",
          "X-TVDoctor-CSRF": context.csrf,
        },
      }, (response) => { response.resume(); response.once("end", () => finish(response.statusCode ?? 0)); });
      raw.on("error", reject);
      raw.end(JSON.stringify(validRequest()));
    });
    expect(hostCode).toBe(403);
    expect(context.captured).toHaveLength(0);
    expect(context.accepted).toHaveLength(0);
  });

  it("refuses invalid routes and unknown/prohibited fields before project runner starts", async () => {
    const context = await start();
    const base = validRequest();
    const invalid = [
      { ...base, originalSummaryPath: join(context.root, "private.json") },
      { ...base, manifestPath: join(context.root, "manifest.json") },
      { ...base, outputPath: join(context.root, "escape") },
      { ...base, password: SECRET },
      { ...base, authorized: false },
      { ...base, routes: [] },
      { ...base, routes: [{ id: "../secret", path: "/" }] },
      { ...base, routes: [{ id: "home", path: "/ok?token=1" }] },
      { ...base, routes: [{ id: "home", path: "https://evil.test/" }] },
      { ...base, routes: [{ id: "home", path: "/" }, { id: "home", path: "/admin" }] },
      { ...base, routes: [{ id: "home", path: "/", journey: join(context.root, "private.json") }] },
      { ...base, routes: [{ id: "home", path: "/", journeyEnv: "PRIVATE_ENV" }] },
      { ...base, baseUrl: "https://admin:secret@example.test/" },
    ];
    for (const body of invalid) {
      const res = await post(context, "/api/project", body);
      expect(res.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(res.status, JSON.stringify(body)).toBeLessThan(500);
    }
    expect(context.captured).toHaveLength(0);
    expect(await status(context)).toMatchObject({ state: "idle" });
  });

  it("requires environment-NAME journey reference; rejects raw path and does not expose the secret", async () => {
    const context = await start({ includeJourney: true });
    const { finished } = await capturedOriginal(context, validRequest(true));
    expect(finished["state"]).toBe("completed");
    const manifest = await loadProjectManifest(context.captured[0]?.manifestPath ?? "");
    expect(manifest.routes[1]?.journeyEnv).toBe("TVDOCTOR_JOURNEY_ACCOUNT_FILE");
    expect(JSON.stringify(finished)).not.toContain(SECRET);
    expect(JSON.stringify(finished)).not.toContain("server-owned-journey.json");
    const unsafe = await post(context, "/api/project", {
      ...validRequest(true), routes: [{ id: "account", path: "/account",
        journeyEnv: join(context.root, "server-owned-journey.json") }],
    });
    expect(unsafe.status).toBeGreaterThanOrEqual(400);
    expect(unsafe.status).toBeLessThan(500);
  });

  it("downloads only a validated server-issued manifest, and refuses a changed manifest", async () => {
    const context = await start({ includeJourney: true });
    const { id, finished } = await capturedOriginal(context, validRequest(true));
    expect(finished["state"]).toBe("completed");
    const download = await fetch(`${context.server.url}/api/project/${id}/manifest`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition"))
      .toContain("attachment; filename=tvdoctor-project.json");
    expect(download.headers.get("content-type")).toContain("application/json");
    const manifest = await download.json() as Record<string, unknown>;
    expect(manifest["schemaVersion"]).toBe("tvdoctor.project/v1");
    expect(JSON.stringify(manifest)).toContain("TVDOCTOR_JOURNEY_ACCOUNT_FILE");
    expect(JSON.stringify(manifest)).not.toContain("server-owned-journey.json");
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
    const unknown = await fetch(`${context.server.url}/api/project/${randomUUID()}/manifest`);
    expect(unknown.status).toBe(404);
    const original = context.captured[0];
    if (!original) throw new Error("Original server manifest missing.");
    await writeFile(original.manifestPath, JSON.stringify({ ...manifest, failOn: "never" }));
    const changed = await fetch(`${context.server.url}/api/project/${id}/manifest`);
    expect(changed.status).toBe(404);
    const acceptance = await emptyPost(context, `/api/project/${id}/accept`);
    expect(acceptance.status).toBeGreaterThanOrEqual(400);
    expect(context.accepted).toHaveLength(0);
  });

  it("keeps partial original capture distinguishable from completed evidence and forbids acceptance", async () => {
    const context = await start({ partialOriginal: true });
    const response = await post(context, "/api/project", validRequest());
    expect(response.status).toBe(202);
    const started = await response.json() as Record<string, unknown>;
    const result = await terminal(context);
    expect(result["state"], JSON.stringify({
      message: result["message"],
      outcome: context.projectOutcomes.map((item) => ({ status: item.status,
        code: item.exitCode, reason: item.reason, routes: item.routes,
        summary: item.summary })),
    })).toBe("partial");
    const publicProject = result["project"] as Record<string, unknown>;
    expect(publicProject["status"]).toBe("INCONCLUSIVE");
    expect(publicProject["acceptReady"]).toBe(false);
    const routes = publicProject["routes"] as { id: string; status: string }[];
    expect(routes.some((row) => row.id === "home" && row.status === "FINDINGS")).toBe(true);
    expect(routes.some((row) => row.id === "account" && row.status === "INCONCLUSIVE")).toBe(true);
    const partialDownload = await fetch(`${context.server.url}/api/project/${String(started["id"])}/manifest`);
    expect(partialDownload.status).toBe(200);
    expect(partialDownload.headers.get("x-tvdoctor-project-status")).toBe("INCONCLUSIVE");
    const saved = await partialDownload.json() as Record<string, unknown>;
    expect(saved).toMatchObject({ schemaVersion: "tvdoctor.project/v1",
      routes: [{ id: "home", path: "/" }, { id: "account", path: "/account" }] });
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    const original = context.captured[0];
    if (!original) throw new Error("Private project configuration missing.");
    await writeFile(original.manifestPath, JSON.stringify({ ...saved, failOn: "never" }));
    expect((await fetch(`${context.server.url}/api/project/${String(started["id"])}/manifest`)).status)
      .toBe(404);
    expect((await fetch(`${context.server.url}/api/project/${randomUUID()}/manifest`)).status).toBe(404);
    expect((await emptyPost(context, `/api/project/${String(started["id"])}/accept`)).status)
      .toBeGreaterThanOrEqual(400);
    expect(context.accepted).toHaveLength(0);
  });

  it("explains the source-validated failed login journey and permits only an unverified config download", async () => {
    const context = await start({ includeJourney: true, failedAuthJourney: true });
    const { id, finished } = await capturedOriginal(context, validRequest(true));
    expect(finished["state"]).toBe("partial");
    const project = finished["project"] as {
      status: string; acceptReady: boolean;
      routes: { id: string; reason?: string; remediation?: string }[];
    };
    expect(project.status).toBe("INCONCLUSIVE");
    expect(project.acceptReady).toBe(false);
    expect(project.routes.find((route) => route.id === "account")).toMatchObject({
      reason: "authentication-journey-failed", remediation: "repair-auth-journey" });
    expect(String(finished["message"])).toContain("approved login journey failed".slice(0, 20));
    expect(JSON.stringify(finished)).not.toContain(SECRET);
    expect(JSON.stringify(finished)).not.toContain("server-owned-journey.json");
    const configResponse = await fetch(`${context.server.url}/api/project/${id}/manifest`);
    expect(configResponse.status).toBe(200);
    expect(configResponse.headers.get("x-tvdoctor-project-status")).toBe("INCONCLUSIVE");
    const config = await configResponse.json() as Record<string, unknown>;
    expect(JSON.stringify(config)).toContain("TVDOCTOR_JOURNEY_ACCOUNT_FILE");
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect((await emptyPost(context, `/api/project/${id}/accept`)).status).toBeGreaterThanOrEqual(400);
    expect(context.accepted).toHaveLength(0);
  });

  it("rejects concurrent project creation during a running project without a second callback", async () => {
    let unblock: (() => void) | undefined;
    const gate = new Promise<void>((done) => { unblock = done; });
    const context = await start({ pauseOriginal: async () => await gate });
    try {
      const responses = await Promise.all(Array.from({ length: 4 }, () =>
        post(context, "/api/project", validRequest())));
      expect(responses.map((response) => response.status).sort()).toEqual([202, 409, 409, 409]);
      expect(context.captured).toHaveLength(1);
      expect(await status(context)).toMatchObject({ state: "running", type: "project" });
    } finally {
      unblock?.();
    }
    expect((await terminal(context))["state"]).toBe("completed");
  });

  it("accepts only an existing server-owned original with an empty POST; preserves original SHA", async () => {
    const context = await start();
    const { id } = await capturedOriginal(context);
    const original = context.captured[0];
    if (!original) throw new Error("No original capture source.");
    const prior = await readFile(join(original.outputPath, "home", "report.json"));
    const sha = hash(prior);
    const wrongId = await emptyPost(context, `/api/project/${randomUUID()}/accept`);
    expect(wrongId.status).toBeGreaterThanOrEqual(400);
    const body = await post(context, `/api/project/${id}/accept`, {
      originalSummaryPath: join(context.root, "forged-summary.json"),
      manifestPath: join(context.root, "forged-manifest.json"),
    });
    expect(body.status).toBeGreaterThanOrEqual(400);
    expect(context.accepted).toHaveLength(0);
    const response = await emptyPost(context, `/api/project/${id}/accept`);
    expect(response.status).toBe(202);
    const state = await terminal(context);
    expect(state["type"]).toBe("project-accept");
    expect(state["state"], JSON.stringify({ message: state["message"],
      result: context.acceptOutcomes.map((item) => ({ status: item.status, reason: item.reason,
        verified: item.verification, regression: item.regression.status })) })).toBe("completed");
    const accept = state["projectAcceptance"] as Record<string, unknown>;
    expect(accept["status"]).toBe("PASS");
    expect(context.accepted).toHaveLength(1);
    const invoked = context.accepted[0];
    if (!invoked) throw new Error("Acceptance did not execute.");
    expect(invoked.originalSummaryPath).toBe(join(original.outputPath, "summary.json"));
    expect(invoked.manifestPath).toBe(original.manifestPath);
    expect(invoked.outputPath).not.toBe(original.outputPath);
    expect(invoked.outputPath.startsWith(join(context.root, "ui"))).toBe(true);
    expect(hash(await readFile(join(original.outputPath, "home", "report.json")))).toBe(sha);
    const verifiedPath = join(invoked.outputPath, "verification", "summary.json");
    const freshPath = join(invoked.outputPath, "regression", "summary.json");
    expect(JSON.parse(await readFile(verifiedPath, "utf8"))).toMatchObject({
      schemaVersion: "tvdoctor.project-verify/v1", status: "PASS" });
    expect(JSON.parse(await readFile(freshPath, "utf8"))).toMatchObject({
      schemaVersion: "tvdoctor.project-check/v1", status: "PASS" });
    expect(JSON.stringify(state)).not.toContain(SECRET);
    expect(JSON.stringify(state)).not.toContain(PRIVATE_TARGET);
  });

  it.each([
    { acceptStatus: "REPRODUCED" }, { acceptStatus: "NEW_VERIFIED" },
    { acceptStatus: "INCONCLUSIVE" }, { partialRegression: true },
    { forgedAcceptance: true }, { mutateOriginal: true },
  ] as const)("does not promote unsafe acceptance %j", async (variant) => {
    const context = await start(variant);
    const { id } = await capturedOriginal(context);
    const response = await emptyPost(context, `/api/project/${id}/accept`);
    expect(response.status).toBe(202);
    const finished = await terminal(context);
    expect(finished["state"]).not.toBe("running");
    expect(JSON.stringify(finished)).not.toContain(SECRET);
    expect(finished["projectAcceptance"] &&
      (finished["projectAcceptance"] as Record<string, unknown>)["status"],
    `Unsafe false PASS for variant ${JSON.stringify(variant)}`).not.toBe("PASS");
  });

  it.each(["summary", "verification", "regression-summary", "regression-report"] as const)(
    "rejects altered %s even when callback claims PASS", async (corruptAcceptanceFile) => {
      const context = await start({ corruptAcceptanceFile });
      const { id } = await capturedOriginal(context);
      const response = await emptyPost(context, `/api/project/${id}/accept`);
      expect(response.status).toBe(202);
      const finished = await terminal(context);
      expect(finished["state"], corruptAcceptanceFile).toBe("failed");
      expect(finished["projectAcceptance"], corruptAcceptanceFile).toBeUndefined();
      expect(JSON.stringify(finished)).not.toContain(SECRET);
    },
  );

  it("rejects concurrent accept requests and new captures while acceptance is running", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((done) => { release = done; });
    const context = await start({ pauseAcceptance: async () => await gate });
    const { id } = await capturedOriginal(context);
    try {
      const responses = await Promise.all(Array.from({ length: 4 }, () => emptyPost(context, `/api/project/${id}/accept`)));
      expect(responses.map((response) => response.status).sort()).toEqual([202, 409, 409, 409]);
      expect((await post(context, "/api/project", validRequest())).status).toBe(409);
      expect(context.accepted).toHaveLength(1);
    } finally {
      release?.();
    }
    expect((await terminal(context))["state"]).toBe("completed");
  });
});
