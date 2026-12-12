import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELP_TEXT, runCli, type CliContext } from "../src/cli.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

function harness(): { context: CliContext; printed: () => string } {
  let printed = "";
  const context: CliContext = {
    environment: { nodeVersion: process.version, platform: process.platform,
      architecture: process.arch },
    io: { writeStdout: (value) => { printed += value; },
      writeStderr: (value) => { printed += value; } },
  };
  return { context, printed: () => printed };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-spa-route-cli-"));
  roots.push(root);
  const config = join(root, "private-spa-config.json");
  const secret = "PRIVATE_HEALTHY_TEXT_9821";
  const address = "http://127.0.0.1:46297/";
  await writeFile(config, JSON.stringify({
    schemaVersion: "tvdoctor.spa-route-health-config/v1",
    baseUrl: address, sourcePath: "/workspace", destinationPath: "/library",
    linkName: "Open private library", heading: secret,
    expectedMainTextSha256: createHash("sha256").update(secret).digest("hex"),
  }));
  return { root, config, secret, address };
}

describe("public SPA route health command", () => {
  it("is discoverable via public CLI and explicitly distinguishes standalone verification from acceptance", async () => {
    expect(HELP_TEXT).toContain("spa-route-health capture");
    const h = harness();
    expect(await runCli(["help", "spa-route-health"], h.context)).toBe(0);
    expect(h.printed()).toContain("Accept separately runs public");
    expect(h.printed()).toContain("HTTP 200");
    const h2 = harness();
    expect(await runCli(["spa-route-health", "--help"], h2.context)).toBe(0);
    expect(h2.printed()).toContain("--original ORIGINAL.json");
  });

  it.each([
    ["missing authorization", ["capture", "--config", "{config}", "--output", "{output}"]],
    ["duplicate authorization", ["capture", "--config", "{config}", "--authorized", "--authorized", "--output", "{output}"]],
    ["missing verify sha", ["verify", "--config", "{config}", "--original", "{original}", "--authorized", "--output", "{output}"]],
    ["invalid verification sha", ["verify", "--config", "{config}", "--original", "{original}", "--sha256", "aa", "--authorized", "--output", "{output}"]],
    ["unknown flag", ["capture", "--config", "{config}", "--target", "https://example.com", "--authorized", "--output", "{output}"]],
  ] as const)("fails closed on %s and never leaks private authored text", async (_label, argv) => {
    const { root, config, secret, address } = await fixture();
    const h = harness();
    const args = argv.map((item) => item.replaceAll("{config}", config)
      .replaceAll("{output}", join(root, "output"))
      .replaceAll("{original}", join(root, "original.json")));
    expect(await runCli(["spa-route-health", ...args, "--json"], h.context)).toBe(2);
    expect(JSON.parse(h.printed())).toMatchObject({
      schemaVersion: "tvdoctor.spa-route-health-command/v1", status: "INCONCLUSIVE",
      exitCode: 2, shouldFail: true, regressionChecked: false,
    });
    expect(h.printed()).not.toContain(secret);
    expect(h.printed()).not.toContain(address);
    expect(h.printed()).not.toContain(root);
  });

  it("rejects bad authored digest, unknown fields and symlinked config without opening a browser", async () => {
    const { root, config, secret, address } = await fixture();
    const invalid = { schemaVersion: "tvdoctor.spa-route-health-config/v1",
      baseUrl: address, sourcePath: "/workspace", destinationPath: "/library",
      linkName: "Open private library", heading: secret,
      expectedMainTextSha256: "corrupted", unauthorizedExtraField: "secrets" };
    await writeFile(config, JSON.stringify(invalid));
    const invoke = async (path: string) => {
      const h = harness();
      expect(await runCli(["spa-route-health", "capture", "--config", path,
        "--authorized", "--output", join(root, "output"), "--json"], h.context)).toBe(2);
      expect(JSON.parse(h.printed())).toMatchObject({
        status: "INCONCLUSIVE", reason: "invalid-spa-route-health-config",
      });
      expect(h.printed()).not.toContain(secret);
      expect(h.printed()).not.toContain(address);
    };
    await invoke(config);
    const symlinkFile = join(root, "link.json");
    try { await symlink(config, symlinkFile, "file"); await invoke(symlinkFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error; }
    expect(await readFile(config, "utf8")).toContain("corrupted");
  });
});
