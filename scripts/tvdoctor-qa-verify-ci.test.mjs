import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, test } from "node:test";
import {
  loadOriginalQa, originalUnchanged, parseVerifyCiOptions, runVerificationCi,
  summarizeVerification, validateVerificationArtifact, verifyCommandArguments,
  verificationAnnotations, verificationMarkdown,
} from "./tvdoctor-qa-verify-ci.mjs";

const homes = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

function captureOutput() {
  let value = "";
  return { io: { write(chunk) { value += chunk; } }, output: () => value };
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "tvdoctor-qa-verify-ci-"));
  homes.push(home);
  const capture = join(home, "downloaded-original-qa");
  const output = join(home, "verification");
  await mkdir(join(capture, "original"), { recursive: true });
  const report = join(capture, "original", "report.json");
  const sourceBytes = Buffer.from('{"schemaVersion":"tvdoctor.report/v1","private":"SECRET_SENTINEL"}\n');
  await writeFile(report, sourceBytes);
  const sha256 = createHash("sha256").update(sourceBytes).digest("hex");
  // Captured absolute paths are from a DIFFERENT GitHub runner; they must not
  // be opened by the adapter after GitHub download-artifact relocates files.
  const qa = {
    schemaVersion: "tvdoctor.qa/v1", source: "url", status: "ACTION_REQUIRED",
    shouldFail: true, exitCode: 1, reason: null,
    originalPath: "/previous-run/original/report.json",
    summaryPath: "/previous-run/qa-summary.json",
    handoffPath: "/previous-run/handoff.json",
    agentBriefPath: "/previous-run/AGENT_REPAIR_BRIEF.md",
    summary: { routes: 1, verified: 2, review: 1, untested: 0, incompleteRoutes: 0, selected: 2 },
    caveat: "Private HTML and browser URL with SECRET_SENTINEL never copied to logs",
  };
  await writeFile(join(capture, "qa-summary.json"), JSON.stringify(qa) + "\n");
  await writeFile(join(capture, "handoff.json"), '{"source":"report","private":"SECRET_SENTINEL"}\n');
  await writeFile(join(capture, "AGENT_REPAIR_BRIEF.md"), "Original witness private: SECRET_SENTINEL\n");
  const options = parseVerifyCiOptions([
    "--original", capture, "--target", "http://127.0.0.1:4173/", "--output", output,
  ]);
  return { home, capture, output, report, options, sha256, sourceBytes };
}

function result(files, classifications = ["FIXED", "FIXED"], overrides = {}) {
  const perIssue = classifications.map((classification, i) => ({
    issueId: `TVDOCTOR-MODAL-${i + 1}`, rule: "keyboard.modal-focus-escape", classification,
    reason: classification === "INCONCLUSIVE" ? "PRIVATE-APP-URL-SECRET_SENTINEL" : null,
  }));
  const fixed = classifications.filter((classification) => classification === "FIXED").length;
  const reproduced = classifications.filter((classification) => classification === "REPRODUCED").length;
  const inconclusive = classifications.filter((classification) => classification === "INCONCLUSIVE").length;
  const status = reproduced > 0 ? "REPRODUCED" : fixed === classifications.length && fixed > 0 ? "FIXED" : "INCONCLUSIVE";
  const exitCode = status === "FIXED" ? 0 : status === "REPRODUCED" ? 1 : 3;
  return {
    schemaVersion: "tvdoctor.qa-verification/v1",
    status, exitCode, shouldFail: exitCode !== 0,
    reason: status === "INCONCLUSIVE" ? "PRIVATE-APP-URL-SECRET_SENTINEL" : null,
    originalSha256: files.sha256, perIssue,
    counts: { originalVerified: 2, checked: classifications.length, fixed, reproduced,
      inconclusive, unsupported: 0 },
    verificationPath: "qa-verification.json",
    caveat: "A passing browser scan alone cannot prove independent correction.",
    ...overrides,
  };
}

function executor(data, files, config = {}) {
  return async (args) => {
    assert.deepEqual(args.slice(1), ["qa-verify", "--original", files.capture,
      "--target", "http://127.0.0.1:4173/", "--authorized",
      "--output", files.output, "--json"]);
    if (config.mutate) await config.mutate();
    if (!config.missingOutput) {
      await mkdir(files.output);
      await writeFile(join(files.output, "qa-verification.json"),
        JSON.stringify(config.saved ?? data) + "\n");
    }
    return { code: config.code ?? data.exitCode,
      stdout: config.stdout ?? JSON.stringify(data),
      ...(config.overflow ? { overflow: true } : {}) };
  };
}

test("public CLI flags select original artifact and authorised independent verification only", async () => {
  const files = await fixture();
  assert.deepEqual(verifyCommandArguments(files.options), [files.options.cli, "qa-verify",
    "--original", files.capture, "--target", "http://127.0.0.1:4173/",
    "--authorized", "--output", files.output, "--json"]);
  for (const bad of [
    "https://user:secret@example.test/path", "http://host.test/?password=PRIVATE",
    "http://host.test/#session", "file:///tmp/secret", "javascript:alert(1)",
    "http://host.test\\@evil.test/", "https://host.test/\n::error::evil",
  ]) {
    assert.throws(() => parseVerifyCiOptions([
      "--original", files.capture, "--target", bad, "--output", files.output,
    ]));
  }
  assert.throws(() => parseVerifyCiOptions(["--original", files.capture,
    "--target", "http://localhost/", "--output", files.output,
    "--target", "https://evil.test/"]));
});

test("accepts relocated original GitHub artifact root or qa-summary.json and never edits evidence", async () => {
  const files = await fixture();
  const original = await loadOriginalQa(files.capture);
  assert.equal(original.originalVerified, 2);
  assert.equal(original.reportSha256, files.sha256);
  assert.equal((await loadOriginalQa(join(files.capture, "qa-summary.json"))).reportSha256, files.sha256);
  assert.equal(await originalUnchanged(original), true);
  assert.equal(Buffer.compare(await readFile(files.report), files.sourceBytes), 0);
});

test("native FIXED is accepted only with matching original SHA and every issue independently FIXED", async () => {
  const files = await fixture();
  const io = captureOutput();
  const source = result(files);
  const summary = join(files.home, "github-summary.md");
  assert.equal(await runVerificationCi(files.options, {
    executeCli: executor(source, files), io: io.io, stepSummary: summary,
  }), 0);
  assert.match(io.output(), /FIXED=2; REPRODUCED=0; INCONCLUSIVE=0/u);
  assert.match(io.output(), /TVDOCTOR-MODAL-1/u);
  assert.match(await readFile(summary, "utf8"), /2 FIXED/u);
  assert.doesNotMatch(io.output() + await readFile(summary, "utf8"), /SECRET_SENTINEL|PRIVATE|localhost|file=|line=/u);
  assert.deepEqual(JSON.parse(await readFile(join(files.output, "qa-verification.json"), "utf8")), source);
  assert.equal(Buffer.compare(await readFile(files.report), files.sourceBytes), 0);
});

test("REPRODUCED native 1 and mixed results remain failures, never falsely FIXED", async () => {
  const files = await fixture();
  const io = captureOutput();
  assert.equal(await runVerificationCi(files.options, {
    executeCli: executor(result(files, ["REPRODUCED", "INCONCLUSIVE"]), files),
    io: io.io, stepSummary: null,
  }), 1);
  assert.match(io.output(), /REPRODUCED=1; INCONCLUSIVE=1/u);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
});

test("INCONCLUSIVE native 3 cannot claim repair and retains safely bounded issue IDs", async () => {
  const files = await fixture();
  const io = captureOutput();
  assert.equal(await runVerificationCi(files.options, {
    executeCli: executor(result(files, ["FIXED", "INCONCLUSIVE"]), files),
    io: io.io, stepSummary: null,
  }), 3);
  assert.match(io.output(), /FIXED=1; REPRODUCED=0; INCONCLUSIVE=1/u);
  assert.doesNotMatch(io.output(), /PRIVATE|SECRET_SENTINEL/u);
});

test("exit 2 invalid invocation and 4 execution failure preserve native errors without stdout/stderr", async () => {
  for (const native of [2, 4]) {
    const files = await fixture();
    const io = captureOutput();
    assert.equal(await runVerificationCi(files.options, {
      executeCli: async () => ({ code: native, stdout: "PRIVATE SECRET_SENTINEL error" }),
      io: io.io, stepSummary: null,
    }), native);
    assert.doesNotMatch(io.output(), /PRIVATE|SECRET_SENTINEL/u);
  }
});

test("missing/malformed successful verification output fails closed as inconclusive exit 3", async () => {
  for (const option of ["missing-output", "forged-saved", "invalid-json", "oversized-json", "overflow"]) {
    const files = await fixture();
    const data = result(files);
    const io = captureOutput();
    const config = {
      ...(option === "missing-output" ? { missingOutput: true } : {}),
      ...(option === "forged-saved" ? { saved: result(files, ["REPRODUCED", "INCONCLUSIVE"]) } : {}),
      ...(option === "invalid-json" ? { stdout: "PRIVATE SECRET_SENTINEL invalid json" } : {}),
      ...(option === "oversized-json" ? { stdout: "x".repeat(4 * 1024 * 1024 + 1) } : {}),
      ...(option === "overflow" ? { overflow: true } : {}),
    };
    assert.equal(await runVerificationCi(files.options, {
      executeCli: executor(data, files, config), io: io.io, stepSummary: null,
    }), 3);
    assert.doesNotMatch(io.output(), /PRIVATE|SECRET_SENTINEL/u);
  }
});

test("rejects forged FIXED classifications, contradictory counts and original SHA substitution", async () => {
  for (const defect of ["wrong-sha", "wrong-count", "missing-issue", "duplicate-id", "malicious-id", "wrong-native-exit", "wrong-schema", "absolute-output"]) {
    const files = await fixture();
    const correct = result(files);
    let forged = structuredClone(correct);
    if (defect === "wrong-sha") forged.originalSha256 = "a".repeat(64);
    if (defect === "wrong-count") forged.counts.fixed = 1;
    if (defect === "missing-issue") forged.perIssue.pop();
    if (defect === "duplicate-id") forged.perIssue[1].issueId = forged.perIssue[0].issueId;
    if (defect === "malicious-id") forged.perIssue[0].issueId = "::error::SECRET_SENTINEL";
    if (defect === "wrong-native-exit") forged.exitCode = 1;
    if (defect === "wrong-schema") forged.schemaVersion = "tvdoctor.qa-verify/v1";
    if (defect === "absolute-output") forged.verificationPath = join(files.home, "stolen.json");
    const io = captureOutput();
    assert.equal(await runVerificationCi(files.options, {
      executeCli: executor(forged, files, defect === "wrong-native-exit" ? { code: 0 } : {}),
      io: io.io, stepSummary: null,
    }), 3, `must fail closed: ${defect}`);
    assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
  }
});

test("rejects mutated original report and summary after child execution even if child claims FIXED", async () => {
  for (const modified of ["original/report.json", "qa-summary.json", "handoff.json", "AGENT_REPAIR_BRIEF.md"]) {
    const files = await fixture();
    const io = captureOutput();
    const data = result(files);
    assert.equal(await runVerificationCi(files.options, {
      executeCli: executor(data, files, { mutate: async () => {
        await writeFile(join(files.capture, modified), "changed during verification SECRET_SENTINEL");
      } }), io: io.io, stepSummary: null,
    }), 3);
    assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
  }
});

test("refuses symlinked original evidence and disjoint output restrictions", async () => {
  const files = await fixture();
  await mkdir(files.output);
  const io = captureOutput();
  assert.equal(await runVerificationCi(files.options, {
    executeCli: async () => { throw new Error("Do not invoke child on existing output"); },
    io: io.io, stepSummary: null,
  }), 2);
  assert.equal(await runVerificationCi({ ...files.options, output: join(files.capture, "overlap") }, {
    executeCli: async () => { throw new Error("Do not write in original evidence"); },
    io: io.io, stepSummary: null,
  }), 2);
  await rm(files.output, { recursive: true });
  const moved = join(files.home, "moved-report.json");
  await writeFile(moved, await readFile(files.report));
  await rm(files.report);
  try { await symlink(moved, files.report, "file"); }
  catch (error) {
    if (["EPERM", "EACCES"].includes(error.code)) return;
    throw error;
  }
  assert.equal(await runVerificationCi(files.options, {
    executeCli: async () => { throw new Error("Do not follow untrusted symlink"); },
    io: io.io, stepSummary: null,
  }), 3);
});

test("strictly rejects initial QA bundles that were review-only or incomplete", async () => {
  const files = await fixture();
  const summaryPath = join(files.capture, "qa-summary.json");
  const source = JSON.parse(await readFile(summaryPath, "utf8"));
  source.status = "REVIEW_REQUIRED";
  source.summary.verified = 0;
  await writeFile(summaryPath, JSON.stringify(source));
  const io = captureOutput();
  assert.equal(await runVerificationCi(files.options, {
    executeCli: async () => { throw new Error("No original verified findings to replay"); },
    io: io.io, stepSummary: null,
  }), 3);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
});

test("bounded annotations include only safe original IDs and classifications", async () => {
  const files = await fixture();
  const summarized = summarizeVerification(result(files));
  assert.equal(summarized.fixed, 2);
  assert.ok(verificationAnnotations(summarized).length <= 13);
  assert.match(verificationMarkdown(summarized), /independently replayed/u);
  assert.doesNotMatch(verificationAnnotations(summarized).join("\n")
    + verificationMarkdown(summarized), /SECRET_SENTINEL|PRIVATE-APP-URL|http:|file=|line=/u);
});

test("separate generated verification report is owned, bounded and immutable", async () => {
  const files = await fixture();
  const verification = result(files);
  await mkdir(files.output);
  await writeFile(join(files.output, "qa-verification.json"), JSON.stringify(verification));
  await validateVerificationArtifact(summarizeVerification(verification), files.output);
  assert.equal(basename(verifyCommandArguments(files.options)[0]), "bin.js");
  assert.equal((await loadOriginalQa(files.capture)).reportSha256, files.sha256);
});

test("executes actual Node subprocess without logging browser stderr or app error messages", async () => {
  const files = await fixture();
  const verification = result(files, ["REPRODUCED", "INCONCLUSIVE"]);
  const fakeCli = join(files.home, "fake-qa-verify-cli.mjs");
  const script = [
    "import {mkdirSync,writeFileSync} from 'node:fs';",
    "import {join} from 'node:path';",
    "const a=process.argv.slice(2);",
    "if (a[0] !== 'qa-verify' || a[1] !== '--original' || a[3] !== '--target'",
    "  || a[5] !== '--authorized' || a[6] !== '--output' || a[8] !== '--json') process.exit(2);",
    "const output=a[7];",
    `const result=${JSON.stringify(verification)};`,
    "mkdirSync(output);",
    "writeFileSync(join(output,'qa-verification.json'),JSON.stringify(result));",
    "process.stderr.write('SECRET_SENTINEL app error that must never enter CI logs\\n');",
    "process.stdout.write(JSON.stringify(result)+'\\n');",
    "process.exitCode=1;",
  ].join("\n");
  await writeFile(fakeCli, script);
  const io = captureOutput();
  assert.equal(await runVerificationCi({ ...files.options, cli: fakeCli }, {
    io: io.io, stepSummary: null,
  }), 1);
  assert.match(io.output(), /REPRODUCED=1/u);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
});

test("source CLI qa-verify rejects a malformed original report without any browser scan", async () => {
  // This deliberately malformed original is parseable by the CI preflight,
  // but NOT the production verifier. It cannot start Chromium or fake a FIXED.
  const files = await fixture();
  const io = captureOutput();
  assert.equal(await runVerificationCi(files.options, {
    io: io.io, stepSummary: null,
  }), 3);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL|PRIVATE|http:/u);
  const saved = JSON.parse(await readFile(join(files.output, "qa-verification.json"), "utf8"));
  assert.equal(saved.schemaVersion, "tvdoctor.qa-verification/v1");
  assert.equal(saved.status, "INCONCLUSIVE");
  assert.equal(saved.exitCode, 3);
  assert.equal(Buffer.compare(await readFile(files.report), files.sourceBytes), 0);
});

test("example two-phase workflow retains original and verification artifacts after failure", async () => {
  const yaml = await readFile(new URL("../examples/github-actions/tvdoctor-qa-verify.yml", import.meta.url), "utf8");
  assert.match(yaml, /workflow_dispatch:/u);
  assert.match(yaml, /original_run_id:/u);
  assert.match(yaml, /tvdoctor-qa-ci\.mjs/u);
  assert.match(yaml, /tvdoctor-qa-verify-ci\.mjs/u);
  assert.match(yaml, /download-artifact@/u);
  assert.match(yaml, /always\(\) && inputs\.phase == 'verify'/u);
  assert.match(yaml, /always\(\) && inputs\.phase == 'capture'/u);
  assert.match(yaml, /tvdoctor-qa-original-retained/u);
  assert.match(yaml, /tvdoctor-qa-verification/u);
  assert.doesNotMatch(yaml, /pull_request:/u);
});
