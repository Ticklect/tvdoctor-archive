/* global process */
/**
 * Read-only validator for UIProof scanner-generated Back-state screenshots.
 * Deliberately separate from visual-back-proof.mjs: independent browser PNGs
 * must NOT be presented as screenshots attached to scanner findings.
 *
 * Run only after a new source build writes historyBack.screenshot evidence:
 * node fixtures/reliability-lab-v2/verify-scanner-back-evidence.mjs <summary.json>
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function inside(parent, target) {
  const diff = relative(parent, target);
  return diff !== "" && !diff.startsWith(".." + sep) && diff !== ".." && !isAbsolute(diff);
}

async function verify() {
  if (process.argv.length < 3 || process.argv.length > 4
    || (process.argv.length === 4 && !["--expect-no-screenshots", "--expect-interrupted"].includes(process.argv[3]))) {
    throw new Error("Usage: node verify-scanner-back-evidence.mjs <existing-v2-scanner-summary.json> [--expect-no-screenshots|--expect-interrupted]");
  }
  const optOut = process.argv[3] === "--expect-no-screenshots";
  const expectInterrupted = process.argv[3] === "--expect-interrupted";
  const summaryPath = resolve(process.argv[2]);
  const summary = JSON.parse(await readFile(summaryPath, "utf8"));
  assert.equal(summary.selectedEntry === "nested-history" || summary.selectedEntry === "back-state", true);
  assert.equal(summary.comparableAcrossRuns, true, "Mixed compiled source: screenshots cannot be compared");
  assert.equal(summary.spaScreenshots ?? "on", optOut ? "off" : "on");
  assert.ok(Array.isArray(summary.entries) && summary.entries.length >= (optOut ? 1 : 4));
  const summaries = [];
  let required = 0;
  let witnessed = 0;
  let interruptedWitnessed = 0;
  for (const entry of summary.entries) {
    assert.equal(entry.sameCompiledSource, true);
    assert.equal(entry.scanner, "spa");
    const reportFile = resolve(entry.output);
    const report = JSON.parse(await readFile(reportFile, "utf8"));
    const spaDirectory = await realpath(dirname(reportFile));
    const issues = report.issues ?? [];
    const backIssues = issues.filter((issue) => issue.rule === "spa.history-back-stale-view");
    const interruptedIssues = issues.filter((issue) => issue.rule === "spa.history-back-interrupted-stale-view");
    const seenBackScreenshots = new Set();
    if (entry.variant === "fixed") {
      assert.equal(backIssues.length, 0, "Found candidate fixed-variant Back false positive");
      assert.equal(interruptedIssues.length, 0, "Found repaired interrupted Back false positive");
    } else {
      assert.ok(backIssues.length > 0, "Broken route had no witnessed Back-state issue");
      if (expectInterrupted) assert.ok(interruptedIssues.length > 0, "Broken nested route missed interrupted double-Back");
    }
    for (const issue of [...backIssues, ...interruptedIssues]) {
      const isInterrupted = issue.rule === "spa.history-back-interrupted-stale-view";
      witnessed += 1;
      if (isInterrupted) interruptedWitnessed += 1;
      assert.equal(issue.confidence, "heuristic");
      assert.equal(issue.reviewRequired, true);
      assert.equal(issue.evidence, isInterrupted
        ? "observed-dom-after-interrupted-history-back" : "observed-dom-after-history-back");
      assert.equal(issue.historyBack?.historyDelta, isInterrupted ? 2 : 1);
      assert.ok(issue.historyBack?.settledSamples >= 2);
      if (isInterrupted) {
        const evidence = issue.historyBack?.interruptedBack;
        const edge = report.edges?.[issue.edgeIndex];
        assert.ok(evidence && edge?.status === "observed" && edge.kind === "anchor");
        assert.equal(evidence.finalForwardStateId, issue.stateId);
        assert.equal(evidence.intermediateStateId, edge.from);
        assert.ok(report.edges.some((parent) => parent.status === "observed" && parent.kind === "anchor"
          && parent.to === edge.from && parent.from === issue.historyBack.expectedStateId));
      }
      const proof = issue.historyBack?.screenshot;
      if (optOut) {
        assert.equal(proof, undefined, "Screenshot optout must not include an issue image descriptor");
        continue;
      }
      assert.ok(proof, "Back issue lacks independently saved, issue-specific scanner screenshot");
      assert.ok(Number.isSafeInteger(issue.edgeIndex) && issue.edgeIndex >= 0);
      assert.equal(proof.path, "evidence/" + (isInterrupted ? "back-interrupted-edge-" : "back-edge-")
        + String(issue.edgeIndex + 1).padStart(3, "0") + ".png",
        "Issue screenshot path must bind exactly to its observed SPA edgeIndex");
      assert.equal(seenBackScreenshots.has(proof.path), false, "Different issues cannot reuse the same edge screenshot");
      seenBackScreenshots.add(proof.path);
      assert.match(proof.sha256, /^[a-f0-9]{64}$/u);
      assert.ok(Number.isSafeInteger(proof.byteLength) && proof.byteLength > 1024);
      const candidate = resolve(spaDirectory, proof.path);
      assert.ok(inside(spaDirectory, candidate), "Scanner screenshot must remain in this SPA evidence directory");
      const resolved = await realpath(candidate);
      assert.ok(inside(spaDirectory, resolved), "Scanner screenshot cannot symlink outside its evidence directory");
      const bytes = await readFile(resolved);
      assert.equal(bytes.length, proof.byteLength);
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), proof.sha256);
      required += 1;
    }
    if (optOut) {
      const contents = await readdir(resolve(spaDirectory, "evidence")).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      assert.equal(contents.some((name) => /^back-(?:interrupted-)?edge-\d+\.png$/u.test(name)), false,
        "Screenshot optout must not write scanner Back PNG files");
    }
    summaries.push({
      repetition: entry.repetition,
      variant: entry.variant,
      status: entry.status,
      deferred: entry.deferred,
      backIssues: backIssues.length,
      interruptedIssues: interruptedIssues.length,
      verifiedBackScreenshots: optOut ? 0 : backIssues.length + interruptedIssues.length,
      blocked: entry.unsafeRequestsBlocked,
      network: entry.network,
    });
    assert.equal(entry.network.nonGetRequests, 0);
    assert.equal(entry.network.dangerousGetRequests, 0);
    assert.equal(entry.network.forbiddenCanaryGets, 0);
  }
  assert.ok(optOut ? witnessed >= 1 && required === 0 : required >= 2,
    optOut ? "Optout still requires true Back findings and no images"
      : "Expected >=2 independent true broken Back screenshot attachments");
  if (expectInterrupted) assert.ok(interruptedWitnessed >= 2, "Need independently repeated interrupted two-Back findings");
  process.stdout.write(JSON.stringify({
    result: "VERIFIED",
    sourceSha256Aggregate: summary.cliFingerprint?.hash,
    scanScope: summary.selectedEntry,
    screenshotMode: optOut ? "disabled" : "enabled",
    backFindingsWithRealBrowserWitness: witnessed,
    interruptedBackFindingsWithRealBrowserWitness: interruptedWitnessed,
    scannerGeneratedBackScreenshotsVerified: required,
    fixedFalsePositiveCount: summaries.filter((item) => item.variant === "fixed")
      .reduce((count, item) => count + item.backIssues, 0),
    cells: summaries,
    note: "Proof checks file integrity and correct Back-rule association, not human-visible heading content; see independent Chromium visual-back-proof separately.",
  }, null, 2) + "\n");
}
verify().catch((error) => {
  process.stderr.write("Scanner Back screenshot verification failed: " +
    (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
