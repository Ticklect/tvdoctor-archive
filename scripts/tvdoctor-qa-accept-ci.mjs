#!/usr/bin/env node

// Presentation and artifact-integrity gate around PUBLIC `uiproof qa-accept`.
// Browser actions, original replay and the new regression scan belong to the
// source CLI alone. This wrapper must not infer a FIXED result from zero issues.
import { spawn } from "node:child_process";
import { appendFile, lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadOriginalQa, originalUnchanged, summarizeVerification,
} from "./tvdoctor-qa-verify-ci.mjs";

const DEFAULT_CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 1024 * 1024;
const MAX_ANNOTATIONS = 12;
const ISSUE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeArgument(value, max = 4096) {
  return typeof value === "string" && value.trim() === value
    && value.length > 0 && value.length <= max && ![...value].some((character) => {
      const cp = character.codePointAt(0);
      return cp < 32 || (cp >= 127 && cp <= 159);
    });
}

function safeTarget(value) {
  if (!safeArgument(value, 2048) || value.includes("\\")) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function boundedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

function inside(root, path) {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(".." + sep)
    && !isAbsolute(rest));
}

export function parseAcceptCiOptions(argv) {
  const fields = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!["--original", "--target", "--output", "--cli"].includes(key) || fields.has(key)) {
      throw new TypeError("Unexpected or repeated QA acceptance CI option.");
    }
    const value = argv[i + 1];
    if (!safeArgument(value) || value.startsWith("--")) {
      throw new TypeError("QA acceptance CI requires bounded option values.");
    }
    fields.set(key, value);
  }
  if (!fields.has("--original") || !fields.has("--output") || !safeTarget(fields.get("--target"))) {
    throw new TypeError("QA acceptance needs original QA, authorised HTTP URL and fresh output.");
  }
  const cli = fields.get("--cli") ?? DEFAULT_CLI;
  if (!safeArgument(cli)) throw new TypeError("Invalid source CLI path.");
  return {
    cli: resolve(cli), original: resolve(fields.get("--original")),
    target: fields.get("--target"), output: resolve(fields.get("--output")),
  };
}

export function acceptCommandArguments(options) {
  return [options.cli, "qa-accept", "--original", options.original,
    "--target", options.target, "--authorized", "--output", options.output, "--json"];
}

async function trustedDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
    throw new Error("Expected a canonical original or output directory.");
  }
}

async function boundedFile(path, maximum) {
  const original = await lstat(path);
  if (!original.isFile() || original.isSymbolicLink() || original.size < 1
    || original.size > maximum || await realpath(path) !== path) {
    throw new Error("Missing or unsafe original evidence file.");
  }
  const fd = await open(path, "r");
  try {
    const before = await fd.stat();
    if (before.ino !== original.ino || before.size !== original.size) {
      throw new Error("Original file changed before reading.");
    }
    const bytes = Buffer.alloc(original.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) throw new Error("Truncated evidence file.");
      offset += result.bytesRead;
    }
    const after = await lstat(path);
    if (!after.isFile() || after.isSymbolicLink() || after.ino !== original.ino
      || after.size !== original.size || after.mtimeMs !== original.mtimeMs) {
      throw new Error("Original file was replaced while reading.");
    }
    return bytes;
  } finally { await fd.close(); }
}

async function nativeAccept(args) {
  return await new Promise((done) => {
    let stdout = "";
    let stderrBytes = 0;
    let overflow = false;
    let finished = false;
    let timer;
    let child;
    const complete = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done({ code, stdout, overflow });
    };
    try {
      child = spawn(process.execPath, args, {
        shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CI: "true", FORCE_COLOR: "0" },
      });
    } catch { complete(4); return; }
    timer = setTimeout(() => { overflow = true; child.kill(); }, 16 * 60 * 1000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (overflow) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_JSON_BYTES) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 256 * 1024) { overflow = true; child.kill(); }
    });
    child.on("error", () => complete(4));
    child.on("close", (code) => complete(!overflow && Number.isInteger(code)
      && code >= 0 && code <= 4 ? code : 4));
  });
}

/** Only machine-owned fields. No app-provided details or reason text reaches CI. */
export function summarizeAcceptance(value) {
  if (!plain(value) || value.schemaVersion !== "tvdoctor.qa-accept/v1"
    || !["PASS", "REPRODUCED", "REGRESSION_FOUND", "INCONCLUSIVE", "ERROR"].includes(value.status)
    || ![0, 1, 2, 3, 4].includes(value.exitCode)
    || typeof value.shouldFail !== "boolean"
    || value.shouldFail !== (value.exitCode !== 0)
    || (value.status === "PASS" && value.exitCode !== 0)
    || (value.status === "REPRODUCED" && value.exitCode !== 1)
    || (value.status === "REGRESSION_FOUND" && value.exitCode !== 1)
    || (value.status === "INCONCLUSIVE" && ![2, 3].includes(value.exitCode))
    || (value.status === "ERROR" && value.exitCode !== 4)
    || !plain(value.original) || !plain(value.verification) || !plain(value.regression)) {
    throw new Error("Unrecognised or contradictory QA acceptance verdict.");
  }
  const original = value.original;
  const verification = value.verification;
  const regression = value.regression;
  if (!(original.sha256 === null || SHA256.test(original.sha256))
    || !boundedCount(original.verified)
    || !["FIXED", "REPRODUCED", "INCONCLUSIVE", "ERROR", "NOT_RUN"].includes(verification.status)
    || ![verification.fixed, verification.reproduced, verification.inconclusive].every(boundedCount)
    || !["COMPLETED", "INCOMPLETE", "NOT_RUN"].includes(regression.status)
    || ![regression.verified, regression.review, regression.untested].every(boundedCount)
    || !Array.isArray(regression.verifiedIssueIds) || regression.verifiedIssueIds.length > 256
    || regression.verifiedIssueIds.length !== regression.verified
    || !regression.verifiedIssueIds.every((id) => ISSUE_ID.test(id) && !id.includes("::"))
    || new Set(regression.verifiedIssueIds).size !== regression.verified
    || !(value.acceptancePath === null || value.acceptancePath === "qa-accept.json")
    || !(verification.summaryPath === null || verification.summaryPath === "verification/qa-verification.json")
    || !(regression.summaryPath === null || regression.summaryPath === "regression/qa-summary.json")
    || (verification.fixed + verification.reproduced + verification.inconclusive > original.verified)
    || (original.verified > 0 && original.sha256 === null)
    || (verification.status === "NOT_RUN" && (verification.summaryPath !== null
      || verification.fixed + verification.reproduced + verification.inconclusive !== 0))
    || (regression.status === "NOT_RUN" && (regression.summaryPath !== null
      || regression.verified + regression.review + regression.untested !== 0))
    || (verification.status !== "NOT_RUN" && verification.summaryPath === null)
    || (regression.status !== "NOT_RUN" && regression.summaryPath === null)
    || (value.status === "PASS" && (original.verified === 0
      || verification.status !== "FIXED" || verification.fixed !== original.verified
      || verification.reproduced !== 0 || verification.inconclusive !== 0
      || regression.status !== "COMPLETED" || regression.verified !== 0
      || verification.summaryPath === null || regression.summaryPath === null
      || value.acceptancePath === null))
    || (value.status === "REPRODUCED" && verification.reproduced === 0)
    || (value.status === "REGRESSION_FOUND" && (regression.verified === 0 || verification.reproduced !== 0))) {
    throw new Error("QA acceptance counts, provenance or paths are incomplete.");
  }
  return {
    status: value.status, exitCode: value.exitCode,
    originalSha256: original.sha256, originalVerified: original.verified,
    verificationStatus: verification.status,
    originalFixed: verification.fixed,
    originalReproduced: verification.reproduced,
    originalInconclusive: verification.inconclusive,
    verificationPath: verification.summaryPath,
    regressionStatus: regression.status,
    newVerified: regression.verified,
    newReview: regression.review, newUntested: regression.untested,
    newIssueIds: regression.verifiedIssueIds,
    regressionPath: regression.summaryPath,
    acceptancePath: value.acceptancePath,
  };
}

async function savedJson(path, maximum) {
  return JSON.parse((await boundedFile(path, maximum)).toString("utf8"));
}

function sameResult(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Require owned, canonical, bounded saved original replay and new scan proof. */
export async function validateAcceptanceArtifacts(summary, output, expectedTarget) {
  const root = resolve(output);
  await trustedDirectory(root);
  if (summary.acceptancePath !== "qa-accept.json") {
    throw new Error("Missing canonical acceptance summary.");
  }
  const saved = summarizeAcceptance(await savedJson(join(root, "qa-accept.json"), MAX_SUMMARY_BYTES));
  if (!sameResult(saved, summary)) throw new Error("Acceptance stdout and artifact disagree.");

  if (summary.verificationPath !== null) {
    const rootVerify = join(root, "verification");
    await trustedDirectory(rootVerify);
    const replayed = summarizeVerification(await savedJson(
      join(rootVerify, "qa-verification.json"), MAX_SUMMARY_BYTES));
    if (replayed.sha256 !== summary.originalSha256 || replayed.originalVerified !== summary.originalVerified
      || replayed.status !== summary.verificationStatus
      || replayed.fixed !== summary.originalFixed
      || replayed.reproduced !== summary.originalReproduced
      || replayed.inconclusive !== summary.originalInconclusive
      || replayed.summaryPath !== "qa-verification.json") {
      throw new Error("Original replay proof changed or mismatched.");
    }
  }

  if (summary.regressionPath !== null) {
    const regressionRoot = join(root, "regression");
    await trustedDirectory(regressionRoot);
    await trustedDirectory(join(regressionRoot, "original"));
    const fresh = await savedJson(join(regressionRoot, "qa-summary.json"), MAX_SUMMARY_BYTES);
    const reportPath = join(regressionRoot, "original", "report.json");
    const report = await savedJson(reportPath, MAX_REPORT_BYTES);
    if (!plain(fresh) || fresh.schemaVersion !== "tvdoctor.qa/v1" || fresh.source !== "url"
      || !plain(fresh.summary) || fresh.summary.routes !== 1
      || fresh.originalPath !== reportPath
      || fresh.summaryPath !== join(regressionRoot, "qa-summary.json")
      || fresh.summary.verified !== summary.newVerified
      || fresh.summary.review !== summary.newReview
      || fresh.summary.untested !== summary.newUntested
      || (summary.regressionStatus === "COMPLETED" && (fresh.exitCode !== (summary.newVerified > 0 ? 1 : 0)
        || fresh.status !== (summary.newVerified > 0 ? "ACTION_REQUIRED"
          : summary.newReview > 0 ? "REVIEW_REQUIRED" : "NO_VERIFIED_FAILURES_IN_COVERAGE")))
      || (summary.regressionStatus === "COMPLETED" && (fresh.summary.incompleteRoutes !== 0
        || ![0, 1].includes(fresh.exitCode) || fresh.shouldFail !== (fresh.exitCode === 1)))
      || (summary.regressionStatus === "INCOMPLETE"
        && (fresh.status !== "INCONCLUSIVE" || fresh.exitCode !== 3 || fresh.shouldFail !== true))
      || !plain(report) || report.schemaVersion !== "tvdoctor.report/v1"
      || !plain(report.run) || !plain(report.target)
      || !plain(report.coverage) || !plain(report.coverage.budget)
      || !Array.isArray(report.coverage.budget.exhausted)
      || !Array.isArray(report.coverage.packs)
      || (summary.regressionStatus === "COMPLETED" && (report.run.status !== "completed"
        || report.coverage.budget.exhausted.length > 0
        || !report.coverage.packs.some((pack) => pack?.status === "completed")
        || report.coverage.packs.some((pack) => pack?.status === "partial")))
      || report.target.platform !== "web" || report.target.environment?.inputMode !== "keyboard") {
      throw new Error("Fresh QA report invalid or incomplete.");
    }
    let reported;
    let expected;
    try { reported = new URL(report.target.location); expected = new URL(expectedTarget); }
    catch { throw new Error("Original target cannot be checked against fresh QA."); }
    if (reported.origin !== expected.origin || reported.username || reported.password
      || reported.search || reported.hash) throw new Error("Fresh QA target drifted.");
  }
  // Avoid serialising any path, reason, observed text or private browser error.
  return true;
}

export function acceptanceAnnotations(summary) {
  const lines = [];
  for (const issue of summary.newIssueIds.slice(0, MAX_ANNOTATIONS)) {
    lines.push(`::notice title=UIProof new VERIFIED regression::${issue}`);
  }
  if (summary.status !== "PASS") {
    lines.push("::warning title=UIProof QA acceptance::Open original and post-repair evidence artifacts; acceptance not proven.");
  }
  return lines;
}

export function acceptanceMarkdown(summary) {
  return ["## UIProof post-repair acceptance", "",
    `- Native result: **${summary.status}**`,
    `- Original VERIFIED: **${summary.originalVerified}**; independently FIXED: **${summary.originalFixed}**, REPRODUCED: **${summary.originalReproduced}**, INCONCLUSIVE: **${summary.originalInconclusive}**`,
    `- Fresh QA coverage: **${summary.regressionStatus}**; new VERIFIED: **${summary.newVerified}**, REVIEW: **${summary.newReview}**, UNTESTED: **${summary.newUntested}**`,
    "- Saved artifacts: original QA, independent verification and fresh regression evidence.", "",
    ...summary.newIssueIds.slice(0, MAX_ANNOTATIONS).map((id) => `- New VERIFIED: ${id}`),
    "", "PASS requires original positive replay confirmation and complete bounded fresh QA coverage, not disappearance of an original issue.",
    "A passing scan does not establish whole-app regression freedom or WCAG conformance.", ""].join("\n");
}

export async function runAcceptCi(options, dependencies = {}) {
  const io = dependencies.io ?? process.stdout;
  const fail = (code) => {
    io.write("::error title=UIProof post-repair acceptance::Acceptance evidence missing, incomplete or inconsistent.\n");
    return code;
  };
  let original;
  try {
    const exists = await lstat(options.output).then(() => true, (e) => {
      if (e?.code === "ENOENT") return false;
      throw e;
    });
    if (exists) return fail(2);
    original = await loadOriginalQa(options.original);
    if (inside(original.root, options.output) || inside(options.output, original.root)) return fail(2);
    await mkdir(dirname(options.output), { recursive: true });
    await trustedDirectory(dirname(options.output));
    if (dependencies.executeCli === undefined) await boundedFile(options.cli, MAX_REPORT_BYTES);
  } catch { return fail(3); }

  let execution;
  try { execution = await (dependencies.executeCli ?? nativeAccept)(acceptCommandArguments(options)); }
  catch { return fail(4); }
  const code = execution?.code;
  if (!Number.isInteger(code) || code < 0 || code > 4) return fail(4);
  let summary;
  let valid = true;
  try {
    if (execution.overflow || typeof execution.stdout !== "string"
      || Buffer.byteLength(execution.stdout, "utf8") > MAX_JSON_BYTES) {
      throw new Error("Bounded output invalid.");
    }
    summary = summarizeAcceptance(JSON.parse(execution.stdout));
    if (code !== summary.exitCode || summary.originalSha256 !== original.reportSha256
      || summary.originalVerified !== original.originalVerified) {
      throw new Error("Acceptance did not verify the original report.");
    }
    if (summary.acceptancePath !== null) {
      await validateAcceptanceArtifacts(summary, options.output, options.target);
    }
    else if (code === 0 || code === 1 || code === 3) {
      throw new Error("Missing post-repair acceptance artifacts.");
    }
  } catch { valid = false; }
  try { if (!await originalUnchanged(original)) valid = false; }
  catch { valid = false; }
  if (!valid) return fail(code === 0 ? 3 : code);
  if (code === 2 || code === 4) return fail(code);
  const stepSummary = dependencies.stepSummary === undefined
    ? process.env.GITHUB_STEP_SUMMARY : dependencies.stepSummary;
  if (safeArgument(stepSummary)) {
    try { await appendFile(stepSummary, acceptanceMarkdown(summary) + "\n", "utf8"); }
    catch { io.write("::warning title=UIProof QA acceptance::Optional GitHub summary unavailable.\n"); }
  }
  for (const line of acceptanceAnnotations(summary)) io.write(line + "\n");
  io.write(`UIProof post-repair acceptance: ${summary.status}; original FIXED=${summary.originalFixed}; REPRODUCED=${summary.originalReproduced}; INCONCLUSIVE=${summary.originalInconclusive}; new VERIFIED=${summary.newVerified}.\n`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runAcceptCi(parseAcceptCiOptions(process.argv.slice(2))); }
  catch {
    process.stderr.write("UIProof QA acceptance CI: invalid invocation.\n");
    process.exitCode = 2;
  }
}
