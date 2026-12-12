import { randomUUID } from "node:crypto";
import { inspectReport } from "../src/node-triage.js";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1,
  type TVDoctorIssue, type TVDoctorReportV1 } from "@tvdoctor/protocol";

import { parseJourney } from "../src/journey.js";
import { PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY, projectAuthReadyDigest,
  type ProjectAuthReadyMarker } from "../src/project-auth-binding.js";
import { runProjectAccept } from "../src/project-accept.js";
import { runProjectCheck } from "../src/project-check.js";
import { runProjectVerify } from "../src/project-verify.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const marker: ProjectAuthReadyMarker = { role: "heading", name: "Private signed-in workspace" };
const origin = "http://127.0.0.1:4173";
const environmentName = "TVDOCTOR_JOURNEY_BINDING_TEST";
const transition = { fromElement: "modal", action: "TAB" as const,
  expectedElement: "modal", observedElement: "outside" };
const failure: TVDoctorIssue = {
  id: "TVDOCTOR-PROTECTED-FOCUS-1", rule: "keyboard.modal-focus-escape",
  title: "Focus escaped dialog", description: "Observed keyboard focus outside dialog",
  severity: "high", confidence: "deterministic", pack: "navigation",
  screen: "Workspace", expected: "modal", observed: "outside", transition,
  evidence: [{ kind: "deterministic-failure", summary: "Replayed focus escape",
    source: null, artifact: null }],
  reproduction: { status: "available", resetStrategy: "reload",
    originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
    confidence: "deterministic", artifact: null },
};

function report(path: "/" | "/workspace", runId: string, authenticated: boolean,
  journeyHash: string, markerHash: string | undefined, withFailure: boolean): TVDoctorReportV1 {
  const issues = withFailure ? [failure] : [];
  return { schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: runId, tvdoctorVersion: "0.1.0", mode: "quick", status: "completed",
      startedAt: "2026-11-01T11:00:00.000Z", completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: "Safe test target", platform: "web", location: origin + path,
      environment: { inputMode: "keyboard", browser: "chromium", keyboardInteractions: "enabled",
        ...(authenticated ? { journeyConfigSha256: journeyHash } : {}),
        ...(markerHash === undefined ? {} : { [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: markerHash }) } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1,
      actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000,
        maxRepetitiveItems: null, exhausted: [] } },
    issues, artifacts: [], replays: issues.map((item) => ({ schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${item.id}`, issueId: item.id, reset: { strategy: "reload" as const },
      steps: [{ key: "TAB" as const, repeat: 1 }],
      assertion: { type: "transition" as const, ...transition } })) };
}

type RouteId = "public" | "workspace";
interface Setup {
  root: string;
  manifestPath: string;
  originalSummaryPath: string;
  outputRoot: string;
  journeyPath: string;
  journeySha: string;
  env: Record<string, string>;
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-auth-binding-"));
  roots.push(root);
  const manifestPath = join(root, "project.json");
  const originalRoot = join(root, "original");
  const journeyPath = join(root, "private-journey.json");
  const journey = { schemaVersion: "tvdoctor.journey/v1", name: "Private test journey",
    steps: [{ action: "press", key: "SELECT" }] };
  const journeySha = parseJourney(journey).sha256;
  await writeFile(journeyPath, JSON.stringify(journey));
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: "tvdoctor.project/v1",
    baseUrl: origin, mode: "quick", failOn: "any", interactions: true,
    routes: [{ id: "public", path: "/" },
      { id: "workspace", path: "/workspace", journeyEnv: environmentName, authReady: marker }] }));
  await mkdir(originalRoot);
  for (const [id, path] of [["public", "/"], ["workspace", "/workspace"]] as const) {
    const folder = join(originalRoot, id);
    await mkdir(folder);
    await writeFile(join(folder, "report.json"), JSON.stringify(report(path, `original-${id}`,
      id === "workspace", journeySha, id === "workspace" ? projectAuthReadyDigest(marker) : undefined,
      id === "workspace")));
  }
  const originalSummaryPath = join(originalRoot, "summary.json");
  await writeFile(originalSummaryPath, JSON.stringify({ schemaVersion: "tvdoctor.project-check/v1",
    status: "FINDINGS", shouldFail: true, exitCode: 1, reason: null,
    summaryPath: originalSummaryPath,
    summary: { routes: 2, verified: 1, review: 0, untested: 0, partial: 0 },
    routes: [{ id: "public", status: "PASS", exitCode: 0, verified: 0, review: 0,
      untested: 0, reportRelativePath: "public/report.json", reason: null },
    { id: "workspace", status: "FINDINGS", exitCode: 1, verified: 1, review: 0,
      untested: 0, reportRelativePath: "workspace/report.json", reason: null }],
    caveat: "Bounded project check" }));
  return { root, manifestPath, originalSummaryPath, journeyPath, journeySha,
    env: { [environmentName]: journeyPath }, outputRoot: join(root, `out-${randomUUID()}`) };
}

function replay(args: readonly string[]) {
  const at = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
  const originalBytes = readFileSync(at("--report"));
  const original = JSON.parse(originalBytes.toString("utf8")) as TVDoctorReportV1;
  return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: "tvdoctor.verify-workflow/v1",
    classification: "FIXED", fixed: true, shouldFail: false, reason: null,
    original: { issueId: args[1], rule: failure.rule, runId: original.run.id,
      reportSha256: at("--sha256"), reportByteLength: originalBytes.length,
      inputMode: "keyboard", targetOverridden: true },
    replay: { status: "fixed", stableFixConfirmationRequested: true,
      originalSequenceReused: true } }) };
}

async function editJson(path: string, mutate: (data: Record<string, unknown>) => void) {
  const json = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  mutate(json);
  await writeFile(path, JSON.stringify(json));
}

function freshProject(set: Setup, injected: { markerHash?: string | null; route?: RouteId } = {}) {
  let calls = 0;
  const run = async (args: readonly string[]) => {
    calls++;
    const outputRoot = args[args.indexOf("--output") + 1] ?? "";
    const result = await runProjectCheck({ manifestPath: set.manifestPath,
      outputRoot, env: set.env, executeCheck: async (checkArgs) => {
        const target = checkArgs[1] ?? "";
        const path = target.endsWith("/workspace") ? "/workspace" : "/";
        const route: RouteId = path === "/workspace" ? "workspace" : "public";
        const expectedMarker = route === "workspace" ? projectAuthReadyDigest(marker) : undefined;
        const output = checkArgs[checkArgs.indexOf("--output") + 1] ?? "";
        await mkdir(output);
        await writeFile(join(output, "report.json"), JSON.stringify(report(path, `fresh-${route}`,
          route === "workspace", set.journeySha, expectedMarker, false)));
        const reportPath = join(output, "report.json");
        const triage = await inspectReport(reportPath);
        return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: "tvdoctor.developer-check/v1",
          status: "NO_VERIFIED_FAILURES_AT_THRESHOLD", shouldFail: false,
          scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage }) };
      } });
    // A malicious child may alter evidence after a successful check. Keep
    // acceptance's independent rejection test distinct from check validation.
    expect(result.status).toBe("PASS");
    if (injected.route !== undefined && injected.markerHash !== undefined) {
      const path = join(outputRoot, injected.route, "report.json");
      await editJson(path, (source) => {
        const target = source["target"] as Record<string, unknown>;
        const environment = target["environment"] as Record<string, unknown>;
        if (injected.markerHash === null) delete environment["authReadySha256"];
        else environment["authReadySha256"] = injected.markerHash;
      });
    }
    return { exitCode: result.exitCode, stdout: JSON.stringify(result) };
  };
  return { run, get calls() { return calls; } };
}

describe("protected project original-authReady binding", () => {
  it("requires identical saved journey and authored content assertion before independent verification", async () => {
    const set = await setup();
    const before = await readFile(join(set.root, "original", "workspace", "report.json"));
    const seen: string[][] = [];
    const verified = await runProjectVerify({ manifestPath: set.manifestPath,
      originalSummaryPath: set.originalSummaryPath, outputRoot: set.outputRoot,
      authorized: true, env: set.env,
      executeVerify: async (args) => { seen.push([...args]); return replay(args); } });
    expect(verified).toMatchObject({ exitCode: 0, status: "PASS",
      summary: { verifiedOriginal: 1, fixed: 1 } });
    expect(seen).toHaveLength(1);
    const args = seen[0] ?? [];
    expect(args.slice(args.indexOf("--auth-ready-role"), args.indexOf("--auth-ready-role") + 2))
      .toEqual(["--auth-ready-role", marker.role]);
    expect(args.slice(args.indexOf("--auth-ready-name"), args.indexOf("--auth-ready-name") + 2))
      .toEqual(["--auth-ready-name", marker.name]);
    expect(args).toContain("--journey");
    expect(await readFile(join(set.root, "original", "workspace", "report.json"))).toEqual(before);
    expect(JSON.stringify(verified)).not.toContain(marker.name);
    expect(JSON.stringify(verified)).not.toContain(set.journeyPath);
  });

  it.each(["missing-auth-ready", "changed-name", "changed-role", "missing-saved-hash",
    "forged-saved-hash", "moved-hash-to-other-route", "missing-journey-digest",
    "forged-journey-digest"] as const)("preflights %s before launching a child", async (scenario) => {
    const set = await setup();
    const reportPath = join(set.root, "original", "workspace", "report.json");
    if (["missing-auth-ready", "changed-name", "changed-role"].includes(scenario)) {
      await editJson(set.manifestPath, (json) => {
        const routes = json["routes"] as Record<string, unknown>[];
        const route = routes[1] ?? {};
        if (scenario === "missing-auth-ready") delete route["authReady"];
        else route["authReady"] = scenario === "changed-name"
          ? { role: "heading", name: "Sign in" } : { role: "button", name: marker.name };
      });
    } else {
      await editJson(reportPath, (json) => {
        const target = json["target"] as Record<string, unknown>;
        const environment = target["environment"] as Record<string, unknown>;
        if (scenario === "missing-saved-hash") Reflect.deleteProperty(environment, PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY);
        if (scenario === "forged-saved-hash") environment[PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY] = "a".repeat(64);
        if (scenario === "moved-hash-to-other-route") Reflect.deleteProperty(environment, PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY);
        if (scenario === "missing-journey-digest") delete environment["journeyConfigSha256"];
        if (scenario === "forged-journey-digest") environment["journeyConfigSha256"] = "b".repeat(64);
      });
      if (scenario === "moved-hash-to-other-route") {
        await editJson(join(set.root, "original", "public", "report.json"), (json) => {
          const target = json["target"] as Record<string, unknown>;
          (target["environment"] as Record<string, unknown>)[PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY] =
            projectAuthReadyDigest(marker);
        });
      }
    }
    let calls = 0;
    const result = await runProjectVerify({ manifestPath: set.manifestPath,
      originalSummaryPath: set.originalSummaryPath, outputRoot: set.outputRoot,
      authorized: true, env: set.env,
      executeVerify: async (args) => { calls++; return replay(args); } });
    expect(calls).toBe(0);
    expect(result).toMatchObject({ exitCode: 3, status: "INCONCLUSIVE",
      reason: "original-project-evidence-incomplete-or-invalid", summary: { fixed: 0 } });
    expect(JSON.stringify(result)).not.toContain(marker.name);
  });

  it("accepts matching original/fresh digests, but refuses missing, changed and cross-route fresh markers", async () => {
    for (const scenario of ["matching", "login-shell", "missing", "wrong-route"] as const) {
      const set = await setup();
      const child = freshProject(set, scenario === "login-shell"
        ? { route: "workspace", markerHash: projectAuthReadyDigest({ role: "heading", name: "Sign in" }) }
        : scenario === "missing" ? { route: "workspace", markerHash: null }
          : scenario === "wrong-route" ? { route: "public", markerHash: projectAuthReadyDigest(marker) } : {});
      let replays = 0;
      const outcome = await runProjectAccept({ manifestPath: set.manifestPath,
        originalSummaryPath: set.originalSummaryPath, outputRoot: set.outputRoot,
        env: set.env, authorized: true, executeProject: child.run,
        executeVerify: async (args) => { replays++; return replay(args); } });
      expect(replays).toBe(1);
      expect(child.calls).toBe(1);
      if (scenario === "matching") {
        expect(outcome).toMatchObject({ exitCode: 0, status: "PASS",
          verification: { fixed: 1 }, regression: { status: "COMPLETED", verified: 0 } });
      } else {
        expect(outcome).toMatchObject({ exitCode: 3, status: "INCONCLUSIVE",
          reason: "fresh-project-evidence-invalid" });
      }
      expect(JSON.stringify(outcome)).not.toContain(marker.name);
      expect(JSON.stringify(outcome)).not.toContain(set.journeyPath);
    }
  });

  it("rejects legacy, forged and changed original assertions in acceptance without either child", async () => {
    for (const scenario of ["missing", "changed", "forged", "wrong-journey"] as const) {
      const set = await setup();
      const reportPath = join(set.root, "original", "workspace", "report.json");
      if (scenario === "changed") {
        await editJson(set.manifestPath, (json) => {
          const route = (json["routes"] as Record<string, unknown>[])[1];
          if (route) route["authReady"] = { role: "heading", name: "Login required" };
        });
      } else {
        await editJson(reportPath, (json) => {
          const env = (json["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
          if (scenario === "missing") Reflect.deleteProperty(env, PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY);
          if (scenario === "forged") env[PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY] = "a".repeat(64);
          if (scenario === "wrong-journey") env["journeyConfigSha256"] = "b".repeat(64);
        });
      }
      let children = 0;
      const result = await runProjectAccept({ manifestPath: set.manifestPath,
        originalSummaryPath: set.originalSummaryPath, outputRoot: set.outputRoot,
        env: set.env, authorized: true,
        executeVerify: async (args) => { children++; return replay(args); },
        executeProject: async () => { children++; throw new Error("unexpected child"); } });
      expect(children).toBe(0);
      expect(result).toMatchObject({ exitCode: 3, status: "INCONCLUSIVE",
        reason: "original-project-evidence-invalid" });
      expect(JSON.stringify(result)).not.toContain(marker.name);
    }
  });
});
