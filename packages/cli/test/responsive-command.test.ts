import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT_CODES, runCli, type CliContext } from "../src/cli.js";
import {
  parseResponsiveArguments,
  renderResponsiveReport,
  runResponsiveCommand,
} from "../src/responsive-command.js";
import { RESPONSIVE_VIEWPORTS, type ResponsiveScanResult } from "../src/responsive-scan.js";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function dest(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-command-"));
  roots.push(root);
  return join(root, "audit");
}

function harness(signal?: AbortSignal): { readonly context: CliContext; readonly stdout: () => string; readonly stderr: () => string } {
  let stdout = "";
  let stderr = "";
  return {
    context: {
      environment: { nodeVersion: "v24.13.0", platform: "win32", architecture: "x64" },
      io: { writeStdout: (text) => { stdout += text; }, writeStderr: (text) => { stderr += text; } },
      ...(signal === undefined ? {} : { signal }),
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function mockResult(status: ResponsiveScanResult["status"]): ResponsiveScanResult {
  return {
    status,
    targetIdentity: "https://example.test/path?token=UNSAFE-SECRET",
    viewports: RESPONSIVE_VIEWPORTS,
    pagesDiscovered: 2,
    pagesDeferred: 1,
    linksSkippedByPolicy: 2,
    discoveryTruncated: true,
    pages: [{
      routeIdentity: "https://example.test/private/account?pw=SECRET",
      viewport: "mobile",
      status: "partial",
      failure: "deadline-exceeded",
      documentWidth: 730,
      viewportWidth: 390,
      controlsInspected: 700,
      controlsTruncated: true,
      findingsTruncated: false,
      screenshotStatus: "available",
      screenshot: "responsive/mobile/page-01.png",
      findings: [{
        id: "responsive-1234",
        rule: "responsive.document-overflow",
        confidence: "heuristic",
        reviewRequired: true,
        viewport: "mobile",
        routeIdentity: "https://example.test/private/account?pw=SECRET",
        overflowPx: 340,
        controlIndex: null,
        controlTag: null,
        bounds: null,
        screenshot: "responsive/mobile/page-01.png",
      }],
    }],
    findings: [{
      id: "responsive-1234",
      rule: "responsive.document-overflow",
      confidence: "heuristic",
      reviewRequired: true,
      viewport: "mobile",
      routeIdentity: "https://example.test/private/account?pw=SECRET",
      overflowPx: 340,
      controlIndex: null,
      controlTag: null,
      bounds: null,
      screenshot: "responsive/mobile/page-01.png",
    }],
    terminationReasons: status === "cancelled" ? ["cancelled"] : ["deadline-exceeded", "page-limit"],
    evidenceContainsRenderedPageContent: true,
  };
}

describe("responsive command", () => {
  it("validates arguments and keeps mode/page ceilings bounded", () => {
    expect(parseResponsiveArguments(["https://example.test"]))
      .toMatchObject({ mode: "standard", maxPages: 3 });
    expect(parseResponsiveArguments(["https://example.test", "--mode", "deep", "--max-pages", "12"]))
      .toMatchObject({ mode: "deep", maxPages: 12 });
    expect(parseResponsiveArguments(["https://example.test", "--capture-comparison-evidence"]))
      .toMatchObject({ captureComparisonEvidence: true });
    for (const args of [
      [], ["not a URL"], ["javascript:alert(1)"], ["file:///tmp/test"],
      ["https://u:p@example.test"], ["https://example.test", "https://another.test"],
      ["https://example.test", "--max-pages", "0"],
      ["https://example.test", "--max-pages", "13"],
      ["https://example.test", "--max-pages", "1e2"],
      ["https://example.test", "--mode", "mega"],
      ["https://example.test", "--input", "keyboard"],
      ["https://example.test", "--output"],
      ["https://example.test", "--mode", "quick", "--mode", "deep"],
      ["https://example.test", "--capture-comparison-evidence", "--capture-comparison-evidence"],
    ]) {
      expect(typeof parseResponsiveArguments(args), args.join(" ")).toBe("string");
    }
  });

  it("persists partial status and shareable overview without embedding page or URL secrets", async () => {
    const root = await dest();
    const h = harness();
    const spy = vi.fn(async () => mockResult("partial"));
    const code = await runResponsiveCommand(["https://example.test/?secret=PASSWORD", "--mode", "quick",
      "--max-pages", "2", "--output", root], h.context, spy);
    expect(code).toBe(EXIT_CODES.inconclusive);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      maxPages: 2, maxDurationMs: 30_000, maxElementsPerPage: 1_000, maxFindingsPerPage: 12,
      outputDirectory: root,
    }));
    const index = JSON.parse(await readFile(join(root, "responsive-result.json"), "utf8")) as ResponsiveScanResult;
    expect(index.status).toBe("partial");
    expect(index.findings).toHaveLength(1);
    const html = await readFile(join(root, "report.html"), "utf8");
    expect(html).toContain("Partial · coverage incomplete");
    expect(html).toContain("Document exceeds viewport by 340px");
    expect(html).toContain("responsive/mobile/page-01.png");
    expect(html).toContain("Heuristic · review required");
    for (const secret of ["PASSWORD", "UNSAFE-SECRET", "SECRET", "/private/account", "https://example.test"]) {
      expect(html).not.toContain(secret);
    }
    expect(h.stdout()).toContain("Responsive status: PARTIAL");
    expect(h.stderr()).toBe("");
  });

  it("wires opt-in screenshot capture for clean before/after evidence", async () => {
    const directory = await dest();
    const h = harness();
    const spy = vi.fn(async () => mockResult("completed"));
    expect(await runResponsiveCommand(["https://example.test", "--max-pages", "1",
      "--capture-comparison-evidence", "--output", directory], h.context, spy)).toBe(0);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      captureComparisonEvidence: true, maxPages: 1,
    }));
  });

  it("persists cancellation and never presents a clean result", async () => {
    const root = await dest();
    const abort = new AbortController();
    abort.abort();
    const h = harness(abort.signal);
    const code = await runResponsiveCommand(["https://example.test", "--output", root], h.context,
      async (request) => {
        expect(request.signal?.aborted).toBe(true);
        return mockResult("cancelled");
      });
    expect(code).toBe(EXIT_CODES.inconclusive);
    expect((await readFile(join(root, "report.html"), "utf8"))).toContain("Cancelled · coverage incomplete");
    expect(JSON.parse(await readFile(join(root, "responsive-result.json"), "utf8"))).toMatchObject({ status: "cancelled" });
  });

  it("renders completed observations as coverage, not a defect-free certification", async () => {
    const root = await dest();
    const h = harness();
    const report = { ...mockResult("completed"), pagesDeferred: 0, discoveryTruncated: false, terminationReasons: [] } as const;
    expect(await runResponsiveCommand(["https://example.test", "--mode", "deep", "--output", root],
      h.context, async (request) => {
        expect(request.maxDurationMs).toBe(120_000);
        expect(request.maxElementsPerPage).toBe(5_000);
        return report;
      })).toBe(EXIT_CODES.success);
    const html = await readFile(join(root, "report.html"), "utf8");
    expect(html).toContain("Observed frontier complete");
    expect(html).toContain("review-only");
    expect(html).not.toContain("Passed");
  });

  it("preserves existing output and writes a failure overview when execution rejects", async () => {
    const root = await dest();
    await mkdir(root);
    await writeFile(join(root, "keep.txt"), "keep", "utf8");
    const h = harness();
    const scanner = vi.fn(async () => mockResult("completed"));
    expect(await runResponsiveCommand(["https://example.test", "--output", root], h.context, scanner))
      .toBe(EXIT_CODES.executionError);
    expect(scanner).not.toHaveBeenCalled();
    expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("keep");

    const fresh = await dest();
    expect(await runResponsiveCommand(["https://example.test", "--output", fresh], h.context,
      async () => { throw new Error("PRIVATE-CANARY\nsecret details"); }))
      .toBe(EXIT_CODES.executionError);
    const failed = JSON.parse(await readFile(join(fresh, "responsive-failure.json"), "utf8")) as { status: string };
    expect(failed.status).toBe("failed");
    expect(await readFile(join(fresh, "report.html"), "utf8")).toContain("No coverage or clean result is claimed");
  });

  it("executes the actual source CLI in Chromium and writes screenshot evidence on a broken viewport", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}.row{width:750px;height:80px;background:#ddd}</style></head>
        <body><h1>SECRET-HEADING-NO-EXPORT</h1><div class="row">Wider than mobile viewport</div></body></html>`);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("fixture address unavailable");
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const root = await dest();
    const h = harness();
    const exit = await runCli(["responsive", `${origin}/?token=SECRET-QUERY`, "--max-pages", "1",
      "--mode", "quick", "--output", root], h.context);
    expect(exit).toBe(EXIT_CODES.success);
    const result = JSON.parse(await readFile(join(root, "responsive-result.json"), "utf8")) as ResponsiveScanResult;
    expect(result.status).toBe("completed");
    expect(result.pages).toHaveLength(3);
    expect(result.findings.some((finding) => finding.rule === "responsive.document-overflow"
      && finding.viewport === "mobile")).toBe(true);
    const overview = await readFile(join(root, "report.html"), "utf8");
    expect(overview).toContain("responsive/mobile/page-01.png");
    expect(overview).not.toContain("SECRET-HEADING-NO-EXPORT");
    expect(overview).not.toContain("SECRET-QUERY");
    expect(overview).not.toContain(origin);
  }, 45_000);

  it("provides command-specific help through both direct command and root help dispatch", async () => {
    for (const args of [["responsive", "--help"], ["help", "responsive"]]) {
      const h = harness();
      expect(await runCli(args, h.context)).toBe(EXIT_CODES.success);
      expect(h.stdout()).toContain("uiproof responsive URL");
    }
    const rendered = renderResponsiveReport(mockResult("partial"), "quick");
    expect(rendered).not.toContain("SECRET");
  });
});
