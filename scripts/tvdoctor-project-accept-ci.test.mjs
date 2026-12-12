import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseProjectAcceptCiOptions, pinProjectOriginal, projectAcceptArguments,
  projectOriginalUnchanged, runProjectAcceptCi, summarizeProjectAcceptance,
} from "./tvdoctor-project-accept-ci.mjs";

const hex = (text) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-project-accept-ci-"));
  const originalDir = join(root, "original");
  const output = join(root, "new-acceptance");
  await mkdir(join(originalDir, "invoices"), { recursive: true });
  await mkdir(join(originalDir, "settings"), { recursive: true });
  const config = join(root, "project.json");
  const original = join(originalDir, "summary.json");
  const manifest = { schemaVersion: "tvdoctor.project/v1", baseUrl: "http://127.0.0.1:3000",
    mode: "standard", failOn: "any", interactions: true,
    routes: [{ id: "invoices", path: "/invoices" }, { id: "settings", path: "/settings" }] };
  const routes = manifest.routes.map(({ id }) => ({ id, status: id === "invoices" ? "FINDINGS" : "PASS",
    verified: id === "invoices" ? 1 : 0, review: 0, untested: 0,
    reportRelativePath: `${id}/report.json`, exitCode: id === "invoices" ? 1 : 0, reason: null }));
  await writeFile(config, JSON.stringify(manifest));
  await writeFile(original, JSON.stringify({ schemaVersion: "tvdoctor.project-check/v1",
    status: "FINDINGS", exitCode: 1, shouldFail: true, reason: null, summaryPath: original,
    summary: { routes: 2, verified: 1, review: 0, untested: 0, partial: 0 }, routes }));
  for (const entry of routes) await writeFile(join(originalDir, entry.id, "report.json"),
    JSON.stringify({ schemaVersion: "tvdoctor.report/v1", run: { status: "completed" },
      coverage: { budget: { exhausted: [] } }, issues: [] }));
  return { root, config, original, output, cli: join(root, "cli.js") };
}

const clean = async (run, t) => t.after(async () => rm(run.root, { recursive: true, force: true }));

async function writeFakeAcceptance(options, nativeStatus = "PASS", overrides = {}) {
  await mkdir(join(options.output, "verification"), { recursive: true });
  await mkdir(join(options.output, "regression", "invoices"), { recursive: true });
  await mkdir(join(options.output, "regression", "settings"), { recursive: true });
  const sha = hex(await readFile(options.original));
  const originalReports = Object.fromEntries(await Promise.all(["invoices", "settings"].map(async (id) =>
    [id, hex(await readFile(join(options.original, "..", id, "report.json")))])));
  const newVerified = nativeStatus === "NEW_VERIFIED" ? 1 : 0;
  const reproduced = nativeStatus === "REPRODUCED" ? 1 : 0;
  const fixed = 1 - reproduced;
  const result = { schemaVersion: "tvdoctor.project-accept/v1", status: nativeStatus,
    exitCode: nativeStatus === "PASS" ? 0 : 1, shouldFail: nativeStatus !== "PASS",
    reason: nativeStatus === "PASS" ? null : "observed-verified-failure",
    original: { summarySha256: sha, routes: 2, verified: 1 },
    verification: { status: reproduced ? "REPRODUCED" : "PASS", fixed, reproduced,
      inconclusive: 0, summaryPath: "verification/summary.json",
      routes: [{ id: "invoices", originalReportSha256: originalReports.invoices, fixed,
        reproduced, inconclusive: 0, reproducedIssueIds: [], inconclusiveIssueIds: [] },
      { id: "settings", originalReportSha256: originalReports.settings, fixed: 0,
        reproduced: 0, inconclusive: 0, reproducedIssueIds: [], inconclusiveIssueIds: [] }] },
    regression: { status: "COMPLETED", verified: newVerified, review: 0, untested: 0,
      summaryPath: "regression/summary.json", routes: [
        { id: "invoices", status: "PASS", verified: 0, review: 0, untested: 0,
          verifiedIssueIds: [], omittedVerifiedIssueIds: 0 },
        { id: "settings", status: newVerified ? "FINDINGS" : "PASS",
          verified: newVerified, review: 0, untested: 0,
          verifiedIssueIds: newVerified ? ["TVDOCTOR-NAV-123"] : [], omittedVerifiedIssueIds: 0 } ] },
    acceptancePath: "project-accept.json", caveat: "Bounded scan only", ...overrides };
  await writeFile(join(options.output, "project-accept.json"), JSON.stringify(result));
  await writeFile(join(options.output, "verification", "summary.json"), JSON.stringify({
    schemaVersion: "tvdoctor.project-verify/v1", summary: { fixed, reproduced, inconclusive: 0 } }));
  await writeFile(join(options.output, "regression", "summary.json"), JSON.stringify({
    schemaVersion: "tvdoctor.project-check/v1",
    summary: { routes: 2, verified: newVerified, review: 0, untested: 0, partial: 0 },
    routes: ["invoices", "settings"].map((id) => ({ id, reportRelativePath: `${id}/report.json`,
      status: newVerified && id === "settings" ? "FINDINGS" : "PASS", verified: id === "settings" ? newVerified : 0, review: 0, untested: 0 })) }));
  for (const id of ["invoices", "settings"]) await writeFile(join(options.output, "regression", id, "report.json"),
    JSON.stringify({ schemaVersion: "tvdoctor.report/v1", run: { status: "completed" },
      coverage: { budget: { exhausted: [] } } }));
  return result;
}

test("acceptance command delegates only to public project-accept with explicit authorisation", async (t) => {
  const setup = await fixture(); await clean(setup, t);
  const argv = projectAcceptArguments(setup);
  assert.deepEqual(argv.slice(1), ["project-accept", "--config", setup.config,
    "--original", setup.original, "--authorized", "--output", setup.output, "--json"]);
  assert.deepEqual(parseProjectAcceptCiOptions(["--config", setup.config,
    "--original", setup.original, "--output", setup.output, "--cli", setup.cli]), {
    config: setup.config, original: setup.original, output: setup.output, cli: setup.cli,
  });
});

test("rejects malformed and overlapping arguments without a browser", async (t) => {
  const run = await fixture(); await clean(run, t);
  assert.throws(() => parseProjectAcceptCiOptions(["--config", run.config, "--config", run.config]));
  assert.throws(() => parseProjectAcceptCiOptions(["--config", run.config, "--original", run.original,
    "--output", join(run.root, "original", "fresh")]));
});

test("records PASS only with separately saved fixed original and complete fresh project", async (t) => {
  const run = await fixture(); await clean(run, t);
  const original = await pinProjectOriginal(run);
  const result = await runProjectAcceptCi(run, async () => {
    const value = await writeFakeAcceptance(run);
    return { exitCode: 0, stdout: JSON.stringify(value) };
  });
  assert.equal(result, 0);
  assert.equal(await projectOriginalUnchanged(original), true);
});

test("post-repair VERIFIED is distinct from original REPRODUCED; both preserve native nonzero", async (t) => {
  const run = await fixture(); await clean(run, t);
  const value = await writeFakeAcceptance(run, "NEW_VERIFIED");
  const pinned = await pinProjectOriginal(run);
  assert.equal(summarizeProjectAcceptance(value, pinned).observedVerified, 1);
  assert.equal(await runProjectAcceptCi(run, async () => ({ exitCode: 1, stdout: JSON.stringify(value) })), 1);
  const second = { ...run, output: join(run.root, "another") };
  const repro = await writeFakeAcceptance(second, "REPRODUCED");
  assert.equal(await runProjectAcceptCi(second, async () => ({ exitCode: 1, stdout: JSON.stringify(repro) })), 1);
});

test("forged PASS cannot override a fresh VERIFIED defect", async (t) => {
  const run = await fixture(); await clean(run, t);
  const value = await writeFakeAcceptance(run, "NEW_VERIFIED");
  const forged = { ...value, status: "PASS", exitCode: 0, shouldFail: false };
  assert.equal(await runProjectAcceptCi(run, async () => ({ exitCode: 0, stdout: JSON.stringify(forged) })), 3);
});

test("missing or partial fresh route report never yields PASS", async (t) => {
  const run = await fixture(); await clean(run, t);
  const value = await writeFakeAcceptance(run);
  await writeFile(join(run.output, "regression", "settings", "report.json"),
    JSON.stringify({ schemaVersion: "tvdoctor.report/v1", run: { status: "partial" },
      coverage: { budget: { exhausted: ["actions"] } } }));
  assert.equal(await runProjectAcceptCi(run, async () => ({ exitCode: 0, stdout: JSON.stringify(value) })), 3);
});

test("changed original report during child execution fails closed", async (t) => {
  const run = await fixture(); await clean(run, t);
  const value = await writeFakeAcceptance(run);
  assert.equal(await runProjectAcceptCi(run, async () => {
    await writeFile(join(dirnameFor(run.original), "invoices", "report.json"), '{"changed":true}');
    return { exitCode: 0, stdout: JSON.stringify(value) };
  }), 3);
});

function dirnameFor(path) { return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))); }

test("native usage and execution errors survive without exposing stderr", async (t) => {
  const run = await fixture(); await clean(run, t);
  assert.equal(await runProjectAcceptCi(run, async () => ({ exitCode: 2, stdout: "PRIVATE_PASSWORD" })), 2);
  assert.equal(await runProjectAcceptCi(run, async () => ({ exitCode: 4, stdout: "PRIVATE_PASSWORD" })), 4);
});

test("invalid source evidence blocks executing any CLI", async (t) => {
  const run = await fixture(); await clean(run, t);
  await writeFile(run.original, "INVALID-SUMMARY");
  let called = false;
  assert.equal(await runProjectAcceptCi(run, async () => { called = true; throw new Error("private"); }), 3);
  assert.equal(called, false);
});
