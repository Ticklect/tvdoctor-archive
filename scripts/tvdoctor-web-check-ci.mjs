#!/usr/bin/env node

// GitHub CI adapter around the existing source CLI 'check --json'. This is
// presentation only: original scan classification, report and exit are owned
// by the CLI. No guessed source location, source snippets or URLs are logged.
import { spawn } from "node:child_process";
import { appendFile, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,256}$/u;
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
const THRESHOLDS = new Set(["any", ...SEVERITIES, "never"]);
const STATUSES = new Set(["FINDINGS", "REGRESSED", "REVIEW_REQUIRED", "NO_VERIFIED_FAILURES_AT_THRESHOLD", "INCONCLUSIVE"]);
const MAX_ANNOTATIONS = 12;

function safeText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024
    && ![...value].some((character) => {
      const code = character.codePointAt(0);
      return code <= 31 || (code >= 127 && code <= 159);
    });
}

export function parseCiOptions(argv) {
  const settings = new Map();
  let interactions = false;
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--interactions") {
      if (interactions) throw new Error("Duplicate --interactions.");
      interactions = true;
      continue;
    }
    if (!["--target", "--output", "--mode", "--fail-on", "--source-root", "--baseline", "--journey", "--cli"].includes(option)
      || settings.has(option)) throw new Error("Invalid or repeated CI option.");
    const value = argv[++index];
    if (!safeText(value) || value.startsWith("--")) throw new Error("Missing or invalid CI value.");
    settings.set(option, value);
  }
  const target = settings.get("--target");
  const output = settings.get("--output");
  if (target === undefined || output === undefined) throw new Error("--target and --output are required.");
  try {
    const url = new URL(target);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Unsafe URL.");
    }
  } catch {
    throw new Error("Target must be an HTTP(S) URL without credentials, query or fragment.");
  }
  const mode = settings.get("--mode") ?? "quick";
  const failOn = settings.get("--fail-on") ?? "high";
  if (!["quick", "standard", "deep"].includes(mode) || !THRESHOLDS.has(failOn)) {
    throw new Error("Unsupported CI mode or threshold.");
  }
  return {
    target, output: resolve(output), cli: resolve(settings.get("--cli") ?? DEFAULT_CLI),
    mode, failOn, interactions,
    ...(settings.has("--source-root") ? { sourceRoot: resolve(settings.get("--source-root")) } : {}),
    ...(settings.has("--baseline") ? { baseline: resolve(settings.get("--baseline")) } : {}),
    ...(settings.has("--journey") ? { journey: resolve(settings.get("--journey")) } : {}),
  };
}

export function commandArguments(options) {
  return [
    options.cli, "check", options.target, "--json",
    "--mode", options.mode, "--fail-on", options.failOn,
    "--output", options.output,
    ...(options.interactions ? ["--interactions"] : []),
    ...(options.sourceRoot ? ["--source-root", options.sourceRoot] : []),
    ...(options.baseline ? ["--baseline", options.baseline] : []),
    ...(options.journey ? ["--journey", options.journey] : []),
  ];
}

function boundedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

export function summarizeCheck(check) {
  if (!check || typeof check !== "object" || check.schemaVersion !== "tvdoctor.developer-check/v1"
    || !STATUSES.has(check.status) || typeof check.shouldFail !== "boolean"
    || !check.policy || !THRESHOLDS.has(check.policy.failOn)
    || !check.scan || typeof check.scan !== "object") {
    throw new Error("Unexpected source CLI response.");
  }
  if (check.shouldFail !== ["FINDINGS", "REGRESSED", "INCONCLUSIVE"].includes(check.status)) {
    throw new Error("Inconsistent source check verdict.");
  }
  const triage = check.triage;
  if (check.status !== "INCONCLUSIVE" && !triage) throw new Error("Completed check lacks original report triage.");
  if (triage) {
    const counts = triage.summary;
    if (triage.schemaVersion !== "tvdoctor.triage/v1" || triage.integrity?.report !== "validated"
      || !counts || !["total", "VERIFIED", "REVIEW", "UNTESTED", "omitted"].every((key) => boundedCount(counts[key]))
      || counts.VERIFIED + counts.REVIEW + counts.UNTESTED !== counts.total
      || !Array.isArray(triage.findings)) {
      throw new Error("Inconsistent original report triage.");
    }
    if (check.status !== "INCONCLUSIVE"
      && (triage.run?.status !== "completed" || triage.coverage?.incomplete !== false
        || triage.integrity.evidence === "degraded" || check.scan.status !== "completed")) {
      throw new Error("Incomplete or degraded source check evidence.");
    }
  }
  const issueIds = [...new Map((triage?.findings ?? []).filter((finding) =>
    finding?.classification === "VERIFIED" && ID_PATTERN.test(finding.id)
    && SEVERITIES.has(finding.severity)).map((finding) =>
    [finding.id, { id: finding.id, severity: finding.severity }])).values()].slice(0, MAX_ANNOTATIONS);
  return {
    status: check.status, shouldFail: check.shouldFail, policy: check.policy.failOn,
    scanStatus: check.scan.status === "completed" ? "completed" : check.scan.status === "partial" ? "partial" : "unavailable",
    verified: triage?.summary.VERIFIED ?? 0,
    review: triage?.summary.REVIEW ?? 0,
    untested: triage?.summary.UNTESTED ?? 0,
    omitted: triage?.summary.omitted ?? 0,
    issueIds,
    reportPath: typeof check.scan.reportPath === "string" ? check.scan.reportPath : null,
  };
}

export function annotationLines(summary) {
  const lines = summary.issueIds.map((finding) =>
    "::warning title=UIProof VERIFIED finding::" + finding.id + " (" + finding.severity.toUpperCase()
    + ") - inspect original report artifact; no source file inferred.");
  if (summary.status === "INCONCLUSIVE") {
    lines.push("::error title=UIProof inconclusive audit::Evidence incomplete or unavailable; inspect the original report artifact.");
  } else if (summary.status === "REGRESSED") {
    lines.push("::error title=UIProof baseline regression::Inspect the original baseline-comparison artifact.");
  }
  return lines;
}

export function summaryMarkdown(summary) {
  const lines = [
    "## UIProof web developer check",
    "",
    "- Result: **" + summary.status + "** (native CLI verdict)",
    "- Bounded scan: **" + summary.scanStatus + "**",
    "- Severity gate: **" + summary.policy + "** for VERIFIED failures",
    "- Findings: **" + summary.verified + " VERIFIED**, **" + summary.review + " REVIEW**, **" + summary.untested + " UNTESTED**",
    "- Original evidence: download the tvdoctor-web-check artifact (report.json, HTML and saved evidence when produced)",
    "",
  ];
  if (summary.issueIds.length > 0) {
    lines.push("### Original VERIFIED issue IDs", "",
      ...summary.issueIds.map((finding) => "- " + finding.id + " (" + finding.severity + ")"), "");
  }
  if (summary.omitted > 0) {
    lines.push("Source triage omitted " + summary.omitted + " finding(s) from its bounded listing. Consult report.json.", "");
  }
  lines.push("The result covers observed states only. REVIEW findings are not automatically proven defects; a passing check does not certify a bug-free or WCAG-conformant site.", "");
  return lines.join("\n");
}

async function validateReportPath(summary, output) {
  if (!summary.reportPath) {
    if (summary.status !== "INCONCLUSIVE") throw new Error("Missing original report.");
    return;
  }
  const root = resolve(output);
  const path = resolve(summary.reportPath);
  const difference = relative(root, path);
  if (difference !== "report.json" || isAbsolute(difference) || difference.startsWith(".." + sep)) {
    throw new Error("Unexpected report path.");
  }
  const [rootStat, reportStat] = await Promise.all([lstat(root), lstat(path)]);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()
    || !reportStat.isFile() || reportStat.isSymbolicLink()) throw new Error("Unsafe original report.");
  const [realRoot, realReport] = await Promise.all([realpath(root), realpath(path)]);
  if (realReport !== join(realRoot, "report.json")) throw new Error("Report escapes output bundle.");
}

async function nativeCheck(args) {
  return await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
      env: { ...process.env, FORCE_COLOR: "0", CI: "true" },
    });
    let stdout = "";
    let errorBytes = 0;
    let overflow = false;
    let finished = false;
    const complete = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => { overflow = true; child.kill(); }, 12 * 60 * 1000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_JSON_BYTES) { overflow = true; child.kill(); }
    });
    child.stderr.on("data", (chunk) => {
      errorBytes += chunk.length;
      if (errorBytes > 256 * 1024) { overflow = true; child.kill(); }
    });
    child.on("error", () => complete({ code: 4, stdout: "", overflow: true }));
    child.on("close", (code) => complete({
      code: Number.isInteger(code) && code >= 0 && code <= 255 ? code : 4,
      stdout, overflow,
    }));
  });
}

export async function runCiCheck(options, dependencies = {}) {
  const io = dependencies.io ?? process.stdout;
  if (dependencies.executeCli === undefined) {
    try {
      const cliStat = await lstat(options.cli);
      if (!cliStat.isFile() || cliStat.isSymbolicLink()) throw new Error("Unsafe CLI file.");
    } catch {
      io.write("::error title=UIProof CLI unavailable::The built source CLI is missing or unsafe; build the source checkout before running CI.\n");
      return 4;
    }
  }
  const executor = dependencies.executeCli ?? nativeCheck;
  const { code, stdout, overflow = false } = await executor(commandArguments(options));
  let summary;
  let inconsistent = Boolean(overflow);
  try {
    if (inconsistent || typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > MAX_JSON_BYTES) {
      throw new Error("Unsafe or incomplete CLI output.");
    }
    summary = summarizeCheck(JSON.parse(stdout));
    await validateReportPath(summary, options.output);
    // The source CLI can return 1 (missing Chromium) or 4 (execution error)
    // alongside an INCONCLUSIVE JSON response. Preserve those native codes.
    if ((code === 0) !== !summary.shouldFail
      || (code === 3 && summary.status !== "INCONCLUSIVE")) {
      throw new Error("CLI exit and response disagree.");
    }
  } catch {
    inconsistent = true;
  }
  const stepSummary = dependencies.stepSummary === undefined
    ? process.env.GITHUB_STEP_SUMMARY : dependencies.stepSummary;
  if (summary !== undefined && !inconsistent) {
    if (safeText(stepSummary)) {
      try {
        await appendFile(stepSummary, summaryMarkdown(summary) + "\n", "utf8");
      } catch {
        // The hosted GitHub job summary is optional; never replace an actual
        // findings/usage/runtime CLI exit with a misleading adapter error.
        io.write("::warning title=UIProof CI summary unavailable::The optional GitHub job summary could not be written.\n");
      }
    }
    for (const annotation of annotationLines(summary)) io.write(annotation + "\n");
    io.write("UIProof check: " + summary.status + "; VERIFIED=" + summary.verified
      + "; REVIEW=" + summary.review + "; UNTESTED=" + summary.untested + ". Original bundle retained.\n");
  } else {
    io.write("::error title=UIProof CI integration::Source check evidence missing or inconsistent; inspect original artifacts.\n");
  }
  // Preserve native CLI exit 0/1/2/3/4. Do not allow malformed successful
  // output to appear clean; turn an untrustworthy 0 into inconclusive 3.
  return inconsistent && code === 0 ? 3 : code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runCiCheck(parseCiOptions(process.argv.slice(2)));
  } catch {
    // Never include CLI stdout, stderr, target, browser content or env secrets.
    process.stderr.write("UIProof CI integration failed: invalid configuration or unexpected output.\n");
    process.exitCode = 2;
  }
}
