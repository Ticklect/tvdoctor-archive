#!/usr/bin/env node

// CI-only envelope around the independent PUBLIC uiproof qa-verify command.
// Never infer a repair from missing scan findings, never replay actions here,
// and never echo application/browser stdout, stderr, paths, or explanations.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFile, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 1024 * 1024;
const MAX_ANNOTATIONS = 12;
const MAX_FINDINGS = 256;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u;
const RULE = /^[A-Za-z0-9_.:-]{1,128}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const CLASSIFICATIONS = new Set(["FIXED", "REPRODUCED", "INCONCLUSIVE"]);
const STATES = new Set(CLASSIFICATIONS);

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value, max = 4096) {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && value.trim() === value && ![...value].some((ch) => {
      const n = ch.codePointAt(0);
      return n <= 31 || n === 127 || (n >= 128 && n <= 159);
    });
}

function allowedUrl(value) {
  if (!boundedText(value, 2048) || value.includes("\\")) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

export function parseVerifyCiOptions(args) {
  const fields = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!["--original", "--target", "--output", "--cli"].includes(key) || fields.has(key)) {
      throw new TypeError("Unknown or duplicate verification CI option.");
    }
    const value = args[i + 1];
    if (!boundedText(value) || value.startsWith("--")) {
      throw new TypeError("Invalid verification CI option value.");
    }
    fields.set(key, value);
  }
  if (!fields.has("--original") || !fields.has("--output") || !allowedUrl(fields.get("--target"))) {
    throw new TypeError("Verification CI requires original bundle, safe URL and new output.");
  }
  const cli = fields.get("--cli") ?? DEFAULT_CLI;
  if (!boundedText(cli)) throw new TypeError("Invalid CLI binary path.");
  return { original: resolve(fields.get("--original")), target: fields.get("--target"),
    output: resolve(fields.get("--output")), cli: resolve(cli) };
}

export function verifyCommandArguments(options) {
  return [options.cli, "qa-verify", "--original", options.original,
    "--target", options.target, "--authorized", "--output", options.output, "--json"];
}

async function ordinaryFile(path, maximum) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > maximum
    || await realpath(path) !== path) throw new Error("Missing or unsafe evidence file.");
  return info;
}

async function ordinaryDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
    throw new Error("Missing or unsafe evidence directory.");
  }
}

async function stableBytes(path, maximum) {
  const stat = await ordinaryFile(path, maximum);
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (opened.size !== stat.size || opened.ino !== stat.ino) throw new Error("Changed evidence.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Truncated evidence.");
      offset += bytesRead;
    }
    const after = await lstat(path);
    if (!after.isFile() || after.isSymbolicLink() || after.ino !== stat.ino
      || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      throw new Error("Original evidence changed during read.");
    }
    return bytes;
  } finally { await handle.close(); }
}

function hash(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

function pathWithin(parent, child) {
  const rest = relative(parent, child);
  return rest === "" || (rest !== ".." && !rest.startsWith(".." + sep)
    && !isAbsolute(rest));
}

export async function loadOriginalQa(input) {
  const resolved = resolve(input);
  const originalStat = await lstat(resolved);
  const root = originalStat.isDirectory() ? resolved : dirname(resolved);
  if (originalStat.isSymbolicLink() || (originalStat.isFile() && basename(resolved) !== "qa-summary.json")) {
    throw new Error("Invalid original QA bundle selection.");
  }
  await ordinaryDirectory(root);
  await ordinaryDirectory(join(root, "original"));
  const files = [
    ["original/report.json", MAX_REPORT_BYTES],
    ["qa-summary.json", MAX_SUMMARY_BYTES],
    ["handoff.json", MAX_SUMMARY_BYTES],
    ["AGENT_REPAIR_BRIEF.md", 256 * 1024],
  ];
  const hashes = new Map();
  let rawSummary;
  for (const [name, maximum] of files) {
    const content = await stableBytes(join(root, name), maximum);
    hashes.set(name, hash(content));
    if (name === "qa-summary.json") rawSummary = JSON.parse(content.toString("utf8"));
  }
  if (!object(rawSummary) || rawSummary.schemaVersion !== "tvdoctor.qa/v1"
    || rawSummary.source !== "url" || rawSummary.status !== "ACTION_REQUIRED"
    || !object(rawSummary.summary) || !nonnegative(rawSummary.summary.verified)
    || rawSummary.summary.verified < 1) {
    throw new Error("Original QA bundle lacks independently verifiable findings.");
  }
  return { root, reportSha256: hashes.get("original/report.json"),
    originalVerified: rawSummary.summary.verified, hashes, files };
}

export async function originalUnchanged(original) {
  for (const [name, maximum] of original.files) {
    if (hash(await stableBytes(join(original.root, name), maximum)) !== original.hashes.get(name)) return false;
  }
  return true;
}

function safeFindings(findings) {
  if (!Array.isArray(findings) || findings.length > MAX_FINDINGS) {
    throw new Error("Invalid verification findings.");
  }
  const identities = new Set();
  return findings.map((finding) => {
    if (!object(finding) || !ID.test(finding.issueId) || finding.issueId.includes("::")
      || !RULE.test(finding.rule)
      || !CLASSIFICATIONS.has(finding.classification) || identities.has(finding.issueId)) {
      throw new Error("Untrusted verification finding.");
    }
    identities.add(finding.issueId);
    return { id: finding.issueId, classification: finding.classification };
  });
}

/** Strictly validate the source engine's versioned public result contract. */
export function summarizeVerification(result) {
  if (!object(result) || result.schemaVersion !== "tvdoctor.qa-verification/v1") {
    throw new Error("Unknown verification protocol.");
  }
  const status = result.status;
  const exitCode = result.exitCode;
  if (!(STATES.has(status) || status === "ERROR")
    || ![0, 1, 2, 3, 4].includes(exitCode) || typeof result.shouldFail !== "boolean"
    || result.shouldFail !== (exitCode !== 0)
    || (status === "FIXED" && exitCode !== 0)
    || (status === "REPRODUCED" && exitCode !== 1)
    || (status === "INCONCLUSIVE" && ![2, 3].includes(exitCode))
    || (status === "ERROR" && exitCode !== 4)) {
    throw new Error("Inconsistent verification verdict.");
  }
  const counts = result.counts;
  if (!(result.originalSha256 === null || SHA256.test(result.originalSha256)) || !object(counts)
    || ![counts.originalVerified, counts.checked, counts.fixed, counts.reproduced,
      counts.inconclusive, counts.unsupported].every(nonnegative)
    || (result.verificationPath !== null && result.verificationPath !== "qa-verification.json")) {
    throw new Error("Missing or invalid verification provenance.");
  }
  const findings = safeFindings(result.perIssue);
  const total = counts.fixed + counts.reproduced + counts.inconclusive;
  if (!nonnegative(total) || total !== counts.originalVerified || findings.length !== total
    || findings.filter((finding) => finding.classification === "FIXED").length !== counts.fixed
    || findings.filter((finding) => finding.classification === "REPRODUCED").length !== counts.reproduced
    || findings.filter((finding) => finding.classification === "INCONCLUSIVE").length !== counts.inconclusive
    || counts.checked > total || counts.unsupported > counts.inconclusive
    || (status === "FIXED" && (total === 0 || counts.fixed !== total
      || counts.unsupported !== 0 || counts.checked !== total))
    || (status === "REPRODUCED" && counts.reproduced === 0)
    || (status === "INCONCLUSIVE" && counts.reproduced > 0)
    || (total > 0 && result.originalSha256 === null)) {
    throw new Error("Contradictory or incomplete verification counts.");
  }
  return { status, exitCode, shouldFail: result.shouldFail, sha256: result.originalSha256,
    fixed: counts.fixed, reproduced: counts.reproduced,
    inconclusive: counts.inconclusive, checked: counts.checked, unsupported: counts.unsupported,
    originalVerified: counts.originalVerified, findings, summaryPath: result.verificationPath };
}

export async function validateVerificationArtifact(summary, output) {
  const root = resolve(output);
  await ordinaryDirectory(root);
  if (summary.summaryPath !== "qa-verification.json") {
    throw new Error("Verification report path escapes owned output.");
  }
  const path = join(root, summary.summaryPath);
  const stored = summarizeVerification(JSON.parse((await stableBytes(path, MAX_SUMMARY_BYTES)).toString("utf8")));
  if (stored.status !== summary.status || stored.exitCode !== summary.exitCode
    || stored.sha256 !== summary.sha256 || stored.fixed !== summary.fixed
    || stored.reproduced !== summary.reproduced || stored.inconclusive !== summary.inconclusive
    || stored.originalVerified !== summary.originalVerified || stored.checked !== summary.checked
    || stored.unsupported !== summary.unsupported
    || stored.summaryPath !== summary.summaryPath || stored.findings.length !== summary.findings.length
    || stored.findings.some((finding, i) => finding.id !== summary.findings[i].id
      || finding.classification !== summary.findings[i].classification)) {
    throw new Error("Stored report contradicts public CLI output.");
  }
}

export function verificationAnnotations(summary) {
  const lines = [];
  for (const finding of summary.findings.slice(0, MAX_ANNOTATIONS)) {
    // No source lines, paths, browser URLs, titles, observed text, or explanations.
    lines.push(`::notice title=UIProof ${finding.classification}::${finding.id}`);
  }
  if (summary.status !== "FIXED") {
    lines.push("::warning title=UIProof independent QA verification::See retained original and verification artifacts.");
  }
  return lines;
}

export function verificationMarkdown(summary) {
  return ["## UIProof independent QA verification", "",
    `- Native verdict: **${summary.status}**`,
    `- Original independently checked issues: **${summary.fixed + summary.reproduced + summary.inconclusive}**`,
    `- **${summary.fixed} FIXED**, **${summary.reproduced} REPRODUCED**, **${summary.inconclusive} INCONCLUSIVE**`,
    "- Original QA and independent post-repair artifacts are uploaded separately.", "",
    ...summary.findings.slice(0, MAX_ANNOTATIONS).map((finding) => `- ${finding.id}: ${finding.classification}`),
    "", "Only the original, independently replayed positive assertions can establish FIXED.",
    "Missing findings in a fresh scan alone do not prove repair.", ""].join("\n");
}

async function nativeVerify(args) {
  return await new Promise((done) => {
    let stdout = "";
    let stderrBytes = 0;
    let overflow = false;
    let completed = false;
    let child;
    let timer;
    const finish = (code) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      done({ code, stdout, overflow });
    };
    try {
      child = spawn(process.execPath, args, {
        shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CI: "true", FORCE_COLOR: "0" },
      });
    } catch { finish(4); return; }
    timer = setTimeout(() => { overflow = true; child.kill(); }, 12 * 60 * 1000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (overflow) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_JSON_BYTES) { overflow = true; child.kill(); }
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 256 * 1024) { overflow = true; child.kill(); }
    });
    child.on("error", () => finish(4));
    child.on("close", (code) => finish(Number.isInteger(code) && code >= 0 && code <= 4 ? code : 4));
  });
}

export async function runVerificationCi(options, dependencies = {}) {
  const io = dependencies.io ?? process.stdout;
  const fail = (code) => {
    io.write("::error title=UIProof QA verification::Verification evidence missing, incomplete or inconsistent.\n");
    return code;
  };
  let original;
  try {
    if (await lstat(options.output).then(() => true, (error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    })) return fail(2);
    await ordinaryDirectory(dirname(options.output));
    original = await loadOriginalQa(options.original);
    if (pathWithin(original.root, options.output) || pathWithin(options.output, original.root)) {
      return fail(2);
    }
    if (dependencies.executeCli === undefined) await ordinaryFile(options.cli, MAX_REPORT_BYTES);
  } catch { return fail(3); }
  let result;
  try { result = await (dependencies.executeCli ?? nativeVerify)(verifyCommandArguments(options)); }
  catch { return fail(4); }
  const code = result?.code;
  if (!Number.isInteger(code) || code < 0 || code > 4) return fail(4);
  let summary;
  let valid = true;
  try {
    if (result.overflow || typeof result.stdout !== "string"
      || Buffer.byteLength(result.stdout, "utf8") > MAX_JSON_BYTES) {
      throw new Error("Invalid bounded public CLI output.");
    }
    summary = summarizeVerification(JSON.parse(result.stdout));
    if (summary.exitCode !== code || summary.sha256 !== original.reportSha256
      || summary.originalVerified !== original.originalVerified) {
      throw new Error("Public verification disagrees with original evidence.");
    }
    if (summary.summaryPath !== null) await validateVerificationArtifact(summary, options.output);
    else if (code !== 2 && code !== 4) throw new Error("Missing owned verification artifact.");
  } catch { valid = false; }
  try { if (!await originalUnchanged(original)) valid = false; }
  catch { valid = false; }
  if (!valid) return fail(code === 0 ? 3 : code);
  if (code === 2 || code === 4) return fail(code);
  const stepSummary = dependencies.stepSummary === undefined
    ? process.env.GITHUB_STEP_SUMMARY : dependencies.stepSummary;
  if (boundedText(stepSummary)) {
    try { await appendFile(stepSummary, verificationMarkdown(summary) + "\n", "utf8"); }
    catch { io.write("::warning title=UIProof QA summary::Optional GitHub summary unavailable.\n"); }
  }
  for (const line of verificationAnnotations(summary)) io.write(line + "\n");
  io.write(`UIProof QA verification: ${summary.status}; FIXED=${summary.fixed}; REPRODUCED=${summary.reproduced}; INCONCLUSIVE=${summary.inconclusive}.\n`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runVerificationCi(parseVerifyCiOptions(process.argv.slice(2))); }
  catch {
    process.stderr.write("UIProof QA verification CI: invalid invocation.\n");
    process.exitCode = 2;
  }
}
