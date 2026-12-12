import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// Keep test temp files repo-local: OS temp cleaners that wipe %TEMP% mid-run
// otherwise break Chromium launches en masse. Set TVDOCTOR_TEST_TMP=system
// to keep the OS temp directory.
if (process.env["TVDOCTOR_TEST_TMP"] !== "system") {
  const testTmp = resolve(dirname(fileURLToPath(import.meta.url)), ".tmp/vitest-tmp");
  mkdirSync(testTmp, { recursive: true });
  process.env["TEMP"] = testTmp;
  process.env["TMP"] = testTmp;
}

export default defineConfig({
  test: { include: ["packages/*/test/**/*.test.ts"] },
});
