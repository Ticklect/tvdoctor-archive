import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, createArtifactStore, writeReportBundle } from "@tvdoctor/reporters";
import { sampleIssue, sampleReplay, sampleReportInput } from "../../reporters/test/sample.js";
import { renderAgentRepairBrief } from "../src/agent-repair-brief.js";
import { runQaWorkflow } from "../src/qa-workflow.js";
import { runPublicRouteHealthRegression } from "../src/public-route-health-regression.js";

const TARGET = "http://127.0.0.1:49771/invoices";
const SECRET = "PRIVATE_AUTH_TOKEN_SHOULD_NEVER_LEAK";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-health-regression-"));
  roots.push(root);
  return { root, outputRoot: join(root, "fresh-qa") };
}

interface FixtureOptions {
  readonly verified?: boolean;
  readonly review?: boolean;
  readonly partial?: boolean;
  readonly exhausted?: boolean;
  readonly target?: string;
  readonly browser?: string;
  readonly inputMode?: string;
  readonly interactionState?: string;
  readonly linkState?: string;
  readonly mode?: "quick" | "standard";
  readonly unsafeArtifact?: boolean;
}
async function sourceReport(directory: string, options: FixtureOptions) {
  const store = await createArtifactStore(directory);
  const sample = sampleReportInput();
  const base = sampleIssue();
  const verified = options.verified === true
    ? [{ ...base, evidence: [{ kind: "deterministic-failure" as const,
      summary: "A real reporter-generated keyboard transition was observed",
      source: null, artifact: null }], reproduction: { ...base.reproduction, artifact: null } }]
    : [];
  const review = options.review === true ? [{
    ...base, id: "TVDOCTOR-STARTUP-REVIEW-001",
    confidence: "heuristic" as const,
    evidence: [{ kind: "heuristic-warning" as const, summary: "Review only",
      source: null, artifact: null }],
    reproduction: { status: "unavailable" as const, reason: "Review only" },
  }] : [];
  const report = buildTVDoctorReportV1({
    ...sample,
    run: { ...sample.run, mode: options.mode ?? "quick",
      status: options.partial === true ? "partial" : "completed" },
    target: { ...sample.target, platform: "web", location: options.target ?? TARGET,
      environment: { browser: options.browser ?? "chromium",
        inputMode: options.inputMode ?? "keyboard",
        keyboardInteractions: options.interactionState ?? "disabled",
        safeLinkNavigation: options.linkState ?? "disabled" } },
    coverage: { ...sample.coverage,
      packs: [{ pack: "navigation", status: options.partial === true ? "partial" : "completed" }],
      budget: { ...sample.coverage.budget,
        exhausted: options.exhausted === true ? ["actions"] : [] } },
    issues: [...verified, ...review],
    replays: verified.length ? [sampleReplay()] : [],
    artifacts: [],
  });
  await writeReportBundle(store, report);
  return join(directory, "report.json");
}

type Alter = (outputRoot: string, saved: Record<string, unknown>) => Promise<void>;
function callback(options: FixtureOptions & { readonly alter?: Alter;
  readonly forgeStdout?: boolean; readonly throwError?: boolean } = {}) {
  const argv: string[][] = [];
  return {
    argv,
    executeQa: async (args: readonly string[]) => {
      argv.push([...args]);
      if (options.throwError === true) throw new Error(SECRET);
      const root = args[3] ?? "";
      const result = await runQaWorkflow({
        source: "url", target: TARGET, outputRoot: root,
        mode: "quick", failOn: "any",
        safeInteractions: false, safeLinks: false, renderBrief: renderAgentRepairBrief,
        execute: async (check) => {
          expect(check).toContain("--mode");
          expect(check).toContain("quick");
          expect(check).not.toContain("--interactions");
          expect(check).not.toContain("--safe-links");
          const reportPath = await sourceReport(join(root, "original"), options);
          const code = options.partial || options.exhausted ? 3 : options.verified ? 1 : 0;
          return { exitCode: code, stdout: JSON.stringify({
            schemaVersion: "tvdoctor.developer-check/v1",
            status: code === 3 ? "INCONCLUSIVE" : code === 1
              ? "FINDINGS" : "NO_VERIFIED_FAILURES_AT_THRESHOLD",
            shouldFail: code !== 0,
            scan: { status: code === 3 ? "partial" : "completed", reportPath },
          }) };
        },
      });
      await options.alter?.(root, result as unknown as Record<string, unknown>);
      return { exitCode: result.exitCode, stdout: JSON.stringify(options.forgeStdout
        ? { ...result, summary: { ...result.summary, verified: 99 } } : result) };
    },
  };
}
async function mutate(path: string, edit: (data: Record<string, unknown>) => void) {
  const doc = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  edit(doc);
  await writeFile(path, JSON.stringify(doc));
}
async function run(
  options: FixtureOptions & { readonly alter?: Alter;
    readonly forgeStdout?: boolean; readonly throwError?: boolean } = {},
) {
  const set = await setup();
  const child = callback(options);
  const result = await runPublicRouteHealthRegression({
    target: TARGET, outputRoot: set.outputRoot, executeQa: child.executeQa,
  });
  return { ...set, child, result };
}

describe("one independent public QA regression gate (no Chromium)", () => {
  it("runs EXACTLY one public qa with quick, no-interactions and no safe links, validates clean evidence", async () => {
    const { result, child, outputRoot } = await run();
    expect(child.argv).toEqual([[
      "qa", TARGET, "--output", outputRoot, "--mode", "quick",
      "--no-interactions", "--fail-on", "any", "--json",
    ]]);
    expect(result).toMatchObject({
      schemaVersion: "tvdoctor.public-route-health-regression/v1",
      status: "COMPLETED", reason: null, verified: 0, review: 0, untested: 0,
      summaryPath: "qa-summary.json",
    });
    expect(result.reportSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.caveat).toContain("does not prove");
    expect(JSON.stringify(result)).not.toContain(TARGET);
    expect(JSON.stringify(result)).not.toContain(outputRoot);
  });

  it("retains independent VERIFIED and REVIEW findings without pretending repair succeeded", async () => {
    const verified = await run({ verified: true });
    expect(verified.result).toMatchObject({
      status: "COMPLETED", verified: 1, reason: null });
    const review = await run({ review: true });
    expect(review.result).toMatchObject({
      status: "COMPLETED", review: 1, verified: 0 });
  });

  it("does not execute QA when the target is private, redirected, or output already exists", async () => {
    const bad = [`${TARGET}?key=${SECRET}`, "https://user:pass@example.test/",
      "https://example.test/#private", "javascript:alert(1)", "https://example.test/abc\\def"];
    for (const target of bad) {
      const set = await setup();
      let calls = 0;
      const outcome = await runPublicRouteHealthRegression({
        target, outputRoot: set.outputRoot, executeQa: async () => {
          calls++; throw new Error(SECRET);
        },
      });
      expect(outcome).toMatchObject({ status: "FAILED", reason: "invalid-regression-input" });
      expect(calls).toBe(0);
    }
    const set = await setup();
    await writeFile(set.outputRoot, "EXISTING PROOF");
    const outcome = await runPublicRouteHealthRegression({
      target: TARGET, outputRoot: set.outputRoot,
      executeQa: async () => { throw new Error(SECRET); },
    });
    expect(outcome).toMatchObject({ status: "FAILED", reason: "regression-output-not-fresh" });
    expect(await readFile(set.outputRoot, "utf8")).toBe("EXISTING PROOF");
  });

  it.each(["partial", "exhausted"] as const)(
    "fails closed on bounded %s coverage instead of completed", async (name) => {
      const response = await run({ [name]: true });
      expect(response.result.status).not.toBe("COMPLETED");
      expect(response.result.verified).toBe(0);
    });

  it.each(["wrong-target", "wrong-browser", "wrong-input",
    "unsafe-interactions", "unsafe-links", "wrong-mode"] as const)(
    "rejects incompatible source report %s even with a matching saved SHA policy", async (kind) => {
      const options: FixtureOptions = kind === "wrong-target" ? { target: "https://other.test/" }
        : kind === "wrong-browser" ? { browser: "firefox" }
          : kind === "wrong-input" ? { inputMode: "touch" }
            : kind === "unsafe-interactions" ? { interactionState: "enabled" }
              : kind === "unsafe-links" ? { linkState: "enabled" }
                : { mode: "standard" };
      const { result } = await run(options);
      expect(result).toMatchObject({ status: "FAILED" });
    });

  it.each(["stdout", "summary", "policy", "report-target", "report-mode",
    "handoff", "brief"] as const)("rejects forged or tampered %s evidence", async (kind) => {
    const alter: Alter = async (root) => {
      if (kind === "summary") {
        await mutate(join(root, "qa-summary.json"), (value) => {
          (value["summary"] as Record<string, unknown>)["review"] = 42;
        });
      } else if (kind === "policy") {
        await mutate(join(root, "qa-summary.json"), (value) => {
          (value["scanPolicy"] as Record<string, unknown>)["reportSha256"] = "0".repeat(64);
        });
      } else if (kind === "report-target" || kind === "report-mode") {
        await mutate(join(root, "original", "report.json"), (value) => {
          if (kind === "report-target") (value["target"] as Record<string, unknown>)["location"] = TARGET + "?secret";
          else (value["run"] as Record<string, unknown>)["mode"] = "standard";
        });
      } else if (kind === "handoff") {
        await writeFile(join(root, "handoff.json"), `{"private":"${SECRET}"}`);
      } else if (kind === "brief") {
        await writeFile(join(root, "AGENT_REPAIR_BRIEF.md"), SECRET);
      }
    };
    const { result } = await run({ ...(kind === "stdout" ? { forgeStdout: true } : { alter }) });
    expect(result.status).toBe("FAILED");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("rejects a symlinked report file, without trusting its contents", async () => {
    const symlinkFile = await run({ alter: async (root) => {
      const path = join(root, "original", "report.json");
      const bytes = await readFile(path);
      const outside = join(root, "external-copy.json");
      await writeFile(outside, bytes);
      await rm(path);
      try { await symlink(outside, path, "file"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        await writeFile(path, bytes);
        await mutate(path, (report) => { (report["run"] as Record<string, unknown>)["mode"] = "deep"; });
      }
    } });
    expect(symlinkFile.result.status).toBe("FAILED");
  });

  it("rejects a symlinked saved QA summary, even when its bytes are identical", async () => {
    const changed = await run({ alter: async (root) => {
      const path = join(root, "qa-summary.json");
      const original = await readFile(path);
      const copy = join(root, "original-summary-copy.json");
      await writeFile(copy, original);
      await rm(path);
      try { await symlink(copy, path, "file"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        await writeFile(path, original);
        await mutate(path, (doc) => { doc["reason"] = "spoofed"; });
      }
    } });
    expect(changed.result.status).toBe("FAILED");
  });

  it("rejects Windows junctions in the original report directory", async () => {
    if (process.platform !== "win32") return;
    const changed = await run({ alter: async (root) => {
      const originalDir = join(root, "original");
      const copyDir = join(root, "copied-report");
      await mkdir(copyDir);
      const report = await readFile(join(originalDir, "report.json"));
      await writeFile(join(copyDir, "report.json"), report);
      await rm(originalDir, { recursive: true });
      await symlink(copyDir, originalDir, "junction");
    } });
    expect(changed.result).toMatchObject({ status: "FAILED" });
  });

  it("sanitizes thrown callback errors and invalid child JSON", async () => {
    const thrown = await run({ throwError: true });
    expect(thrown.result).toMatchObject({ status: "FAILED",
      reason: "regression-child-execution-failed" });
    expect(JSON.stringify(thrown.result)).not.toContain(SECRET);
    const set = await setup();
    const malformed = await runPublicRouteHealthRegression({
      target: TARGET, outputRoot: set.outputRoot,
      executeQa: async () => ({ exitCode: 0, stdout: `{ "secret":"${SECRET}" }` }),
    });
    expect(malformed.status).toBe("FAILED");
    expect(JSON.stringify(malformed)).not.toContain(SECRET);
  });
});
