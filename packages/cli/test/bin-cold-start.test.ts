import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// Pin the existing public entrypoint's exact stdout/stderr/exit behavior. The
// binary is built before this test; all commands below are browser-free.
const entrypoint = join(dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");
const mcpEntrypoint = new URL("../dist/mcp-bin.js", import.meta.url).href;

const cases: readonly {
  readonly name: string;
  readonly args: readonly string[];
  readonly code: number;
  readonly fingerprint: string;
}[] = [
  // Pin intentional public QA, independent batch fix verification, handoff and project commands;
  // all other fresh-process behaviors remain unchanged.
  { name: "global help", args: ["--help"], code: 0, fingerprint: "bf9c258518732cf3b88f75a8bbc41553bc4c49635095e746179a77b1975ac7ca" },
  { name: "version", args: ["--version"], code: 0, fingerprint: "7dc2b3b35903b9f8c3fd6484b5e2fbfb85f9100f64f3730eb13cb81c1712e0c6" },
  { name: "subcommand help", args: ["help", "test"], code: 0, fingerprint: "66a0f931e9bc7219a5188c9ffb8f9ec712c0cf36d87b731f07f9dea507e3271a" },
  { name: "local UI help", args: ["ui", "--help"], code: 0, fingerprint: "dd21d6af2fa0d55ac045f339f7cb3170b24b33db1730916556d4a97cde611c76" },
  { name: "local UI short help", args: ["ui", "-h"], code: 0, fingerprint: "dd21d6af2fa0d55ac045f339f7cb3170b24b33db1730916556d4a97cde611c76" },
  { name: "privacy", args: ["privacy"], code: 0, fingerprint: "369b4dc563ef803082e39c432e9731fa150ec9da96f3ea10404329e5bb6e08b2" },
  { name: "unknown command", args: ["not-a-real-tvdoctor-command"], code: 2, fingerprint: "06162ecbab65b887444522656c6f53743df8a6aed3c335bdd3fffde69f1731dc" },
];

describe("cold CLI entrypoint output parity", () => {
  for (const { name, args, code, fingerprint } of cases) {
    it(`preserves ${name} in a fresh Node process`, () => {
      const child = spawnSync(process.execPath, [entrypoint, ...args], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(code);
      if (name === "global help") {
        expect(child.stdout).toContain("UIProof — UI debugging for coding agents");
        expect(child.stdout).toContain("tvdoctor-mcp");
        expect(child.stdout).toContain("node packages/cli/dist/mcp-bin.js");
        expect(child.stdout).toContain("check URL");
        expect(child.stdout).toContain("findings --report");
        expect(child.stdout).toContain("verify-fix");
        expect(child.stdout).toContain("project-verify");
        expect(child.stdout).toContain("project-accept --config");
        expect(child.stdout).toContain("handoff");
        expect(child.stdout).toContain("qa URL");
        expect(child.stdout).toContain("qa-verify --original");
        expect(child.stdout).toContain("qa-accept --original");
        expect(child.stdout).toContain("replay");
        expect(child.stdout).toContain("baseline");
      }
      expect(createHash("sha256")
        .update(JSON.stringify({ code: child.status, stdout: child.stdout, stderr: child.stderr }))
        .digest("hex")).toBe(fingerprint);
    });
  }

  it("keeps UI invalid-port argument errors and exit code", () => {
    const child = spawnSync(process.execPath, [entrypoint, "ui", "--port", "bogus"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(2);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe("Usage: uiproof ui [--port PORT] (0–65535)\n");
  });

  it("serves MCP discovery before loading scan and report operations", () => {
    const hook = `
      export async function resolve(specifier, context, next) {
        if (["./cli.js", "./node-replay.js", "./node-triage.js", "./spa-journey.js",
          "./journey.js", "./site-scan.js", "./node-verify-modal-evidence.js",
          "@tvdoctor/core", "@tvdoctor/driver-web", "@tvdoctor/driver-android",
          "playwright", "playwright-core"].includes(specifier)) {
          throw new Error("Loaded during MCP discovery: " + specifier);
        }
        return next(specifier, context);
      }
    `;
    const source = `
      import { register } from "node:module";
      register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hook)}`)});
      await import(${JSON.stringify(mcpEntrypoint)});
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
      input: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ].map((message) => JSON.stringify(message)).join("\n") + "\n",
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    const [init, list] = child.stdout.trim().split("\n").map((message) => JSON.parse(message) as unknown);
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26" } });
    expect(list).toMatchObject({ id: 2, result: { tools: expect.arrayContaining([
      expect.objectContaining({ name: "tvdoctor_scan" }),
      expect.objectContaining({ name: "tvdoctor_verify_fix" }),
    ]) } });
  });

  it("answers offline help/version/privacy without loading the CLI runtime", () => {
    const hook = `
      export async function resolve(specifier, context, next) {
        if (["./cli.js", "./node-triage.js", "./responsive-scan.js", "./site-scan.js",
          "@tvdoctor/core", "@tvdoctor/driver-web", "@tvdoctor/driver-android",
          "playwright", "playwright-core"].includes(specifier)) {
          throw new Error("Loaded during offline CLI: " + specifier);
        }
        return next(specifier, context);
      }
    `;
    const binUrl = pathToFileURL(entrypoint).href;
    const runOffline = (argv: readonly string[]) => {
      const source = `
        import { register } from "node:module";
        register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hook)}`)});
        process.argv = [process.argv[0], ${JSON.stringify(binUrl)}, ...${JSON.stringify(argv)}];
        await import(${JSON.stringify(binUrl)});
      `;
      return spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
    };
    const help = runOffline(["--help"]);
    expect(help.error).toBeUndefined();
    expect(help.stderr).toBe("");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("UIProof — UI debugging for coding agents");

    const version = runOffline(["--version"]);
    expect(version.stderr).toBe("");
    expect(version.status).toBe(0);
    expect(version.stdout).toMatch(/^uiproof \d+\.\d+\.\d+\n$/u);

    const privacy = runOffline(["privacy"]);
    expect(privacy.stderr).toBe("");
    expect(privacy.status).toBe(0);
    expect(privacy.stdout).toContain("UIProof privacy");

    const topicHelp = runOffline(["help", "scan"]);
    expect(topicHelp.stderr).toBe("");
    expect(topicHelp.status).toBe(0);
    expect(topicHelp.stdout).toContain("uiproof scan");

    const unknown = runOffline(["not-a-real-tvdoctor-command"]);
    expect(unknown.stderr).toContain("unknown command: not-a-real-tvdoctor-command");
    expect(unknown.status).toBe(2);

    const privacyArgs = runOffline(["privacy", "extra"]);
    expect(privacyArgs.stderr).toContain("privacy does not accept arguments");
    expect(privacyArgs.status).toBe(2);
  });
});
