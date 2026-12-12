import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  parseCiOptions, commandArguments, summarizeCheck, annotationLines,
  summaryMarkdown, runCiCheck,
} from "./tvdoctor-web-check-ci.mjs";

const temporary = [];
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function bundle() {
  const home = await mkdtemp(join(tmpdir(), "tvdoctor-web-check-ci-test-"));
  temporary.push(home);
  const output = join(home, "scan");
  await mkdir(output);
  const reportPath = join(output, "report.json");
  const original = '{"schemaVersion":"tvdoctor.report/v1","test-marker":"original unchanged"}\n';
  await writeFile(reportPath, original);
  return { home, output, reportPath, original };
}

function response(reportPath, options = {}) {
  const kind = options.kind ?? "FINDINGS";
  const verified = options.verified ?? 1;
  return {
    schemaVersion: "tvdoctor.developer-check/v1",
    status: kind,
    shouldFail: ["FINDINGS", "REGRESSED", "INCONCLUSIVE"].includes(kind),
    policy: { failOn: "high", keyboardInteractions: false },
    scan: { status: "completed", reportPath, issueCount: 1, highestVerifiedSeverity: "high" },
    triage: {
      schemaVersion: "tvdoctor.triage/v1",
      run: { status: "completed" },
      coverage: { status: "completed", incomplete: false },
      summary: { total: verified, returned: verified, omitted: 0,
        VERIFIED: verified, REVIEW: 0, UNTESTED: 0 },
      integrity: { report: "validated", evidence: "none" },
      findings: verified === 0 ? [] : [{
        id: "TVDOCTOR-NAV-REAL-ISSUE-001",
        classification: "VERIFIED", severity: "high",
        rule: "keyboard.modal-focus-escape",
        reproduction: { status: "deterministic", replayId: "original-replay-id", freshlyVerified: false, stepCount: 1 },
        title: "URL /private?token=SENSITIVE_PASSWORD - user-provided malicious input",
        observed: "Credential text must not be used as annotation",
      }],
    },
    nextActions: ["curl https://host.test?token=SENSITIVE_PASSWORD"],
  };
}

function fakeRunner(payload, code) {
  return async (args) => {
    assert.equal(args[1], "check");
    assert.equal(args.includes("--json"), true);
    assert.equal(args.includes("--output"), true);
    return { code, stdout: JSON.stringify(payload) + "\n" };
  };
}

function capture() {
  let text = "";
  return {
    io: { write(part) { text += part; } },
    output: () => text,
  };
}

test("strict parser selects existing source CLI check and never accepts credentials in URL", () => {
  const options = parseCiOptions([
    "--target", "http://127.0.0.1:4173/", "--output", "tvdoctor-check-out",
    "--mode", "standard", "--fail-on", "high", "--source-root", ".",
  ]);
  const args = commandArguments(options);
  assert.deepEqual(args.slice(1, 4), ["check", "http://127.0.0.1:4173/", "--json"]);
  assert.equal(args.includes("--source-root"), true);
  assert.throws(() => parseCiOptions(["--target", "https://user:secret@host.test/",
    "--output", "scan"]), /credentials/u);
  assert.throws(() => parseCiOptions(["--target", "https://host.test/?secret=private",
    "--output", "scan"]), /query/u);
  assert.throws(() => parseCiOptions(["--target", "https://host.test/",
    "--output", "scan", "--mode", "quick", "--mode", "deep"]), /repeated/u);
});

test("emits only verified original IDs and no invented file annotations or secret-bearing prose", () => {
  const { reportPath } = { reportPath: "test/report.json" };
  const summary = summarizeCheck(response(reportPath));
  const annotations = annotationLines(summary).join("\n");
  const markdown = summaryMarkdown(summary);
  assert.match(annotations, /TVDOCTOR-NAV-REAL-ISSUE-001/u);
  assert.doesNotMatch(annotations, /file=|line=|SENSITIVE_PASSWORD|host.test|observed:/u);
  assert.doesNotMatch(markdown, /SENSITIVE_PASSWORD|host.test|malicious input/u);
  assert.match(markdown, /1 VERIFIED/u);
});

test("preserves source CLI exit 1, original report bytes, and appends a safe GitHub summary", async () => {
  const files = await bundle();
  const stepSummary = join(files.home, "summary.md");
  const opts = parseCiOptions(["--target", "http://127.0.0.1:4173/",
    "--output", files.output]);
  const stream = capture();
  const code = await runCiCheck(opts, {
    executeCli: fakeRunner(response(files.reportPath), 1),
    io: stream.io,
    stepSummary,
  });
  assert.equal(code, 1);
  assert.equal(await readFile(files.reportPath, "utf8"), files.original);
  assert.match(stream.output(), /::warning title=UIProof VERIFIED finding::/u);
  assert.doesNotMatch(stream.output(), /SENSITIVE_PASSWORD|https?:\/\//u);
  assert.match(await readFile(stepSummary, "utf8"), /UIProof web developer check/u);
});

test("preserves source CLI exit 0 when check passes with no VERIFIED threshold failure", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const stream = capture();
  const code = await runCiCheck(opts, {
    executeCli: fakeRunner(response(files.reportPath, { kind: "REVIEW_REQUIRED", verified: 0 }), 0),
    io: stream.io, stepSummary: null,
  });
  assert.equal(code, 0);
  assert.doesNotMatch(stream.output(), /::warning/u);
  assert.match(stream.output(), /REVIEW_REQUIRED/u);
});

test("converts contradictory false-green evidence into exit 3; does not overwrite original", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const stream = capture();
  const code = await runCiCheck(opts, {
    executeCli: fakeRunner(response(files.reportPath), 0),
    io: stream.io, stepSummary: null,
  });
  assert.equal(code, 3);
  assert.match(stream.output(), /::error/u);
  assert.equal(await readFile(files.reportPath, "utf8"), files.original);
});

test("fails closed on partial/degraded scan claims even when CLI exits zero", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const unsafe = response(files.reportPath, { kind: "REVIEW_REQUIRED", verified: 0 });
  unsafe.scan.status = "partial";
  const stream = capture();
  assert.equal(await runCiCheck(opts, {
    executeCli: fakeRunner(unsafe, 0),
    io: stream.io, stepSummary: null,
  }), 3);
  assert.match(stream.output(), /::error/u);
});

test("unavailable optional GitHub summary does not alter a genuine CLI failure exit", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const stream = capture();
  assert.equal(await runCiCheck(opts, {
    executeCli: fakeRunner(response(files.reportPath), 1),
    io: stream.io, stepSummary: join(files.home, "non-existent", "summary.md"),
  }), 1);
  assert.match(stream.output(), /summary unavailable/u);
});

test("missing built source CLI returns execution exit 4 without a child process", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output,
    "--cli", join(files.home, "missing-cli.js")]);
  const stream = capture();
  assert.equal(await runCiCheck(opts, { io: stream.io, stepSummary: null }), 4);
  assert.match(stream.output(), /CLI unavailable/u);
  assert.doesNotMatch(stream.output(), /http:\/\/localhost|missing-cli\.js/u);
});

test("preserves native CLI exit 2/3/4 on missing, inconclusive and malformed output", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  for (const code of [2, 4]) {
    const stream = capture();
    assert.equal(await runCiCheck(opts, {
      executeCli: async () => ({ code, stdout: "not json" }),
      io: stream.io, stepSummary: null,
    }), code);
    assert.match(stream.output(), /inconsistent/u);
  }
  const stream = capture();
  assert.equal(await runCiCheck(opts, {
    executeCli: fakeRunner({ ...response(files.reportPath, { kind: "INCONCLUSIVE" }),
      scan: { status: "partial", reportPath: files.reportPath } }, 3),
    io: stream.io, stepSummary: null,
  }), 3);
  assert.match(stream.output(), /inconclusive/u);
});

test("rejects CLI report-path substitution outside the source bundle without annotating", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const stream = capture();
  assert.equal(await runCiCheck(opts, {
    executeCli: fakeRunner(response(join(files.home, "other", "report.json"), { kind: "REVIEW_REQUIRED", verified: 0 }), 0),
    io: stream.io, stepSummary: null,
  }), 3);
  assert.match(stream.output(), /::error/u);
  assert.doesNotMatch(stream.output(), /::warning/u);
});

test("accepts an actual source-style INCONCLUSIVE runtime response with native exit 4", async () => {
  const files = await bundle();
  const opts = parseCiOptions(["--target", "http://localhost:4173/", "--output", files.output]);
  const failed = {
    schemaVersion: "tvdoctor.developer-check/v1",
    status: "INCONCLUSIVE",
    shouldFail: true,
    policy: { failOn: "high", keyboardInteractions: false },
    scan: { status: "unavailable", reportPath: null },
    triage: null,
    nextActions: ["private URL with token not for logs"],
  };
  const stream = capture();
  assert.equal(await runCiCheck(opts, {
    executeCli: fakeRunner(failed, 4), io: stream.io, stepSummary: null,
  }), 4);
  assert.match(stream.output(), /UIProof check: INCONCLUSIVE/u);
  assert.doesNotMatch(stream.output(), /private URL|token/u);
});

test("integrates the actual source CLI check parser/JSON contract using injected scan operations", async () => {
  // This runs the compiled source CLI's real argument parsing, response
  // serializer, conservative severity policy and exit classification.
  const { runCli } = await import("../packages/cli/dist/cli.js");
  const files = await bundle();
  let originalOutput = "";
  const exit = await runCli(["check", "http://127.0.0.1:4173/", "--json",
    "--fail-on", "high", "--output", files.output], {
    environment: { nodeVersion: "v24.18.0", platform: process.platform, architecture: process.arch },
    io: { writeStdout: (text) => { originalOutput += text; },
      writeStderr: () => { throw new Error("Unexpected stderr"); } },
    runtimeProbe: async () => ({ capabilities: ["remote-input", "ui-tree"] }),
    operations: {
      replayIssue: async () => ({ status: "inconclusive", details: [] }),
      testTarget: async () => ({
        status: "completed", issueCount: 1, highestSeverity: "high",
        highestVerifiedSeverity: "high", reportPath: files.reportPath, details: [],
      }),
      inspectReport: async () => ({
        ...response(files.reportPath).triage,
        run: { id: "source-run", status: "completed", mode: "quick", platform: "web" },
        highestVerifiedSeverity: "high",
        coverage: { status: "completed", incomplete: false, observedOnly: true,
          noFindingsMeansFixed: false, reasons: [], exhaustedBudgets: [],
          screensObserved: 1, focusStatesObserved: 1, transitionsTested: 1,
          packs: [{ pack: "navigation", status: "completed" }], packsOmitted: 0 },
      }),
    },
  });
  assert.equal(exit, 1);
  assert.equal(summarizeCheck(JSON.parse(originalOutput)).verified, 1);
  const stream = capture();
  assert.equal(await runCiCheck(parseCiOptions(["--target", "http://127.0.0.1:4173/",
    "--output", files.output]), {
    executeCli: async () => ({ code: exit, stdout: originalOutput }),
    io: stream.io, stepSummary: null,
  }), 1);
  assert.match(stream.output(), /TVDOCTOR-NAV-REAL-ISSUE-001/u);
});
