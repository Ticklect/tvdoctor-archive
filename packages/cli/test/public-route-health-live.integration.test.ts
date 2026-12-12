import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashExpectedPublicMainText } from "../src/public-route-health.js";
import { runPublicRouteHealthAcceptance } from "../src/public-route-health-accept.js";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { installedFramework, startFramework } from "../../../fixtures/framework-market/shared/runner.mjs";

const LIVE = process.env["TVDOCTOR_FRAMEWORK_MARKET_LIVE"] === "1";
const STATE_ENV = "TVDOCTOR_PUBLIC_RECOVERY_STATE_FILE";
const HEADING = "Recovered public invoices";
const EXPECTED_TEXT = `${HEADING} The invoice documentation is available for the developer acceptance check.`;

function cli() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform,
        architecture: process.arch },
      operations: { ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }) },
      io: { writeStdout: (value) => { stdout += value; },
        writeStderr: (value) => { stderr += value; } },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

/** Genuine Next 15 SSR 404->200 with authored main/heading, not fake HTML. */
describe.skipIf(!LIVE || !installedFramework("next"))("independent public document recovery on real Next.js", () => {
  it("saves a source-pinned original, denies same-path login and counterfeit content, and independently observes FIXED", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-public-next-live-"));
    const state = join(root, "private-route-state.txt");
    const prior = process.env[STATE_ENV];
    process.env[STATE_ENV] = state;
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      await writeFile(state, "missing");
      app = await startFramework("next", `public-next-${randomUUID()}`);
      const url = `${app.origin}/public-recovery`;
      const originalResponse = await fetch(url, { redirect: "manual" });
      expect(originalResponse.status).toBe(404);

      const config = join(root, "route-config.json");
      await writeFile(config, JSON.stringify({
        schemaVersion: "tvdoctor.public-route-health-config/v1",
        baseUrl: `${app.origin}/`, path: "/public-recovery", heading: HEADING,
        expectedMainTextSha256: hashExpectedPublicMainText(EXPECTED_TEXT),
      }));
      const invoke = cli();
      const captured = await invoke(["route-health", "capture", "--config", config,
        "--authorized", "--output", join(root, "original"), "--json"]);
      expect(captured.stderr).toBe("");
      expect(captured.exit, captured.stdout).toBe(1);
      const source = JSON.parse(captured.stdout) as {
        status: string; originalSha256: string; shouldFail: boolean;
      };
      expect(source).toMatchObject({ status: "VERIFIED_ORIGINAL", shouldFail: true });
      expect(source.originalSha256).toMatch(/^[0-9a-f]{64}$/u);
      const original = join(root, "original", "original.json");
      const digest = createHash("sha256").update(await readFile(original)).digest("hex");
      expect(digest).toBe(source.originalSha256);
      const verification = async (stage: string) => await invoke([
        "route-health", "verify", "--config", config,
        "--original", original, "--sha256", digest,
        "--output", join(root, `verify-${stage}`), "--authorized", "--json",
      ]);

      const stillBroken = await verification("missing");
      expect(stillBroken.exit, stillBroken.stdout).toBe(1);
      expect(JSON.parse(stillBroken.stdout)).toMatchObject({
        status: "REPRODUCED", regressionChecked: false,
      });
      await writeFile(state, "login-redirect");
      const redirected = await verification("redirect");
      expect(redirected.exit, redirected.stdout).toBe(3);
      expect(JSON.parse(redirected.stdout)).toMatchObject({
        status: "INCONCLUSIVE", regressionChecked: false,
      });
      await writeFile(state, "counterfeit-heading");
      const counterfeit = await verification("counterfeit");
      expect(counterfeit.exit, counterfeit.stdout).toBe(3);
      expect(JSON.parse(counterfeit.stdout)).toMatchObject({ status: "INCONCLUSIVE" });

      await writeFile(state, "fixed");
      const healthy = await fetch(url, { redirect: "manual" });
      expect(healthy.status).toBe(200);
      expect(await healthy.text()).toContain(HEADING);
      const verified = await verification("fixed");
      expect(verified.exit, verified.stdout).toBe(0);
      expect(JSON.parse(verified.stdout)).toMatchObject({ status: "FIXED", regressionChecked: false,
        originalSha256: digest });
      const accepted = await invoke(["route-health", "accept", "--config", config,
        "--original", original, "--sha256", digest,
        "--output", join(root, "acceptance"), "--authorized", "--json"]);
      expect(accepted.exit, accepted.stdout).toBe(0);
      expect(accepted.stderr).toBe("");
      expect(JSON.parse(accepted.stdout)).toMatchObject({
        schemaVersion: "tvdoctor.public-route-health-accept/v1",
        status: "ROUTE_RESTORED", exitCode: 0, shouldFail: false,
        verification: { status: "FIXED", artifact: "verification/verification.json" },
        regression: { status: "COMPLETED", verified: 0,
          artifact: "regression/qa-summary.json" },
      });
      const acceptedFile = JSON.parse(await readFile(join(root, "acceptance",
        "route-health-accept.json"), "utf8")) as unknown;
      expect(acceptedFile).toEqual(JSON.parse(accepted.stdout));
      expect(JSON.parse(accepted.stdout)).toMatchObject({
        postRegressionVerification: { status: "FIXED",
          artifact: "post-regression-verification/verification.json" },
      });
      // Adversarial: the document is healthy for verification and QA, then
      // the server loses the route immediately after QA completes. Since QA
      // may have zero VERIFIED rules for a 404, a final post-QA browser proof
      // is essential to prevent a counterfeit ROUTE_RESTORED acceptance.
      const invalidated = await runPublicRouteHealthAcceptance({
        authorized: true,
        route: { baseUrl: `${app.origin}/`, path: "/public-recovery", heading: HEADING,
          expectedMainTextSha256: hashExpectedPublicMainText(EXPECTED_TEXT) },
        originalPath: original, expectedOriginalSha256: digest,
        outputRoot: join(root, "acceptance-route-lost-after-qa"),
        executeQa: async (args) => {
          const result = await invoke(args);
          expect(result.exit).toBe(0);
          await writeFile(state, "missing");
          return { exitCode: result.exit, stdout: result.stdout };
        },
      });
      expect(invalidated).toMatchObject({
        schemaVersion: "tvdoctor.public-route-health-accept/v1",
        status: "REPRODUCED", exitCode: 1, shouldFail: true,
        verification: { status: "FIXED" },
        regression: { status: "COMPLETED", verified: 0 },
        postRegressionVerification: { status: "REPRODUCED" },
        reason: "route-broken-again-after-regression",
      });
      await writeFile(state, "fixed");
      expect(createHash("sha256").update(await readFile(original)).digest("hex")).toBe(digest);
      const published = [captured.stdout, stillBroken.stdout, redirected.stdout,
        counterfeit.stdout, verified.stdout, accepted.stdout,
        captured.stderr, verified.stderr, accepted.stderr].join("\n");
      expect(published).not.toContain(HEADING);
      expect(published).not.toContain(app.origin);
      expect(published).not.toContain(root);
    } finally {
      await app?.close();
      if (prior === undefined) Reflect.deleteProperty(process.env, STATE_ENV);
      else process.env[STATE_ENV] = prior;
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
