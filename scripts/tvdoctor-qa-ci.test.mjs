import assert from "node:assert/strict";
import { link, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  parseQaCiOptions, qaCommandArguments, summarizeQa, qaAnnotationLines,
  qaSummaryMarkdown, runQaCi,
} from "./tvdoctor-qa-ci.mjs";

const created = [];
afterEach(async () => {
  for (const root of created.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-qa-ci-test-"));
  created.push(root);
  const output = join(root, "fresh-qa");
  const options = parseQaCiOptions(["--target", "http://127.0.0.1:4173/", "--output", output]);
  return { root, output, options };
}

function payload(output, status = "ACTION_REQUIRED", code = 1) {
  return {
    schemaVersion: "tvdoctor.qa/v1", source: "url", status, exitCode: code,
    shouldFail: code !== 0, reason: status === "INCONCLUSIVE" ? "bounded-evidence" : null,
    originalPath: join(output, "original", "report.json"),
    handoffPath: join(output, "handoff.json"),
    agentBriefPath: join(output, "AGENT_REPAIR_BRIEF.md"),
    summaryPath: join(output, "qa-summary.json"),
    summary: { routes: 1, verified: status === "ACTION_REQUIRED" ? 2 : 0,
      review: status === "REVIEW_REQUIRED" ? 1 : 0,
      untested: 0, incompleteRoutes: status === "INCONCLUSIVE" ? 1 : 0,
      selected: status === "ACTION_REQUIRED" || status === "REVIEW_REQUIRED" ? 1 : 0 },
    nextActions: ["Secret: token in original app observation must not be printed"],
    caveat: "Do not quote private app HTML or browser console content in CI annotations",
  };
}

// Synthetic reports use the source's actual triage classification contract.
// They retain private report data, but the CI adapter can prove each selected
// ID exists in original issue metadata before showing it in a job summary.
function sourceArtifacts(source) {
  const issues = [
    ...Array.from({ length: source.summary?.verified ?? 0 }, (_, index) => ({
      id: `TVDOCTOR-NAV-VERIFIED-${index + 1}`,
      rule: "keyboard.modal-focus-escape", severity: "high", confidence: "deterministic",
      evidence: [{ kind: "deterministic-failure", summary: "SECRET_SENTINEL" }],
      reproduction: { status: "available", confidence: "deterministic" },
    })),
    ...Array.from({ length: source.summary?.review ?? 0 }, (_, index) => ({
      id: `TVDOCTOR-NAV-REVIEW-${index + 1}`,
      rule: "web.safe-link-http-error", severity: "high", confidence: "heuristic",
      evidence: [{ kind: "heuristic-warning", summary: "SECRET_SENTINEL" }],
      reproduction: { status: "unavailable", confidence: "best-effort" },
    })),
    ...Array.from({ length: source.summary?.untested ?? 0 }, (_, index) => ({
      id: `TVDOCTOR-NAV-UNTESTED-${index + 1}`,
      rule: "remote.startup-blocker", severity: "info", confidence: "unobservable",
      evidence: [], reproduction: { status: "unavailable", confidence: "best-effort" },
    })),
  ];
  const selected = issues.filter((issue) => !issue.id.includes("UNTESTED"))
    .slice(0, source.summary?.selected ?? 0);
  const findings = selected.map((issue) => {
    const verified = issue.confidence === "deterministic";
    return {
      routeId: null, issueId: issue.id, rule: issue.rule, severity: issue.severity,
      classification: verified ? "VERIFIED_ORIGINAL" : "REVIEW_ORIGINAL",
      title: "SECRET_SENTINEL", observed: "SECRET_SENTINEL",
      replayArtifactVerified: verified,
      reproduction: { stored: verified, freshlyVerified: false },
      commands: { inspect: "uiproof findings --report ORIGINAL_REPORT",
        reproduce: null, verifyFix: null, regressionCompare: null },
    };
  });
  return {
    report: { schemaVersion: "tvdoctor.report/v1", issues, private: "SECRET_SENTINEL" },
    handoff: {
      schemaVersion: "tvdoctor.first-run-handoff/v1", source: "report",
      status: source.status, shouldFail: source.status === "ACTION_REQUIRED" || source.status === "INCONCLUSIVE",
      summary: source.summary, findings, caveats: ["SECRET_SENTINEL"],
    },
  };
}

async function writeArtifacts(output, source, overrides = {}) {
  const originals = { ...sourceArtifacts(source), ...overrides };
  await mkdir(join(output, "original"), { recursive: true });
  await writeFile(join(output, "original", "report.json"),
    JSON.stringify(originals.report) + "\n");
  await writeFile(join(output, "handoff.json"),
    JSON.stringify(originals.handoff) + "\n");
  await writeFile(join(output, "AGENT_REPAIR_BRIEF.md"),
    "Fix privately observed app route: SECRET_SENTINEL\n");
  await writeFile(join(output, "qa-summary.json"), JSON.stringify(source) + "\n");
}

function stream() {
  let value = "";
  return { io: { write(text) { value += text; } }, output() { return value; } };
}

function execute(payloadValue, code = payloadValue.exitCode, options = {}) {
  return async (args) => {
    assert.deepEqual(args.slice(1, 3), ["qa", "http://127.0.0.1:4173/"]);
    assert.deepEqual(args.slice(-3), ["--output", options.output ?? payloadValue.summaryPath.replace(/[/\\]qa-summary\.json$/u, ""), "--json"]);
    if (options.write !== false) await writeArtifacts(options.output ?? args[4], payloadValue);
    return { code, stdout: options.stdout ?? JSON.stringify(payloadValue) + "\n",
      ...(options.overflow ? { overflow: true } : {}) };
  };
}

test("uses only the public qa URL --output PATH --json command", () => {
  const selected = parseQaCiOptions([
    "--target", "https://example.test/ui", "--output", "run-output",
    "--cli", "packages/cli/dist/bin.js",
  ]);
  assert.deepEqual(qaCommandArguments(selected), [selected.cli, "qa", selected.target,
    "--output", selected.output, "--json"]);
  for (const target of [
    "https://user:password@example.test/", "https://example.test/?token=SECRET_SENTINEL",
    "https://example.test/#secret", "file:///etc/passwd", "javascript:alert(1)",
    "http://example.test\\@unsafe.test/", "https://example.test/\n::error::secret",
  ]) {
    assert.throws(() => parseQaCiOptions(["--target", target, "--output", "run"]));
  }
  assert.throws(() => parseQaCiOptions(["--target", "http://example.test/", "--output", "run",
    "--output", "override"]));
});

test("preserves native exit 1, retains original evidence byte for byte and prints only safe counts", async () => {
  const files = await fixture();
  const source = payload(files.output);
  const io = stream();
  const summaryFile = join(files.root, "github-summary.md");
  const code = await runQaCi(files.options, {
    executeCli: execute(source), io: io.io, stepSummary: summaryFile,
  });
  assert.equal(code, 1);
  assert.match(io.output(), /ACTION_REQUIRED; VERIFIED=2; REVIEW=0; UNTESTED=0/u);
  assert.match(io.output(), /::warning title=UIProof QA findings::/u);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL|token|example\.test|Original report:/u);
  assert.match(await readFile(summaryFile, "utf8"), /2 VERIFIED/u);
  assert.doesNotMatch(await readFile(summaryFile, "utf8"), /SECRET_SENTINEL|token/u);
  assert.match(await readFile(join(files.output, "original", "report.json"), "utf8"), /SECRET_SENTINEL/u);
  assert.deepEqual(JSON.parse(await readFile(join(files.output, "qa-summary.json"), "utf8")), source);
});

test("preserves policy-permitted ACTION_REQUIRED as native exit 0 without hiding original verified issues", async () => {
  const files = await fixture();
  const io = stream();
  const source = payload(files.output, "ACTION_REQUIRED", 0);
  assert.equal(await runQaCi(files.options, { executeCli: execute(source), io: io.io, stepSummary: null }), 0);
  assert.match(io.output(), /ACTION_REQUIRED; VERIFIED=2/u);
  assert.match(io.output(), /QA findings/u);
});

test("review-only and clean outcomes preserve native zero without fabricating VERIFIED failures", async () => {
  for (const status of ["REVIEW_REQUIRED", "NO_VERIFIED_FAILURES_IN_COVERAGE"]) {
    const files = await fixture();
    const io = stream();
    const source = payload(files.output, status, 0);
    assert.equal(await runQaCi(files.options, { executeCli: execute(source), io: io.io, stepSummary: null }), 0);
    assert.doesNotMatch(io.output(), /::warning title=UIProof VERIFIED/u);
    assert.match(io.output(), new RegExp(status, "u"));
  }
});

test("source-proven REVIEW_ONLY issue IDs appear in a bounded step summary with no untrusted descriptions", async () => {
  for (const status of ["REVIEW_REQUIRED", "ACTION_REQUIRED"]) {
    const files = await fixture();
    const source = payload(files.output, status, status === "REVIEW_REQUIRED" ? 0 : 1);
    source.summary = { ...source.summary, verified: status === "ACTION_REQUIRED" ? 1 : 0,
      review: 2, selected: status === "ACTION_REQUIRED" ? 3 : 2 };
    const originals = sourceArtifacts(source);
    originals.handoff.findings.forEach((finding) => {
      finding.title = "## forged success [SECRET_SENTINEL](https://private.test/?password=SECRET_SENTINEL)";
      finding.observed = "C:\\private\\cookie.json\n::error title=OVERRIDE::SECRET_SENTINEL";
    });
    const originalBytes = JSON.stringify(originals.report) + "\n";
    const io = stream();
    const job = join(files.root, "github-summary.md");
    assert.equal(await runQaCi(files.options, {
      executeCli: async () => {
        await writeArtifacts(files.output, source, originals);
        return { code: source.exitCode, stdout: JSON.stringify(source) };
      },
      io: io.io, stepSummary: job,
    }), source.exitCode);
    const markdown = await readFile(job, "utf8");
    assert.match(markdown, /Original REVIEW leads \(unconfirmed\)/u);
    assert.match(markdown, /`TVDOCTOR-NAV-REVIEW-1`/u);
    assert.match(markdown, /`TVDOCTOR-NAV-REVIEW-2`/u);
    assert.equal((markdown.match(/TVDOCTOR-NAV-REVIEW-/gu) ?? []).length, 2);
    assert.doesNotMatch(markdown + io.output(),
      /SECRET_SENTINEL|private\.test|cookie\.json|::error title=OVERRIDE|forged success|FIXED result:\s*yes/u);
    assert.equal(await readFile(join(files.output, "original", "report.json"), "utf8"),
      originalBytes);
    assert.equal(JSON.parse(await readFile(join(files.output, "handoff.json"), "utf8"))
      .findings.length, source.summary.selected);
  }
});

test("source handoff mismatches and forged verification claims fail closed before printing REVIEW IDs", async () => {
  for (const defect of [
    "status", "counts", "selected", "wrong-source", "missing-id",
    "wrong-class", "replay", "verify-command", "duplicate", "wrong-rule",
  ]) {
    const files = await fixture();
    const source = payload(files.output, "REVIEW_REQUIRED", 0);
    const originals = sourceArtifacts(source);
    const found = originals.handoff.findings[0];
    if (defect === "status") originals.handoff.status = "ACTION_REQUIRED";
    if (defect === "counts") originals.handoff.summary = { ...source.summary, review: 9 };
    if (defect === "selected") originals.handoff.findings = [];
    if (defect === "wrong-source") originals.handoff.source = "project";
    if (defect === "missing-id") found.issueId = "TVDOCTOR-NAV-MISSING";
    if (defect === "wrong-class") {
      found.classification = "VERIFIED_ORIGINAL";
      found.reproduction.stored = true;
    }
    if (defect === "replay") found.replayArtifactVerified = true;
    if (defect === "verify-command") found.commands.verifyFix = "uiproof verify-fix forged";
    if (defect === "duplicate") {
      originals.handoff.findings.push({ ...found });
      source.summary.selected = 2;
      originals.handoff.summary = source.summary;
    }
    if (defect === "wrong-rule") found.rule = "web.fake-verified";
    const io = stream();
    const job = join(files.root, "summary.md");
    assert.equal(await runQaCi(files.options, {
      executeCli: async () => {
        await writeArtifacts(files.output, source, originals);
        return { code: 0, stdout: JSON.stringify(source) };
      },
      io: io.io, stepSummary: job,
    }), 3, defect);
    assert.match(io.output(), /evidence missing, malformed or inconsistent/u, defect);
    assert.doesNotMatch(io.output(), /TVDOCTOR-NAV-REVIEW|SECRET_SENTINEL/u, defect);
    await assert.rejects(readFile(job, "utf8"), { code: "ENOENT" });
  }
});

test("unpublishable original issue IDs and untrusted markdown cannot leak into GitHub presentation", async () => {
  const files = await fixture();
  const source = payload(files.output, "REVIEW_REQUIRED", 0);
  const originals = sourceArtifacts(source);
  const id = "TVDOCTOR-NAV-tokenSECRET_SENTINEL";
  originals.report.issues[0].id = id;
  originals.handoff.findings[0].issueId = id;
  const job = join(files.root, "summary.md");
  assert.equal(await runQaCi(files.options, {
    executeCli: async () => {
      await writeArtifacts(files.output, source, originals);
      return { code: 0, stdout: JSON.stringify(source) };
    }, stepSummary: job, io: stream().io,
  }), 0);
  const markdown = await readFile(job, "utf8");
  assert.match(markdown, /1 REVIEW/u);
  assert.doesNotMatch(markdown, /token|SECRET_SENTINEL|https?:\/\/|Original REVIEW leads/u);
  const hostile = qaSummaryMarkdown({ ...summarizeQa(source),
    reviewIssueIds: ["\n::error title=INJECTED::SECRET_SENTINEL", "TVDOCTOR-NAV-REVIEW-1"] });
  assert.match(hostile, /TVDOCTOR-NAV-REVIEW-1/u);
  assert.doesNotMatch(hostile, /SECRET_SENTINEL|INJECTED/u);
});

test("altering original classification cannot convert an unverified lead into a published REVIEW ID", async () => {
  const files = await fixture();
  const source = payload(files.output, "REVIEW_REQUIRED", 0);
  const originals = sourceArtifacts(source);
  originals.report.issues[0].confidence = "deterministic";
  originals.report.issues[0].evidence[0].kind = "deterministic-failure";
  originals.report.issues[0].reproduction = { status: "available", confidence: "deterministic" };
  const io = stream();
  assert.equal(await runQaCi(files.options, {
    executeCli: async () => {
      await writeArtifacts(files.output, source, originals);
      return { code: 0, stdout: JSON.stringify(source) };
    }, io: io.io, stepSummary: null,
  }), 3);
  assert.doesNotMatch(io.output(), /REVIEW-1|SECRET_SENTINEL/u);
});

test("optional GitHub summary cannot alter original report through an in-bundle path, symlink or hard link", async () => {
  for (const kind of ["in-bundle", "symlink", "hardlink"]) {
    const files = await fixture();
    const source = payload(files.output, "REVIEW_REQUIRED", 0);
    const io = stream();
    const preserved = JSON.stringify(sourceArtifacts(source).report) + "\n";
    const originalPath = join(files.output, "original", "report.json");
    const job = kind === "in-bundle" ? originalPath : join(files.root, "github-summary.md");
    let createdLink = false;
    const result = await runQaCi(files.options, {
      executeCli: async () => {
        await writeArtifacts(files.output, source);
        if (kind === "symlink" || kind === "hardlink") {
          try {
            if (kind === "symlink") await symlink(originalPath, job, "file");
            else await link(originalPath, job);
            createdLink = true;
          } catch (error) {
            if (!["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
          }
        }
        return { code: 0, stdout: JSON.stringify(source) };
      }, io: io.io, stepSummary: job,
    });
    assert.equal(result, 0, kind);
    assert.equal(await readFile(originalPath, "utf8"), preserved, kind);
    if (kind === "in-bundle" || createdLink) {
      assert.match(io.output(), /Optional job summary could not be saved/u, kind);
    }
  }
});

test("keeps native INCONCLUSIVE exit 3 without promoting incomplete coverage to a pass", async () => {
  const files = await fixture();
  const io = stream();
  const source = payload(files.output, "INCONCLUSIVE", 3);
  assert.equal(await runQaCi(files.options, { executeCli: execute(source), io: io.io, stepSummary: null }), 3);
  assert.match(io.output(), /::error title=UIProof QA inconclusive::/u);
});

test("preserves the native inconclusive summary if browser evidence never materialised", async () => {
  const files = await fixture();
  const io = stream();
  const result = { ...payload(files.output, "INCONCLUSIVE", 3),
    originalPath: null, handoffPath: null, agentBriefPath: null, summary: null };
  assert.equal(await runQaCi(files.options, {
    executeCli: async () => {
      await mkdir(files.output);
      await writeFile(join(files.output, "qa-summary.json"), JSON.stringify(result));
      return { code: 3, stdout: JSON.stringify(result) };
    }, io: io.io, stepSummary: null,
  }), 3);
  assert.match(io.output(), /::error title=UIProof QA inconclusive::/u);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
});

test("missing output fails closed on otherwise successful source exit", async () => {
  const files = await fixture();
  const io = stream();
  assert.equal(await runQaCi(files.options, {
    executeCli: execute(payload(files.output, "NO_VERIFIED_FAILURES_IN_COVERAGE", 0), 0, { write: false }),
    io: io.io, stepSummary: null,
  }), 3);
  assert.match(io.output(), /evidence missing, malformed or inconsistent/u);
});

test("rejects missing report, handoff, agent brief or qa-summary and preserves native nonzero failure", async () => {
  for (const missing of ["original/report.json", "handoff.json", "AGENT_REPAIR_BRIEF.md", "qa-summary.json"]) {
    const files = await fixture();
    const io = stream();
    const source = payload(files.output);
    assert.equal(await runQaCi(files.options, {
      executeCli: async () => {
        await writeArtifacts(files.output, source);
        await rm(join(files.output, missing));
        return { code: 1, stdout: JSON.stringify(source) };
      },
      io: io.io, stepSummary: null,
    }), 1);
    assert.match(io.output(), /evidence missing, malformed or inconsistent/u);
  }
});

test("rejects relocated artifact pointers and symlinked report to prevent false-green evidence", async () => {
  for (const type of ["outside-report", "symlink-report", "tamper-summary"] ) {
    const files = await fixture();
    const source = payload(files.output, "NO_VERIFIED_FAILURES_IN_COVERAGE", 0);
    const io = stream();
    const expected = await runQaCi(files.options, {
      executeCli: async () => {
        await writeArtifacts(files.output, source);
        if (type === "outside-report") source.originalPath = join(files.root, "outside", "report.json");
        if (type === "tamper-summary") {
          await writeFile(join(files.output, "qa-summary.json"), JSON.stringify({ ...source,
            summary: { ...source.summary, verified: 99 } }));
        }
        if (type === "symlink-report") {
          const target = join(files.output, "original", "report.json");
          await writeFile(join(files.root, "saved-report.json"), await readFile(target));
          await rm(target);
          try { await symlink(join(files.root, "saved-report.json"), target, "file"); }
          catch (error) {
            if (error?.code === "EPERM" || error?.code === "EACCES") {
              return { code: 3, stdout: JSON.stringify(payload(files.output, "INCONCLUSIVE", 3)) };
            }
            throw error;
          }
        }
        return { code: 0, stdout: JSON.stringify(source) };
      },
      io: io.io, stepSummary: null,
    });
    assert.notEqual(expected, 0);
    assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
  }
});

test("adversarial response cannot forge a clean success or print arbitrary app errors", async () => {
  for (const defect of ["wrong-status", "wrong-exit", "oversized", "invalid-json", "malicious-status"]) {
    const files = await fixture();
    const data = payload(files.output, "NO_VERIFIED_FAILURES_IN_COVERAGE", 0);
    const io = stream();
    const modified = { ...data };
    if (defect === "wrong-status") modified.status = "INCONCLUSIVE";
    if (defect === "wrong-exit") modified.exitCode = 1;
    if (defect === "malicious-status") modified.status = "::error::SECRET_SENTINEL";
    const stdout = defect === "invalid-json" ? "SECRET_SENTINEL bad JSON"
      : defect === "oversized" ? "x".repeat(4 * 1024 * 1024 + 1) : JSON.stringify(modified);
    assert.equal(await runQaCi(files.options, {
      executeCli: async () => { await writeArtifacts(files.output, data); return { code: 0, stdout }; },
      io: io.io, stepSummary: null,
    }), 3);
    assert.doesNotMatch(io.output(), /SECRET_SENTINEL|bad JSON/u);
  }
});

test("native 2/4 survive missing/malformed JSON and missing Chromium without exposing stderr", async () => {
  for (const code of [2, 4]) {
    const files = await fixture();
    const io = stream();
    assert.equal(await runQaCi(files.options, {
      executeCli: async () => ({ code, stdout: "Sensitive browser failure: SECRET_SENTINEL" }),
      io: io.io, stepSummary: null,
    }), code);
    assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
  }
});

test("source runner failure and non-fresh output are bounded, fail closed, and never overwrite artifacts", async () => {
  const files = await fixture();
  await mkdir(files.output);
  await writeFile(join(files.output, "existing.txt"), "keep me");
  const io = stream();
  assert.equal(await runQaCi(files.options, {
    executeCli: async () => { throw new Error("should not run"); }, io: io.io, stepSummary: null,
  }), 2);
  assert.equal(await readFile(join(files.output, "existing.txt"), "utf8"), "keep me");
  assert.doesNotMatch(io.output(), /keep me/u);
});

test("trusted presentation is bounded and avoids source locations or app prose", async () => {
  const files = await fixture();
  const summary = summarizeQa(payload(files.output));
  assert.equal(summary.verified, 2);
  assert.ok(qaAnnotationLines(summary).length <= 12);
  const combined = qaAnnotationLines(summary).join("\n") + qaSummaryMarkdown(summary);
  assert.doesNotMatch(combined, /SECRET_SENTINEL|file=|line=|https?:\/\//u);
  assert.match(combined, /UIProof QA/u);
});

test("runs a real Node CLI subprocess with shell disabled, keeping stderr private", async () => {
  const files = await fixture();
  const expected = payload(files.output, "ACTION_REQUIRED", 1);
  const originals = sourceArtifacts(expected);
  const fakeCli = join(files.root, "owned-test-cli.mjs");
  const code = [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "const args = process.argv.slice(2);",
    "if (args[0] !== 'qa' || args[1] !== 'http://127.0.0.1:4173/'",
    " || args[2] !== '--output' || args[4] !== '--json') process.exit(2);",
    "const output = args[3];",
    "mkdirSync(join(output,'original'), {recursive:true});",
    `writeFileSync(join(output,'original','report.json'), ${JSON.stringify(JSON.stringify(originals.report))});`,
    `writeFileSync(join(output,'handoff.json'), ${JSON.stringify(JSON.stringify(originals.handoff))});`,
    "writeFileSync(join(output,'AGENT_REPAIR_BRIEF.md'), 'Original evidence for coding agent.');",
    `const result = ${JSON.stringify(expected)};`,
    "writeFileSync(join(output,'qa-summary.json'), JSON.stringify(result));",
    "process.stderr.write('SECRET_SENTINEL must not enter GitHub logs.\\n');",
    "process.stdout.write(JSON.stringify(result)+'\\n');",
    "process.exitCode = 1;",
  ].join("\n");
  await writeFile(fakeCli, code);
  const io = stream();
  const result = await runQaCi({ ...files.options, cli: fakeCli }, { io: io.io, stepSummary: null });
  assert.equal(result, 1);
  assert.match(io.output(), /UIProof QA: ACTION_REQUIRED/u);
  assert.doesNotMatch(io.output(), /SECRET_SENTINEL/u);
});
