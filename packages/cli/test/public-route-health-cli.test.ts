import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELP_TEXT, runCli, type CliContext } from "../src/cli.js";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

function harness(): { context: CliContext; publicOutput: () => { stdout: string; stderr: string } } {
  let stdout = "";
  let stderr = "";
  const context: CliContext = {
    environment: { nodeVersion: process.version, platform: process.platform,
      architecture: process.arch },
    io: { writeStdout: (value) => { stdout += value; },
      writeStderr: (value) => { stderr += value; } },
  };
  return { context, publicOutput: () => ({ stdout, stderr }) };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-public-route-cli-"));
  temporary.push(root);
  const config = join(root, "private-route.json");
  const marker = "DOCUMENT-PRIVATE-HEADING-539";
  const address = "http://127.0.0.1:45817/";
  const expected = createHash("sha256").update(`${marker} approved healthy page body content.`)
    .digest("hex");
  await writeFile(config, JSON.stringify({
    schemaVersion: "tvdoctor.public-route-health-config/v1", baseUrl: address,
    path: "/private-recovery", heading: marker,
    expectedMainTextSha256: expected,
  }));
  return { root, config, marker, address };
}

describe("public authored route-health CLI safety boundary (without browser)", () => {
  it("shows opt-in public route oracle help and does not imply whole-app QA", async () => {
    expect(HELP_TEXT).toContain("route-health capture");
    const help = harness();
    expect(await runCli(["help", "route-health"], help.context)).toBe(0);
    expect(help.publicOutput().stdout).toContain("Standalone FIXED verifies just");
    const other = harness();
    expect(await runCli(["route-health", "--help"], other.context)).toBe(0);
    expect(other.publicOutput().stdout).toContain("--sha256 ORIGINAL_SHA256");
  });

  it.each([
    ["missing-authorization", ["capture", "--config", "{config}", "--output", "{output}"]],
    ["duplicate-config", ["capture", "--config", "{config}", "--config", "{config}", "--authorized", "--output", "{output}"]],
    ["missing-verify-sha", ["verify", "--config", "{config}", "--original", "{original}", "--authorized", "--output", "{output}"]],
    ["changed-sha-flag", ["verify", "--config", "{config}", "--sha256", "xx", "--original", "{original}", "--authorized", "--output", "{output}"]],
    ["unsupported-option", ["capture", "--config", "{config}", "--target", "http://invalid", "--authorized", "--output", "{output}"]],
  ] as const)("rejects %s without launching Chromium or leaking the route", async (_name, argv) => {
    const { root, config, marker, address } = await setup();
    const request = argv.map((value) => value.replaceAll("{config}", config)
      .replaceAll("{original}", join(root, "original.json"))
      .replaceAll("{output}", join(root, "new")));
    const io = harness();
    const code = await runCli(["route-health", ...request, "--json"], io.context);
    expect(code).toBe(2);
    const publicResult = JSON.parse(io.publicOutput().stdout) as Record<string, unknown>;
    expect(publicResult).toMatchObject({ status: "INCONCLUSIVE", exitCode: 2,
      shouldFail: true, regressionChecked: false });
    expect(io.publicOutput().stdout).not.toContain(marker);
    expect(io.publicOutput().stdout).not.toContain(address);
    expect(io.publicOutput().stdout).not.toContain(root);
  });

  it("rejects malformed, changed and symlinked config before creating evidence", async () => {
    const { root, config, marker, address } = await setup();
    await writeFile(config, JSON.stringify({ schemaVersion: "tvdoctor.public-route-health-config/v1",
      baseUrl: address, path: "/private-recovery", heading: marker,
      expectedMainTextSha256: "not-a-sha" }));
    const invoke = async (path: string) => {
      const io = harness();
      const code = await runCli(["route-health", "capture", "--config", path,
        "--authorized", "--output", join(root, "output"), "--json"], io.context);
      expect(code).toBe(2);
      expect(JSON.parse(io.publicOutput().stdout)).toMatchObject({
        status: "INCONCLUSIVE", reason: "invalid-public-route-config", exitCode: 2,
      });
      expect(io.publicOutput().stdout).not.toContain(marker);
      expect(io.publicOutput().stdout).not.toContain(address);
    };
    await invoke(config);
    const link = join(root, "link.json");
    try {
      await symlink(config, link, "file");
      await invoke(link);
    } catch (error) {
      // Windows accounts without developer mode or symlink privileges cannot
      // construct this adversarial fixture. The positive lstat path still
      // fails closed whenever the OS permits an actual symlink.
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    expect(await readFile(config, "utf8")).toContain("not-a-sha");
  });
});
