import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { windowsShimCommand } from "./windows-shim-command.mjs";

test("quotes installed Windows npm shims and their path-containing arguments", async () => {
  if (process.platform !== "win32") return;
  const directory = await mkdtemp(path.join(tmpdir(), "tvdoctor shim with spaces "));
  try {
    const shim = path.join(directory, "tvdoctor.cmd");
    await writeFile(shim, "@echo off\r\necho OK:%~1:%~2\r\n", "utf8");
    const command = windowsShimCommand(shim, ["--report", path.join(directory, "report.json")]);
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command], {
      windowsVerbatimArguments: true, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `OK:--report:${path.join(directory, "report.json")}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects Windows cmd expansion and metacharacter inputs before running a shim", () => {
  for (const value of ['"abc"', "%USERNAME%", "x&whoami", "x|more", "abc\r\nwhoami", "^escape"]) {
    assert.throws(() => windowsShimCommand("C:\\valid\\tvdoctor.cmd", [value]), TypeError);
  }
});
