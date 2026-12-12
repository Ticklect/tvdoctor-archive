import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  NavigationDiagnosticFinding,
  StartupPreparationResult,
} from "@tvdoctor/core";
import {
  ISSUE_SEVERITIES,
  type ArtifactDescriptor,
  type TVDoctorIssue,
} from "@tvdoctor/protocol";
import {
  buildTVDoctorReportV1,
  aggregateReportJsonChunks,
  createArtifactStore,
  highestVerifiedSeverity,
  stableJson,
  writeReportBundle,
  type ArtifactStore,
  type JsonValue,
  type ReportBundleOptions,
} from "@tvdoctor/reporters";
import type {
  TestCommandRequest,
  TestCommandResult,
} from "./cli.js";
import { selectedPacks } from "./node-audit-selection.js";
import { CLI_VERSION } from "./version.js";

export function highestSeverity(issues: readonly TVDoctorIssue[]): TestCommandResult["highestSeverity"] {
  return ISSUE_SEVERITIES.find((severity) => issues.some((issue) => issue.severity === severity)) ?? null;
}

export function targetRequiresReplayOverride(target: string): boolean {
  const parsed = new URL(target);
  return parsed.search.length > 0 || parsed.hash.length > 0;
}

export function publicTargetLocation(request: Pick<TestCommandRequest, "target" | "targetRedaction">): string {
  if (request.targetRedaction !== "origin") return request.target;
  return new URL(request.target).origin;
}

type FailedRunCode =
  | "network-unreachable"
  | "browser-runtime-unavailable"
  | "filesystem-access"
  | "authentication-journey-failed"
  | "browser-session-failed";

interface EarlyActionCounts {
  readonly used: number;
  readonly maximum: number | null;
  readonly denied: number;
}

const noActions: EarlyActionCounts = { used: 0, maximum: null, denied: 0 };

/** Safe typed boundary: never classify an app-authored exception by echoing its message. */
export class AuthJourneyExecutionFailure extends Error {
  constructor() {
    super("The configured authenticated journey did not complete.");
  }
}

function classifyFailedRun(error: unknown): { readonly code: FailedRunCode; readonly summary: string } {
  if (error instanceof AuthJourneyExecutionFailure) {
    return {
      code: "authentication-journey-failed",
      summary: "The approved login journey did not complete. Check the private journey, expected focus and protected route assertions. No authenticated scan was completed.",
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  if (/page\.goto|net::|ERR_(?:CONNECTION|NAME|TIMED)|ECONNREFUSED|ENOTFOUND/iu.test(raw)) {
    return {
      code: "network-unreachable",
      summary: "The website could not be reached. Check the address and network connection.",
    };
  }
  if (/executable.*doesn.t exist|browser.*(?:not found|missing)|playwright.*install/iu.test(raw)) {
    return {
      code: "browser-runtime-unavailable",
      summary: "Chromium is unavailable. Run \"uiproof setup\" and try again.",
    };
  }
  if (/EACCES|EPERM|ENOENT/iu.test(raw)) {
    return {
      code: "filesystem-access",
      summary: "UIProof could not access a required file or folder.",
    };
  }
  return {
    code: "browser-session-failed",
    summary: "UIProof could not complete this scan because the browser session failed.",
  };
}

/** Exclusively reserve a new output leaf before constructing a browser. */
export async function reserveAuditOutput(outputPath: string): Promise<ArtifactStore> {
  const absoluteOutput = resolve(outputPath);
  await mkdir(dirname(absoluteOutput), { recursive: true });
  await mkdir(absoluteOutput);
  return await createArtifactStore(absoluteOutput);
}

type EmptyReportPackStatus = "skipped" | "partial" | "navigation-partial";

interface EmptyWebReportOptions {
  readonly store: ArtifactStore;
  readonly request: TestCommandRequest;
  readonly startedAt: Date;
  readonly bundleOptions: Pick<ReportBundleOptions, "htmlSidecars">;
  readonly actionCounts: EarlyActionCounts;
  readonly idPrefix: string;
  readonly status: "failed" | "partial";
  readonly environment: Readonly<Record<string, string>>;
  readonly packStatus: EmptyReportPackStatus;
  readonly issues: readonly TVDoctorIssue[];
  readonly details: (reportHtmlPath: string) => readonly string[];
}

/**
 * Single writer for the zero-coverage early-exit reports (failed run, route
 * mismatch, setup-not-started). They differ only in id prefix, status,
 * environment outcome, pack status and detail text.
 */
async function writeEmptyWebReport(options: EmptyWebReportOptions): Promise<TestCommandResult> {
  const { store, request, startedAt, bundleOptions, actionCounts, issues } = options;
  const completedAt = new Date();
  const packStatus = (pack: string): "skipped" | "partial" =>
    options.packStatus === "partial" || (options.packStatus === "navigation-partial" && pack === "navigation")
      ? "partial"
      : "skipped";
  const report = buildTVDoctorReportV1({
    run: {
      id: `${options.idPrefix}-${startedAt.getTime().toString(36)}`,
      tvdoctorVersion: CLI_VERSION,
      mode: request.mode,
      status: options.status,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
    },
    target: {
      name: request.targetName ?? new URL(request.target).hostname,
      platform: "web",
      location: publicTargetLocation(request),
      environment: {
        browser: "chromium",
        ...options.environment,
        ...(request.inputMode === "keyboard" ? { inputMode: "keyboard" } : {}),
      },
    },
    coverage: {
      screenStatesDiscovered: 0,
      focusStatesDiscovered: 0,
      transitionsTested: 0,
      actionsSent: actionCounts.used,
      capabilitiesObserved: [],
      packs: [...selectedPacks(request)].map((pack) => ({ pack, status: packStatus(pack) })),
      budget: {
        maxActions: actionCounts.maximum,
        maxStates: null,
        maxDepth: null,
        maxDurationMs: null,
        maxRepetitiveItems: null,
        exhausted: actionCounts.denied > 0 ? ["actions"] : [],
      },
    },
    issues,
    artifacts: [],
    replays: [],
  });
  const bundle = await writeReportBundle(store, report, {
    ...bundleOptions,
    ...(request.ciFailOn === undefined ? {} : { ci: { failOn: request.ciFailOn } }),
  });
  return {
    status: options.status,
    issueCount: issues.length,
    highestSeverity: highestSeverity(issues),
    highestVerifiedSeverity: highestVerifiedSeverity(issues),
    reportPath: bundle.reportJson.absolutePath,
    details: [...options.details(bundle.reportHtml.absolutePath)],
  };
}

export async function writeFailedRunReport(
  store: ArtifactStore,
  request: TestCommandRequest,
  startedAt: Date,
  error: unknown,
  bundleOptions: Pick<ReportBundleOptions, "htmlSidecars"> = {},
  actionCounts: EarlyActionCounts = noActions,
): Promise<TestCommandResult> {
  const failure = classifyFailedRun(error);
  await store.writeBundleFile(
    "failure-debug.json",
    `${stableJson({ schemaVersion: 1, code: failure.code, summary: failure.summary })}\n`,
  );
  return await writeEmptyWebReport({
    store, request, startedAt, bundleOptions, actionCounts,
    idPrefix: "failed", status: "failed",
    environment: { failure: failure.summary },
    packStatus: "skipped", issues: [],
    details: (reportHtmlPath) => [
      "The scan could not complete.",
      failure.summary,
      "A bounded failure classification was retained in failure-debug.json.",
      `Report: ${reportHtmlPath}`,
    ],
  });
}

/**
 * A successfully loaded SPA can redirect to a different authenticated route
 * during browser relaunch. Never attach that other route's findings to the
 * requested project route, even when its UI is stable and replayable.
 */
export async function writeProjectRouteMismatchReport(
  store: ArtifactStore,
  request: TestCommandRequest,
  startedAt: Date,
  bundleOptions: Pick<ReportBundleOptions, "htmlSidecars"> = {},
  cause: "redirected" | "content-unproven" = "redirected",
  actionCounts: EarlyActionCounts = noActions,
): Promise<TestCommandResult> {
  const detail = cause === "content-unproven"
    ? "Developer-declared protected content was not uniquely visible after authentication or restoration. Coverage is inconclusive; no defect was attributed to an unproven page."
    : "The original project route could not be restored and compared after browser navigation. No defect was attributed to a different route.";
  return await writeEmptyWebReport({
    store, request, startedAt, bundleOptions, actionCounts,
    idPrefix: "route-inconclusive", status: "partial",
    environment: { outcome: cause === "content-unproven" ? "project-content-inconclusive" : "project-route-inconclusive" },
    packStatus: "partial", issues: [],
    details: () => [detail],
  });
}

export async function writeSetupNotStartedReport(
  store: ArtifactStore,
  request: TestCommandRequest,
  startedAt: Date,
  startup: StartupPreparationResult,
  findings: readonly NavigationDiagnosticFinding[],
  bundleOptions: Pick<ReportBundleOptions, "htmlSidecars"> = {},
  actionCounts: EarlyActionCounts = noActions,
): Promise<TestCommandResult> {
  const blocker = startup.blockers[0];
  const labels: Readonly<Record<string, string>> = {
    "consent-wall": "cookie consent screen",
    onboarding: "onboarding screen",
    login: "login screen",
    "region-selection": "region selection screen",
    "age-gate": "age gate",
    "system-setup": "setup screen",
  };
  const label = blocker === undefined ? "startup setup screen" : labels[blocker.kind] ?? blocker.kind;
  const changedNothing = startup.status === "setup-blocker";
  return await writeEmptyWebReport({
    store, request, startedAt, bundleOptions, actionCounts,
    idPrefix: "setup", status: changedNothing ? "partial" : "failed",
    environment: { outcome: "scan-not-started" },
    packStatus: "navigation-partial", issues: findings.map((finding) => finding.issue),
    details: (reportHtmlPath) => [
      `The scan was not started because UIProof found a ${label}.`,
      changedNothing
        ? "No consent or persistent state was changed."
        : "UIProof could not safely complete the selected setup choice.",
      `Report: ${reportHtmlPath}`,
    ],
  });
}

export async function writeAuditAuxiliaryArtifacts(
  store: ArtifactStore,
  ledgerValue: JsonValue,
  inventoryValue: JsonValue,
): Promise<readonly ArtifactDescriptor[]> {
  const ledgerFile = await store.writeBundleFileStream(
    "stage-ledger.json", aggregateReportJsonChunks(ledgerValue),
  );
  const inventoryFile = await store.writeBundleFileStream(
    "inventory.json", aggregateReportJsonChunks(inventoryValue),
  );
  return [
    {
      id: "run:stage-ledger",
      kind: "report",
      status: "available",
      path: "stage-ledger.json",
      mediaType: "application/json",
      byteLength: ledgerFile.byteLength,
      sha256: ledgerFile.sha256,
    },
    {
      id: "run:inventory",
      kind: "report",
      status: "available",
      path: "inventory.json",
      mediaType: "application/json",
      byteLength: inventoryFile.byteLength,
      sha256: inventoryFile.sha256,
    },
  ];
}
