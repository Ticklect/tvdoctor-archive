import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  REPLAY_SCHEMA_VERSION,
  REPORT_SCHEMA_VERSION_V1,
  parseTVDoctorReportJson,
  type RemotePressStep,
  type TVDoctorIssue,
  type TVDoctorReplayV1,
  type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { runCli, EXIT_CODES } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { exportPlaywrightTest } from "../src/playwright-test-export.js";
import { JOURNEY_HASH_ENVIRONMENT_KEY } from "../src/journey.js";
import { REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY } from "../src/node-audit-contracts.js";

const ISSUE_ID = "TVDOCTOR-NAV-MODAL42";
const target = "https://example.test/keyboard/modal";
const reliabilityRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/reliability-keyboard");
const reliabilityV2Root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/reliability-keyboard-v2");
const playwrightCli = join(dirname(createRequire(import.meta.url).resolve("playwright")), "cli.js");

function makeReport(): TVDoctorReportV1 {
  const sequence = [
    { key: "RIGHT" as const, repeat: 2 },
    { key: "SHIFT_TAB" as const, repeat: 1 },
    { key: "TAB" as const, repeat: 1 },
  ];
  const transition = {
    fromElement: "dialog-confirm",
    action: "TAB" as const,
    expectedElement: "dialog",
    observedElement: "page-link",
  };
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: {
      id: "run-export-playwright",
      tvdoctorVersion: "0.1.0",
      mode: "deep",
      status: "completed",
      startedAt: "2026-10-11T18:00:00.000Z",
      completedAt: "2026-10-11T18:01:00.000Z",
      durationMs: 60_000,
    },
    target: {
      name: "Modal test",
      platform: "web",
      location: target,
      environment: { browser: "chromium", inputMode: "keyboard" },
    },
    coverage: {
      screenStatesDiscovered: 3,
      focusStatesDiscovered: 6,
      transitionsTested: 5,
      actionsSent: 8,
      capabilitiesObserved: ["remote-input", "ui-tree"],
      packs: [{ pack: "navigation", status: "completed" }],
      budget: {
        maxActions: 100,
        maxStates: 100,
        maxDepth: 10,
        maxDurationMs: 60_000,
        maxRepetitiveItems: null,
        exhausted: [],
      },
    },
    issues: [{
      id: ISSUE_ID,
      rule: "keyboard.modal-focus-escape",
      title: "Modal focus escapes on Tab",
      description: "Focus moved beyond the still-open modal",
      severity: "high",
      confidence: "deterministic",
      pack: "navigation",
      screen: "modal",
      expected: "Focus stays inside dialog",
      observed: "Focus on page link",
      transition,
      evidence: [],
      reproduction: {
        status: "available",
        resetStrategy: "reload",
        originalSequence: sequence,
        minimizedSequence: null,
        confidence: "deterministic",
        artifact: null,
      },
    }],
    artifacts: [],
    replays: [{
      schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${ISSUE_ID}`,
      issueId: ISSUE_ID,
      reset: { strategy: "reload" },
      steps: sequence,
      assertion: { type: "transition", ...transition },
    }],
  };
}

async function fixture(report: unknown = makeReport()) {
  const folder = await mkdtemp(join(tmpdir(), "tvdoctor-export-test-"));
  const reportPath = join(folder, "report.json");
  const outputPath = join(folder, "navigation.spec.js");
  await writeFile(reportPath, JSON.stringify(report));
  return { folder, reportPath, outputPath };
}

type Mutable<T> = T extends readonly (infer Element)[]
  ? Mutable<Element>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Mutable<T[Key]> }
    : T;

function mutate<T extends object>(value: T, update: (raw: Mutable<T>) => void): T {
  const clone = structuredClone(value) as Mutable<T>;
  update(clone);
  return clone as T;
}

function requiredIssue(report: Mutable<TVDoctorReportV1>): Mutable<TVDoctorIssue> {
  const issue = report.issues[0];
  if (issue === undefined) throw new Error("Test report has no issue.");
  return issue;
}

function requiredReplay(report: Mutable<TVDoctorReportV1>): Mutable<TVDoctorReplayV1> {
  const replay = report.replays[0];
  if (replay === undefined) throw new Error("Test report has no replay.");
  return replay;
}

function availableReproduction(report: Mutable<TVDoctorReportV1>) {
  const reproduction = requiredIssue(report).reproduction;
  if (reproduction.status !== "available") {
    throw new Error("Test issue has no available reproduction.");
  }
  return reproduction;
}

function requiredStep(steps: Mutable<RemotePressStep>[], index: number): Mutable<RemotePressStep> {
  const step = steps[index];
  if (step === undefined) throw new Error(`Test report is missing replay step ${String(index)}.`);
  return step;
}

async function controlledFixture() {
  const html = await readFile(join(reliabilityRoot, "fixture.html"), "utf8");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Expected local fixture HTTP port.");
  return {
    origin: `http://127.0.0.1:${String(bound.port)}`,
    close: async () => await new Promise<void>((done) => server.close(() => done())),
  };
}

async function controlledFixtureV2() {
  const apps = new Map(await Promise.all(["portal", "board", "account"].map(async (name) =>
    [name, await readFile(join(reliabilityV2Root, `${name}.html`), "utf8")] as const)));
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
    const app = apps.get(pathname.split("/")[1] ?? "");
    response.writeHead(app === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    response.end(app ?? "Not found");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Expected local v2 fixture HTTP port.");
  return {
    origin: `http://127.0.0.1:${String(bound.port)}`,
    requests,
    close: async () => await new Promise<void>((done) => server.close(() => done())),
  };
}

async function runGeneratedRegression(
  url: string,
  setupKeys: readonly RemotePressStep[] = [],
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const generatedFolder = await mkdtemp(join(reliabilityV2Root, ".generated-"));
  try {
    const input = mutate(makeReport(), (report) => {
      report.target.location = url;
      const replay = [...setupKeys, { key: "TAB" as const, repeat: 1 }];
      availableReproduction(report).originalSequence = replay;
      requiredReplay(report).steps = replay;
    });
    const { reportPath } = await fixture(input);
    const outputPath = join(generatedFolder, "regression.spec.js");
    await exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath });
    const configPath = join(generatedFolder, "playwright.config.cjs");
    await writeFile(configPath, [
      "module.exports = {",
      "  testDir: __dirname, testMatch: 'regression.spec.js',",
      "  workers: 1, reporter: 'line', timeout: 10000,",
      "  use: { headless: true },",
      "  outputDir: require('node:path').join(__dirname, '.playwright-results'),",
      "};",
    ].join("\n"));
    const result = await new Promise<{ readonly exitCode: number; readonly output: string }>((done, reject) => {
      const child = spawn(process.execPath, [playwrightCli, "test", "--config", configPath], {
        cwd: generatedFolder, windowsHide: true,
        env: { ...process.env, TVDOCTOR_AUTHORIZED_TARGET_URL: url },
      });
      let output = "";
      const append = (data: Buffer): void => { output += data.toString("utf8").slice(0, 10_000); };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.once("error", reject);
      child.once("close", (code) => done({ exitCode: code ?? -1, output }));
    });
    return result;
  } finally {
    await rm(generatedFolder, { recursive: true, force: true });
  }
}

describe("Playwright test export", () => {
  it("exports an ACTUAL completed CLI keyboard scan and proves broken/fixed against the exact same URL, while refusing a real partial scan", async () => {
    // Generated Playwright specs must live below this workspace so that the
    // real @playwright/test package resolves normally. Remove all artifacts
    // afterwards; the scanner report itself is never fabricated.
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".tvdoctor-e2e-real-keyboard-"));
    let repaired = false;
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      if (request.url !== "/modal") {
        response.writeHead(404).end("No route");
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local keyboard modal</title></head>
        <body><main><div role="dialog" aria-modal="true" aria-label="Help dialog" id="modal">
        <button id="modal-button" type="button">Modal control</button></div>
        <button id="outside-button" type="button">Background control</button></main>
        <script>
          ${repaired ? `document.addEventListener("keydown", (event) => {
            if (event.key === "Tab") {
              event.preventDefault();
              document.getElementById("modal-button").focus();
            }
          });` : ""}
          document.getElementById("modal-button").focus();
        </script></body></html>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Local scan server did not bind.");
    const url = `http://127.0.0.1:${String(address.port)}/modal`;
    const reportPath = join(root, "scan", "report.json");
    const outputPath = join(root, "generated.spec.js");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const cli = {
      environment: { nodeVersion: process.version, platform: process.platform, architecture: process.arch },
      io: {
        writeStdout(value: string) { stdout.push(value); },
        writeStderr(value: string) { stderr.push(value); },
      },
      operations: createNodeCliOperations(),
      terminalProgress: {
        isInteractive: true, update(message: string) { void message; /* no progress spam */ },
        finish() { /* no-op */ },
      },
    };
    try {
      // No test report is constructed: both CLI operations parse their own
      // real scanner-produced bundle and embedded replay, if any.
      const scanExit = await runCli([
        "scan", url, "--input", "keyboard", "--mode", "quick",
        "--max-actions", "40", "--max-states", "10", "--max-depth", "5",
        "--max-duration-ms", "45000", "--output", join(root, "scan"),
      ], cli);
      const raw = await readFile(reportPath, "utf8");
      const report = parseTVDoctorReportJson(raw);
      expect(report.schemaVersion).toBe(REPORT_SCHEMA_VERSION_V1);
      if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1) throw new Error("Source CLI did not save a V1 report.");
      expect(report.target.location).toBe(url);
      expect(report.target.environment["inputMode"]).toBe("keyboard");
      expect(report.coverage.actionsSent).toBeGreaterThan(0);
      expect(requests.some((path) => path === "/modal")).toBe(true);
      expect(requests.every((path) => path === "/modal" || path === "/favicon.ico")).toBe(true);
      const modalIssue = report.issues.find((entry) =>
        entry.rule === "keyboard.modal-focus-escape" && entry.confidence === "deterministic");
      const replay = modalIssue === undefined ? undefined
        : report.replays.find((entry) => entry.issueId === modalIssue.id);
      const complete = report.run.status === "completed"
        && report.coverage.budget.exhausted.length === 0
        && report.coverage.packs.every((pack) => pack.status !== "partial");
      const summary = {
        scanExit, runStatus: report.run.status,
        budgetExhausted: report.coverage.budget.exhausted,
        coveragePacks: report.coverage.packs, actions: report.coverage.actionsSent,
        focusStates: report.coverage.focusStatesDiscovered,
        transitions: report.coverage.transitionsTested,
        modalIssue: modalIssue?.id ?? null,
        replayAvailable: replay !== undefined,
        replaySteps: replay?.steps ?? null,
      };
      process.stdout.write(`REAL_CLI_KEYBOARD_E2E_SCAN ${JSON.stringify(summary)}\n`);
      // Do NOT make an incomplete scan a passing E2E proof. A regression
      // should expose any real production loss of completion or recall.
      expect(complete, JSON.stringify(summary)).toBe(true);
      if (modalIssue === undefined || replay === undefined) {
        throw new Error(`Production scan lacked a deterministic modal issue/replay: ${JSON.stringify(summary)}`);
      }
      expect(modalIssue.reproduction).toMatchObject({
        status: "available", confidence: "deterministic", resetStrategy: "reload",
      });
      expect(replay.steps).toEqual([{ key: "TAB", repeat: 1 }]);
      const exportExit = await runCli([
        "export-test", modalIssue.id, "--report", reportPath, "--output", outputPath,
      ], cli);
      expect(exportExit, stderr.join("\n")).toBe(EXIT_CODES.success);
      const source = await readFile(outputPath, "utf8");
      expect(source).toContain(`const RECORDED_TARGET_URL = ${JSON.stringify(url)}`);
      expect(source).toContain("The recorded modal must remain open and retain keyboard focus");
      const configPath = join(root, "playwright.config.cjs");
      await writeFile(configPath, [
        "module.exports = {",
        "  testDir: __dirname, testMatch: 'generated.spec.js',",
        "  workers: 1, reporter: 'line', timeout: 10000,",
        "  use: { headless: true }, outputDir: require('node:path').join(__dirname, 'results'),",
        "};",
      ].join("\n"));
      const execute = async (): Promise<{ readonly code: number; readonly output: string }> =>
        await new Promise((done, reject) => {
          const child = spawn(process.execPath, [playwrightCli, "test", "--config", configPath], {
            cwd: root, windowsHide: true,
            env: { ...process.env, TVDOCTOR_AUTHORIZED_TARGET_URL: url },
          });
          let output = "";
          child.stdout.on("data", (data: Buffer) => { output += data.toString("utf8").slice(0, 8_000); });
          child.stderr.on("data", (data: Buffer) => { output += data.toString("utf8").slice(0, 8_000); });
          child.once("error", reject);
          child.once("close", (code) => done({ code: code ?? -1, output }));
        });
      const broken = await execute();
      expect(broken.code, broken.output).not.toBe(0);
      expect(broken.output).toContain("The recorded modal must remain open and retain keyboard focus");
      repaired = true; // Server responds at the SAME recorded URL, with corrected DOM behavior.
      const fixed = await execute();
      expect(fixed.code, fixed.output).toBe(0);
      process.stdout.write(`REAL_CLI_KEYBOARD_E2E_PROOF ${JSON.stringify({
        sameUrl: url, actualReportReplay: replay.id,
        exportExit, brokenExit: broken.code, repairedExit: fixed.code,
      })}\n`);
      // Independently produce a genuinely budget-exhausted source CLI report.
      // The exporter must refuse it without modifying its status or grafting
      // the completed scan's issue/replay into the partial report.
      repaired = false;
      const partialReportPath = join(root, "partial", "report.json");
      const partialOutput = join(root, "partial.spec.js");
      const partialScanExit = await runCli([
        "scan", url, "--input", "keyboard", "--mode", "quick",
        "--max-actions", "1", "--max-states", "10", "--max-depth", "5",
        "--max-duration-ms", "20000", "--output", join(root, "partial"),
      ], cli);
      const partial = parseTVDoctorReportJson(await readFile(partialReportPath, "utf8"));
      expect(partial.run.status).toBe("partial");
      expect(partial.coverage.budget.exhausted).toContain("actions");
      expect(partialScanExit).toBe(EXIT_CODES.inconclusive);
      const refusal = await runCli([
        "export-test", modalIssue.id, "--report", partialReportPath, "--output", partialOutput,
      ], cli);
      expect(refusal).toBe(EXIT_CODES.executionError);
      await expect(stat(partialOutput)).rejects.toMatchObject({ code: "ENOENT" });
      expect(stderr.at(-1) ?? "").toMatch(/completed report/iu);
      process.stdout.write(`REAL_CLI_KEYBOARD_E2E_PARTIAL_REFUSAL ${JSON.stringify({
        scanExit: partialScanExit, runStatus: partial.run.status,
        exhausted: partial.coverage.budget.exhausted,
        actions: partial.coverage.actionsSent,
        exportExit: refusal, outputCreated: false,
      })}\n`);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }, 150_000);

  it("tests three independent browser apps: async Tab, Shift+Tab traps, replaced focus, Enter and Escape restoration, hidden dialog", async () => {
    const server = await controlledFixtureV2();
    const browser = await chromium.launch();
    const page = await browser.newPage();
    try {
      for (const direction of ["Tab", "Shift+Tab"] as const) {
        await page.goto(`${server.origin}/board/trap`);
        await page.keyboard.press(direction);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("active-card");
      }
      await page.goto(`${server.origin}/board/ordinary`);
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("next-card");
      await page.goto(`${server.origin}/board/ordinary`);
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("previous-card");

      await page.goto(`${server.origin}/board/async-loss`);
      await page.keyboard.press("Tab");
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
      await page.goto(`${server.origin}/board/async-repair`);
      await page.keyboard.press("Tab");
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("active-card");

      await page.goto(`${server.origin}/account/lost`);
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("dismiss");
      await page.keyboard.press("Escape");
      expect(await page.locator("#drawer").isHidden()).toBe(true);
      expect(await page.evaluate(() => document.activeElement?.id)).not.toBe("open-drawer");
      await page.goto(`${server.origin}/account/restored`);
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("open-drawer");
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("dismiss");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(80);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("open-drawer");
      expect(await page.locator("#activations").textContent()).toBe("0");

      await page.goto(`${server.origin}/portal/hidden-decoy`);
      expect(await page.locator('[role="dialog"][aria-modal="true"]').count()).toBe(2);
      expect(await page.locator('[role="dialog"][aria-modal="true"]:visible').count()).toBe(1);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("inside");
      await page.goto(`${server.origin}/portal/deceptive-dialog`);
      expect(await page.locator('[role="dialog"][aria-modal="true"]:visible').count()).toBe(2);
      await page.goto(`${server.origin}/portal/native-nonmodal`);
      expect(await page.locator("dialog[open]").count()).toBe(1);
      expect(await page.locator("dialog:modal").count()).toBe(0);
    } finally {
      await page.close();
      await browser.close();
      await server.close();
    }
  }, 30_000);

  it("generated regression catches delayed focus escape and replaced dialogs but permits a repaired/hidden-decoy modal", async () => {
    const server = await controlledFixtureV2();
    try {
      const delayed = await runGeneratedRegression(`${server.origin}/portal/broken-delay`);
      expect(delayed.exitCode, delayed.output).not.toBe(0);
      const replaced = await runGeneratedRegression(`${server.origin}/portal/replaced-modal`);
      expect(replaced.exitCode, replaced.output).not.toBe(0);
      const fixed = await runGeneratedRegression(`${server.origin}/portal/fixed`);
      expect(fixed.exitCode, fixed.output).toBe(0);
      const decoy = await runGeneratedRegression(`${server.origin}/portal/hidden-decoy`);
      expect(decoy.exitCode, decoy.output).toBe(0);
      const deceptive = await runGeneratedRegression(`${server.origin}/portal/deceptive-dialog`);
      expect(deceptive.exitCode, deceptive.output).not.toBe(0);
      const nativeNonmodal = await runGeneratedRegression(`${server.origin}/portal/native-nonmodal`);
      expect(nativeNonmodal.exitCode, nativeNonmodal.output).not.toBe(0);
      const editable = await runGeneratedRegression(`${server.origin}/portal/unsafe-arrow`, [{ key: "UP", repeat: 1 }]);
      expect(editable.exitCode, editable.output).not.toBe(0);
      expect(editable.output).toContain("Refusing arrow-key setup on an editable control");
      expect(server.requests.every((pathname) => pathname.startsWith("/portal/"))).toBe(true);
    } finally {
      await server.close();
    }
  }, 90_000);

  it("observes distinct real Chromium outcomes for modal, trap, Escape and unvisited control cases", async () => {
    const fixtureServer = await controlledFixture();
    const browser = await chromium.launch();
    const page = await browser.newPage();
    try {
      for (const direction of ["Tab", "Shift+Tab"] as const) {
        await page.goto(`${fixtureServer.origin}/modal/broken`);
        await page.keyboard.press(direction);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe(
          direction === "Tab" ? "after" : "before",
        );
        await page.goto(`${fixtureServer.origin}/modal/fixed`);
        await page.keyboard.press(direction);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("inside");
      }
      for (const direction of ["Tab", "Shift+Tab"] as const) {
        await page.goto(`${fixtureServer.origin}/trap/broken`);
        await page.keyboard.press(direction);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("stuck");
      }
      await page.goto(`${fixtureServer.origin}/trap/fixed`);
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("reachable");

      await page.goto(`${fixtureServer.origin}/escape/broken`);
      await page.keyboard.press("Escape");
      expect(await page.locator('[role="dialog"]').count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.id)).not.toBe("opener");
      await page.goto(`${fixtureServer.origin}/escape/fixed`);
      await page.keyboard.press("Escape");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("opener");

      await page.goto(`${fixtureServer.origin}/unvisited/broken`);
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("last");
      await page.goto(`${fixtureServer.origin}/unvisited/fixed`);
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("unvisited");
    } finally {
      await page.close();
      await browser.close();
      await fixtureServer.close();
    }
  }, 30_000);

  it("generated Playwright regression fails on a real broken modal but passes on its fixed counterpart", async () => {
    const fixtureServer = await controlledFixture();
    try {
      const broken = await runGeneratedRegression(`${fixtureServer.origin}/modal/broken`);
      expect(broken.exitCode, broken.output).not.toBe(0);
      expect(broken.output).toContain("The recorded modal must remain open and retain keyboard focus");

      const fixed = await runGeneratedRegression(`${fixtureServer.origin}/modal/fixed`);
      expect(fixed.exitCode, fixed.output).toBe(0);

      // A dialog disappearing on Tab is not a valid pass for the recorded
      // still-open-modal transition.
      const replaced = await runGeneratedRegression(`${fixtureServer.origin}/modal/closed`);
      expect(replaced.exitCode, replaced.output).not.toBe(0);
    } finally {
      await fixtureServer.close();
    }
  }, 90_000);

  it("writes an executable Playwright JavaScript regression test with real key mapping and a failure assertion", async () => {
    const { reportPath, outputPath } = await fixture();
    const result = await exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath });
    expect(result).toMatchObject({ outputPath, steps: 4 });

    const script = await readFile(outputPath, "utf8");
    expect(script).toContain('import { test, expect } from "@playwright/test"');
    expect(script).toContain('const AUTHORIZED_TARGET_URL = process.env.TVDOCTOR_AUTHORIZED_TARGET_URL');
    expect(script).toContain('const RECORDED_TARGET_URL = "https://example.test/keyboard/modal"');
    expect(script).toContain('"key": "ArrowRight"');
    expect(script).toContain('"key": "Shift+Tab"');
    expect(script).toContain('const ASSERTION_KEY = "Tab"');
    expect(script).toContain("await page.keyboard.press(step.key)");
    expect(script).toContain("await page.keyboard.press(ASSERTION_KEY)");
    expect(script).toContain("element.contains(document.activeElement)");
    expect(script).toContain("await page.waitForTimeout(180)");
    expect(script).toContain("for (let check = 0; check < 5; check += 1)");
    expect(script).toContain("element.contains(document.activeElement)");
    expect(script).toContain("element.isConnected && stillModal");
    expect(script).toContain("toBe(true)");
    expect(script).not.toContain("escapedWhileOpen");
    expect(script).not.toContain("await expect.poll(");
    const syntax = spawnSync(process.execPath, ["--check", outputPath], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it("handles Shift+Tab as the failing action and rejects replay step/assertion drift", async () => {
    const value = makeReport();
    const drifted = mutate(value, (raw) => {
      requiredStep(availableReproduction(raw).originalSequence, 2).key = "SHIFT_TAB";
      const transition = requiredIssue(raw).transition;
      if (transition === null) throw new Error("Test issue has no transition.");
      transition.action = "SHIFT_TAB";
      requiredStep(requiredReplay(raw).steps, 2).key = "SHIFT_TAB";
      requiredReplay(raw).assertion.action = "SHIFT_TAB";
    });
    const { reportPath, outputPath } = await fixture(drifted);
    await exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath });
    expect(await readFile(outputPath, "utf8")).toContain('const ASSERTION_KEY = "Shift+Tab"');

    const bad = mutate(drifted, (raw) => {
      const replay = requiredReplay(raw);
      replay.steps = replay.steps.map((step) => ({ ...step }));
      requiredStep(replay.steps, 0).repeat += 1;
    });
    const location = await fixture(bad);
    await expect(exportPlaywrightTest({ ...location, issueId: ISSUE_ID }))
      .rejects.toThrow(/replay|steps/iu);
    await expect(stat(location.outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "keyboard.escape-focus-loss",
    "keyboard.possible-focus-trap",
    "keyboard.unvisited-control",
    "keyboard.focus-offscreen",
  ])("never promotes review-only %s into an executable assertion even if confidence is forged", async (rule) => {
    const report = mutate(makeReport(), (raw) => {
      requiredIssue(raw).rule = rule;
    });
    const { reportPath, outputPath } = await fixture(report);
    await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath }))
      .rejects.toThrow(/no supported, provable Playwright DOM assertion/iu);
    await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["heuristic", "forged deterministic"] as const)(
    "does not export a browser Back-state lead via legacy remote.back-behaviour (%s)",
    async (classification) => {
      const report = mutate(makeReport(), (raw) => {
        const issue = requiredIssue(raw);
        issue.rule = "remote.back-behaviour";
        if (classification === "heuristic") {
          issue.confidence = "heuristic";
          availableReproduction(raw).confidence = "best-effort";
        }
        // Even the forged deterministic variant retains a complete report,
        // unique replay and a harmless final TAB to isolate the rule guard.
        // A browser-history/Back-state lead is NOT the modal DOM assertion.
      });
      const { reportPath, outputPath } = await fixture(report);
      await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath }))
        .rejects.toThrow(classification === "heuristic"
          ? /deterministic issue/iu
          : /no supported, provable Playwright DOM assertion/iu);
      await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["SELECT", "BACK", "PLAY", "HOME"] as const)(
    "refuses unsafe %s activation in a forged deterministic setup before writing any script",
    async (key) => {
      const report = mutate(makeReport(), (raw) => {
        const replay = requiredReplay(raw);
        const sequence = [{ key, repeat: 1 }, { key: "TAB" as const, repeat: 1 }];
        replay.steps = sequence;
        availableReproduction(raw).originalSequence = sequence;
      });
      const { reportPath, outputPath } = await fixture(report);
      await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath }))
        .rejects.toThrow(/refuses replay activation/iu);
      await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each([
    "https://example.test/checkout",
    "https://example.test/account/delete",
    "https://example.test/api/remove",
    "https://example.test/%2Fcheckout",
  ])("rejects unsafe or ambiguous URL %s before export", async (url) => {
    const report = mutate(makeReport(), (raw) => { raw.target.location = url; });
    const { reportPath, outputPath } = await fixture(report);
    await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath })).rejects.toThrow();
    await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["Android", (raw: Mutable<TVDoctorReportV1>) => { raw.target.platform = "android-tv"; }],
    ["partial run", (raw: Mutable<TVDoctorReportV1>) => { raw.run.status = "partial"; }],
    ["budget exhausted", (raw: Mutable<TVDoctorReportV1>) => { raw.coverage.budget.exhausted = ["actions"]; }],
    ["partial pack", (raw: Mutable<TVDoctorReportV1>) => {
      const pack = raw.coverage.packs[0];
      if (pack === undefined) throw new Error("Test report has no navigation pack.");
      pack.status = "partial";
    }],
    ["redacted", (raw: Mutable<TVDoctorReportV1>) => { raw.target.environment[REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY] = "required"; }],
    ["origin redacted", (raw: Mutable<TVDoctorReportV1>) => { raw.target.location = "https://example.test"; raw.target.environment[REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY] = "required"; }],
    ["query token", (raw: Mutable<TVDoctorReportV1>) => { raw.target.location = "https://example.test/keyboard/modal?token=SECRET"; }],
    ["secret journey", (raw: Mutable<TVDoctorReportV1>) => { raw.target.environment[JOURNEY_HASH_ENVIRONMENT_KEY] = "a".repeat(64); }],
    ["heuristic issue", (raw: Mutable<TVDoctorReportV1>) => { requiredIssue(raw).confidence = "heuristic"; }],
    ["best effort replay", (raw: Mutable<TVDoctorReportV1>) => { availableReproduction(raw).confidence = "best-effort"; }],
    ["non-reload reset", (raw: Mutable<TVDoctorReportV1>) => {
      availableReproduction(raw).resetStrategy = "clear-data";
      requiredReplay(raw).reset.strategy = "clear-data";
    }],
    ["unsupported rule", (raw: Mutable<TVDoctorReportV1>) => { requiredIssue(raw).rule = "remote.self-loop"; }],
    ["missing input mode", (raw: Mutable<TVDoctorReportV1>) => { delete raw.target.environment["inputMode"]; }],
    ["oversized replay", (raw: Mutable<TVDoctorReportV1>) => {
      availableReproduction(raw).originalSequence = [
        { key: "RIGHT", repeat: 251 }, { key: "SHIFT_TAB", repeat: 1 }, { key: "TAB", repeat: 1 },
      ];
      requiredStep(requiredReplay(raw).steps, 0).repeat = 251;
    }],
    ["injected key", (raw: Mutable<TVDoctorReportV1>) => {
      Object.assign(requiredStep(requiredReplay(raw).steps, 0), { key: 'Tab"); process.exit(0); //' });
    }],
  ] as const)("refuses %s reports without writing a test", async (_name, modify) => {
    const value = mutate(makeReport(), modify);
    const { reportPath, outputPath } = await fixture(value);
    await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath })).rejects.toThrow();
    await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not overwrite an existing output and refuses oversized source input", async () => {
    const { reportPath, outputPath } = await fixture();
    await writeFile(outputPath, "my existing test\n");
    await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath, outputPath }))
      .rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(outputPath, "utf8")).toBe("my existing test\n");

    const large = await fixture("x".repeat(8 * 1_024 * 1_024 + 10));
    await expect(exportPlaywrightTest({ issueId: ISSUE_ID, reportPath: large.reportPath, outputPath: large.outputPath }))
      .rejects.toThrow(/size limit/iu);
    await expect(stat(large.outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects malformed or unknown issues and never executes report strings as source", async () => {
    const raw = mutate(makeReport(), (item) => {
      const issue = requiredIssue(item);
      issue.title = '"); process.exit(99); //';
      issue.observed = "`); throw new Error('escaped'); //";
    });
    const { reportPath, outputPath } = await fixture(raw);
    await exportPlaywrightTest({ reportPath, outputPath, issueId: ISSUE_ID });
    const script = await readFile(outputPath, "utf8");
    expect(script).not.toContain("process.exit(99)");
    expect(script).not.toContain("throw new Error('escaped')");
    const syntax = spawnSync(process.execPath, ["--check", outputPath], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
    await expect(exportPlaywrightTest({ reportPath, outputPath: join(await mkdtemp(join(tmpdir(), "tvdoctor-unknown-")), "bad.spec.js"), issueId: "NO-MATCH" }))
      .rejects.toThrow(/exactly one matching/iu);
  });

  it("routes the CLI command, provides help and uses distinct usage/execution error codes", async () => {
    const { reportPath, outputPath } = await fixture();
    let stdout = "";
    let stderr = "";
    const context = {
      environment: { nodeVersion: "v24.18.0", platform: "win32", architecture: "x64" },
      io: {
        writeStdout(value: string) { stdout += value; },
        writeStderr(value: string) { stderr += value; },
      },
    };
    expect(await runCli(["help", "export-test"], context)).toBe(EXIT_CODES.success);
    expect(stdout).toContain("uiproof export-test ISSUE_ID");
    stdout = "";
    expect(await runCli(["export-test", ISSUE_ID, "--report", reportPath, "--output", outputPath], context))
      .toBe(EXIT_CODES.success);
    expect(stdout).toContain("Exported");
    expect(await runCli(["export-test", ISSUE_ID, "--report", reportPath], context))
      .toBe(EXIT_CODES.usageError);
    expect(await runCli(["export-test", ISSUE_ID, "--report", reportPath, "--output", outputPath], context))
      .toBe(EXIT_CODES.executionError);
    expect(stderr).toContain("requires --output");
    expect(stderr).toContain("Export failed");
  });
});
