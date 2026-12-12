#!/usr/bin/env node

/** Source-only CI adapter around the PUBLIC project-accept command.
 * The CLI owns Chromium, replay, authentication and every trusted verdict.
 * This adapter only transports and cross-checks bounded evidence, never
 * converts disappearing findings or a partial scan into PASS. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const MAX_IO = 1024 * 1024;
const MAX_REPORT = 16 * 1024 * 1024;
const MAX_SUMMARY = 256 * 1024;
const MAX_ROUTES = 8;
const ROUTE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const ISSUE_ID = /^[A-Za-z0-9_.:-]{1,256}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const safe = (v, limit = 4096) => typeof v === "string" && v.length > 0 && v.length <= limit
  && v.trim() === v && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32);
const obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 100_000;
const inside = (parent, child) => {
  const diff = relative(parent, child);
  return diff === "" || (diff !== ".." && !diff.startsWith(`..${sep}`) && !isAbsolute(diff));
};
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export function parseProjectAcceptCiOptions(argv) {
  const fields = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!["--config", "--original", "--output", "--cli"].includes(flag)
      || fields.has(flag) || !safe(value) || value.startsWith("--")) {
      throw new Error("Invalid or repeated project acceptance CI option.");
    }
    fields.set(flag, value);
  }
  if (!["--config", "--original", "--output"].every((flag) => fields.has(flag))) {
    throw new Error("Project CI needs --config, --original, --output.");
  }
  const options = {
    config: resolve(fields.get("--config")),
    original: resolve(fields.get("--original")),
    output: resolve(fields.get("--output")),
    cli: resolve(fields.get("--cli") ?? DEFAULT_CLI),
  };
  if (inside(dirname(options.original), options.output)
    || inside(options.output, dirname(options.original))) {
    throw new Error("Original and fresh output must be disjoint.");
  }
  return options;
}

export function projectAcceptArguments(options) {
  return [options.cli, "project-accept", "--config", options.config,
    "--original", options.original, "--authorized", "--output", options.output, "--json"];
}

async function bytes(path, maximum = MAX_REPORT) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > maximum
    || await realpath(path) !== path) throw new Error("Unsafe or missing evidence.");
  const result = await readFile(path);
  const after = await lstat(path);
  if (!after.isFile() || after.isSymbolicLink() || after.ino !== before.ino
    || after.size !== result.length || after.mtimeMs !== before.mtimeMs) {
    throw new Error("Changed evidence.");
  }
  return result;
}

async function directory(path) {
  const s = await lstat(path);
  if (!s.isDirectory() || s.isSymbolicLink() || await realpath(path) !== path) {
    throw new Error("Unsafe evidence directory.");
  }
}

async function readJson(path, max = MAX_SUMMARY) {
  return JSON.parse((await bytes(path, max)).toString("utf8"));
}

export async function pinProjectOriginal(options) {
  await directory(dirname(options.original));
  const summary = await readJson(options.original);
  const manifest = await readJson(options.config);
  if (!obj(summary) || summary.schemaVersion !== "tvdoctor.project-check/v1"
    || !obj(manifest) || manifest.schemaVersion !== "tvdoctor.project/v1"
    || !Array.isArray(summary.routes) || !Array.isArray(manifest.routes)
    || !summary.routes.length || summary.routes.length !== manifest.routes.length
    || summary.routes.length > MAX_ROUTES) throw new Error("Invalid project original.");
  const pins = [options.original, options.config];
  const ids = [];
  for (let i = 0; i < summary.routes.length; i++) {
    const route = summary.routes[i];
    const id = route?.id;
    if (typeof id !== "string" || !ROUTE_ID.test(id) || id !== manifest.routes[i]?.id
      || route.reportRelativePath !== `${id}/report.json` || ids.includes(id)) {
      throw new Error("Invalid original project route.");
    }
    await directory(join(dirname(options.original), id));
    pins.push(join(dirname(options.original), id, "report.json"));
    ids.push(id);
  }
  const digests = new Map();
  for (const path of pins) digests.set(path, sha256(await bytes(path)));
  return { ids, digests, summaryHash: digests.get(options.original) };
}

export async function projectOriginalUnchanged(snapshot) {
  try {
    for (const [path, expected] of snapshot.digests) {
      if (sha256(await bytes(path)) !== expected) return false;
    }
    return true;
  } catch { return false; }
}

async function nativeCommand(argv) {
  return await new Promise((resolveDone) => {
    let stdout = "", stderrSize = 0, invalid = false, finished = false;
    let child, timer;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveDone({ exitCode: invalid ? 4 : code, stdout: invalid ? "" : stdout });
    };
    try {
      child = spawn(process.execPath, argv, {
        shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CI: "true", FORCE_COLOR: "0" },
      });
    } catch { finish(4); return; }
    timer = setTimeout(() => { invalid = true; child.kill(); }, 20 * 60 * 1000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part) => {
      stdout += part;
      if (Buffer.byteLength(stdout) > MAX_IO) { invalid = true; child.kill(); }
    });
    child.stderr.on("data", (part) => {
      stderrSize += part.length;
      if (stderrSize > MAX_IO) { invalid = true; child.kill(); }
    });
    child.on("error", () => finish(4));
    child.on("close", (code) => finish(Number.isInteger(code) && code >= 0 && code <= 4 ? code : 4));
  });
}

/** Validate machine fields before any CI annotations. Never quote app-authored text. */
export function summarizeProjectAcceptance(v, original) {
  if (!obj(v) || v.schemaVersion !== "tvdoctor.project-accept/v1"
    || !["PASS", "REPRODUCED", "NEW_VERIFIED", "INCONCLUSIVE", "ERROR"].includes(v.status)
    || ![0, 1, 2, 3, 4].includes(v.exitCode)
    || v.shouldFail !== (v.exitCode !== 0) || !obj(v.original)
    || !obj(v.verification) || !obj(v.regression)
    || v.acceptancePath !== "project-accept.json"
    || v.original.summarySha256 !== original.summaryHash
    || v.original.routes !== original.ids.length || !count(v.original.verified)
    || !count(v.verification.fixed) || !count(v.verification.reproduced)
    || !count(v.verification.inconclusive)
    || !count(v.regression.verified) || !count(v.regression.review)
    || !count(v.regression.untested)
    || !Array.isArray(v.verification.routes) || !Array.isArray(v.regression.routes)
    || v.verification.routes.length !== original.ids.length
    || v.regression.routes.length !== original.ids.length
    || v.verification.summaryPath !== "verification/summary.json"
    || v.regression.summaryPath !== "regression/summary.json"
    || !["PASS", "REPRODUCED", "INCONCLUSIVE", "NO_ELIGIBLE"].includes(v.verification.status)
    || !["COMPLETED", "INCOMPLETE"].includes(v.regression.status)) {
    throw new Error("Invalid project acceptance summary.");
  }
  const vr = v.verification.routes, rr = v.regression.routes;
  let fixed = 0, reproduced = 0, inconclusive = 0, observed = 0;
  for (let i = 0; i < original.ids.length; i++) {
    if (vr[i]?.id !== original.ids[i] || rr[i]?.id !== original.ids[i]
      || !SHA.test(vr[i]?.originalReportSha256)
      || ![vr[i]?.fixed, vr[i]?.reproduced, vr[i]?.inconclusive,
        rr[i]?.verified, rr[i]?.review, rr[i]?.untested].every(count)
      || !Array.isArray(rr[i]?.verifiedIssueIds)
      || rr[i].verifiedIssueIds.length > 12
      || !rr[i].verifiedIssueIds.every((id) => typeof id === "string" && ISSUE_ID.test(id))
      || rr[i].verifiedIssueIds.length > rr[i].verified) {
      throw new Error("Invalid project route evidence summary.");
    }
    fixed += vr[i].fixed;
    reproduced += vr[i].reproduced;
    inconclusive += vr[i].inconclusive;
    observed += rr[i].verified;
  }
  if (fixed !== v.verification.fixed || reproduced !== v.verification.reproduced
    || inconclusive !== v.verification.inconclusive || observed !== v.regression.verified
    || fixed + reproduced + inconclusive !== v.original.verified) {
    throw new Error("Contradictory project acceptance counts.");
  }
  if ((v.status === "PASS" && (v.exitCode !== 0 || reproduced || inconclusive || observed
    || fixed !== v.original.verified || v.verification.status !== "PASS"
    || v.regression.status !== "COMPLETED"))
    || (v.status === "REPRODUCED" && (v.exitCode !== 1 || reproduced < 1))
    || (v.status === "NEW_VERIFIED" && (v.exitCode !== 1 || reproduced > 0 || observed < 1))
    || (v.status === "INCONCLUSIVE" && ![2, 3].includes(v.exitCode))
    || (v.status === "ERROR" && v.exitCode !== 4)) {
    throw new Error("Contradictory project acceptance status.");
  }
  return { status: v.status, exitCode: v.exitCode, routes: original.ids,
    verifiedOriginal: v.original.verified, fixed, reproduced, inconclusive,
    observedVerified: observed, review: v.regression.review, untested: v.regression.untested,
    issueIds: rr.flatMap((r) => r.verifiedIssueIds).slice(0, 12) };
}

export async function validateProjectAcceptanceFiles(options, summary, source) {
  await directory(options.output);
  await directory(join(options.output, "verification"));
  await directory(join(options.output, "regression"));
  const saved = await readJson(join(options.output, "project-accept.json"));
  if (JSON.stringify(saved) !== JSON.stringify(source)) throw new Error("Conflicting saved acceptance.");
  const verification = await readJson(join(options.output, "verification", "summary.json"));
  const regression = await readJson(join(options.output, "regression", "summary.json"));
  if (verification.schemaVersion !== "tvdoctor.project-verify/v1"
    || regression.schemaVersion !== "tvdoctor.project-check/v1"
    || verification.summary?.fixed !== summary.fixed
    || verification.summary?.reproduced !== summary.reproduced
    || verification.summary?.inconclusive !== summary.inconclusive
    || regression.summary?.verified !== summary.observedVerified
    || regression.summary?.partial !== 0
    || !Array.isArray(regression.routes) || regression.routes.length !== summary.routes.length) {
    throw new Error("Missing or incomplete separate project evidence.");
  }
  for (let i = 0; i < summary.routes.length; i++) {
    const id = summary.routes[i];
    const entry = regression.routes[i];
    if (entry?.id !== id || entry.reportRelativePath !== `${id}/report.json`
      || entry.status === "INCONCLUSIVE" || !count(entry.verified)
      || !count(entry.review) || !count(entry.untested)) {
      throw new Error("Missing or partial fresh route evidence.");
    }
    const report = await readJson(join(options.output, "regression", id, "report.json"), MAX_REPORT);
    if (report?.schemaVersion !== "tvdoctor.report/v1"
      || report.run?.status !== "completed"
      || !Array.isArray(report.coverage?.budget?.exhausted)
      || report.coverage.budget.exhausted.length !== 0) {
      throw new Error("Fresh project route is incomplete.");
    }
  }
  if (summary.status === "PASS" && summary.observedVerified !== 0) throw new Error("False green.");
}

export async function runProjectAcceptCi(options, execute = nativeCommand) {
  let original;
  try { original = await pinProjectOriginal(options); }
  catch { return 3; }
  let child;
  try { child = await execute(projectAcceptArguments(options)); }
  catch { return 4; }
  const nativeCode = Number.isInteger(child?.exitCode) ? child.exitCode : 4;
  if (!await projectOriginalUnchanged(original)) return 3;
  if (nativeCode === 2 || nativeCode === 4) return nativeCode;
  try {
    if (typeof child.stdout !== "string" || Buffer.byteLength(child.stdout) > MAX_IO) return 3;
    const source = JSON.parse(child.stdout);
    const summary = summarizeProjectAcceptance(source, original);
    if (summary.exitCode !== nativeCode) return 3;
    await validateProjectAcceptanceFiles(options, summary, source);
    if (!await projectOriginalUnchanged(original)) return 3;
    const line = `UIProof project acceptance ${summary.status}: ${summary.routes.length} routes, ${summary.fixed} original FIXED, ${summary.reproduced} REPRODUCED, ${summary.inconclusive} INCONCLUSIVE, ${summary.observedVerified} fresh VERIFIED, ${summary.review} REVIEW.`;
    process.stdout.write(`${line}\n`);
    const result = process.env.GITHUB_STEP_SUMMARY;
    if (result && safe(result)) {
      try { await appendFile(result, `## UIProof project acceptance\n\n${line}\n`, "utf8"); }
      catch { /* A summary write cannot reverse or invent a result. */ }
    }
    for (const id of summary.issueIds) process.stdout.write(`Post-repair VERIFIED ${id}\n`);
    return nativeCode;
  } catch { return 3; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let result = 2;
  try { result = await runProjectAcceptCi(parseProjectAcceptCiOptions(process.argv.slice(2))); }
  catch { process.stderr.write("Invalid UIProof project acceptance CI arguments.\n"); }
  process.exitCode = result;
}
