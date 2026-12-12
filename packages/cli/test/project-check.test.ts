import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runCli, type CliContext } from "../src/cli.js";
import { REPORT_SCHEMA_VERSION_V1, REPLAY_SCHEMA_VERSION, type TVDoctorReportV1, type TVDoctorIssue } from "@tvdoctor/protocol";
import { inspectReport } from "../src/node-triage.js";
import { parseJourney } from "../src/journey.js";
import { projectAuthReadyDigest, type ProjectAuthReadyMarker } from "../src/project-auth-binding.js";
import {
  loadProjectManifest, parseProjectManifest, runProjectCheck,
  type ProjectCheckExecution, type ProjectCheckOptions,
} from "../src/project-check.js";

const base = {
  schemaVersion: "tvdoctor.project/v1",
  baseUrl: "http://127.0.0.1:4173/",
  mode: "quick",
  failOn: "high",
  interactions: true,
  routes: [{ id: "home", path: "/" }, { id: "billing", path: "/billing" }],
};

async function directory(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "tvdoctor-project-check-"));
}

async function trySymlink(source: string, destination: string): Promise<boolean> {
  try {
    await symlink(source, destination, "file");
    return true;
  } catch (error) {
    // Windows without developer mode/admin privileges denies symbolic-link
    // creation. Do not weaken production lstat checks to satisfy the fixture.
    if (typeof error === "object" && error !== null && "code" in error
      && (error.code === "EPERM" || error.code === "EACCES")) return false;
    throw error;
  }
}

async function manifest(directoryPath: string, content: unknown = base): Promise<string> {
  const path = join(directoryPath, "project.json");
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

type SimulatedStatus = "NO_VERIFIED_FAILURES_AT_THRESHOLD" | "REVIEW_REQUIRED"
  | "FINDINGS" | "REGRESSED" | "INCONCLUSIVE";

function requiredArgument(args: readonly string[], index: number): string {
  const value = args[index];
  if (value === undefined) throw new Error("Missing test argument.");
  return value;
}

async function savedReport(args: readonly string[], verified = 0, review = 0, partial = false): Promise<TVDoctorReportV1> {
  const transition = { fromElement: "dialog", action: "TAB" as const, expectedElement: "dialog", observedElement: "outside" };
  const issues: TVDoctorIssue[] = Array.from({ length: verified + review }, (_, index) => {
    const deterministic = index < verified;
    return { id: `TVDOCTOR-${index}`, rule: "keyboard.modal-focus-escape", title: "Focus escape", description: "Focus left dialog",
      severity: "high", confidence: deterministic ? "deterministic" : "heuristic", pack: "navigation", screen: "Route",
      expected: "dialog", observed: "outside", transition,
      evidence: [{ kind: deterministic ? "deterministic-failure" : "heuristic-warning", summary: "Focus observed", source: null, artifact: null }],
      reproduction: deterministic ? { status: "available", resetStrategy: "reload", originalSequence: [{ key: "TAB", repeat: 1 }],
        minimizedSequence: null, confidence: "deterministic", artifact: null } : { status: "unavailable", reason: "review-only" } };
  });
  const environment: Record<string, string> = { browser: "chromium", inputMode: "keyboard", keyboardInteractions: args.includes("--interactions") ? "enabled" : "disabled" };
  if (args.includes("--journey")) environment["journeyConfigSha256"] = parseJourney(JSON.parse(await readFile(requiredArgument(args, args.indexOf("--journey") + 1), "utf8")) as unknown).sha256;
  if (args.includes("--auth-ready-role")) environment["authReadySha256"] = projectAuthReadyDigest({
    role: args[args.indexOf("--auth-ready-role") + 1] as ProjectAuthReadyMarker["role"], name: requiredArgument(args, args.indexOf("--auth-ready-name") + 1) });
  return { schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: { id: randomUUID(), tvdoctorVersion: "0.1.0", mode: args[args.indexOf("--mode") + 1] as TVDoctorReportV1["run"]["mode"],
      status: partial ? "partial" : "completed", startedAt: "2026-11-01T11:00:00.000Z", completedAt: "2026-11-01T11:00:01.000Z", durationMs: 1000 },
    target: { name: "Test", platform: "web", location: requiredArgument(args, 1), environment },
    coverage: { screenStatesDiscovered: 2, focusStatesDiscovered: 2, transitionsTested: 1, actionsSent: 1,
      capabilitiesObserved: ["remote-input"], packs: [{ pack: "navigation", status: partial ? "partial" : "completed" }],
      budget: { maxActions: 100, maxStates: 100, maxDepth: 20, maxDurationMs: 30000, maxRepetitiveItems: null, exhausted: partial ? ["actions"] : [] } },
    issues, artifacts: [], replays: issues.slice(0, verified).map((issue) => ({ schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${issue.id}`, issueId: issue.id, reset: { strategy: "reload" }, steps: [{ key: "TAB", repeat: 1 }], assertion: { type: "transition", ...transition } })) };
}

async function fakeCheck(
  args: readonly string[],
  options: { readonly status?: SimulatedStatus; readonly partial?: boolean;
    readonly report?: boolean; readonly verified?: number; readonly review?: number;
    readonly exitCode?: number; readonly conflict?: boolean } = {},
): Promise<ProjectCheckExecution> {
  const outputIndex = args.indexOf("--output");
  const outputPath = args[outputIndex + 1];
  if (outputIndex < 0 || outputPath === undefined) throw new Error("Missing --output argument.");
  await mkdir(outputPath, { recursive: true });
  const report = await savedReport(args, options.verified ?? 0, options.review ?? 0, options.partial === true);
  const reportPath = join(outputPath, "report.json");
  await writeFile(reportPath, JSON.stringify(report));
  const triage = await inspectReport(reportPath);
  if (options.report === false) await rm(reportPath);
  const status = options.status ?? "NO_VERIFIED_FAILURES_AT_THRESHOLD";
  const exitCode = options.exitCode ?? (status === "FINDINGS" || status === "REGRESSED" ? 1
    : status === "INCONCLUSIVE" ? 3 : 0);
  return {
    exitCode,
    stdout: JSON.stringify({
      schemaVersion: "tvdoctor.developer-check/v1", status,
      shouldFail: options.conflict === true ? false : exitCode !== 0,
      scan: { status: options.partial === true ? "partial" : "completed",
        reportPath, issueCount: report.issues.length, highestVerifiedSeverity: triage.highestVerifiedSeverity },
      triage,
    }),
  };
}

async function run(
  directoryPath: string,
  executeCheck: ProjectCheckOptions["executeCheck"] = fakeCheck,
  content: unknown = base,
  env?: Readonly<Record<string, string | undefined>>,
) {
  const manifestPath = await manifest(directoryPath, content);
  const outputRoot = join(directoryPath, "run-" + randomUUID());
  const result = await runProjectCheck({ manifestPath, outputRoot, executeCheck, ...(env === undefined ? {} : { env }) });
  return { result, manifestPath, outputRoot };
}

describe("strict project manifest parsing", () => {
  it("normalizes a safe same-origin manifest with conservative defaults", () => {
    expect(parseProjectManifest({
      schemaVersion: "tvdoctor.project/v1",
      baseUrl: "https://Example.COM:443/app/",
      routes: [{ id: "account", path: "/app/account", journeyEnv: "TVDOCTOR_JOURNEY_ACCOUNT_PATH" }],
    })).toEqual({
      schemaVersion: "tvdoctor.project/v1", baseUrl: "https://example.com",
      mode: "quick", failOn: "any", interactions: false,
      routes: [{ id: "account", path: "/app/account", journeyEnv: "TVDOCTOR_JOURNEY_ACCOUNT_PATH" }],
    });
  });

  it.each([
    [{ ...base, schemaVersion: "tvdoctor.project/v2" }, "unsupported-project-schema"],
    [{ ...base, admin: true }, "unknown-manifest-property"],
    [{ ...base, baseUrl: "file:///etc/private" }, "invalid-base-url"],
    [{ ...base, baseUrl: "https://admin:password@example.test" }, "invalid-base-url"],
    [{ ...base, baseUrl: "https://example.test/?token=abc" }, "invalid-base-url"],
    [{ ...base, baseUrl: "https://example.test/#private" }, "invalid-base-url"],
    [{ ...base, baseUrl: "http://example.test\\@other.test" }, "invalid-base-url"],
    [{ ...base, mode: "turbo" }, "invalid-project-mode"],
    [{ ...base, failOn: "fatal" }, "invalid-project-fail-on"],
    [{ ...base, interactions: "true" }, "invalid-project-interactions"],
    [{ ...base, routes: [] }, "invalid-project-routes"],
    [{ ...base, routes: Array.from({ length: 9 }, (_, i) => ({ id: "route" + i, path: "/page" + i })) }, "invalid-project-routes"],
    [{ ...base, routes: [{ id: "../escape", path: "/" }] }, "invalid-or-duplicate-route-id"],
    [{ ...base, routes: [{ id: "home", path: "/" }, { id: "home", path: "/other" }] }, "invalid-or-duplicate-route-id"],
    [{ ...base, routes: [{ id: "one", path: "/page" }, { id: "two", path: "/page" }] }, "duplicate-or-cross-origin-route"],
    [{ ...base, routes: [{ id: "one", path: "../admin" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "/app/../admin" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "/%2e%2e/private" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "//evil.test/path" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "https://evil.test/" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "/ok?token=1" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "/ok#section" }] }, "invalid-route-path"],
    [{ ...base, routes: [{ id: "one", path: "/ok", journeyEnv: "HOME" }] }, "invalid-journey-environment"],
    [{ ...base, routes: [{ id: "one", path: "/ok", journey: "C:/sensitive.json" }] }, "unknown-route-property"],
  ] as const)("rejects malformed and cross-origin project inputs: %s", (input, reason) => {
    expect(() => parseProjectManifest(input)).toThrow(reason);
  });
});

describe("bounded sequential project check", () => {
  it("runs up to eight distinct routes sequentially and writes a stable per-route report and summary", async () => {
    const dir = await directory();
    const visited: string[] = [];
    let active = 0;
    let peak = 0;
    const data = { ...base, routes: Array.from({ length: 8 }, (_, index) => ({
      id: "route" + index, path: "/page-" + index,
    })) };
    const { result, outputRoot } = await run(dir, async (args) => {
      visited.push(args[1] ?? "");
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      const generated = await fakeCheck(args);
      active -= 1;
      return generated;
    }, data);
    expect(peak).toBe(1);
    expect(visited).toEqual(Array.from({ length: 8 }, (_, index) =>
      "http://127.0.0.1:4173/page-" + index));
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.project-check/v1", status: "PASS",
      shouldFail: false, exitCode: 0,
      summary: { routes: 8, verified: 0, review: 0, partial: 0 },
    });
    expect(result.routes.map((route) => route.reportRelativePath))
      .toEqual(Array.from({ length: 8 }, (_, index) => "route" + index + "/report.json"));
    expect(JSON.parse(await readFile(join(outputRoot, "summary.json"), "utf8"))).toEqual(result);
    const report = await lstat(join(outputRoot, "route0", "report.json"));
    expect(report.isFile()).toBe(true);
    expect(JSON.stringify(result)).not.toContain("TVDOCTOR_JOURNEY_");
  });

  it("forwards check's fail-on, mode and interaction opt-in but no custom scanning flags", async () => {
    const dir = await directory();
    const captured: string[][] = [];
    const { result } = await run(dir, async (args) => {
      captured.push([...args]);
      return await fakeCheck(args, { status: "FINDINGS", verified: 2 });
    }, base);
    expect(result).toMatchObject({
      status: "FINDINGS", exitCode: 1, shouldFail: true,
      summary: { verified: 4, review: 0, partial: 0 },
    });
    expect(captured).toHaveLength(2);
    for (const args of captured) {
      expect(args.slice(0, 2)).toEqual(["check", expect.stringMatching(/^http:\/\/127\.0\.0\.1:4173\//u)]);
      expect(args).toContain("--interactions");
      expect(args.slice(args.indexOf("--mode"), args.indexOf("--mode") + 2)).toEqual(["--mode", "quick"]);
      expect(args.slice(args.indexOf("--fail-on"), args.indexOf("--fail-on") + 2)).toEqual(["--fail-on", "high"]);
      expect(args).not.toContain("--pack");
      expect(args).not.toContain("--input");
      expect(args).not.toContain("--source-root");
    }
  });

  it("preserves review-only status with exit 0, not a false deterministic fix claim", async () => {
    const dir = await directory();
    const { result } = await run(dir, async (args) => await fakeCheck(args, {
      status: "REVIEW_REQUIRED", review: 3,
    }));
    expect(result).toMatchObject({
      status: "REVIEW_REQUIRED", exitCode: 0, shouldFail: false,
      summary: { routes: 2, review: 6, verified: 0, partial: 0 },
    });
    expect(result.caveat).toContain("does not certify");
  });

  it("fails closed and still completes subsequent routes for a partial check", async () => {
    const dir = await directory();
    let calls = 0;
    const { result } = await run(dir, async (args) => {
      calls += 1;
      return await fakeCheck(args, calls === 1
        ? { status: "INCONCLUSIVE", partial: true } : { status: "FINDINGS", verified: 1 });
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 3, shouldFail: true,
      summary: { routes: 2, verified: 1, partial: 1 },
      routes: [{ id: "home", status: "INCONCLUSIVE", reportRelativePath: null },
        { id: "billing", status: "FINDINGS", verified: 1 }],
    });
  });

  it.each([
    ["empty-schema-report", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      await writeFile(join(requiredArgument(args, args.indexOf("--output") + 1), "report.json"), "{}");
      return valid;
    }],
    ["wrong-saved-target", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      const path = join(requiredArgument(args, args.indexOf("--output") + 1), "report.json");
      const report = JSON.parse(await readFile(path, "utf8")) as TVDoctorReportV1;
      await writeFile(path, JSON.stringify({ ...report, target: { ...report.target, location: "http://127.0.0.1:4173/wrong" } }));
      return valid;
    }],
    ["wrong-saved-mode", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      const path = join(requiredArgument(args, args.indexOf("--output") + 1), "report.json");
      const report = JSON.parse(await readFile(path, "utf8")) as TVDoctorReportV1;
      await writeFile(path, JSON.stringify({ ...report, run: { ...report.run, mode: "deep" } }));
      return valid;
    }],
    ["hidden-verified-failure", async (args: readonly string[]) => await fakeCheck(args, { verified: 1 })],
    ["fabricated-summary", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      const source = JSON.parse(valid.stdout) as { triage: { summary: { REVIEW: number } } };
      source.triage.summary.REVIEW = 2;
      return { ...valid, stdout: JSON.stringify(source) };
    }],
    ["invalid-json", async () => ({ exitCode: 0, stdout: '{"status":' })],
    ["false-clean-on-unsafe-exit", async (args: readonly string[]) => await fakeCheck(args, { status: "FINDINGS", conflict: true })],
    ["missing-reports", async (args: readonly string[]) => await fakeCheck(args, { report: false })],
    ["partial-coverage", async (args: readonly string[]) => await fakeCheck(args, { partial: true })],
    ["out-of-scope-report-path", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      const source = JSON.parse(valid.stdout) as { scan: { reportPath: string } };
      source.scan.reportPath = join(tmpdir(), "unrelated", "report.json");
      return { exitCode: 0, stdout: JSON.stringify(source) };
    }],
    ["two-json-objects", async (args: readonly string[]) => {
      const valid = await fakeCheck(args);
      return { exitCode: 0, stdout: valid.stdout + "\n" + valid.stdout };
    }],
    ["clean-exit-claimed-failure", async (args: readonly string[]) => await fakeCheck(args, { status: "FINDINGS", exitCode: 0 })],
    ["throws", async () => { throw new Error("credentials must not appear in result"); }],
  ] as const)("fails closed for inconsistent or failing check executor: %s", async (_label, executeCheck) => {
    const dir = await directory();
    const { result } = await run(dir, executeCheck, { ...base, routes: [{ id: "only", path: "/" }] });
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.shouldFail).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.partial).toBe(1);
    expect(JSON.stringify(result)).not.toContain("credentials must not appear");
  });

  it("rejects duplicate output root on rerun before invoking check", async () => {
    const dir = await directory();
    const manifestPath = await manifest(dir);
    const outputRoot = join(dir, "permanent-run");
    let called = 0;
    const executeCheck = async (args: readonly string[]) => {
      called += 1;
      return await fakeCheck(args);
    };
    const first = await runProjectCheck({ manifestPath, outputRoot, executeCheck });
    expect(first.exitCode).toBe(0);
    const second = await runProjectCheck({ manifestPath, outputRoot, executeCheck });
    expect(second).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 2, shouldFail: true, summaryPath: null,
      reason: "output-root-not-fresh-or-unavailable",
    });
    expect(called).toBe(2);
    expect(JSON.parse(await readFile(join(outputRoot, "summary.json"), "utf8"))).toEqual(first);
  });

  it("rejects invalid, oversized and symbolic-linked manifests before side effects", async () => {
    const dir = await directory();
    const cases: readonly string[] = ["{malformed", "x".repeat(65537)];
    for (const data of cases) {
      const { result, outputRoot } = await run(dir, async () => { throw new Error("Must not run."); }, data);
      expect(result).toMatchObject({ status: "INCONCLUSIVE", exitCode: 2, shouldFail: true });
      await expect(lstat(outputRoot)).rejects.toThrow();
    }
    const original = await manifest(dir);
    const link = join(dir, "project-link.json");
    if (await trySymlink(original, link)) {
      await expect(loadProjectManifest(link)).rejects.toThrow("invalid-project-file");
    }
  });

  it("rejects missing, relative, symlinked and malformed environment-provided journeys without opening a browser", async () => {
    const dir = await directory();
    const data = { ...base, routes: [{ id: "admin", path: "/admin", journeyEnv: "TVDOCTOR_JOURNEY_ADMIN_PATH" }] };
    const secret = join(dir, "login.json");
    const valid = { schemaVersion: "tvdoctor.journey/v1", name: "Test setup",
      maxDurationMs: 30000, steps: [{ action: "press", key: "TAB" }] };
    await writeFile(secret, JSON.stringify(valid));
    const link = join(dir, "linked-login.json");
    const linkAvailable = await trySymlink(secret, link);
    for (const path of [...[undefined, "relative.json"], ...(linkAvailable ? [link] : [])]) {
      const { result, outputRoot } = await run(dir, async () => { throw new Error("Must not run."); },
        data, { TVDOCTOR_JOURNEY_ADMIN_PATH: path });
      expect(result).toMatchObject({ status: "INCONCLUSIVE", shouldFail: true, exitCode: 2 });
      expect(await lstat(outputRoot).then(() => true, () => false)).toBe(false);
    }
    await writeFile(secret, JSON.stringify({ ...valid, steps: [{ action: "type", text: "hardcoded secret" }] }));
    const malformed = await run(dir, async () => { throw new Error("Must not run."); },
      data, { TVDOCTOR_JOURNEY_ADMIN_PATH: secret });
    expect(malformed.result).toMatchObject({ reason: "invalid-journey-file", exitCode: 2 });
    expect(JSON.stringify(malformed.result)).not.toContain(secret);
    expect(JSON.stringify(malformed.result)).not.toContain("hardcoded secret");
  });

  it("pins approved journey bytes in private temporary files, cleans them, and never archives secrets", async () => {
    const dir = await directory();
    const secret = join(dir, "setup.json");
    await writeFile(secret, JSON.stringify({ schemaVersion: "tvdoctor.journey/v1",
      name: "Signed in", maxDurationMs: 30000, steps: [{ action: "press", key: "TAB" }] }));
    const data = { ...base, routes: [{ id: "account", path: "/account",
      journeyEnv: "TVDOCTOR_JOURNEY_ACCOUNT_PATH",
      authReady: { role: "heading", name: "Account dashboard" } }] };
    let forwarded: readonly string[] = [];
    let stagedPath = "";
    const { result, outputRoot } = await run(dir, async (args) => {
      forwarded = args;
      const index = args.indexOf("--journey");
      stagedPath = args[index + 1] ?? "";
      expect(stagedPath).not.toBe(secret);
      expect(JSON.parse(await readFile(stagedPath, "utf8"))).toMatchObject({ name: "Signed in" });
      expect(stagedPath).not.toContain(args[args.indexOf("--output") + 1] ?? "missing-output");
      return await fakeCheck(args);
    }, data, { TVDOCTOR_JOURNEY_ACCOUNT_PATH: secret });
    expect(result).toMatchObject({ status: "PASS", exitCode: 0 });
    expect(forwarded.slice(forwarded.indexOf("--journey"))).toEqual(["--journey", stagedPath]);
    await expect(lstat(stagedPath)).rejects.toThrow();
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(stagedPath);
    expect(await readFile(join(outputRoot, "summary.json"), "utf8")).not.toContain(secret);
    expect(await readFile(join(outputRoot, "summary.json"), "utf8")).not.toContain(stagedPath);
  });

  it("runs multiple routes with the same pinned original journey even if its source changes mid-run", async () => {
    const dir = await directory();
    const secret = join(dir, "setup.json");
    const first = { schemaVersion: "tvdoctor.journey/v1",
      name: "Approved login", maxDurationMs: 30000, steps: [{ action: "press", key: "TAB" }] };
    await writeFile(secret, JSON.stringify(first));
    const config = { ...base, routes: [
      { id: "one", path: "/one", journeyEnv: "TVDOCTOR_JOURNEY_AUTH",
        authReady: { role: "heading", name: "Account one" } },
      { id: "two", path: "/two", journeyEnv: "TVDOCTOR_JOURNEY_AUTH",
        authReady: { role: "heading", name: "Account two" } },
    ] };
    const observed: string[] = [];
    const staged: string[] = [];
    const { result } = await run(dir, async (args) => {
      const copy = args[args.indexOf("--journey") + 1] ?? "";
      staged.push(copy);
      const journey = JSON.parse(await readFile(copy, "utf8")) as { name: string };
      observed.push(journey.name);
      if (observed.length === 1) {
        await writeFile(secret, JSON.stringify({ ...first, name: "Unapproved subsequent change" }));
      }
      return await fakeCheck(args);
    }, config, { TVDOCTOR_JOURNEY_AUTH: secret });
    expect(result).toMatchObject({ status: "PASS", exitCode: 0 });
    expect(observed).toEqual(["Approved login", "Approved login"]);
    for (const path of staged) await expect(lstat(path)).rejects.toThrow();
  });

  it("composes the real runCli check JSON contract with dependency-injected browser/triage operations", async () => {
    const dir = await directory();
    const originalManifest = { ...base, routes: [{ id: "home", path: "/" }] };
    const checkedTargets: string[] = [];
    const { result } = await run(dir, async (args) => {
      let stdout = "";
      let stderr = "";
      const context: CliContext = {
        environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
        io: { writeStdout: (data) => { stdout += data; }, writeStderr: (data) => { stderr += data; } },
        runtimeProbe: async () => ({ capabilities: ["remote-input", "ui-tree"] }),
        operations: {
          async replayIssue() { return { status: "inconclusive", details: [] }; },
          async testTarget(request) {
            checkedTargets.push(request.target);
            await mkdir(request.outputPath, { recursive: true });
            const reportPath = join(request.outputPath, "report.json");
            await writeFile(reportPath, JSON.stringify(await savedReport(args)));
            return { status: "completed", reportPath, issueCount: 0,
              highestSeverity: null, highestVerifiedSeverity: null, details: [] };
          },
          async inspectReport(path) { return await inspectReport(path); },
        },
      };
      const exitCode = await runCli(args, context);
      expect(stderr).toBe("");
      return { exitCode, stdout };
    }, originalManifest);
    expect(result).toMatchObject({ status: "PASS", exitCode: 0, summary: { routes: 1, partial: 0 } });
    expect(checkedTargets).toEqual(["http://127.0.0.1:4173/"]);
  });
});
