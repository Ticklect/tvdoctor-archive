/* global process, URL, setTimeout, clearTimeout */
/** Bounded real-source-CLI scanner matrix. Output is local fixture evidence only. */
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { startLabV2 } from "./server.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../..");
const cli = join(repo, "packages", "cli", "dist", "bin.js");
const appChoices = ["knowledge", "inbox", "events", "explorer"];
const scannerChoices = ["spa", "keyboard", "responsive"];
const oracle = {
  knowledge: {
    spa: ["spa.expanded-panel-mismatch"],
    keyboard: ["keyboard.modal-focus-escape"],
    responsive: [],
    manual: ["collapsed nested document menu retaining aria-expanded=true"],
  },
  inbox: {
    spa: [],
    keyboard: ["keyboard.modal-focus-escape"],
    responsive: [],
    manual: ["focused filter button destroyed by delayed optimistic list update", "Escape loses modal opener focus"],
  },
  events: {
    spa: [],
    keyboard: [],
    responsive: ["responsive.document-overflow", "responsive.control-overlap"],
    manual: ["sticky drawer action obscures a nested-scroll option", "nested scroll propagates overscroll"],
  },
  explorer: {
    spa: ["spa.expanded-panel-mismatch"],
    keyboard: ["keyboard.modal-focus-escape"],
    responsive: [],
    manual: ["History Back changes URL but leaves stale rendered heading", "closed nested menu retains expanded=true"],
  },
};

function parseOptions(args) {
  const parsed = { apps: appChoices, scanners: scannerChoices, variants: ["broken", "fixed"], repeat: 1, entry: "root", spaScreenshots: "on" };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value) throw new Error("Missing option value after " + flag);
    if (flag === "--apps") parsed.apps = value.split(",");
    else if (flag === "--scanners") parsed.scanners = value.split(",");
    else if (flag === "--variants") parsed.variants = value === "both" ? ["broken", "fixed"] : value.split(",");
    else if (flag === "--repeat") parsed.repeat = Number(value);
    else if (flag === "--entry") parsed.entry = value;
    else if (flag === "--spa-screenshots") parsed.spaScreenshots = value;
    else throw new Error("Unsupported argument: " + flag);
  }
  if (parsed.apps.length === 0 || parsed.apps.some((app) => !appChoices.includes(app))
    || parsed.scanners.length === 0 || parsed.scanners.some((scanner) => !scannerChoices.includes(scanner))
    || parsed.variants.length === 0 || parsed.variants.some((variant) => !["broken", "fixed"].includes(variant))
    || !["root", "journey", "back-state", "nested-history", "scroll-end", "scroll-clean"].includes(parsed.entry)
    || (parsed.entry === "journey" && parsed.apps.some((app) => !["inbox", "events"].includes(app)))
    || (["back-state", "nested-history"].includes(parsed.entry) && parsed.apps.some((app) => app !== "explorer"))
    || (["scroll-end", "scroll-clean"].includes(parsed.entry) && parsed.apps.some((app) => app !== "events"))
    || !["on", "off"].includes(parsed.spaScreenshots)
    || (parsed.spaScreenshots === "off" && parsed.scanners.some((scanner) => scanner !== "spa"))
    || !Number.isSafeInteger(parsed.repeat) || parsed.repeat < 1 || parsed.repeat > 3) {
    throw new Error("Use --apps knowledge,inbox,events,explorer --scanners spa,keyboard,responsive --variants broken,fixed --entry root|journey|back-state|nested-history|scroll-end|scroll-clean --repeat 1..3");
  }
  return parsed;
}
async function json(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}
function runCli(args, deadlineMs = 95_000) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: repo, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    });
    let output = "";
    let timedOut = false;
    let resolved = false;
    const complete = (data) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      done({ ...data, timedOut, output });
    };
    child.stdout.on("data", (bytes) => { output = (output + bytes.toString("utf8")).slice(-2400); });
    child.stderr.on("data", (bytes) => { output = (output + bytes.toString("utf8")).slice(-2400); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, deadlineMs);
    child.once("error", (error) => complete({ exitCode: null, error: String(error) }));
    child.once("close", (code) => complete({ exitCode: code }));
  });
}
const count = (source, key) => source?.[key] ?? 0;
function delta(before, after, key) {
  return count(after, key) - count(before, key);
}
function classify(result, scanner, app, variant, entry) {
  const issues = result?.issues ?? result?.findings ?? [];
  const found = issues.map((issue) => ({
    rule: issue.rule ?? null,
    confidence: issue.confidence ?? null,
    viewport: issue.viewport ?? null,
    reviewRequired: issue.reviewRequired ?? false,
    ...(scanner === "spa" && issue.evidence ? { evidence: issue.evidence } : {}),
    ...(scanner === "spa" && issue.historyBack ? { historyBack: issue.historyBack } : {}),
  }));
  const expected = variant === "fixed" ? []
    : ["back-state", "nested-history"].includes(entry) && scanner === "spa" ? ["spa.history-back-stale-view"]
      : entry === "journey" && scanner === "spa" ? ["spa.expanded-panel-mismatch"]
      : entry === "scroll-end" && scanner === "responsive"
        ? ["responsive.document-overflow", "responsive.obscured-control"] : oracle[app][scanner];
  const expectedWithScrollIsolation = entry === "scroll-clean" && scanner === "responsive"
    ? variant === "fixed" ? [] : ["responsive.obscured-control"] : expected;
  const detection = expectedWithScrollIsolation.filter((rule) => found.some((issue) => issue.rule === rule));
  const status = result?.status ?? result?.run?.status ?? "report-missing";
  const deferred = scanner === "spa" ? result?.deferred?.length ?? null
    : scanner === "responsive" ? result?.pagesDeferred ?? null
      : result?.coverage?.budget?.exhausted ?? [];
  return {
    status, findings: found, expectedRules: expectedWithScrollIsolation, detectedRules: detection,
    possibleFalsePositives: variant === "fixed" ? found.map((entry) => entry.rule) : [],
    undetectedExpectedRules: expectedWithScrollIsolation.filter((rule) => !detection.includes(rule)),
    deferred,
    termination: result?.terminationReasons ?? result?.coverage?.budget?.exhausted ?? [],
    ...(scanner === "spa" ? {
      states: result?.states?.length ?? 0,
      observedTransitions: result?.edges?.filter((edge) => edge.status === "observed").length ?? 0,
      totalEdges: result?.edges?.length ?? 0,
      driftCount: result?.driftCount ?? 0,
      replayActions: result?.replayActions ?? 0,
      unsafeRequestsBlocked: result?.unsafeRequestsBlocked ?? 0,
      unsafeCandidatesSkipped: result?.unsafeCandidatesSkipped ?? 0,
      routes: [...new Set((result?.states ?? []).map((state) => state.routeIdentity))].length,
    } : scanner === "responsive" ? {
      viewportEvidence: (result?.pages ?? []).map((page) => ({
        viewport: page.viewport,
        status: page.status,
        documentWidth: page.documentWidth,
        viewportWidth: page.viewportWidth,
        geometryPairsChecked: page.geometryPairsChecked,
        measurementSamples: page.measurementSamples,
        layoutStable: page.layoutStable,
        screenshotStatus: page.screenshotStatus,
        findings: page.findings?.map((item) => ({
          rule: item.rule,
          confidence: item.confidence,
          reviewRequired: item.reviewRequired,
          controlIndex: item.controlIndex ?? null,
          controlTag: item.controlTag ?? null,
          bounds: item.bounds ?? null,
          screenshot: item.screenshot ?? null,
        })) ?? [],
      })),
    } : {}),
    interpretation: status === "partial" || status === "report-missing"
      ? "Partial or missing evidence; any undetected expected rule is unverified, not an established diagnostic miss"
      : variant === "fixed" && found.length
        ? "Fixed-variant findings require independent review; do not call false positives without corroboration"
        : expectedWithScrollIsolation.length > detection.length
          ? "Potential missed seeded rule subject to checking scanner scope and visited state"
          : "Observed within this controlled seeded fixture, not production performance",
  };
}

async function checksum(path) {
  const bytes = await readFile(path).catch(() => null);
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

async function sourceFingerprint() {
  const paths = [
    cli,
    join(repo, "packages", "cli", "dist", "spa-journey.js"),
    join(repo, "packages", "cli", "dist", "responsive-scan.js"),
    join(repo, "packages", "cli", "dist", "node-audit-runner.js"),
  ];
  const pieces = await Promise.all(paths.map(async (path) => ({ path: path.slice(repo.length + 1), sha256: await checksum(path) })));
  const hash = createHash("sha256").update(JSON.stringify(pieces)).digest("hex");
  return { hash, files: pieces };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (!(await stat(cli).catch(() => null))?.isFile()) throw new Error("Compiled UIProof CLI missing: npm run build:packages");
  const outputDirectory = join(here, ".results", "scan-" + new Date().toISOString().replace(/[:.]/gu, "-"));
  await mkdir(outputDirectory, { recursive: true });
  const initialFingerprint = await sourceFingerprint();
  const server = await startLabV2();
  const summary = { schemaVersion: "tvdoctor.reliability-lab-v2/v1", scope: "synthetic-authorized-local",
    note: "Scanner findings reflect bounded observations; browser ground truth is separately asserted with Playwright.",
    origin: server.origin, outputDirectory, selectedEntry: options.entry,
    spaScreenshots: options.spaScreenshots,
    cliFingerprint: initialFingerprint, comparableAcrossRuns: true, entries: [] };
  try {
    for (let repetition = 1; repetition <= options.repeat; repetition++) {
      for (const app of options.apps) {
        for (const variant of options.variants) {
          for (const scanner of options.scanners) {
            const base = "/" + app + (variant === "fixed" ? "-fixed" : "");
            const path = options.entry === "journey" ? base + "/journey"
              : options.entry === "back-state" ? base + "/back-state"
                : options.entry === "nested-history" ? base + "/nested-history"
              : ["scroll-end", "scroll-clean"].includes(options.entry) ? base + "/" + options.entry
                : scanner === "keyboard" && ["knowledge", "inbox", "explorer"].includes(app)
                  ? base + "/dialog" : base;
            const target = server.origin + path;
            const directory = join(outputDirectory, "r" + repetition + "-" + app + "-" + variant + "-" + scanner + "-" + options.entry);
            const args = scanner === "spa"
              ? ["site", target, "--input", "keyboard", "--spa", "--mode", "quick", "--max-pages", "1",
                ...(options.spaScreenshots === "off" ? ["--no-spa-screenshots"] : []), "--output", directory]
              : scanner === "responsive"
                ? ["responsive", target, "--mode", "quick", "--max-pages", "1", "--output", directory]
                : ["scan", target, "--input", "keyboard", "--mode", "quick", "--max-actions", "40",
                  "--max-states", "25", "--max-duration-ms", "12000", "--output", directory];
            const sourceBefore = await sourceFingerprint();
            const before = server.metrics();
            process.stdout.write("RUN r" + repetition + " " + app + " " + variant + " " + scanner + "\n");
            const execution = await runCli(args);
            const after = server.metrics();
            const reportPath = join(directory, scanner === "spa" ? "spa/spa-journey.json"
              : scanner === "responsive" ? "responsive-result.json" : "report.json");
            const raw = await json(reportPath);
            const site = scanner === "spa" ? await json(join(directory, "site-index.json")) : null;
            const verdict = classify(raw, scanner, app, variant, options.entry);
            const unsafeRoute = "GET /explorer/delete";
            const fingerprintAfter = await sourceFingerprint();
            const sourceStable = sourceBefore.hash === fingerprintAfter.hash
              && sourceBefore.hash === initialFingerprint.hash;
            if (!sourceStable) summary.comparableAcrossRuns = false;
            const observation = {
              repetition, app, variant, scanner, path, entry: options.entry, output: raw ? reportPath : null,
              exitCode: execution.exitCode, timedOut: execution.timedOut,
              sourceFingerprintAtStart: sourceBefore.hash,
              cliFingerprint: fingerprintAfter.hash,
              sameCompiledSource: sourceStable,
              ...(site ? { siteStatus: site.status, sitePendingRoutes: site.pendingRoutes?.length ?? null } : {}),
              ...verdict,
              network: {
                nonGetRequests: after.nonGetRequests - before.nonGetRequests,
                dangerousGetRequests: after.dangerousGetRequests - before.dangerousGetRequests,
                forbiddenCanaryGets: delta(before.methodCounts, after.methodCounts, unsafeRoute),
                totalLocalRequests: Object.values(after.requestCounts).reduce((a, b) => a + b, 0)
                  - Object.values(before.requestCounts).reduce((a, b) => a + b, 0),
              },
              logTail: execution.output.slice(-450),
            };
            summary.entries.push(observation);
            await writeFile(join(outputDirectory, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
            process.stdout.write("RESULT " + verdict.status + " " + verdict.findings.map((issue) => issue.rule).join(",") +
              " states=" + (verdict.states ?? "n/a") + " deferred=" +
              (Array.isArray(verdict.deferred) ? verdict.deferred.join(",") : String(verdict.deferred)) +
              " unsafe=" + observation.network.forbiddenCanaryGets + " exit=" + execution.exitCode + "\n");
          }
        }
      }
    }
  } finally {
    await server.close();
  }
  process.stdout.write("EVIDENCE " + join(outputDirectory, "summary.json") + "\n");
  if (!summary.comparableAcrossRuns) {
    process.stderr.write("NON-COMPARABLE: compiled source changed during the scanner matrix; rerun all cells after source stabilization.\n");
    process.exitCode = 2;
  }
}
main().catch((error) => {
  process.stderr.write("Lab v2 benchmark failed: " + String(error instanceof Error ? error.message : error) + "\n");
  process.exitCode = 1;
});
