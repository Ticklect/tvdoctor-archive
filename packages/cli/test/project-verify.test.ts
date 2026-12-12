import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPLAY_SCHEMA_VERSION, REPORT_SCHEMA_VERSION_V1,
  type TVDoctorIssue, type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import {
  runProjectVerify, type ProjectVerifyExecution, type ProjectVerifyOptions,
} from "../src/project-verify.js";
import { parseJourney } from "../src/journey.js";
import { projectAuthReadyDigest } from "../src/project-auth-binding.js";

const created: string[] = [];
afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { recursive: true, force: true });
});

const manifest = {
  schemaVersion: "tvdoctor.project/v1", baseUrl: "http://127.0.0.1:4173",
  mode: "quick", failOn: "any", interactions: true,
  routes: [{ id: "home", path: "/" }, { id: "billing", path: "/billing" }],
};
const transition = { fromElement: "modal", action: "TAB" as const,
  expectedElement: "modal", observedElement: "outside" };

function issue(id: string, rule = "keyboard.modal-focus-escape"): TVDoctorIssue {
  return {
    id, rule, title: "Keyboard focus escaped the open dialog",
    description: "Observed focus outside the modal", severity: "high",
    confidence: "deterministic", pack: "navigation", screen: "Home",
    expected: "modal", observed: "outside", transition,
    evidence: [{ kind: "deterministic-failure", summary: "Observed keyboard focus escape",
      source: null, artifact: null }],
    reproduction: { status: "available", resetStrategy: "reload",
      originalSequence: [{ key: "TAB", repeat: 1 }], minimizedSequence: null,
      confidence: "deterministic", artifact: null },
  };
}

function report(location: string, id: string, issues: TVDoctorIssue[]): TVDoctorReportV1 {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: `original-${id}`, tvdoctorVersion: "0.1.0", mode: "quick",
      status: "completed", startedAt: "2026-11-01T11:00:00.000Z",
      completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: id, platform: "web", location, environment: { inputMode: "keyboard" } },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1,
      actionsSent: 1, capabilitiesObserved: ["remote-input"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000,
        maxRepetitiveItems: null, exhausted: [] } },
    issues, artifacts: [],
    replays: issues.map((item) => ({ schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${item.id}`, issueId: item.id, reset: { strategy: "reload" as const },
      steps: [{ key: "TAB" as const, repeat: 1 }],
      assertion: { type: "transition" as const, ...transition } })),
  };
}

interface Fixture {
  readonly root: string;
  readonly manifestPath: string;
  readonly originalSummaryPath: string;
  readonly outputRoot: string;
  readonly summary: Record<string, unknown>;
}

async function fixture(issues: readonly TVDoctorIssue[][] = [
  [issue("TVDOCTOR-FOCUS-1")], [issue("TVDOCTOR-FOCUS-2", "keyboard.modal-tab-focus-loss")],
]): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-project-verify-test-"));
  created.push(root);
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  const originalRoot = join(root, "original");
  await mkdir(originalRoot);
  const routes = [];
  for (const [index, route] of manifest.routes.entries()) {
    const dir = join(originalRoot, route.id);
    await mkdir(dir);
    await writeFile(join(dir, "report.json"), JSON.stringify(report(
      new URL(route.path, manifest.baseUrl).href, route.id, [...(issues[index] ?? [])])));
    routes.push({ id: route.id, status: (issues[index]?.length ?? 0) > 0 ? "FINDINGS" : "PASS",
      exitCode: (issues[index]?.length ?? 0) > 0 ? 1 : 0,
      verified: issues[index]?.length ?? 0, review: 0, untested: 0,
      reportRelativePath: `${route.id}/report.json`, reason: null });
  }
  const originalSummaryPath = join(originalRoot, "summary.json");
  const summary = { schemaVersion: "tvdoctor.project-check/v1",
    status: routes.some((route) => route.status === "FINDINGS") ? "FINDINGS" : "PASS",
    shouldFail: routes.some((route) => route.status === "FINDINGS"),
    exitCode: routes.some((route) => route.status === "FINDINGS") ? 1 : 0,
    reason: null, summaryPath: originalSummaryPath,
    summary: { routes: 2, verified: routes.reduce((sum, route) => sum + route.verified, 0),
      review: 0, untested: 0, partial: 0 }, routes, caveat: "Original bounded check" };
  await writeFile(originalSummaryPath, JSON.stringify(summary));
  return { root, manifestPath, originalSummaryPath,
    outputRoot: join(root, "verification-" + randomUUID()), summary };
}

type Verdict = "FIXED" | "REPRODUCED" | "INCONCLUSIVE";
function verified(args: readonly string[], classification: Verdict = "FIXED"): ProjectVerifyExecution {
  const at = (key: string) => args[args.indexOf(key) + 1] ?? "";
  const issueId = args[1] ?? "";
  const originalBytes = readFileSync(at("--report"));
  const originalReport = JSON.parse(originalBytes.toString("utf8")) as TVDoctorReportV1;
  return { exitCode: classification === "FIXED" ? 0 : classification === "REPRODUCED" ? 1 : 3,
    stdout: JSON.stringify({ schemaVersion: "tvdoctor.verify-workflow/v1",
      classification, fixed: classification === "INCONCLUSIVE" ? null : classification === "FIXED",
      shouldFail: classification !== "FIXED", reason: classification === "INCONCLUSIVE" ? "not-repeatable" : null,
      original: { issueId, rule: originalReport.issues.find((item) => item.id === issueId)?.rule,
      reportSha256: at("--sha256"), reportByteLength: originalBytes.length,
      runId: originalReport.run.id, inputMode: "keyboard", targetOverridden: true },
      replay: { status: classification === "FIXED" ? "fixed" : classification === "REPRODUCED"
        ? "reproduced" : null, stableFixConfirmationRequested: classification !== "INCONCLUSIVE",
        originalSequenceReused: classification !== "INCONCLUSIVE" } }),
  };
}

async function run(setup: Fixture, executeVerify: ProjectVerifyOptions["executeVerify"] = async (args) => verified(args),
  overrides: Partial<ProjectVerifyOptions> = {}) {
  return await runProjectVerify({ manifestPath: setup.manifestPath,
    originalSummaryPath: setup.originalSummaryPath, outputRoot: setup.outputRoot,
    authorized: true, executeVerify, ...overrides });
}

describe("multi-route independent project verification", () => {
  it("allows explicitly opted-in prior-run CI artifact relocation while keeping strict default and source integrity", async () => {
    const setup = await fixture();
    const originalBytes = await readFile(setup.originalSummaryPath);
    const old = JSON.parse(originalBytes.toString("utf8")) as Record<string, unknown>;
    old["summaryPath"] = "C:\\actions\\old-capture\\project-original\\summary.json";
    await writeFile(setup.originalSummaryPath, JSON.stringify(old));
    const defaultResult = await run(setup);
    expect(defaultResult.exitCode).toBe(3);
    expect(defaultResult.reason).toBe("invalid-or-incomplete-original-project-summary");
    const relocated = await run(setup, async (args) => verified(args), {
      outputRoot: join(setup.root, "relocated-accepted"), allowRelocatedOriginal: true,
    });
    expect(relocated).toMatchObject({ status: "PASS", exitCode: 0,
      summary: { routes: 2, verifiedOriginal: 2, fixed: 2 } });
    expect(JSON.parse(await readFile(setup.originalSummaryPath, "utf8"))).toEqual(old);
    old["summaryPath"] = "../forged/summary.json";
    await writeFile(setup.originalSummaryPath, JSON.stringify(old));
    const forged = await run(setup, async (args) => verified(args), {
      outputRoot: join(setup.root, "relocated-forged"), allowRelocatedOriginal: true,
    });
    expect(forged).toMatchObject({ exitCode: 3,
      reason: "invalid-or-incomplete-original-project-summary" });
  });
  it("replays all original VERIFIED issues sequentially and persists a summary outside original evidence", async () => {
    const setup = await fixture();
    const visited: string[][] = [];
    let concurrent = 0;
    let peak = 0;
    const before = await readFile(setup.originalSummaryPath);
    const result = await run(setup, async (args) => {
      visited.push([...args]);
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await Promise.resolve();
      concurrent -= 1;
      return verified(args);
    });
    expect(result).toMatchObject({ status: "PASS", exitCode: 0, shouldFail: false,
      summary: { routes: 2, verifiedOriginal: 2, fixed: 2, reproduced: 0, inconclusive: 0 } });
    expect(peak).toBe(1);
    expect(visited.map((args) => args[1])).toEqual(["TVDOCTOR-FOCUS-1", "TVDOCTOR-FOCUS-2"]);
    for (const [index, args] of visited.entries()) {
      expect(args[0]).toBe("verify-fix");
      expect(args).toContain("--authorized");
      expect(args).not.toContain("--json");
      expect(args[args.indexOf("--target") + 1]).toBe(
        new URL(manifest.routes[index]?.path ?? "/", manifest.baseUrl).href);
      const original = await readFile(args[args.indexOf("--report") + 1] ?? "");
      expect(args[args.indexOf("--sha256") + 1]).toBe(createHash("sha256").update(original).digest("hex"));
    }
    expect(await readFile(setup.originalSummaryPath)).toEqual(before);
    expect(JSON.parse(await readFile(join(setup.outputRoot, "summary.json"), "utf8"))).toEqual(result);
  });

  it("keeps unsupported VERIFIED findings visible as INCONCLUSIVE, and never invokes their replay", async () => {
    const setup = await fixture([[issue("TVDOCTOR-FOCUS-1"), issue("UNSUPPORTED", "remote.self-loop")], []]);
    let calls = 0;
    const outcome = await run(setup, async (args) => { calls++; return verified(args); });
    expect(calls).toBe(1);
    expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      summary: { verifiedOriginal: 2, fixed: 1, inconclusive: 1 } });
    expect(outcome.routes[0]?.findings).toContainEqual({ id: "UNSUPPORTED", rule: "remote.self-loop",
      classification: "INCONCLUSIVE", reason: "unsupported-independent-verification-rule" });
  });

  it("prioritizes REPRODUCED over an inconclusive other route and remains failing", async () => {
    const setup = await fixture();
    const outcome = await run(setup, async (args) => verified(args,
      args[1] === "TVDOCTOR-FOCUS-1" ? "REPRODUCED" : "INCONCLUSIVE"));
    expect(outcome).toMatchObject({ status: "REPRODUCED", exitCode: 1, shouldFail: true,
      summary: { fixed: 0, reproduced: 1, inconclusive: 1 } });
  });

  it("reports NO_ELIGIBLE for an originally clean project, never claims a fix", async () => {
    const setup = await fixture([[], []]);
    const outcome = await run(setup, async () => { throw new Error("should not launch browser"); });
    expect(outcome).toMatchObject({ status: "NO_ELIGIBLE", exitCode: 3, shouldFail: true,
      reason: "no-original-verified-findings", summary: { verifiedOriginal: 0 } });
  });

  it.each([
    ["moved report pointer", (value: Record<string, unknown>) => {
      const first = (value["routes"] as Record<string, unknown>[])[0];
      if (first !== undefined) first["reportRelativePath"] = "../billing/report.json";
    }],
    ["wrong route order", (value: Record<string, unknown>) => {
      (value["routes"] as unknown[]).reverse();
    }],
    ["false completed summary", (value: Record<string, unknown>) => {
      (value["summary"] as Record<string, unknown>)["partial"] = 1;
    }],
    ["forged counts", (value: Record<string, unknown>) => {
      (value["summary"] as Record<string, unknown>)["verified"] = 0;
    }],
  ])("refuses %s before any browser operation", async (_, mutate) => {
    const setup = await fixture();
    mutate(setup.summary);
    await writeFile(setup.originalSummaryPath, JSON.stringify(setup.summary));
    let calls = 0;
    const outcome = await run(setup, async (args) => { calls++; return verified(args); });
    expect(calls).toBe(0);
    expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      reason: "invalid-or-incomplete-original-project-summary" });
  });

  it("rejects original route data changed since summary, no verified execution", async () => {
    const setup = await fixture();
    await writeFile(join(setup.root, "original", "billing", "report.json"), "{}");
    let calls = 0;
    const outcome = await run(setup, async (args) => { calls++; return verified(args); });
    expect(calls).toBe(0);
    expect(outcome).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "original-project-evidence-incomplete-or-invalid" });
  });

  it("rejects a changed current manifest target rather than replaying on the wrong route", async () => {
    const setup = await fixture();
    await writeFile(setup.manifestPath, JSON.stringify({ ...manifest,
      routes: [manifest.routes[0], { id: "billing", path: "/renamed-billing" }] }));
    let invocations = 0;
    const outcome = await run(setup, async (args) => { invocations++; return verified(args); });
    expect(invocations).toBe(0);
    expect(outcome).toMatchObject({ exitCode: 3, reason: "original-project-evidence-incomplete-or-invalid" });
  });

  it("detects original report bytes changed during prior route's replay and avoids trusting the stale checksum", async () => {
    const setup = await fixture();
    const visited: string[] = [];
    const outcome = await run(setup, async (args) => {
      visited.push(args[1] ?? "");
      const result = verified(args);
      if (args[1] === "TVDOCTOR-FOCUS-1") {
        const billingReport = join(setup.root, "original", "billing", "report.json");
        const original = JSON.parse(await readFile(billingReport, "utf8")) as TVDoctorReportV1;
        await writeFile(billingReport, JSON.stringify({ ...original,
          run: { ...original.run, durationMs: original.run.durationMs + 1 } }));
      }
      return result;
    });
    expect(visited).toEqual(["TVDOCTOR-FOCUS-1"]);
    expect(outcome).toMatchObject({ exitCode: 3, shouldFail: true,
      summary: { fixed: 1, inconclusive: 1 } });
    expect(outcome.routes[1]?.findings[0]).toMatchObject({
      classification: "INCONCLUSIVE", reason: "original-report-changed" });
  });

  it("rejects original reports accessed through a symlink or junction", async () => {
    const setup = await fixture();
    const target = join(setup.root, "original", "billing", "report.json");
    const copy = join(setup.root, "copy.json");
    await writeFile(copy, await readFile(target));
    await rm(target);
    try { await symlink(copy, target, "file"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const outcome = await run(setup, async () => { throw new Error("browser must not run"); });
    expect(outcome).toMatchObject({ exitCode: 3, reason: "original-project-evidence-incomplete-or-invalid" });
  });

  it("rejects more than 24 verified findings before replay", async () => {
    const many = Array.from({ length: 25 }, (_, index) => issue(`TVDOCTOR-${index}`));
    const setup = await fixture([many, []]);
    const outcome = await run(setup, async () => { throw new Error("browser must not run"); });
    expect(outcome).toMatchObject({ exitCode: 3, reason: "original-project-evidence-incomplete-or-invalid" });
  });

  it("fails closed on forged JSON verdict, wrong exit code and thrown execution", async () => {
    for (const mode of ["wrong-issue", "wrong-code", "wrong-sha", "wrong-replay", "throw"] as const) {
      const setup = await fixture();
      const outcome = await run(setup, async (args) => {
        if (mode === "throw") throw new Error("private browser failure");
        const expected = verified(args);
        if (mode === "wrong-code") return { ...expected, exitCode: 1 };
        if (mode === "wrong-sha") return {
          ...expected, stdout: expected.stdout.replace(args[args.indexOf("--sha256") + 1] ?? "", "a".repeat(64)),
        };
        if (mode === "wrong-replay") return { ...expected,
          stdout: expected.stdout.replace('"stableFixConfirmationRequested":true',
            '"stableFixConfirmationRequested":false') };
        return { ...expected, stdout: expected.stdout.replace(args[1] ?? "", "OTHER-ISSUE") };
      });
      expect(outcome.exitCode).toBe(4);
      expect(outcome.shouldFail).toBe(true);
      expect(outcome.summary.fixed).toBe(0);
      expect(JSON.stringify(outcome)).not.toContain("private browser failure");
    }
  });

  it("stages the original environment journey privately, then removes the copy", async () => {
    const setup = await fixture();
    const privatePath = join(setup.root, "journey-private.json");
    const body = { schemaVersion: "tvdoctor.journey/v1", name: "billing session",
      steps: [{ action: "type-from-env", env: "TVDOCTOR_JOURNEY_LOGIN" }] };
    await writeFile(privatePath, JSON.stringify(body));
    const authReady = { role: "heading" as const, name: "Billing signed-in content" };
    const updatedManifest = { ...manifest, routes: [manifest.routes[0],
      { ...manifest.routes[1], journeyEnv: "TVDOCTOR_JOURNEY_BILLING_PATH", authReady }] };
    await writeFile(setup.manifestPath, JSON.stringify(updatedManifest));
    const originalPath = join(setup.root, "original", "billing", "report.json");
    const original = JSON.parse(await readFile(originalPath, "utf8")) as TVDoctorReportV1;
    await writeFile(originalPath, JSON.stringify({ ...original, target: { ...original.target,
      environment: { ...original.target.environment,
        journeyConfigSha256: parseJourney(body).sha256,
        authReadySha256: projectAuthReadyDigest(authReady) } } }));
    let stagedPath = "";
    const result = await run(setup, async (args) => {
      if (args[1] === "TVDOCTOR-FOCUS-2") {
        stagedPath = args[args.indexOf("--journey") + 1] ?? "";
        expect(stagedPath).not.toBe(privatePath);
        expect(await readFile(stagedPath, "utf8")).toBe(JSON.stringify(body));
      }
      return verified(args);
    }, { env: { TVDOCTOR_JOURNEY_BILLING_PATH: privatePath } });
    expect(result.status).toBe("PASS");
    expect(stagedPath).toContain("tvdoctor-project-verify-");
    await expect(lstat(stagedPath)).rejects.toThrow();
    expect(await readFile(privatePath, "utf8")).toBe(JSON.stringify(body));
    expect(JSON.stringify(result)).not.toContain(privatePath);
    expect(JSON.stringify(result)).not.toContain("TVDOCTOR_JOURNEY_LOGIN");
  });
});
