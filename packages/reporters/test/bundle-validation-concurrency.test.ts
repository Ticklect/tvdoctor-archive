import { describe, expect, it } from "vitest";
import { buildTVDoctorReportV1, writeReportBundle, type ArtifactStore } from "../src/index.js";
import { sampleReportInput } from "./sample.js";

describe("bundle validation concurrency", () => {
  it("bounds simultaneous checks, reports the earliest failure and publishes nothing", async () => {
    const input = sampleReportInput();
    const runArtifacts = Array.from({ length: 17 }, (_, index) => ({
      id: `run:fixture-${index}`,
      kind: "report" as const,
      status: "available" as const,
      path: `evidence/fixture-${index}.bin`,
      mediaType: "application/octet-stream",
      byteLength: 1,
      sha256: "a".repeat(64),
    }));
    const report = buildTVDoctorReportV1({ ...input, artifacts: [...input.artifacts ?? [], ...runArtifacts] });
    const completed: string[] = [];
    let active = 0;
    let peak = 0;
    let published = false;
    const store = {
      async verifyAvailableArtifact(artifact: { id: string }) {
        active += 1;
        peak = Math.max(peak, active);
        // A later validation fails first; reported failure must still follow report order.
        await new Promise((resolve) => setTimeout(resolve, artifact.id === "run:fixture-0" ? 12 : 1));
        active -= 1;
        completed.push(artifact.id);
        if (artifact.id === "run:fixture-0" || artifact.id === "run:fixture-1") {
          throw new Error(`Invalid artifact ${artifact.id}`);
        }
      },
      async prepareReportBundleWrite() { published = true; },
      async writeBundleFile() { published = true; return "unexpected"; },
    } as unknown as ArtifactStore;

    await expect(writeReportBundle(store, report)).rejects.toThrow("Invalid artifact run:fixture-0");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(completed).toContain("run:fixture-1");
    expect(published).toBe(false);
  });
});
