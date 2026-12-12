#!/usr/bin/env node

// GitHub CI presentation adapter for the public source CLI `uiproof qa`.
// Its browser decisions, findings and native exit codes belong exclusively to
// the CLI. This process prints bounded trusted metadata, never app observations.
import { spawn } from "node:child_process";
import { appendFile, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
const STATUSES = new Set(["ACTION_REQUIRED", "REVIEW_REQUIRED", "NO_VERIFIED_FAILURES_IN_COVERAGE", "INCONCLUSIVE"]);
const ISSUE_ID = /^[A-Za-z0-9_.:-]{1,256}$/u;
const DISPLAY_ISSUE_ID = /^TVDOCTOR-[A-Za-z0-9_.:-]{1,80}$/u;

function publishableIssueId(id) {
  return typeof id === "string" && DISPLAY_ISSUE_ID.test(id)
    && !id.includes("::")
    && !/(?:password|secret|token|cookie|bearer|credential|api.?key)/iu.test(id);
}

function ordinary(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeValue(value, maximum = 4096) {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
    && value.trim() === value && ![...value].some((character) => {
      const code = character.codePointAt(0);
      return code <= 31 || code === 127 || (code >= 128 && code <= 159);
    });
}

function safeUrl(value) {
  if (!safeValue(value, 2048) || value.includes("\\")) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function parseQaCiOptions(argv) {
  const fields = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!["--target", "--output", "--cli"].includes(key) || fields.has(key)) {
      throw new TypeError("Invalid or repeated QA CI option.");
    }
    const value = argv[i + 1];
    if (!safeValue(value) || value.startsWith("--")) {
      throw new TypeError("QA CI option requires a bounded value.");
    }
    fields.set(key, value);
  }
  const target = fields.get("--target");
  const output = fields.get("--output");
  if (!safeUrl(target) || !safeValue(output)) {
    throw new TypeError("QA CI requires a credential-free HTTP(S) target and fresh --output directory.");
  }
  const cli = fields.get("--cli") ?? DEFAULT_CLI;
  if (!safeValue(cli)) throw new TypeError("Invalid QA CLI path.");
  return { target, output: resolve(output), cli: resolve(cli) };
}

export function qaCommandArguments(options) {
  return [options.cli, "qa", options.target, "--output", options.output, "--json"];
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

/** Validate only known machine-owned status/issue-ID fields. Ignore private prose. */
export function summarizeQa(response) {
  if (!ordinary(response) || response.schemaVersion !== "tvdoctor.qa/v1"
    || !STATUSES.has(response.status) || !["url", "project"].includes(response.source)
    || typeof response.shouldFail !== "boolean"
    || ![0, 1, 2, 3, 4].includes(response.exitCode)
    || response.shouldFail !== (response.exitCode !== 0)
    || (response.status === "INCONCLUSIVE" && ![2, 3, 4].includes(response.exitCode))
    || (response.status === "NO_VERIFIED_FAILURES_IN_COVERAGE" && response.exitCode !== 0)) {
    throw new TypeError("Invalid QA result envelope.");
  }
  const summary = response.summary;
  if (response.source !== "url") {
    throw new TypeError("QA URL adapter received a different source mode.");
  }
  if (response.status === "REVIEW_REQUIRED" && response.exitCode !== 0) {
    throw new TypeError("Review-only QA must not fail the verified-finding policy.");
  }
  if (summary === null && response.status !== "INCONCLUSIVE") {
    throw new TypeError("Completed QA requires summary counts.");
  }
  if (summary !== null && (!ordinary(summary)
    || !["routes", "verified", "review", "untested", "incompleteRoutes", "selected"]
      .every((key) => count(summary[key])) || summary.incompleteRoutes > summary.routes
    || summary.routes !== 1 || summary.selected > summary.verified + summary.review
    || summary.selected > 3
    || (response.status === "ACTION_REQUIRED" && summary.verified === 0)
    || (response.status === "REVIEW_REQUIRED" && (summary.verified > 0 || summary.review === 0))
    || (response.status === "NO_VERIFIED_FAILURES_IN_COVERAGE"
      && (summary.verified > 0 || summary.review > 0))
    || (response.status !== "INCONCLUSIVE" && summary.incompleteRoutes > 0))) {
    throw new TypeError("Invalid QA finding counts or incomplete coverage.");
  }
  return { status: response.status, shouldFail: response.shouldFail,
    exitCode: response.exitCode, source: response.source,
    routes: summary?.routes ?? 0,
    verified: summary?.verified ?? 0, review: summary?.review ?? 0,
    untested: summary?.untested ?? 0, incompleteRoutes: summary?.incompleteRoutes ?? 0,
    selected: summary?.selected ?? 0, reviewIssueIds: [],
    summaryPath: response.summaryPath ?? null, originalPath: response.originalPath ?? null,
    handoffPath: response.handoffPath ?? null, agentBriefPath: response.agentBriefPath ?? null };
}

function exactChild(root, path, subPath) {
  const candidate = resolve(path);
  const rest = relative(root, candidate);
  return rest === subPath && rest !== ".." && !rest.startsWith(".." + sep)
    && !isAbsolute(rest);
}

function within(root, path) {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest));
}

async function appendSafeStepSummary(path, output, markdown) {
  const root = resolve(output);
  const requested = resolve(path);
  const parent = await realpath(dirname(requested));
  if (within(root, requested) || within(root, join(parent, basename(requested)))) {
    throw new TypeError("Job summary may not overwrite preserved QA artifacts.");
  }
  const entry = await lstat(requested).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (entry !== null) {
    if (!entry.isFile() || entry.isSymbolicLink() || within(root, await realpath(requested))) {
      throw new TypeError("Unsafe job summary file.");
    }
    // A hard link outside the output root could otherwise append to original
    // evidence even though its own file name appears unrelated.
    for (const name of ["qa-summary.json", join("original", "report.json"),
      "handoff.json", "AGENT_REPAIR_BRIEF.md"]) {
      const original = await lstat(join(root, name)).catch(() => null);
      if (original && original.dev === entry.dev && original.ino === entry.ino) {
        throw new TypeError("Job summary aliases preserved QA evidence.");
      }
    }
  }
  await appendFile(requested, markdown, "utf8");
}

async function artifactFile(root, path, subPath, maximum = MAX_ARTIFACT_BYTES) {
  if (!exactChild(root, path, subPath)) throw new TypeError("Unexpected QA artifact path.");
  if (subPath.includes(sep)) {
    const directory = join(root, "original");
    const dirStat = await lstat(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()
      || await realpath(directory) !== directory) throw new TypeError("Unsafe QA report directory.");
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > maximum
    || await realpath(path) !== path) throw new TypeError("Unsafe QA artifact file.");
  return stat;
}

async function readBoundedArtifact(path, expected) {
  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== expected.size || before.ino !== expected.ino) {
      throw new TypeError("QA artifact changed before reading.");
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (chunk.bytesRead === 0) throw new TypeError("Truncated QA artifact.");
      offset += chunk.bytesRead;
    }
    const after = await lstat(path);
    if (!after.isFile() || after.isSymbolicLink() || after.size !== expected.size
      || after.ino !== expected.ino || after.mtimeMs !== expected.mtimeMs) {
      throw new TypeError("QA artifact was replaced during reading.");
    }
    return bytes;
  } finally { await handle.close(); }
}

// Mirror the report triage's original-evidence categories. This does not
// reproduce an issue, run an oracle or establish that a fix has been made.
function originalClassification(issue) {
  if (!ordinary(issue) || typeof issue.id !== "string" || !ISSUE_ID.test(issue.id)
    || typeof issue.rule !== "string"
    || !Array.isArray(issue.evidence) || !ordinary(issue.reproduction)
    || typeof issue.severity !== "string" || typeof issue.confidence !== "string") {
    throw new TypeError("Invalid original issue metadata.");
  }
  if (issue.severity === "info" || issue.rule === "remote.startup-blocker"
    || issue.confidence === "unobservable") return "UNTESTED";
  return issue.confidence === "deterministic"
    && issue.evidence.some((entry) => ordinary(entry) && entry.kind === "deterministic-failure")
    && issue.reproduction.status === "available"
    && issue.reproduction.confidence === "deterministic" ? "VERIFIED" : "REVIEW";
}

function originalIssueIndex(original, summary) {
  if (!ordinary(original) || original.schemaVersion !== "tvdoctor.report/v1"
    || !Array.isArray(original.issues) || original.issues.length > 10_000) {
    throw new TypeError("Invalid original report provenance.");
  }
  const issueMap = new Map();
  const total = { VERIFIED: 0, REVIEW: 0, UNTESTED: 0 };
  for (const issue of original.issues) {
    const classification = originalClassification(issue);
    if (issueMap.has(issue.id)) throw new TypeError("Duplicated original issue ID.");
    issueMap.set(issue.id, { classification, rule: issue.rule, evidence: issue.evidence });
    total[classification] += 1;
  }
  if (total.VERIFIED !== summary.verified || total.REVIEW !== summary.review
    || total.UNTESTED !== summary.untested) {
    throw new TypeError("Original report and QA counts disagree.");
  }
  return issueMap;
}

function checkedReviewIssueIds(handoff, summary, sourceIssues) {
  if (!ordinary(handoff) || handoff.schemaVersion !== "tvdoctor.first-run-handoff/v1"
    || handoff.source !== "report" || handoff.status !== summary.status
    || handoff.shouldFail !== (summary.status === "ACTION_REQUIRED" || summary.status === "INCONCLUSIVE")
    || !ordinary(handoff.summary) || !Array.isArray(handoff.findings)
    || handoff.findings.length !== summary.selected || handoff.findings.length > 3
    || !["routes", "verified", "review", "untested", "incompleteRoutes", "selected"]
      .every((key) => handoff.summary[key] === summary[key])) {
    throw new TypeError("Saved handoff and source QA disagree.");
  }
  const seen = new Set();
  const reviewIssueIds = [];
  let verifiedSelected = 0;
  let reviewSelected = 0;
  let startedReview = false;
  for (const finding of handoff.findings) {
    if (!ordinary(finding) || !ISSUE_ID.test(finding.issueId)
      || seen.has(finding.issueId) || finding.routeId !== null
      || !ordinary(finding.commands) || !ordinary(finding.reproduction)
      || finding.reproduction.freshlyVerified !== false
      || typeof finding.rule !== "string") {
      throw new TypeError("Invalid handoff issue metadata.");
    }
    seen.add(finding.issueId);
    const original = sourceIssues.get(finding.issueId);
    if (!original || finding.rule !== original.rule) {
      throw new TypeError("Handoff issue missing from original report.");
    }
    if (finding.classification === "VERIFIED_ORIGINAL") {
      if (startedReview || original.classification !== "VERIFIED"
        || finding.reproduction.stored !== true) {
        throw new TypeError("Handoff VERIFIED issue lacks original evidence.");
      }
      verifiedSelected += 1;
    } else if (finding.classification === "REVIEW_ORIGINAL") {
      startedReview = true;
      if (original.classification !== "REVIEW" || original.evidence.length === 0
        || /(?:^|[.-])modal(?:[.-]|$)/iu.test(original.rule)
        || finding.reproduction.stored !== false || finding.replayArtifactVerified !== false
        || finding.commands.reproduce !== null || finding.commands.verifyFix !== null
        || finding.commands.regressionCompare !== null) {
        throw new TypeError("REVIEW lead incorrectly claims deterministic verification.");
      }
      reviewSelected += 1;
      // Only source-generated opaque IDs are safe to print. Ignore suspicious
      // IDs rather than copying report-controlled words or markdown into CI.
      if (publishableIssueId(finding.issueId)) {
        reviewIssueIds.push(finding.issueId);
      }
    } else {
      throw new TypeError("Unknown original handoff classification.");
    }
  }
  if (verifiedSelected > summary.verified || reviewSelected > summary.review) {
    throw new TypeError("Selected handoff findings exceed source evidence.");
  }
  return reviewIssueIds;
}

export async function validateQaArtifacts(summary, output) {
  const root = resolve(output);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root) !== root) {
    throw new TypeError("Missing or unsafe QA report output.");
  }
  // QA may fail before a browser report exists. Its preserved INCONCLUSIVE
  // summary remains useful, but can never be promoted to a successful check.
  const incompleteBeforeEvidence = summary.status === "INCONCLUSIVE"
    && summary.shouldFail && summary.originalPath === null
    && summary.handoffPath === null && summary.agentBriefPath === null;
  const required = [
    ["summaryPath", "qa-summary.json", MAX_ARTIFACT_BYTES],
    ...(incompleteBeforeEvidence ? [] : [
      ["originalPath", join("original", "report.json"), 16 * 1024 * 1024],
      ["handoffPath", "handoff.json", MAX_ARTIFACT_BYTES],
      ["agentBriefPath", "AGENT_REPAIR_BRIEF.md", 512 * 1024],
    ]),
  ];
  const artifactStats = new Map();
  for (const [key, subPath, maxBytes] of required) {
    const absolute = summary[key];
    if (!safeValue(absolute) || !isAbsolute(absolute)) {
      throw new TypeError("QA source omitted a required original artifact.");
    }
    artifactStats.set(key, await artifactFile(root, absolute, subPath, maxBytes));
  }
  const file = resolve(summary.summaryPath);
  const metadata = await artifactFile(root, file, "qa-summary.json");
  const bytes = await readBoundedArtifact(file, metadata);
  const original = JSON.parse(bytes.toString("utf8"));
  const checked = summarizeQa(original);
  if (checked.status !== summary.status || checked.shouldFail !== summary.shouldFail
    || checked.exitCode !== summary.exitCode || checked.source !== summary.source
    || checked.routes !== summary.routes || checked.selected !== summary.selected
    || checked.incompleteRoutes !== summary.incompleteRoutes
    || checked.verified !== summary.verified || checked.review !== summary.review
    || checked.untested !== summary.untested) {
    throw new TypeError("QA summary and CLI JSON disagree.");
  }
  if (["summaryPath", "originalPath", "handoffPath", "agentBriefPath"]
    .some((key) => checked[key] !== summary[key])) {
    throw new TypeError("QA artifact paths and saved metadata disagree.");
  }
  if (incompleteBeforeEvidence) return { reviewIssueIds: [] };
  const reportBytes = await readBoundedArtifact(summary.originalPath, artifactStats.get("originalPath"));
  const sourceIssues = originalIssueIndex(JSON.parse(reportBytes.toString("utf8")), summary);
  const handoffBytes = await readBoundedArtifact(summary.handoffPath, artifactStats.get("handoffPath"));
  const reviewIssueIds = checkedReviewIssueIds(
    JSON.parse(handoffBytes.toString("utf8")), summary, sourceIssues,
  );
  return { reviewIssueIds };
}

export function qaAnnotationLines(summary) {
  const annotations = [];
  if (summary.status === "INCONCLUSIVE") {
    annotations.push("::error title=UIProof QA inconclusive::Some original evidence is incomplete or unavailable.");
  } else if (summary.status === "ACTION_REQUIRED") {
    annotations.push("::warning title=UIProof QA findings::Original VERIFIED findings need repair; review the retained QA artifact.");
  }
  return annotations;
}

export function qaSummaryMarkdown(summary) {
  const reviewIds = Array.isArray(summary.reviewIssueIds)
    ? summary.reviewIssueIds.filter(publishableIssueId).slice(0, 3) : [];
  return [
    "## UIProof QA",
    "",
    `- Result: **${summary.status}** (native CLI verdict)`,
    `- Original findings: **${summary.verified} VERIFIED**, **${summary.review} REVIEW**, **${summary.untested} UNTESTED** across **${summary.routes} route(s)**`,
    "- Evidence: download the tvdoctor-qa artifact containing the original local reports.",
    ...(reviewIds.length === 0 ? [] : [
      "",
      "### Original REVIEW leads (unconfirmed)",
      ...reviewIds.map((id) => `- \`${id}\``),
      "Inspect these issue IDs in the retained report. They have no trusted replay or independent FIXED result.",
    ]),
    "",
    "A bounded passing result does not establish that the whole website has no defects. REVIEW findings require independent confirmation.",
    "",
  ].join("\n");
}

async function nativeQa(args) {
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
        env: { ...process.env, FORCE_COLOR: "0", CI: "true" },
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
    child.on("close", (code) => finish(!overflow && Number.isInteger(code)
      && code >= 0 && code <= 4 ? code : 4));
  });
}

export async function runQaCi(options, dependencies = {}) {
  const io = dependencies.io ?? process.stdout;
  const fail = (message, code) => { io.write(`::error title=UIProof QA integration::${message}\n`); return code; };
  try {
    const existing = await lstat(options.output).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (existing !== null) return fail("QA output directory must be new.", 2);
    if (dependencies.executeCli === undefined) {
      const cli = await lstat(options.cli);
      if (!cli.isFile() || cli.isSymbolicLink()) throw new TypeError("unsafe-cli");
    }
  } catch { return fail("Source QA CLI file or output path is unavailable.", 4); }
  let response;
  try { response = await (dependencies.executeCli ?? nativeQa)(qaCommandArguments(options)); }
  catch { return fail("Source QA CLI execution failed.", 4); }
  const code = response?.code;
  if (!Number.isInteger(code) || code < 0 || code > 4) {
    return fail("Source CLI returned an invalid exit status.", 4);
  }
  let summary;
  try {
    if (response.overflow || typeof response.stdout !== "string"
      || Buffer.byteLength(response.stdout, "utf8") > MAX_JSON_BYTES) {
      throw new TypeError("bounded-output-failed");
    }
    summary = summarizeQa(JSON.parse(response.stdout));
    if (code !== summary.exitCode || (code === 3 && summary.status !== "INCONCLUSIVE")) {
      throw new TypeError("native-verdict-mismatch");
    }
    if (code !== 2 && code !== 4) {
      const artifacts = await validateQaArtifacts(summary, options.output);
      summary = { ...summary, reviewIssueIds: artifacts.reviewIssueIds };
    }
  } catch {
    return fail("Source QA evidence missing, malformed or inconsistent; inspect retained artifacts.",
      code === 0 ? 3 : code);
  }
  const stepSummary = dependencies.stepSummary === undefined
    ? process.env.GITHUB_STEP_SUMMARY : dependencies.stepSummary;
  if (safeValue(stepSummary)) {
    try { await appendSafeStepSummary(stepSummary, options.output, qaSummaryMarkdown(summary) + "\n"); }
    catch { io.write("::warning title=UIProof QA summary unavailable::Optional job summary could not be saved.\n"); }
  }
  for (const line of qaAnnotationLines(summary)) io.write(line + "\n");
  io.write(`UIProof QA: ${summary.status}; VERIFIED=${summary.verified}; REVIEW=${summary.review}; UNTESTED=${summary.untested}. Original artifacts retained.\n`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runQaCi(parseQaCiOptions(process.argv.slice(2))); }
  catch {
    process.stderr.write("UIProof QA CI integration failed: invalid configuration.\n");
    process.exitCode = 2;
  }
}
