import { createHash, randomUUID } from "node:crypto";
import { inspectReport } from "../src/node-triage.js";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1,
  type TVDoctorIssue, type TVDoctorReportV1 } from "@tvdoctor/protocol";
import { parseJourney } from "../src/journey.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";
import { runProjectAccept } from "../src/project-accept.js";
import { runProjectCheck } from "../src/project-check.js";
import { runProjectVerify } from "../src/project-verify.js";

const rootUrls = "http://127.0.0.1:4173";
const marker = { role: "heading" as const, name: "Private invoices dashboard" };
const swapped = { role: "heading" as const, name: "Sign in" };
const journeyEnv = "TVDOCTOR_JOURNEY_INVOICES";
const transition = { fromElement: "dialog", action: "TAB" as const,
  expectedElement: "dialog", observedElement: "outside" };
const privateSentinel = "PRIVATE_TEST_SECRET_NEVER_REPORT";
const temp: string[] = [];
afterEach(async () => {
  for (const path of temp.splice(0)) await rm(path, { recursive: true, force: true });
});

function issue(): TVDoctorIssue {
  return {
    id: "TVDOCTOR-INVOICES-ORIGINAL", rule: "keyboard.modal-focus-escape",
    title: "Escaping focus", description: "Focus moved outside a modal",
    severity: "high", confidence: "deterministic", pack: "navigation",
    screen: "Invoice modal", expected: "dialog", observed: "outside", transition,
    evidence: [{ kind: "deterministic-failure", summary: "Observed navigation failure",
      source: null, artifact: null }],
    reproduction: { status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
      confidence: "deterministic", artifact: null },
  };
}
function report(path: "/" | "/invoices", id: string, protectedRoute: boolean,
  journeySha: string, markerSha: string | undefined, broken: boolean): TVDoctorReportV1 {
  const issues = broken ? [issue()] : [];
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id, tvdoctorVersion: "0.1.0", mode: "quick", status: "completed",
      startedAt: "2026-11-02T12:00:00.000Z",
      completedAt: "2026-11-02T12:00:01.000Z", durationMs: 1_000 },
    target: { name: "Source-backed route", platform: "web", location: rootUrls + path,
      environment: { inputMode: "keyboard", browser: "chromium", keyboardInteractions: "enabled",
        ...(protectedRoute ? { journeyConfigSha256: journeySha } : {}),
        ...(markerSha === undefined ? {} : { authReadySha256: markerSha }) } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1,
      actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30_000,
        maxRepetitiveItems: null, exhausted: [] } },
    issues, artifacts: [], replays: issues.map((found) => ({
      schemaVersion: REPLAY_SCHEMA_VERSION, id: "original-issue-replay",
      issueId: found.id, reset: { strategy: "reload" as const },
      steps: [{ key: "TAB" as const, repeat: 1 }],
      assertion: { type: "transition" as const, ...transition },
    })),
  };
}

type RouteId = "public" | "invoices";
interface Fixture {
  readonly root: string;
  readonly manifestPath: string;
  readonly originalSummaryPath: string;
  readonly originalPath: string;
  readonly journeyPath: string;
  readonly journeySha: string;
  readonly outputPath: string;
  readonly env: Record<string, string>;
  readonly publicOnly: boolean;
}
async function fixture(publicOnly = false): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-auth-ready-original-"));
  temp.push(root);
  const manifestPath = join(root, "project.json");
  const originalPath = join(root, "original");
  const journeyPath = join(root, "private-journey.json");
  const journey = { schemaVersion: "tvdoctor.journey/v1", name: "Authenticate",
    steps: [{ action: "press", key: "SELECT" }] };
  const journeySha = parseJourney(journey).sha256;
  await writeFile(journeyPath, JSON.stringify(journey));
  const chosen = publicOnly ? [{ id: "public", path: "/" }]
    : [{ id: "public", path: "/" },
      { id: "invoices", path: "/invoices", journeyEnv, authReady: marker }];
  await writeFile(manifestPath, JSON.stringify({
    schemaVersion: "tvdoctor.project/v1", baseUrl: rootUrls,
    mode: "quick", failOn: "any", interactions: true, routes: chosen,
  }));
  await mkdir(originalPath);
  const routes: Record<string, unknown>[] = [];
  for (const id of (publicOnly ? ["public"] : ["public", "invoices"]) as RouteId[]) {
    const path = id === "public" ? "/" : "/invoices";
    const isProtected = id === "invoices";
    const broken = isProtected || publicOnly;
    await mkdir(join(originalPath, id));
    await writeFile(join(originalPath, id, "report.json"),
      JSON.stringify(report(path, `original-${id}`, isProtected, journeySha,
        isProtected ? projectAuthReadyDigest(marker) : undefined, broken)));
    routes.push({ id, status: broken ? "FINDINGS" : "PASS",
      exitCode: broken ? 1 : 0, verified: broken ? 1 : 0,
      review: 0, untested: 0, reason: null, reportRelativePath: `${id}/report.json` });
  }
  const originalSummaryPath = join(originalPath, "summary.json");
  await writeFile(originalSummaryPath, JSON.stringify({
    schemaVersion: "tvdoctor.project-check/v1", status: "FINDINGS",
    exitCode: 1, shouldFail: true, reason: null, summaryPath: originalSummaryPath,
    summary: { routes: routes.length, verified: 1, review: 0, untested: 0, partial: 0 },
    routes, caveat: "This is bounded original evidence.",
  }));
  return { root, manifestPath, originalSummaryPath, originalPath, journeyPath,
    journeySha, outputPath: join(root, "result-" + randomUUID()),
    env: { [journeyEnv]: journeyPath }, publicOnly };
}

async function mutate(path: string, change: (value: Record<string, unknown>) => void) {
  const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  change(value);
  await writeFile(path, JSON.stringify(value));
}
function replay(args: readonly string[]) {
  const at = (key: string) => args[args.indexOf(key) + 1] ?? "";
  const bytes = readFileSync(at("--report"));
  const original = JSON.parse(bytes.toString("utf8")) as TVDoctorReportV1;
  return { exitCode: 0, stdout: JSON.stringify({
    schemaVersion: "tvdoctor.verify-workflow/v1",
    classification: "FIXED", fixed: true, shouldFail: false, reason: null,
    original: { issueId: args[1], rule: issue().rule, runId: original.run.id,
      reportSha256: createHash("sha256").update(bytes).digest("hex"),
      reportByteLength: bytes.length, inputMode: "keyboard", targetOverridden: true },
    replay: { status: "fixed", stableFixConfirmationRequested: true,
      originalSequenceReused: true },
  }) };
}
async function verification(set: Fixture, onVerify?: () => Promise<void>) {
  let calls = 0;
  const result = await runProjectVerify({
    manifestPath: set.manifestPath, originalSummaryPath: set.originalSummaryPath,
    outputRoot: set.outputPath, authorized: true, env: set.env,
    executeVerify: async (args) => {
      calls++;
      await onVerify?.();
      return replay(args);
    },
  });
  return { result, calls };
}
async function fresh(set: Fixture, wanted: "matching" | "login-shell" = "matching") {
  return async (args: readonly string[]) => {
    const config = args[args.indexOf("--config") + 1] ?? "";
    const outputRoot = args[args.indexOf("--output") + 1] ?? "";
    const run = await runProjectCheck({
      manifestPath: config, outputRoot, env: set.env,
      executeCheck: async (flags) => {
        const target = flags[1] ?? "";
        const id: RouteId = target.endsWith("/invoices") ? "invoices" : "public";
        const protectedRoute = id === "invoices";
        const routeOutput = flags[flags.indexOf("--output") + 1] ?? "";
        await mkdir(routeOutput);
        await writeFile(join(routeOutput, "report.json"), JSON.stringify(report(
          protectedRoute ? "/invoices" : "/", `fresh-${id}`, protectedRoute,
          set.journeySha, protectedRoute ? projectAuthReadyDigest(marker) : undefined, false)));
        const reportPath = join(routeOutput, "report.json");
        const triage = await inspectReport(reportPath);
        return { exitCode: 0, stdout: JSON.stringify({
          schemaVersion: "tvdoctor.developer-check/v1",
          status: "NO_VERIFIED_FAILURES_AT_THRESHOLD", shouldFail: false,
          scan: { status: "completed", reportPath, issueCount: triage.summary.total, highestVerifiedSeverity: triage.highestVerifiedSeverity },
          triage,
        }) };
      },
    });
    // Exercise acceptance's independent validation against a report changed
    // after the child project check has validated and saved its summary.
    expect(run.status).toBe("PASS");
    if (wanted === "login-shell") {
      const path = join(outputRoot, "invoices", "report.json");
      const source = JSON.parse(await readFile(path, "utf8")) as TVDoctorReportV1;
      await writeFile(path, JSON.stringify({ ...source, target: { ...source.target,
        environment: { ...source.target.environment, authReadySha256: projectAuthReadyDigest(swapped) } } }));
    }
    return { exitCode: run.exitCode, stdout: JSON.stringify(run) };
  };
}

describe("immutable original protected role/name assertion binding", () => {
  it("unchanged protected original and public route independently verify without leaking marker", async () => {
    const set = await fixture();
    const { result, calls } = await verification(set);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "PASS", exitCode: 0,
      summary: { verifiedOriginal: 1, fixed: 1, reproduced: 0, inconclusive: 0 } });
    expect(result.routes[0]?.findings).toHaveLength(0);
    for (const secret of [marker.name, privateSentinel, set.journeyPath, journeyEnv]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it.each(["changed-name", "changed-role", "removed", "historic-missing", "tampered-source"] as const)(
    "rejects %s original proof before replay", async (variant) => {
      const set = await fixture();
      if (variant === "changed-name" || variant === "changed-role" || variant === "removed") {
        await mutate(set.manifestPath, (value) => {
          const route = (value["routes"] as Record<string, unknown>[])[1];
          if (route === undefined) throw new Error("missing private route");
          if (variant === "removed") delete route["authReady"];
          else route["authReady"] = variant === "changed-role"
            ? { role: "button", name: marker.name } : swapped;
        });
      } else {
        await mutate(join(set.originalPath, "invoices", "report.json"), (source) => {
          const environment = (source["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
          if (variant === "historic-missing") delete environment["authReadySha256"];
          else environment["authReadySha256"] = projectAuthReadyDigest(swapped);
        });
      }
      const { result, calls } = await verification(set);
      expect(calls).toBe(0);
      expect(result).toMatchObject({ exitCode: 3, status: "INCONCLUSIVE",
        summary: { fixed: 0 } });
      expect(JSON.stringify(result)).not.toContain(marker.name);
      expect(JSON.stringify(result)).not.toContain(swapped.name);
    });

  it("a mid-replay manifest swap to the login shell invalidates all FIXED classifications", async () => {
    const set = await fixture();
    const { result, calls } = await verification(set, async () => {
      await mutate(set.manifestPath, (json) => {
        const route = (json["routes"] as Record<string, unknown>[])[1];
        if (route !== undefined) route["authReady"] = swapped;
      });
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ exitCode: 3, status: "INCONCLUSIVE",
      reason: "original-project-input-changed", summary: { fixed: 0, inconclusive: 1 } });
    expect(result.routes[1]?.findings[0]).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-project-input-changed" });
    expect(JSON.stringify(result)).not.toContain(swapped.name);
  });

  it("a mid-replay modification of original report evidence also voids FIXED", async () => {
    const set = await fixture();
    const { result } = await verification(set, async () => {
      await mutate(join(set.originalPath, "invoices", "report.json"), (source) => {
        (source["target"] as Record<string, unknown>)["name"] = privateSentinel;
      });
    });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      summary: { fixed: 0, inconclusive: 1 } });
    expect(JSON.stringify(result)).not.toContain(privateSentinel);
  });

  it("acceptance requires original identity and fresh content identity; login-shell swap never PASS", async () => {
    for (const freshMarker of ["matching", "login-shell"] as const) {
      const set = await fixture();
      let verificationCalls = 0;
      const outcome = await runProjectAccept({
        manifestPath: set.manifestPath, originalSummaryPath: set.originalSummaryPath,
        outputRoot: set.outputPath, authorized: true, env: set.env,
        executeVerify: async (args) => { verificationCalls++; return replay(args); },
        executeProject: await fresh(set, freshMarker),
      });
      expect(verificationCalls).toBe(1);
      if (freshMarker === "matching") {
        expect(outcome).toMatchObject({ status: "PASS", exitCode: 0,
          verification: { fixed: 1 }, regression: { status: "COMPLETED" } });
      } else {
        expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
          reason: "fresh-project-evidence-invalid" });
      }
      expect(JSON.stringify(outcome)).not.toContain(marker.name);
      expect(JSON.stringify(outcome)).not.toContain(swapped.name);
    }
  });

  it("acceptance refuses changed or missing original proof before either callback", async () => {
    for (const variant of ["changed-name", "historic-missing"] as const) {
      const set = await fixture();
      if (variant === "changed-name") {
        await mutate(set.manifestPath, (json) => {
          const route = (json["routes"] as Record<string, unknown>[])[1];
          if (route !== undefined) route["authReady"] = swapped;
        });
      } else {
        await mutate(join(set.originalPath, "invoices", "report.json"), (json) => {
          const env = (json["target"] as Record<string, unknown>)["environment"] as Record<string, unknown>;
          delete env["authReadySha256"];
        });
      }
      let childCalls = 0;
      const outcome = await runProjectAccept({
        manifestPath: set.manifestPath, originalSummaryPath: set.originalSummaryPath,
        outputRoot: set.outputPath, authorized: true, env: set.env,
        executeVerify: async (args) => { childCalls++; return replay(args); },
        executeProject: async () => { childCalls++; throw new Error(privateSentinel); },
      });
      expect(childCalls).toBe(0);
      expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
        reason: "original-project-evidence-invalid" });
      expect(JSON.stringify(outcome)).not.toContain(privateSentinel);
    }
  });

  it("public-only originals need no authReady hash and remain independently verifiable", async () => {
    const set = await fixture(true);
    const { result, calls } = await verification(set);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "PASS", exitCode: 0, summary: { fixed: 1 } });
    const second = await fixture(true);
    const outcome = await runProjectAccept({
      manifestPath: second.manifestPath, originalSummaryPath: second.originalSummaryPath,
      outputRoot: second.outputPath, authorized: true, env: {},
      executeVerify: async (args) => replay(args),
      executeProject: await fresh(second),
    });
    expect(outcome).toMatchObject({ status: "PASS", exitCode: 0 });
  });
});
