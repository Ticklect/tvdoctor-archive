import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { parseTVDoctorReportJson, REPORT_SCHEMA_VERSION_V1, PROTOCOL_VALIDATION_LIMITS } from "@tvdoctor/protocol";
import { issueViolatesPolicy } from "@tvdoctor/reporters";
import { inspectReport } from "./node-triage.js";
import { PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY, projectAuthReadyDigest, type ProjectAuthReadyMarker } from "./project-auth-binding.js";

/** Validate the saved report independently of the child check's JSON claims. */
export async function validateProjectCheckEvidence(
  path: string, target: string, mode: "quick" | "standard" | "deep",
  policy: { failOn: Parameters<typeof issueViolatesPolicy>[1]; interactions: boolean; journeyHash?: string; authReady?: ProjectAuthReadyMarker },
  scan: Record<string, unknown>, claimed: Record<string, unknown>, counts: readonly number[], status: string,
): Promise<void> {
  const reject = (): never => { throw new Error("Invalid project check evidence."); };
  const meta = await lstat(path);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.size < 1 || meta.size > PROTOCOL_VALIDATION_LIMITS.maxJsonBytes
    || await realpath(dirname(path)) !== dirname(path) || await realpath(path) !== path) reject();
  const bytes = await readFile(path);
  if (bytes.length !== meta.size) reject();
  const report = parseTVDoctorReportJson(bytes.toString("utf8"));
  const environment = report.target.environment;
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION_V1 || report.run.mode !== mode || report.run.status !== "completed"
    || report.target.platform !== "web" || report.target.location !== target
    || environment["browser"] !== "chromium" || environment["inputMode"] !== "keyboard"
    || environment["keyboardInteractions"] !== (policy.interactions ? "enabled" : "disabled")
    || environment["journeyConfigSha256"] !== policy.journeyHash
    || environment[PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY] !== (policy.authReady === undefined ? undefined : projectAuthReadyDigest(policy.authReady))) reject();
  const actual = await inspectReport(path);
  if (actual.coverage.incomplete || actual.integrity.evidence === "degraded"
    || counts[0] !== actual.summary.VERIFIED || counts[1] !== actual.summary.REVIEW || counts[2] !== actual.summary.UNTESTED
    || scan["issueCount"] !== actual.summary.total || scan["highestVerifiedSeverity"] !== actual.highestVerifiedSeverity
    || claimed["highestVerifiedSeverity"] !== actual.highestVerifiedSeverity
    || claimed["schemaVersion"] !== actual.schemaVersion) reject();
  const run = claimed["run"] as Record<string, unknown> | undefined;
  if (run?.["id"] !== actual.run.id || run["status"] !== actual.run.status || run["mode"] !== mode || run["platform"] !== "web") reject();
  const expectedStatus = actual.highestVerifiedSeverity !== null && issueViolatesPolicy(actual.highestVerifiedSeverity, policy.failOn)
    ? "FINDINGS" : actual.summary.REVIEW > 0 ? "REVIEW_REQUIRED" : "NO_VERIFIED_FAILURES_AT_THRESHOLD";
  if (status !== expectedStatus) reject();
  const last = await lstat(path);
  if (!last.isFile() || last.isSymbolicLink() || last.size !== meta.size || last.mtimeMs !== meta.mtimeMs
    || last.ino !== meta.ino || !(await readFile(path)).equals(bytes)) reject();
}
