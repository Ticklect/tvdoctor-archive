import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  acceptCommandArguments, acceptanceAnnotations, acceptanceMarkdown,
  parseAcceptCiOptions, runAcceptCi, summarizeAcceptance, validateAcceptanceArtifacts,
} from "./tvdoctor-qa-accept-ci.mjs";

const homes = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

function capture() {
  let output = "";
  return { io: { write(part) { output += part; } }, output: () => output };
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "tvdoctor-qa-accept-ci-test-"));
  homes.push(home);
  const captureRoot = join(home, "relocated-original");
  const output = join(home, "post-repair");
  await mkdir(join(captureRoot, "original"), { recursive: true });
  const report = join(captureRoot, "original", "report.json");
  const bytes = Buffer.from('{"schemaVersion":"tvdoctor.report/v1","private":"SECRET_NEVER_LOG"}\n');
  await writeFile(report, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(captureRoot, "qa-summary.json"), JSON.stringify({
    schemaVersion: "tvdoctor.qa/v1", source: "url", status: "ACTION_REQUIRED", reason: null,
    originalPath: "/runner-before/original/report.json",
    summaryPath: "/runner-before/qa-summary.json",
    handoffPath: "/runner-before/handoff.json",
    agentBriefPath: "/runner-before/AGENT_REPAIR_BRIEF.md",
    summary: { routes: 1, verified: 2, review: 0, untested: 0, incompleteRoutes: 0 },
  }));
  await writeFile(join(captureRoot, "handoff.json"), "{\"hidden\":\"SECRET_NEVER_LOG\"}");
  await writeFile(join(captureRoot, "AGENT_REPAIR_BRIEF.md"), "Sensitive app content SECRET_NEVER_LOG");
  const options = parseAcceptCiOptions([
    "--original", captureRoot, "--target", "http://127.0.0.1:4173/",
    "--output", output,
  ]);
  return { home, captureRoot, output, report, bytes, sha, options };
}

function acceptance(files, state = "PASS", variations = {}) {
  const v = state === "PASS" ? { code: 0, replay: "FIXED", fixed: 2, reproduced: 0,
    inconclusive: 0, fresh: "COMPLETED", freshVerified: 0 }
    : state === "REPRODUCED" ? { code: 1, replay: "REPRODUCED", fixed: 1, reproduced: 1,
      inconclusive: 0, fresh: "COMPLETED", freshVerified: 0 }
      : state === "REGRESSED" ? { code: 1, replay: "FIXED", fixed: 2, reproduced: 0,
        inconclusive: 0, fresh: "COMPLETED", freshVerified: 1 }
        : { code: 3, replay: "INCONCLUSIVE", fixed: 1, reproduced: 0,
          inconclusive: 1, fresh: "INCOMPLETE", freshVerified: 0 };
  const selected = { ...v, ...variations };
  const isError = state === "ERROR";
  const hasReplay = !isError;
  const hasFresh = !isError;
  return {
    schemaVersion: "tvdoctor.qa-accept/v1",
    status: state === "REGRESSED" ? "REGRESSION_FOUND" : state === "ERROR" ? "ERROR" : state,
    exitCode: state === "ERROR" ? 4 : selected.code,
    shouldFail: state !== "PASS", reason: state === "PASS" ? null : "PRIVATE_ERROR_SECRET_NEVER_LOG",
    original: { sha256: files.sha, verified: 2 },
    verification: { status: hasReplay ? selected.replay : "NOT_RUN",
      fixed: hasReplay ? selected.fixed : 0, reproduced: hasReplay ? selected.reproduced : 0,
      inconclusive: hasReplay ? selected.inconclusive : 0,
      summaryPath: hasReplay ? "verification/qa-verification.json" : null },
    regression: { status: hasFresh ? selected.fresh : "NOT_RUN", verified: selected.freshVerified ?? 0,
      review: 0, untested: 0,
      verifiedIssueIds: selected.freshVerified === 1 ? ["TVDOCTOR-NEW-001"] : [],
      summaryPath: hasFresh ? "regression/qa-summary.json" : null },
    acceptancePath: "qa-accept.json", caveat: "URL with SECRET_NEVER_LOG",
  };
}

async function writeArtifacts(files, payload, modifications = {}) {
  const root = files.output;
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "qa-accept.json"), JSON.stringify(modifications.acceptance ?? payload));
  if (payload.verification.summaryPath !== null) {
    await mkdir(join(root, "verification"));
    const issues = [];
    for (let i = 0; i < 2; i++) {
      const classification = i < payload.verification.fixed ? "FIXED"
        : i < payload.verification.fixed + payload.verification.reproduced
          ? "REPRODUCED" : "INCONCLUSIVE";
      issues.push({ issueId: `TVDOCTOR-ORIGINAL-${i + 1}`, rule: "keyboard.modal-focus-escape",
        classification, reason: classification === "INCONCLUSIVE" ? "SECRET_NEVER_LOG" : null });
    }
    await writeFile(join(root, "verification", "qa-verification.json"),
      JSON.stringify(modifications.verification ?? {
        schemaVersion: "tvdoctor.qa-verification/v1",
        status: payload.verification.status,
        exitCode: payload.verification.status === "FIXED" ? 0
          : payload.verification.status === "REPRODUCED" ? 1 : 3,
        shouldFail: payload.verification.status !== "FIXED",
        originalSha256: files.sha, perIssue: issues,
        counts: { originalVerified: 2, checked: 2,
          fixed: payload.verification.fixed, reproduced: payload.verification.reproduced,
          inconclusive: payload.verification.inconclusive, unsupported: 0 },
        verificationPath: "qa-verification.json",
      }));
  }
  if (payload.regression.summaryPath !== null) {
    const current = join(root, "regression");
    await mkdir(join(current, "original"), { recursive: true });
    const completed = payload.regression.status === "COMPLETED";
    const report = modifications.report ?? {
      schemaVersion: "tvdoctor.report/v1",
      run: { status: completed ? "completed" : "partial" },
      target: { platform: "web", location: "http://127.0.0.1:4173/",
        environment: { inputMode: "keyboard" } },
      coverage: { budget: { exhausted: completed ? [] : ["actions"] },
        packs: [{ pack: "navigation", status: completed ? "completed" : "partial" }] },
    };
    await writeFile(join(current, "original", "report.json"), JSON.stringify(report));
    const status = completed
      ? payload.regression.verified > 0 ? "ACTION_REQUIRED" : "NO_VERIFIED_FAILURES_IN_COVERAGE"
      : "INCONCLUSIVE";
    await writeFile(join(current, "qa-summary.json"), JSON.stringify(modifications.fresh ?? {
      schemaVersion: "tvdoctor.qa/v1", source: "url", status,
      exitCode: completed ? payload.regression.verified > 0 ? 1 : 0 : 3,
      shouldFail: !completed || payload.regression.verified > 0,
      originalPath: join(current, "original", "report.json"),
      summaryPath: join(current, "qa-summary.json"),
      summary: { routes: 1, verified: payload.regression.verified,
        review: payload.regression.review, untested: payload.regression.untested,
        incompleteRoutes: completed ? 0 : 1 },
    }));
  }
}

function executor(files, payload, settings = {}) {
  return async (args) => {
    assert.deepEqual(args.slice(1), ["qa-accept", "--original", files.captureRoot,
      "--target", "http://127.0.0.1:4173/", "--authorized",
      "--output", files.output, "--json"]);
    if (!settings.skipWrite) await writeArtifacts(files, payload, settings);
    if (settings.mutate) await settings.mutate();
    return { code: settings.code ?? payload.exitCode,
      stdout: settings.stdout ?? JSON.stringify(payload),
      ...(settings.overflow ? { overflow: true } : {}) };
  };
}

test("only invokes public qa-accept with original, target, authorization and new owned output", async () => {
  const files = await fixture();
  assert.deepEqual(acceptCommandArguments(files.options), [files.options.cli, "qa-accept",
    "--original", files.captureRoot, "--target", "http://127.0.0.1:4173/",
    "--authorized", "--output", files.output, "--json"]);
  for (const target of [
    "https://user:password@example.test/", "https://example.test/?token=SECRET_NEVER_LOG",
    "https://example.test/#private", "file:///etc/passwd", "javascript:alert(1)",
    "https://example.test/\n::warning::injection", "https://example.test\\@evil.test/",
  ]) {
    assert.throws(() => parseAcceptCiOptions([
      "--original", files.captureRoot, "--target", target, "--output", files.output,
    ]));
  }
  assert.throws(() => parseAcceptCiOptions([
    "--original", files.captureRoot, "--target", "http://localhost/", "--output", files.output,
    "--target", "http://evil.test/",
  ]));
});

test("accepts PASS only with completed fresh QA and independently FIXED original defects", async () => {
  const files = await fixture();
  const data = acceptance(files);
  const io = capture();
  const markdown = join(files.home, "github-summary.md");
  assert.equal(await runAcceptCi(files.options, { executeCli: executor(files, data),
    io: io.io, stepSummary: markdown }), 0);
  assert.match(io.output(), /PASS; original FIXED=2; REPRODUCED=0; INCONCLUSIVE=0; new VERIFIED=0/u);
  assert.match(await readFile(markdown, "utf8"), /Fresh QA coverage: \*\*COMPLETED\*\*/u);
  assert.doesNotMatch(io.output() + await readFile(markdown, "utf8"), /SECRET_NEVER_LOG|PRIVATE_ERROR|http:\/\/|file=|line=/u);
  assert.deepEqual(JSON.parse(await readFile(join(files.output, "qa-accept.json"), "utf8")), data);
  await validateAcceptanceArtifacts(summarizeAcceptance(data), files.output, files.options.target);
  assert.equal(Buffer.compare(await readFile(files.report), files.bytes), 0);
});

test("REPRODUCED original failure preserves native exit 1 despite clean new QA", async () => {
  const files = await fixture();
  const io = capture();
  assert.equal(await runAcceptCi(files.options, {
    executeCli: executor(files, acceptance(files, "REPRODUCED")), io: io.io, stepSummary: null,
  }), 1);
  assert.match(io.output(), /REPRODUCED; original FIXED=1; REPRODUCED=1/u);
});

test("new VERIFIED regression fails acceptance even when every original replay is FIXED", async () => {
  const files = await fixture();
  const io = capture();
  assert.equal(await runAcceptCi(files.options, {
    executeCli: executor(files, acceptance(files, "REGRESSED")), io: io.io, stepSummary: null,
  }), 1);
  assert.match(io.output(), /new VERIFIED=1/u);
  assert.match(io.output(), /TVDOCTOR-NEW-001/u);
  assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG/u);
});

test("incomplete fresh QA is INCONCLUSIVE even if no new verified defect is visible", async () => {
  const files = await fixture();
  const io = capture();
  assert.equal(await runAcceptCi(files.options, {
    executeCli: executor(files, acceptance(files, "INCONCLUSIVE")), io: io.io, stepSummary: null,
  }), 3);
  assert.match(io.output(), /INCONCLUSIVE/u);
});

test("missing complete fresh scan cannot produce PASS, even when original replays were FIXED", async () => {
  for (const state of ["no-output", "missing-regression", "partial-report", "exhausted-budget", "changed-counts", "changed-status", "wrong-target"]) {
    const files = await fixture();
    const data = acceptance(files);
    const io = capture();
    const config = {};
    if (state === "no-output") config.skipWrite = true;
    if (state === "missing-regression") {
      config.mutate = async () => { await rm(join(files.output, "regression"), { recursive: true }); };
    }
    if (state === "partial-report") {
      config.report = { schemaVersion: "tvdoctor.report/v1", run: { status: "partial" },
        target: { platform: "web", location: "http://127.0.0.1:4173/", environment: { inputMode: "keyboard" } },
        coverage: { budget: { exhausted: [] }, packs: [] } };
    }
    if (state === "exhausted-budget") {
      config.report = { schemaVersion: "tvdoctor.report/v1", run: { status: "completed" },
        target: { platform: "web", location: "http://127.0.0.1:4173/", environment: { inputMode: "keyboard" } },
        coverage: { budget: { exhausted: ["actions"] }, packs: [] } };
    }
    if (state === "changed-counts") config.fresh = { schemaVersion: "tvdoctor.qa/v1", source: "url", summary: { routes: 1, verified: 99 } };
    if (state === "changed-status") config.acceptance = { ...data, status: "INCONCLUSIVE" };
    if (state === "wrong-target") {
      config.report = { schemaVersion: "tvdoctor.report/v1", run: { status: "completed" },
        target: { platform: "web", location: "http://evil.test/", environment: { inputMode: "keyboard" } },
        coverage: { budget: { exhausted: [] }, packs: [] } };
    }
    assert.equal(await runAcceptCi(files.options, {
      executeCli: executor(files, data, config),
      io: io.io, stepSummary: null,
    }), 3, `fail closed for ${state}`);
    assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG/u);
  }
});

test("forged PASS classification, original hash or counts cannot be promoted to success", async () => {
  for (const name of ["wrong-schema", "wrong-code", "wrong-count", "wrong-sha", "wrong-regression-path", "malicious-id", "no-verification", "wrong-verification-count"]) {
    const files = await fixture();
    const source = acceptance(files);
    const data = structuredClone(source);
    const config = {};
    if (name === "wrong-schema") data.schemaVersion = "tvdoctor.qa-acceptance/v1";
    if (name === "wrong-code") data.exitCode = 1;
    if (name === "wrong-count") data.verification.fixed = 1;
    if (name === "wrong-sha") data.original.sha256 = "a".repeat(64);
    if (name === "wrong-regression-path") data.regression.summaryPath = "../private/qa-summary.json";
    if (name === "malicious-id") {
      data.regression.verified = 1;
      data.regression.verifiedIssueIds = ["::error::SECRET_NEVER_LOG"];
    }
    if (name === "no-verification") config.mutate = async () => { await rm(join(files.output, "verification"), { recursive: true }); };
    if (name === "wrong-verification-count") config.verification = {
      schemaVersion: "tvdoctor.qa-verification/v1", status: "FIXED", exitCode: 0,
      shouldFail: false, originalSha256: files.sha,
      counts: { originalVerified: 2, fixed: 1, reproduced: 0, inconclusive: 1,
        checked: 2, unsupported: 0 }, perIssue: [], verificationPath: "qa-verification.json",
    };
    const io = capture();
    assert.equal(await runAcceptCi(files.options, {
      executeCli: executor(files, data, { ...config,
        ...(name === "wrong-code" ? { code: 0 } : {}) }),
      io: io.io, stepSummary: null,
    }), 3, name);
    assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG/u);
  }
});

test("mutated original QA bytes during acceptance never allow success", async () => {
  for (const path of ["qa-summary.json", "original/report.json", "handoff.json", "AGENT_REPAIR_BRIEF.md"]) {
    const files = await fixture();
    const data = acceptance(files);
    const io = capture();
    assert.equal(await runAcceptCi(files.options, {
      executeCli: executor(files, data, { mutate: () => writeFile(join(files.captureRoot, path), "SECRET_NEVER_LOG replaced") }),
      io: io.io, stepSummary: null,
    }), 3);
  }
});

test("native 2 usage and 4 execution errors are preserved and raw browser stderr is never printed", async () => {
  for (const code of [2, 4]) {
    const files = await fixture();
    const io = capture();
    assert.equal(await runAcceptCi(files.options, {
      executeCli: async () => ({ code, stdout: "Browser error SECRET_NEVER_LOG private URL" }),
      io: io.io, stepSummary: null,
    }), code);
    assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG|Browser error/u);
  }
});

test("unsafe original symlink and output overlapping original fail before invoking source CLI", async () => {
  const files = await fixture();
  const io = capture();
  assert.equal(await runAcceptCi({ ...files.options, output: join(files.captureRoot, "new") }, {
    executeCli: async () => { throw new Error("should not run"); }, io: io.io,
  }), 2);
  const saved = join(files.home, "outside-report.json");
  await writeFile(saved, await readFile(files.report));
  await rm(files.report);
  try { await symlink(saved, files.report); }
  catch (error) {
    if (["EACCES", "EPERM"].includes(error?.code)) return;
    throw error;
  }
  assert.equal(await runAcceptCi(files.options, {
    executeCli: async () => { throw new Error("should not follow symlink"); }, io: io.io,
  }), 3);
});

test("annotations include bounded safe new issue IDs, statuses and counts only", async () => {
  const files = await fixture();
  const summary = summarizeAcceptance(acceptance(files, "REGRESSED"));
  assert.ok(acceptanceAnnotations(summary).length <= 13);
  assert.match(acceptanceMarkdown(summary), /new VERIFIED: \*\*1\*\*/u);
  assert.doesNotMatch(acceptanceAnnotations(summary).join("\n") + acceptanceMarkdown(summary),
    /SECRET_NEVER_LOG|http:\/\/|file=|line=/u);
});

test("real Node child process executes exactly the public qa-accept args and discards sensitive stderr", async () => {
  const files = await fixture();
  const data = acceptance(files, "REPRODUCED");
  const fake = join(files.home, "qa-accept-fake-cli.mjs");
  await writeArtifacts(files, data);
  // Child CLI test uses prepared immutable artifacts; it does NOT run a browser.
  await rm(files.output, { recursive: true });
  const script = [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const args=process.argv.slice(2);",
    "if(args[0]!=='qa-accept'||args[1]!=='--original'||args[3]!=='--target'",
    "||args[5]!=='--authorized'||args[6]!=='--output'||args[8]!=='--json')process.exit(2);",
    `const payload=${JSON.stringify(data)};`,
    "const root=args[7];",
    "mkdirSync(join(root,'verification'),{recursive:true});",
    "mkdirSync(join(root,'regression','original'),{recursive:true});",
    // The test's actual acceptance will be rejected as inconclusive without
    // the two required proof artifacts, proving the subprocess boundary.
    "writeFileSync(join(root,'qa-accept.json'),JSON.stringify(payload));",
    "process.stderr.write('SECRET_NEVER_LOG from browser\\n');",
    "process.stdout.write(JSON.stringify(payload)+'\\n');",
    "process.exitCode=1;",
  ].join("\n");
  await writeFile(fake, script);
  const io = capture();
  assert.equal(await runAcceptCi({ ...files.options, cli: fake }, { io: io.io, stepSummary: null }), 1);
  assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG/u);
});

test("real built source qa-accept CLI fails safely on a synthetic incomplete original without starting a browser", async () => {
  // Unlike a mocked CLI adapter, this uses the actual built source binary.
  // The report is deliberately incomplete so the source preflight rejects it
  // BEFORE issuing any Chromium/browser work. It can never claim PASS.
  const files = await fixture();
  const io = capture();
  const result = await runAcceptCi(files.options, { io: io.io, stepSummary: null });
  assert.equal(result, 3);
  assert.doesNotMatch(io.output(), /SECRET_NEVER_LOG|PRIVATE_ERROR|http:\/\//u);
  assert.equal(Buffer.compare(await readFile(files.report), files.bytes), 0);
});

test("manual workflow carries original across runs and uploads both new evidence bundles after failures", async () => {
  const body = await readFile(new URL("../examples/github-actions/tvdoctor-qa-accept.yml", import.meta.url), "utf8");
  for (const expected of ["workflow_dispatch:", "original_run_id:", "tvdoctor-qa-ci.mjs",
    "tvdoctor-qa-accept-ci.mjs", "download-artifact@", "tvdoctor-post-repair-acceptance",
    "tvdoctor-original-qa-retained", "always() && inputs.phase == 'capture'",
    "always() && inputs.phase == 'accept'"]) assert.ok(body.includes(expected), expected);
  assert.doesNotMatch(body, /pull_request:/u);
});
