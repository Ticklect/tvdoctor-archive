import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { describe, expect, it } from "vitest";
import { createNodeAuditOperation } from "../src/node-audit.js";

describe("failed authenticated journey diagnostics", () => {
  it("emits a bounded actionable category with no journey, page or application-authored detail", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-auth-journey-failed-"));
    try {
      const path = join(root, "approved-journey.json");
      await writeFile(path, JSON.stringify({ schemaVersion: "tvdoctor.journey/v1",
        name: "Private account", steps: [{ action: "press", key: "TAB" }] }));
      let closeCount = 0;
      const run = createNodeAuditOperation({ createDriver: () => ({
        launch: async () => undefined,
        press: async () => { throw new Error("PRIVATE_SECRET_AND_URL_should_never_be_logged"); },
        close: async () => { closeCount += 1; },
      }) as unknown as PlaywrightWebDriver });
      const result = await run({ target: "https://example.test/private", packs: [],
        mode: "quick", searchQuery: "N", journeyPath: path,
        outputPath: join(root, "bundle") });
      expect(result.status).toBe("failed");
      expect(result.issueCount).toBe(0);
      const debug = JSON.parse(await readFile(join(root, "bundle", "failure-debug.json"), "utf8")) as {
        readonly code: string; readonly summary: string;
      };
      expect(debug.code).toBe("authentication-journey-failed");
      expect(debug.summary).toContain("approved login journey");
      const all = result.details.join(" ") + JSON.stringify(debug)
        + await readFile(join(root, "bundle", "report.json"), "utf8");
      expect(all).not.toContain("PRIVATE_SECRET_AND_URL");
      expect(all).not.toContain(path);
      expect(closeCount).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
