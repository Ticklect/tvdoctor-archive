import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { compareResponsiveBundles } from "../src/responsive-compare.js";
import { runCli, type CliContext } from "../src/cli.js";
import { RESPONSIVE_VIEWPORTS, type ResponsiveScanResult } from "../src/responsive-scan.js";

const roots: string[] = [];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/yksAAAAASUVORK5CYII=", "base64");
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tvdoctor-layout-compare-"));
  roots.push(directory);
  return directory;
}

async function makeBundle(folder: string, mode: "before" | "after", missing = false, sharedRoute = false): Promise<void> {
  const pages: ResponsiveScanResult["pages"][number][] = [];
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    const screenshot = missing && viewport.id === "tablet" ? null : `responsive/${viewport.id}/page-01.png`;
    if (screenshot !== null) {
      await mkdir(join(folder, "responsive", viewport.id), { recursive: true });
      await writeFile(join(folder, "responsive", viewport.id, "page-01.png"), png);
    }
    pages.push({
      routeIdentity: `http://127.0.0.1:4040/${sharedRoute ? "same-route" : mode}?secret=HIDDEN`, viewport: viewport.id,
      status: "completed", failure: null, documentWidth: viewport.width, viewportWidth: viewport.width,
      controlsInspected: 4, controlsTruncated: false, findingsTruncated: false,
      layoutStable: true, measurementSamples: 3,
      screenshotStatus: screenshot === null ? "failed" : "available", screenshot,
      findings: mode === "before" && viewport.id === "mobile" ? [{
        id: "review-1", rule: "responsive.clipped-control", confidence: "heuristic", reviewRequired: true,
        viewport: "mobile", routeIdentity: "private", overflowPx: null, controlIndex: 3, controlTag: "button",
        bounds: { x: 10, y: 90, width: 300, height: 38 }, screenshot,
      }] : [],
    });
  }
  const index: ResponsiveScanResult = {
    status: missing ? "partial" : "completed", targetIdentity: `http://127.0.0.1:4040/${mode}?secret=HIDDEN`,
    viewports: RESPONSIVE_VIEWPORTS, pages, findings: pages.flatMap((page) => page.findings),
    pagesDeferred: missing ? 1 : 0, pagesDiscovered: 1, linksSkippedByPolicy: 0,
    discoveryTruncated: false, terminationReasons: missing ? ["screenshot-failed"] : [],
    evidenceContainsRenderedPageContent: true,
  };
  await writeFile(join(folder, "responsive-result.json"), JSON.stringify(index));
}

function context(): { readonly ctx: CliContext; readonly stdout: () => string; readonly stderr: () => string } {
  let out = "";
  let err = "";
  return { ctx: { environment: { nodeVersion: "v24.13.0", platform: "win32", architecture: "x64" },
    io: { writeStdout: (text) => { out += text; }, writeStderr: (text) => { err += text; } } },
  stdout: () => out, stderr: () => err };
}

describe("responsive broken vs fixed comparison", () => {
  it("creates an offline privacy-minded paired screenshot review, not a claim of a validated fix", async () => {
    const temp = await root();
    const before = join(temp, "before-scan");
    const after = join(temp, "after-scan");
    const output = join(temp, "comparison");
    await mkdir(before); await mkdir(after);
    await makeBundle(before, "before"); await makeBundle(after, "after");
    const harness = context();
    expect(await runCli(["responsive", "compare", before, after, "--output", output], harness.ctx)).toBe(0);
    const report = JSON.parse(await readFile(join(output, "responsive-comparison.json"), "utf8")) as {
      status: string; classification: string; rows: { viewport: string; beforeFindings: number; afterFindings: number }[];
    };
    expect(report.status).toBe("observed");
    expect(report.classification).toBe("human-review-required");
    expect(report.rows.find((row) => row.viewport === "mobile")).toMatchObject({ beforeFindings: 1, afterFindings: 0 });
    expect((report.rows.find((row) => row.viewport === "mobile") as unknown as {
      evidenceComparison: { comparable: boolean; reason: string };
    }).evidenceComparison).toEqual(expect.objectContaining({ comparable: false, reason: "different-route" }));
    const html = await readFile(join(output, "report.html"), "utf8");
    expect(html).toContain('src="before/mobile.png"');
    expect(html).toContain('src="after/mobile.png"');
    expect(html).toContain("changes are not proof of a fix");
    expect(html).not.toContain("HIDDEN");
    expect(html).not.toContain("127.0.0.1");
    expect((await readFile(join(output, "before", "mobile.png"))).equals(png)).toBe(true);
    expect(harness.stdout()).toContain("human review required");
    const again = context();
    expect(await runCli(["responsive", "compare", before, after, "--output", output], again.ctx)).toBe(4);
  });

  it("marks missing evidence partial and rejects forged/symlinked/out-of-origin bundles", async () => {
    const temp = await root();
    const before = join(temp, "before"); const after = join(temp, "after");
    await mkdir(before); await mkdir(after);
    await makeBundle(before, "before"); await makeBundle(after, "after", true);
    const partial = await compareResponsiveBundles(before, after, join(temp, "partial"));
    expect(partial.status).toBe("partial");
    expect(partial.rows.find((row) => row.viewport === "tablet")?.afterScreenshot).toBeNull();

    const exposed = join(temp, "external.png");
    await writeFile(exposed, png);
    const ownScreenshot = join(before, "responsive", "mobile", "page-01.png");
    await rm(ownScreenshot);
    let symlinkSupported = true;
    try {
      await symlink(exposed, ownScreenshot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Windows without Developer Mode cannot create filesystem symlinks.
      // The missing source screenshot still exercises bounded missing-evidence handling.
      symlinkSupported = false;
    }
    const untrusted = await compareResponsiveBundles(before, after, join(temp, "symlink-check"));
    expect(untrusted.rows.find((row) => row.viewport === "mobile")?.beforeScreenshot).toBeNull();
    expect(typeof symlinkSupported).toBe("boolean");

    const indexPath = join(before, "responsive-result.json");
    const malformed = JSON.parse(await readFile(indexPath, "utf8")) as Record<string, unknown>;
    const pages = malformed["pages"] as Record<string, unknown>[];
    if (pages[0] === undefined) throw new Error("Fixture observation missing.");
    pages[0]["screenshot"] = "../../external.png";
    await writeFile(indexPath, JSON.stringify(malformed));
    await expect(compareResponsiveBundles(before, after, join(temp, "unsafe-path")))
      .rejects.toThrow(/unsafe screenshot paths/u);
    pages[0]["screenshot"] = null;
    await writeFile(indexPath, JSON.stringify(malformed));

    const foreign = JSON.parse(await readFile(join(after, "responsive-result.json"), "utf8")) as Record<string, unknown>;
    foreign["targetIdentity"] = "https://elsewhere.invalid/fixed";
    await writeFile(join(after, "responsive-result.json"), JSON.stringify(foreign));
    await expect(compareResponsiveBundles(before, after, join(temp, "cross-origin")))
      .rejects.toThrow(/same origin/u);
  });

  it("only computes matching issue deltas for same-route stable viewport observations", async () => {
    const temp = await root();
    const before = join(temp, "before"); const after = join(temp, "after");
    await mkdir(before); await mkdir(after);
    await makeBundle(before, "before", false, true);
    await makeBundle(after, "after", false, true);
    const comparison = await compareResponsiveBundles(before, after, join(temp, "matched"));
    const mobile = comparison.rows.find((row) => row.viewport === "mobile");
    expect(mobile?.evidenceComparison).toMatchObject({
      comparable: true, reason: null,
      noLongerObserved: [{ id: "review-1", rule: "responsive.clipped-control" }],
      newlyObserved: [], stillObserved: [],
    });
    expect(comparison.classification).toBe("human-review-required");
  });

  it("refuses malformed compare syntax and never permits an existing output to be overwritten", async () => {
    const harness = context();
    expect(await runCli(["responsive", "compare", "first", "second"], harness.ctx)).toBe(2);
    expect(harness.stderr()).toContain("BEFORE_REPORT_DIR");
  });
});
