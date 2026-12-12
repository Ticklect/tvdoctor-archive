import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  verify: vi.fn(),
  accept: vi.fn(),
}));
vi.mock("../src/boot-health.js", () => ({
  runBootHealthCapture: mocks.capture,
  runBootHealthVerify: mocks.verify,
}));
vi.mock("../src/boot-health-accept.js", () => ({
  runBootHealthAccept: mocks.accept,
}));

import { HELP_TEXT, runCli, type CliContext } from "../src/cli.js";
import { BOOT_HEALTH_HELP, runBootHealthCommand } from "../src/boot-health-command.js";

const roots: string[] = [];
const PRIVATE_HEADING = "Internal inventory home 9137f";
const PRIVATE_ORIGIN = "http://127.0.0.1:46598/";
const PRIVATE_PATH = "/internal-board";
const EXPECTED_SHA = createHash("sha256")
  .update("Internal inventory home 9137f Restored content from authored design specification")
  .digest("hex");
const ORIGINAL_SHA = "a".repeat(64);
const FIELDS = {
  schemaVersion: "tvdoctor.boot-health-config/v1",
  baseUrl: PRIVATE_ORIGIN,
  path: PRIVATE_PATH,
  heading: PRIVATE_HEADING,
  expectedMainTextSha256: EXPECTED_SHA,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capture.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-capture/v1",
    classification: "INCONCLUSIVE", originalSha256: null, reason: "startup-main-unproven" });
  mocks.verify.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-verification/v1",
    classification: "INCONCLUSIVE", originalSha256: null, reason: "verification-inconclusive" });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-boot-command-"));
  roots.push(root);
  const config = join(root, "authored.json");
  await writeFile(config, JSON.stringify(FIELDS));
  return {
    root, config, output: join(root, "new-proof"),
    original: join(root, "earlier-proof", "original.json"),
  };
}

function harness() {
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: process.version, platform: process.platform,
      architecture: process.arch },
    io: { writeStdout(value) { stdout += value; },
      writeStderr(value) { stderr += value; } },
  };
  return { context, stdout: () => stdout, stderr: () => stderr };
}

function captureArgs(f: Awaited<ReturnType<typeof sandbox>>) {
  return ["capture", "--config", f.config, "--authorized", "--output", f.output, "--json"];
}
function verifyArgs(f: Awaited<ReturnType<typeof sandbox>>, action: "verify" | "accept" = "verify") {
  return [action, "--config", f.config, "--authorized", "--output", f.output,
    "--original", f.original, "--sha256", ORIGINAL_SHA, "--json"];
}
function noPrivateData(value: string, root: string) {
  for (const privateValue of [PRIVATE_HEADING, PRIVATE_ORIGIN, PRIVATE_PATH, root,
    "Internal inventory home 9137f Restored content"]) {
    expect(value, privateValue).not.toContain(privateValue);
  }
}
function acceptableResult(status: "PAGE_CONTENT_RESTORED" | "INCONCLUSIVE" = "PAGE_CONTENT_RESTORED") {
  const good = status === "PAGE_CONTENT_RESTORED";
  return {
    schemaVersion: "tvdoctor.boot-health-accept/v1",
    status, exitCode: good ? 0 : 3, shouldFail: !good,
    originalSha256: ORIGINAL_SHA,
    reason: good ? null : "independent-boot-proof-inconclusive",
    verification: { status: good ? "PAGE_CONTENT_RESTORED" : "INCONCLUSIVE",
      artifact: "verification/verification.json" },
    regression: { status: good ? "COMPLETED" : "NOT_RUN", verified: 0, review: 1,
      untested: 0, reportSha256: good ? "b".repeat(64) : null,
      artifact: good ? "regression/qa-summary.json" : null },
    postRegressionVerification: { status: good ? "PAGE_CONTENT_RESTORED" : "NOT_RUN",
      artifact: good ? "post-regression-verification/verification.json" : null },
    caveat: "Bounded evidence and unresolved REVIEW are not whole-application certification.",
  };
}

describe("public boot-health command contract with injected engine (no browser)", () => {
  it("registers help through both public dispatch routes and distinguishes verification from acceptance", async () => {
    expect(HELP_TEXT).toContain("boot-health capture");
    expect(BOOT_HEALTH_HELP).toContain("tvdoctor.boot-health-config/v1");
    expect(BOOT_HEALTH_HELP).toContain("AFTER QA");
    for (const args of [["help", "boot-health"], ["boot-health", "--help"]]) {
      const h = harness();
      expect(await runCli(args, h.context)).toBe(0);
      expect(h.stdout()).toContain("PAGE_CONTENT_RESTORED");
      expect(h.stdout()).toContain("--original ORIGINAL.json");
    }
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it.each([
    ["authorization-required", ["capture", "--config", "{config}", "--output", "{output}"]],
    ["authorization-duplicate", ["capture", "--authorized", "--authorized", "--config", "{config}", "--output", "{output}"]],
    ["json-duplicate", ["capture", "--authorized", "--json", "--config", "{config}", "--output", "{output}"]],
    ["flag-unknown", ["capture", "--authorized", "--config", "{config}", "--output", "{output}", "--target", "http://elsewhere.example/"]],
    ["flag-duplicate", ["capture", "--authorized", "--config", "{config}", "--config", "{config}", "--output", "{output}"]],
    ["capture-with-original", ["capture", "--authorized", "--config", "{config}", "--output", "{output}", "--original", "{original}"]],
    ["verify-without-original", ["verify", "--authorized", "--config", "{config}", "--output", "{output}", "--sha256", "{sha}"]],
    ["verify-without-sha", ["verify", "--authorized", "--config", "{config}", "--output", "{output}", "--original", "{original}"]],
    ["invalid-sha", ["accept", "--authorized", "--config", "{config}", "--output", "{output}", "--original", "{original}", "--sha256", "BAAD"]],
    ["unrecognized-action", ["repair", "--authorized", "--config", "{config}", "--output", "{output}"]],
  ] as const)("rejects %s before starting a browser or QA", async (_name, argv) => {
    const f = await sandbox();
    const h = harness();
    const args = argv.map((part) => part.replaceAll("{config}", f.config)
      .replaceAll("{output}", f.output).replaceAll("{original}", f.original)
      .replaceAll("{sha}", ORIGINAL_SHA));
    expect(await runCli(["boot-health", ...args, "--json"], h.context)).toBe(2);
    expect(JSON.parse(h.stdout())).toMatchObject({
      schemaVersion: "tvdoctor.boot-health-command/v1",
      status: "INCONCLUSIVE", exitCode: 2, shouldFail: true,
    });
    noPrivateData(h.stdout() + h.stderr(), f.root);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("rejects malformed, oversized, symlinked and unsafe authored configuration before engine execution", async () => {
    const invalidConfigs = [
      { ...FIELDS, schemaVersion: "tvdoctor.boot-health-config/v0" },
      { ...FIELDS, extra: "C:\\private\\secret.json" },
      { ...FIELDS, expectedMainTextSha256: "1234" },
      { ...FIELDS, expectedMainTextSha256: "B".repeat(64) },
      { ...FIELDS, baseUrl: "http://user:password@127.0.0.1:46598/" },
      { ...FIELDS, baseUrl: "https://private.example/reports" },
      { ...FIELDS, baseUrl: "http://127.0.0.1:46598/?private=1" },
      { ...FIELDS, path: "//hostile.example/path" },
      { ...FIELDS, path: "/api/delete" },
      { ...FIELDS, path: "/internal-board?token=hidden" },
      { ...FIELDS, heading: "<img src=x onerror=alert(1)>" },
      { ...FIELDS, heading: "private.key" },
    ];
    const f = await sandbox();
    for (const invalid of invalidConfigs) {
      await writeFile(f.config, JSON.stringify(invalid));
      const h = harness();
      expect(await runBootHealthCommand(captureArgs(f), h.context)).toBe(2);
      expect(JSON.parse(h.stdout())).toMatchObject({
        status: "INCONCLUSIVE", reason: "invalid-boot-health-config",
      });
      noPrivateData(h.stdout(), f.root);
    }
    await writeFile(f.config, "x".repeat(4_097));
    const oversize = harness();
    expect(await runBootHealthCommand(captureArgs(f), oversize.context)).toBe(2);
    await writeFile(f.config, JSON.stringify(FIELDS));
    const shortcut = join(f.root, "alias.json");
    try {
      await symlink(f.config, shortcut, "file");
      const h = harness();
      expect(await runBootHealthCommand([
        "capture", "--config", shortcut, "--authorized", "--output", f.output, "--json",
      ], h.context)).toBe(2);
    } catch (error) {
      if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("rejects output overlapping private configuration or original source without invoking the engine", async () => {
    const f = await sandbox();
    const h = harness();
    expect(await runBootHealthCommand([
      "capture", "--config", f.config, "--authorized", "--output", f.root, "--json",
    ], h.context)).toBe(2);
    const h2 = harness();
    expect(await runBootHealthCommand([
      ...verifyArgs(f).map((v) => v === f.output ? join(f.root, "earlier-proof", "new") : v),
    ], h2.context)).toBe(2);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("captures an original SHA-pinned negative source witness without leaking authored fields", async () => {
    const f = await sandbox();
    mocks.capture.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-capture/v1",
      classification: "VERIFIED_ORIGINAL", originalSha256: ORIGINAL_SHA, reason: null });
    const h = harness();
    expect(await runCli(["boot-health", ...captureArgs(f)], h.context)).toBe(1);
    expect(JSON.parse(h.stdout())).toMatchObject({
      schemaVersion: "tvdoctor.boot-health-command/v1",
      status: "VERIFIED_ORIGINAL", originalSha256: ORIGINAL_SHA,
      exitCode: 1, shouldFail: true, regressionChecked: false,
    });
    expect(mocks.capture).toHaveBeenCalledWith({
      authorized: true, route: { baseUrl: PRIVATE_ORIGIN, path: PRIVATE_PATH,
        heading: PRIVATE_HEADING, expectedMainTextSha256: EXPECTED_SHA },
      outputRoot: f.output,
    });
    noPrivateData(h.stdout(), f.root);
  });

  it("fails closed on claimed original without SHA, or captures that cannot prove a blank document", async () => {
    const f = await sandbox();
    mocks.capture.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-capture/v1",
      classification: "VERIFIED_ORIGINAL",
      originalSha256: null, reason: null });
    const bad = harness();
    expect(await runBootHealthCommand(captureArgs(f), bad.context)).toBe(3);
    expect(JSON.parse(bad.stdout()).status).toBe("INCONCLUSIVE");
    mocks.capture.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-capture/v1",
      classification: "INCONCLUSIVE",
      originalSha256: null, reason: "stale-hydration-window" });
    const incomplete = harness();
    expect(await runBootHealthCommand(captureArgs(f), incomplete.context)).toBe(3);
    expect(JSON.parse(incomplete.stdout()).reason).toBe("stale-hydration-window");
    noPrivateData(incomplete.stdout(), f.root);
  });

  it("maps independent standalone verified, reproduced and inconclusive states to 0/1/3", async () => {
    const f = await sandbox();
    for (const [classification, reason, exitCode] of [
      ["PAGE_CONTENT_RESTORED", null, 0],
      ["REPRODUCED", "original-blank-main-still-observed", 1],
      ["INCONCLUSIVE", "authored-main-hash-unproven", 3],
    ] as const) {
      mocks.verify.mockResolvedValue({ schemaVersion: "tvdoctor.boot-health-verification/v1",
        classification, originalSha256: ORIGINAL_SHA, reason });
      const h = harness();
      expect(await runBootHealthCommand(verifyArgs(f), h.context)).toBe(exitCode);
      expect(JSON.parse(h.stdout())).toMatchObject({
        schemaVersion: "tvdoctor.boot-health-command/v1",
        status: classification, exitCode, regressionChecked: false,
      });
      noPrivateData(h.stdout(), f.root);
    }
    expect(mocks.verify).toHaveBeenCalledTimes(3);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("accepts only independently restored source and completed regression, without raw data in JSON", async () => {
    const f = await sandbox();
    mocks.accept.mockResolvedValue(acceptableResult());
    const h = harness();
    expect(await runCli(["boot-health", ...verifyArgs(f, "accept")], h.context)).toBe(0);
    expect(JSON.parse(h.stdout())).toMatchObject({
      schemaVersion: "tvdoctor.boot-health-accept/v1",
      status: "PAGE_CONTENT_RESTORED", exitCode: 0, shouldFail: false,
      originalSha256: ORIGINAL_SHA,
      regression: { status: "COMPLETED", verified: 0 },
      verification: { status: "PAGE_CONTENT_RESTORED" },
      postRegressionVerification: { status: "PAGE_CONTENT_RESTORED" },
    });
    const options = mocks.accept.mock.calls[0]?.[0] as {
      route: { baseUrl: string }; executeQa: (args: string[]) => Promise<unknown>;
      checkAuthoredConfig: () => Promise<boolean>;
    };
    expect(options.route.baseUrl).toBe(PRIVATE_ORIGIN);
    expect(await options.checkAuthoredConfig()).toBe(true);
    expect(typeof options.executeQa).toBe("function");
    // The CLI child delegation may run QA, never arbitrary recursive commands.
    expect(await options.executeQa(["boot-health", "--help"])).toEqual({
      exitCode: 4, stdout: "",
    });
    noPrivateData(h.stdout() + h.stderr(), f.root);
  });

  it("rejects an invented acceptance PASS without source-positive and complete QA gates", async () => {
    const f = await sandbox();
    mocks.accept.mockResolvedValue({ ...acceptableResult(), regression: {
      status: "NOT_RUN", verified: 0, review: 0, untested: 0,
      reportSha256: null, artifact: null,
    } });
    const h = harness();
    expect(await runBootHealthCommand(verifyArgs(f, "accept"), h.context,
      async () => ({ exitCode: 0, stdout: "" }))).toBe(3);
    expect(JSON.parse(h.stdout())).toMatchObject({
      status: "INCONCLUSIVE", reason: "invalid-boot-acceptance-evidence",
    });
    noPrivateData(h.stdout(), f.root);
  });

  it("never forwards acceptance engine data that includes the private heading or URL", async () => {
    const f = await sandbox();
    mocks.accept.mockResolvedValue({ ...acceptableResult(),
      diagnosis: `from ${PRIVATE_ORIGIN} ${PRIVATE_HEADING}` });
    const h = harness();
    expect(await runBootHealthCommand(verifyArgs(f, "accept"), h.context,
      async () => ({ exitCode: 4, stdout: "" }))).toBe(3);
    expect(h.stdout()).not.toContain(PRIVATE_HEADING);
    expect(h.stdout()).not.toContain(PRIVATE_ORIGIN);
    expect(JSON.parse(h.stdout()).status).toBe("INCONCLUSIVE");
  });

  it("keeps the capture's original digest confidentially pinned if authored config changes mid-run", async () => {
    const f = await sandbox();
    mocks.capture.mockImplementation(async () => {
      await writeFile(f.config, JSON.stringify({ ...FIELDS, heading: "Changed during execution" }));
      return { schemaVersion: "tvdoctor.boot-health-capture/v1",
        classification: "VERIFIED_ORIGINAL", originalSha256: ORIGINAL_SHA, reason: null };
    });
    const h = harness();
    expect(await runBootHealthCommand(captureArgs(f), h.context)).toBe(3);
    expect(JSON.parse(h.stdout())).toMatchObject({
      status: "INCONCLUSIVE", reason: "authored-config-changed", originalSha256: null,
    });
    noPrivateData(h.stdout(), f.root);
  });

  it("fails closed on thrown engine errors without outputting app error or stack content", async () => {
    const f = await sandbox();
    mocks.capture.mockRejectedValue(Error(`secret from ${PRIVATE_ORIGIN}: ${PRIVATE_HEADING}`));
    const h = harness();
    expect(await runBootHealthCommand(captureArgs(f), h.context)).toBe(4);
    expect(JSON.parse(h.stdout())).toMatchObject({
      status: "INCONCLUSIVE", exitCode: 4, reason: "boot-health-execution-failed",
    });
    noPrivateData(h.stdout() + h.stderr(), f.root);
    expect((await readFile(f.config, "utf8"))).toContain(PRIVATE_HEADING);
  });
});
