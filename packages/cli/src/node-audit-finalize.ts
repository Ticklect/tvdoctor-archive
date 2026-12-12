import type {
ExplorationRestorationMode,
ExplorationResult,
NavigationDiagnosticFinding,
StartupPreparationResult
} from "@tvdoctor/core";
import type {
WebDriverPerformanceProfile
} from "@tvdoctor/driver-web";
import { dirname,join } from "node:path";

import type {
StreamingPackResult,
StreamingSettingsRouteResult
} from "@tvdoctor/pack-streaming";
import type {
WebPackResult
} from "@tvdoctor/pack-web";
import type { Capability,TVDoctorIssue } from "@tvdoctor/protocol";
import {
buildTVDoctorReportV1,
highestVerifiedSeverity,
writeReportBundle,
type JsonValue,
} from "@tvdoctor/reporters";
import { AuditActionBudget } from "./audit-action-budget.js";
import type {
TestCommandRequest,
TestCommandResult,
} from "./cli.js";
import {
NAVIGATION_GRAPH_HTML_PATH,
NAVIGATION_GRAPH_JSON_PATH,
NAVIGATION_GRAPH_MARKDOWN_PATH,
writeNavigationGraphArtifacts,
} from "./navigation-graph-output.js";
import {
PACKAGED_REPLAY_TARGET_ENVIRONMENT_KEY,
PACKAGED_REPLAY_TARGET_NORTHSTAR_DEMO,
REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY,
REPLAY_TARGET_OVERRIDE_REQUIRED,
type AuditRunProducts
} from "./node-audit-contracts.js";
import {
navigationCoverageComplete,
navigationInventory
} from "./node-audit-navigation.js";
import {
highestSeverity,
publicTargetLocation,
reserveAuditOutput,
targetRequiresReplayOverride,
writeAuditAuxiliaryArtifacts
} from "./node-audit-output.js";
import {
exhaustedBudgets,
packCoverage,
partialRunDetails,
selectedPacks
} from "./node-audit-selection.js";
import {
PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY,
projectAuthReadyDigest,
} from "./project-auth-binding.js";
import { CLI_VERSION } from "./version.js";
import type { WebKeyboardRuntimeResult } from "./web-keyboard-runtime.js";
import { videoBundleOptions } from "./web-session-video.js";

import {
JOURNEY_HASH_ENVIRONMENT_KEY,
JOURNEY_NAME_ENVIRONMENT_KEY,
type JourneyExecutionResult,
type JourneyV1
} from "./journey.js";
import {
SOURCE_CORRELATION_JSON_PATH,
SOURCE_CORRELATION_MARKDOWN_PATH,
writeSourceCorrelationArtifacts,
} from "./source-correlation.js";

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export async function finalizeAudit({
  request,
  store,
  startedAt,
  packs,
  navigationRestorationMode,
  navigation,
  navigationStartup,
  navigationFindings,
  streaming,
  settingsRouteDiscovery,
  web,
  journey,
  journeyExecution,
  navigationExplorationMs,
  startupPreparationMs,
  navigationDiagnosticsMs,
  evidenceGenerationMs,
  navigationDriverPerformance,
  actionBudget,
  maxAuditActions,
  runtime,
  captured,
  capturedWithClips,
  products,
  capabilities,
  safeLinkIssues,
  startupRuntimeIssues,
  bundleSidecars,
  recordingDetails,
}: {
  request: TestCommandRequest;
  store: Awaited<ReturnType<typeof reserveAuditOutput>>;
  startedAt: Date;
  packs: ReturnType<typeof selectedPacks>;
  navigationRestorationMode: ExplorationRestorationMode;
  navigation: ExplorationResult | null;
  navigationStartup: StartupPreparationResult | null;
  navigationFindings: readonly NavigationDiagnosticFinding[];
  streaming: StreamingPackResult | null;
  settingsRouteDiscovery: StreamingSettingsRouteResult | null;
  web: WebPackResult | null;
  journey: JourneyV1 | null;
  journeyExecution: JourneyExecutionResult | null;
  navigationExplorationMs: number;
  startupPreparationMs: number;
  navigationDiagnosticsMs: number;
  evidenceGenerationMs: number;
  navigationDriverPerformance: WebDriverPerformanceProfile | null;
  actionBudget: AuditActionBudget;
  maxAuditActions: number;
  runtime: WebKeyboardRuntimeResult;
  captured: readonly import("./node-audit-contracts.js").CapturedIssue[];
  capturedWithClips: readonly import("./node-audit-contracts.js").CapturedIssue[];
  products: AuditRunProducts;
  capabilities: ReadonlySet<Capability>;
  safeLinkIssues: readonly TVDoctorIssue[];
  startupRuntimeIssues: readonly TVDoctorIssue[];
  bundleSidecars: ReturnType<typeof videoBundleOptions>;
  recordingDetails: readonly string[];
}): Promise<TestCommandResult> {
  const inventory = navigationInventory(navigation, web);
  const ledgerValue = asJson({
    schemaVersion: 1,
    target: publicTargetLocation(request),
    mode: request.mode,
    ...(request.inputMode === "keyboard" ? { inputMode: "keyboard" } : {}),
    selectedPacks: [...packs],
    navigationRestorationMode: packs.has("navigation") ? navigationRestorationMode : null,
    fixtureProfileSelectionEnabled: request.fixtureProfileSelection === true,
    startupPreparation: navigationStartup === null ? null : {
      status: navigationStartup.status,
      policy: navigationStartup.policy.kind,
      actions: navigationStartup.policy.kind === "remote-sequence" ? [...navigationStartup.policy.actions] : [],
      identityHash: navigationStartup.identityHash,
      blockers: navigationStartup.blockers,
      controls: navigationStartup.controls,
      steps: navigationStartup.steps,
    },
    journey: journey === null ? null : {
      schemaVersion: journey.schemaVersion,
      name: journey.name,
      sha256: journey.sha256,
      steps: journey.steps.map((step) => step.action === "type-from-env"
        ? { action: step.action, source: "environment" }
        : step),
      execution: journeyExecution,
    },
    timings: {
      navigationExplorationMs,
      startupPreparationMs,
      navigationDiagnosticsMs,
      evidenceGenerationMs,
    },
    navigationDriverPerformance,
    physicalActionBudget: { used: actionBudget.used, maximum: maxAuditActions, denied: actionBudget.denied },
    runtimeWitnesses: { unresolvedCount: runtime.unresolvedCount, unresolvedReasons: runtime.unresolvedReasons },
    navigation: navigation === null ? null : { termination: navigation.termination, statistics: navigation.statistics },
    navigationFindings: navigationFindings.map((finding) => ({ id: finding.issue.id, rule: finding.issue.rule, classification: finding.classification })),
    streaming: streaming === null ? null : { status: streaming.status, termination: streaming.termination, statistics: streaming.statistics, stages: streaming.stages },
    settingsRouteDiscovery: settingsRouteDiscovery === null ? null : {
      status: settingsRouteDiscovery.status,
      detail: settingsRouteDiscovery.detail,
      sequence: settingsRouteDiscovery.sequence ?? null,
      statistics: settingsRouteDiscovery.statistics,
    },
    web: web === null ? null : { status: web.status, termination: web.termination, statistics: web.statistics, stages: web.stages },
  });
  // navigationInventory constructs JSON-safe primitives/arrays with explicit nulls;
  // streaming these directly avoids serialising and parsing the full graph twice.
  const auxiliaryArtifacts = await writeAuditAuxiliaryArtifacts(store, ledgerValue, inventory as unknown as JsonValue);
  const navigationGraphArtifacts = navigation === null
    ? []
    : await writeNavigationGraphArtifacts(store, navigation, navigationFindings, request.inputMode);
  const globalArtifacts = [...auxiliaryArtifacts, ...navigationGraphArtifacts];
  const evidenceFailed = capturedWithClips.some((entry) => entry.failed);
  const coverage = packCoverage(products, packs).map((entry) =>
    entry.pack === "navigation" && runtime.unresolvedCount > 0
      ? { ...entry, status: "partial" as const }
      : entry);
  const runPartial = request.signal?.aborted === true
    || evidenceFailed
    || runtime.unresolvedCount > 0 || actionBudget.denied > 0
    || coverage.some((entry) => entry.status !== "completed");
  const completedAt = new Date();
  const report = buildTVDoctorReportV1({
    run: {
      id: `audit-${startedAt.getTime().toString(36)}`,
      tvdoctorVersion: CLI_VERSION,
      mode: request.mode,
      status: runPartial ? "partial" : "completed",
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
        viewport: "1280x720",
        orchestration: "bounded semantic local audit",
        ...(navigationRestorationMode === "root-only" ? {} : { navigationRestoration: navigationRestorationMode }),
        ...(request.inputMode === "keyboard" ? { inputMode: "keyboard" } : {}),
        ...(request.inputMode === "keyboard" ? {
          safeLinkNavigation: request.safeLinkNavigation === true ? "enabled" : "disabled",
          keyboardInteractions: request.keyboardInteractions === true ? "enabled" : "disabled",
        } : {}),
        ...(journey === null ? {} : {
          [JOURNEY_HASH_ENVIRONMENT_KEY]: journey.sha256,
          [JOURNEY_NAME_ENVIRONMENT_KEY]: journey.name,
        }),
        ...(request.authReady === undefined ? {} : {
          [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(request.authReady),
        }),
        ...(request.packagedDemo === true
          ? { [PACKAGED_REPLAY_TARGET_ENVIRONMENT_KEY]: PACKAGED_REPLAY_TARGET_NORTHSTAR_DEMO }
          : request.targetRedaction === "origin" || targetRequiresReplayOverride(request.target)
          ? { [REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY]: REPLAY_TARGET_OVERRIDE_REQUIRED }
          : {}),
      },
    },
    coverage: {
      screenStatesDiscovered: navigation?.statistics.screenStates ?? 0,
      focusStatesDiscovered: navigation?.statistics.focusStates
        ?? (streaming?.statistics.uniqueStates ?? settingsRouteDiscovery?.statistics.uniqueStates ?? 0)
          + (web?.statistics.uniqueStates ?? 0),
      transitionsTested: navigation?.graph.actions.length ?? 0,
      actionsSent: actionBudget.used,
      capabilitiesObserved: [...capabilities],
      packs: coverage,
      budget: {
        maxActions: maxAuditActions,
        maxStates: (navigation?.budgets.maxStates ?? 0)
          + (streaming?.budgets.maxStates ?? settingsRouteDiscovery?.budgets.maxStates ?? 0)
          + (web?.budgets.maxStates ?? 0),
        maxDepth: Math.max(
          navigation?.budgets.maxDepth ?? 0,
          streaming?.budgets.maxLocalDepth ?? settingsRouteDiscovery?.budgets.maxLocalDepth ?? 0,
          web?.budgets.maxLocalDepth ?? 0,
        ),
        maxDurationMs: (journeyExecution?.maxDurationMs ?? 0)
          + (navigation?.budgets.maxDurationMs ?? 0)
          + (streaming?.budgets.maxDurationMs ?? settingsRouteDiscovery?.budgets.maxDurationMs ?? 0)
          + (web?.budgets.maxDurationMs ?? 0),
        // The source-checkout scan command disables repetition compression.
        // Do not report the profile's compression allowance as an active cap.
        maxRepetitiveItems: request.disableRepetitionCompression === true
          ? null
          : request.mode === "quick" ? 1 : request.mode === "standard" ? 2 : 4,
        exhausted: [...new Set([...exhaustedBudgets(products, packs), ...(actionBudget.denied > 0 ? ["actions" as const] : [])])],
      },
    },
    // Independent functional pageerror recurrence is observation evidence
    // only: no unsupported generic fix replay, and never a false FIXED claim.
    issues: [...capturedWithClips.map((entry) => entry.issue), ...runtime.issues, ...safeLinkIssues, ...startupRuntimeIssues],
    artifacts: [...globalArtifacts, ...capturedWithClips.flatMap((entry) => entry.artifacts)],
    replays: capturedWithClips.flatMap((entry) => entry.replay === null ? [] : [entry.replay]),
  });
  const bundle = await writeReportBundle(
    store,
    report,
    {
      ...bundleSidecars,
      ...(request.ciFailOn === undefined ? {} : { ci: { failOn: request.ciFailOn } }),
    },
  );
  const correlationDetails: string[] = [];
  if (request.sourceRoot !== undefined) {
    try {
      await writeSourceCorrelationArtifacts({
        store,
        sourceRoot: request.sourceRoot,
        issues: report.issues,
        excludeRoots: [store.outputRoot],
      });
      correlationDetails.push(
        `Source correlation JSON: ${join(dirname(bundle.reportJson.absolutePath), SOURCE_CORRELATION_JSON_PATH)}`,
        `Source correlation: ${join(dirname(bundle.reportJson.absolutePath), SOURCE_CORRELATION_MARKDOWN_PATH)}`,
      );
    } catch {
      correlationDetails.push("Source correlation unavailable; the configured source root could not be scanned safely.");
    }
  }
  const evidenceFailureCount = captured.filter((entry) => entry.failed).length;
  return {
    status: report.run.status,
    issueCount: report.issues.length,
    highestSeverity: highestSeverity(report.issues),
    highestVerifiedSeverity: highestVerifiedSeverity(report.issues),
    reportPath: bundle.reportJson.absolutePath,
    ...(navigation === null ? {} : {
      navigationCoverage: {
        reason: navigation.termination.reason,
        complete: navigationCoverageComplete(navigation),
        pendingStates: navigation.statistics.pendingStates,
        remainingFrontierEntries: navigation.termination.remainingFrontierEntries ?? null,
        remainingCandidateActions: navigation.termination.remainingCandidateActions ?? null,
        deferredStates: navigation.statistics.deferredStates ?? 0,
      },
    }),
    details: [
      `Packs ${String(coverage.filter((entry) => entry.status === "completed").length)}/${String(coverage.length)} completed`,
      ...(request.inputMode === "keyboard" ? ["Input mode: keyboard (Tab / Shift+Tab)"] : []),
      ...(navigation === null ? [] : [`Navigation restoration: ${navigationRestorationMode}${navigationRestorationMode === "root-only" ? "" : " (experimental opt-in)"}`]),
      `Actions ${String(report.coverage.actionsSent)}/${String(report.coverage.budget.maxActions ?? 0)}`,
      `States ${String(report.coverage.focusStatesDiscovered)}; issues ${String(report.issues.length)}; evidence failures ${String(evidenceFailureCount)}`,
      ...(navigation === null ? [] : [
        `Interactive navigation graph: ${join(dirname(bundle.reportJson.absolutePath), NAVIGATION_GRAPH_HTML_PATH)}`,
        `Navigation graph JSON: ${join(dirname(bundle.reportJson.absolutePath), NAVIGATION_GRAPH_JSON_PATH)}`,
        `Navigation graph: ${join(dirname(bundle.reportJson.absolutePath), NAVIGATION_GRAPH_MARKDOWN_PATH)}`,
      ]),
      ...correlationDetails,
      ...recordingDetails,
      ...(runtime.unresolvedCount === 0 ? [] : [`Partial reason: ${String(runtime.unresolvedCount)} keyboard runtime witness(es) could not be independently confirmed.`]),
      ...(actionBudget.denied === 0 ? [] : ["Partial reason: shared audit physical action budget prevented additional replay or evidence inputs."]),
      ...(runPartial ? partialRunDetails(products, packs, evidenceFailureCount) : []),
    ],
  };
}
