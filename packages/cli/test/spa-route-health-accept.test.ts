import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSpaRouteHealthAcceptance } from "../src/spa-route-health-accept.js";
import type { SpaRouteHealthConfig, SpaRouteHealthVerifyResult } from "../src/spa-route-health.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const route: SpaRouteHealthConfig = { baseUrl: "http://127.0.0.1:41111/", sourcePath: "/workspace",
  destinationPath: "/library", linkName: "Open library", heading: "Library",
  expectedMainTextSha256: "f".repeat(64) };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-spa-accept-"));
  roots.push(root);
  await mkdir(join(root, "original"));
  const source = join(root, "original", "original.json");
  const original = JSON.stringify({ version: "mock-negative-evidence", marker: "original-must-remain-immutable" });
  await writeFile(source, original);
  return { root, source, pin: sha(original), output: join(root, "result") };
}

function fakeVerification(states: readonly SpaRouteHealthVerifyResult["classification"][], sourcePin: string) {
  let calls = 0;
  const verify = async (args: { readonly outputRoot: string }): Promise<SpaRouteHealthVerifyResult> => {
    const classification = states[calls++] ?? "INCONCLUSIVE";
    await mkdir(args.outputRoot);
    const outcome: SpaRouteHealthVerifyResult = {
      schemaVersion: "tvdoctor.spa-route-health-verification/v1", classification,
      originalSha256: sourcePin, regressionChecked: false, reason: classification === "INCONCLUSIVE" ? "unproven" : null,
    };
    await writeFile(join(args.outputRoot, "verification.json"), JSON.stringify(outcome), { flag: "wx" });
    return outcome;
  };
  return { verify: verify as typeof import("../src/spa-route-health.js").verifySpaRouteHealth,
    calls: () => calls };
}

async function fakeRegression(args: { readonly outputRoot: string }, verified = 0) {
  await mkdir(join(args.outputRoot, "original"), { recursive: true });
  const report = JSON.stringify({ source: "controlled-qa-report" });
  await writeFile(join(args.outputRoot, "original", "report.json"), report);
  await writeFile(join(args.outputRoot, "qa-summary.json"), JSON.stringify({
    summary: { verified, review: 1, untested: 2 },
  }));
  return { schemaVersion: "tvdoctor.public-route-health-regression/v1" as const,
    status: "COMPLETED" as const, verified, review: 1, untested: 2, reason: null,
    summaryPath: "qa-summary.json" as const, reportSha256: sha(report), caveat: "private unit test adapter" };
}

describe("SPA authored repair acceptance composition", () => {
  it("requires two original-bound positive checks and a separate source-bound regression gate", async () => {
    const f = await setup();
    const originalBefore = await readFile(f.source);
    const verify = fakeVerification(["ROUTE_CONTENT_RESTORED", "ROUTE_CONTENT_RESTORED"], f.pin);
    const result = await runSpaRouteHealthAcceptance({ authorized: true, route,
      originalPath: f.source, expectedOriginalSha256: f.pin, outputRoot: f.output,
      executeVerify: verify.verify, executeRegression: fakeRegression,
      executeQa: async () => ({ exitCode: 0, stdout: "{}" }),
    });
    expect(result).toMatchObject({ status: "ROUTE_CONTENT_RESTORED", exitCode: 0,
      shouldFail: false, originalSha256: f.pin,
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      regression: { status: "COMPLETED", verified: 0, review: 1, untested: 2 },
      postRegressionVerification: { status: "ROUTE_CONTENT_RESTORED" } });
    expect(verify.calls()).toBe(2);
    expect(await readFile(f.source)).toEqual(originalBefore);
    expect(JSON.parse(await readFile(join(f.output, "spa-route-health-accept.json"), "utf8"))).toEqual(result);
    expect(JSON.stringify(result)).not.toContain(route.baseUrl);
    expect(JSON.stringify(result)).not.toContain(f.output);
  });

  it("returns REPRODUCED if the post-QA browser sees the original blank route again", async () => {
    const f = await setup();
    const verify = fakeVerification(["ROUTE_CONTENT_RESTORED", "REPRODUCED"], f.pin);
    const result = await runSpaRouteHealthAcceptance({ authorized: true, route,
      originalPath: f.source, expectedOriginalSha256: f.pin, outputRoot: f.output,
      executeVerify: verify.verify, executeRegression: fakeRegression,
      executeQa: async () => ({ exitCode: 0, stdout: "{}" }),
    });
    expect(result).toMatchObject({ status: "REPRODUCED", exitCode: 1, shouldFail: true,
      verification: { status: "ROUTE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "REPRODUCED" } });
    expect(verify.calls()).toBe(2);
  });

  it("rejects a counterfeit clean regression, changed source pin, and unauthorized acceptance", async () => {
    const f = await setup();
    const verify = fakeVerification(["ROUTE_CONTENT_RESTORED"], f.pin);
    const invalidRegression = async () => ({
      schemaVersion: "tvdoctor.public-route-health-regression/v1" as const,
      status: "COMPLETED" as const, verified: 0, review: 0, untested: 0,
      reportSha256: "0".repeat(64), summaryPath: "qa-summary.json" as const,
      reason: null, caveat: "counterfeit missing report", });
    const denied = await runSpaRouteHealthAcceptance({ authorized: false, route,
      originalPath: f.source, expectedOriginalSha256: f.pin, outputRoot: f.output,
      executeVerify: verify.verify, executeRegression: invalidRegression,
      executeQa: async () => ({ exitCode: 0, stdout: "{}" }) });
    expect(denied).toMatchObject({ status: "INCONCLUSIVE", exitCode: 2 });
    expect(verify.calls()).toBe(0);
    const counterfeit = await runSpaRouteHealthAcceptance({ authorized: true, route,
      originalPath: f.source, expectedOriginalSha256: f.pin, outputRoot: f.output,
      executeVerify: verify.verify, executeRegression: invalidRegression,
      executeQa: async () => ({ exitCode: 0, stdout: "{}" }) });
    expect(counterfeit).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "fresh-qa-evidence-changed" });
    expect(verify.calls()).toBe(1);
    const stale = await runSpaRouteHealthAcceptance({ authorized: true, route,
      originalPath: f.source, expectedOriginalSha256: "0".repeat(64),
      outputRoot: join(f.root, "another"), executeVerify: verify.verify,
      executeQa: async () => ({ exitCode: 0, stdout: "{}" }) });
    expect(stale).toMatchObject({ status: "INCONCLUSIVE", exitCode: 3,
      reason: "original-evidence-unavailable-or-changed" });
  });
});
