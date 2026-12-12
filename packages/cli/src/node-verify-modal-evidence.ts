import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ActionResult, StateSnapshot, TVDoctorIssue, TVDoctorReportV1 } from "@tvdoctor/protocol";
import { sanitiseSnapshotUrl } from "@tvdoctor/driver-web";
import { createModalReplayWitness } from "@tvdoctor/core";
import { sourceModalWitness } from "./node-audit-evidence-witness.js";

const LIMIT = 1024 * 1024;
const hash = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
interface SealedFile { path: string; relative: string; bytes: Buffer; digest: string }

async function sealedFile(reportPath: string, report: TVDoctorReportV1, issueId: string,
  slot: "ui-excerpt" | "transition"): Promise<SealedFile | null> {
  const relative = `evidence/${issueId}/${slot}.json`;
  const entries = report.artifacts.filter((item) => item.id === `${issueId}:${slot}`
    || (item.status === "available" && item.path === relative));
  const descriptor = entries[0];
  if (entries.length !== 1 || descriptor?.id !== `${issueId}:${slot}`
    || descriptor.status !== "available" || descriptor.path !== relative
    || descriptor.kind !== (slot === "transition" ? "transition" : "ui-tree")
    || descriptor.mediaType !== "application/json" || descriptor.sha256 === null
    || !/^[a-f0-9]{64}$/u.test(descriptor.sha256)
    || descriptor.byteLength <= 0 || descriptor.byteLength > LIMIT) return null;
  const directory = resolve(dirname(reportPath));
  const owner = join(directory, "evidence", issueId);
  for (const path of [directory, join(directory, "evidence"), owner]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) return null;
  }
  const path = join(owner, `${slot}.json`);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || await realpath(path) !== path
    || info.size !== descriptor.byteLength) return null;
  const bytes = await readFile(path);
  if (bytes.length !== descriptor.byteLength || hash(bytes) !== descriptor.sha256) return null;
  return { path, relative, bytes, digest: descriptor.sha256 };
}

/** Decode only an issue-owned, sealed original recurrence. Missing legacy
 * evidence cannot authorize independent modal verification. */
export async function loadSealedModalWitness(reportPath: string, report: TVDoctorReportV1,
  issue: TVDoctorIssue, target: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(issue.id)
    || !issue.evidence.some((entry) => entry.kind === "deterministic-failure"
      && entry.artifact === `evidence/${issue.id}/transition.json`)) return null;
  try {
    const route = sanitiseSnapshotUrl(target);
    const ui = await sealedFile(reportPath, report, issue.id, "ui-excerpt");
    const transition = await sealedFile(reportPath, report, issue.id, "transition");
    if (ui === null || transition === null) return null;
    const snapshots = JSON.parse(ui.bytes.toString("utf8")) as { before: StateSnapshot; after: StateSnapshot };
    const evidence = JSON.parse(transition.bytes.toString("utf8")) as {
      routeSha256?: string;
      freshlyObserved: { beforeFocusedElement: string | null; afterFocusedElement: string | null; action: ActionResult };
      recordedExpectedElement: string | null;
    };
    const recorded = issue.transition;
    if (recorded === null || evidence.recordedExpectedElement !== recorded.expectedElement
      || evidence.freshlyObserved.beforeFocusedElement !== recorded.fromElement
      || evidence.freshlyObserved.afterFocusedElement !== recorded.observedElement
      || evidence.freshlyObserved.action.key !== recorded.action
      || evidence.freshlyObserved.action.outcome !== "applied") return null;
    const { before, after } = snapshots;
    if (before.location.status !== "available" || after.location.status !== "available"
      || before.location.value !== after.location.value) return null;
    // The sealed route hash binds the excerpt location, which for journey
    // scans is the post-setup route — not the scan entry target. Validate it
    // against the sealed location itself (integrity), against the supplied
    // route (redacted-origin expansion), and always bind both to one origin.
    const sealedRouteMatches = evidence.routeSha256 !== undefined
      && evidence.routeSha256 === hash(before.location.value);
    const expandedRouteMatches = evidence.routeSha256 !== undefined
      && evidence.routeSha256 === hash(route);
    if (evidence.routeSha256 !== undefined && !sealedRouteMatches && !expandedRouteMatches) return null;
    const origin = new URL(route).origin;
    let locationOrigin: string;
    try { locationOrigin = new URL(before.location.value).origin; }
    catch { return null; }
    if (locationOrigin !== origin) return null;
    if (before.location.value !== route && before.location.value !== origin
      && before.location.value !== `${origin}/` && !sealedRouteMatches) return null;
    const location = { status: "available" as const, value: route };
    const action = evidence.freshlyObserved.action;
    const products = {
      navigationFindings: [{ issue, source: { actionAttemptId: "sealed-original" } }],
      navigation: { graph: { actions: [{ id: "sealed-original", key: action.key,
        beforeSnapshot: { ...before, location }, afterSnapshot: { ...after, location },
        actionResult: action }] } },
    } as unknown as Parameters<typeof sourceModalWitness>[1];
    const witness = sourceModalWitness(issue, products);
    if (witness === null) return null;
    const coreWitness = createModalReplayWitness({ ...before, location },
      recorded.fromElement, recorded.expectedElement);
    if (coreWitness === null || coreWitness.originalControls === undefined
      || coreWitness.originalControls.length === 0) return null;
    return { witness: coreWitness, files: [ui, transition] };
  } catch { return null; }
}

export async function sealedModalFilesUnchanged(files: readonly SealedFile[]): Promise<boolean> {
  try {
    for (const file of files) {
      const info = await lstat(file.path);
      if (!info.isFile() || info.isSymbolicLink() || await realpath(file.path) !== file.path
        || info.size !== file.bytes.length || hash(await readFile(file.path)) !== file.digest) return false;
    }
    return true;
  } catch { return false; }
}
