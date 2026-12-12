import {
createStartupBlockerFinding,
diagnoseKeyboardNavigation,
diagnoseNavigation,
EXPLORATION_BUDGET_PROFILES,
explore,
prepareStartup,
type ExplorationRestorationMode,
type ExplorationResult,
type NavigationDiagnosticFinding,
type StartupPreparationResult,
} from "@tvdoctor/core";
import type {
PlaywrightWebDriver,
WebDriverPerformanceProfile,
} from "@tvdoctor/driver-web";
import { join } from "node:path";
import { finalizeAudit } from "./node-audit-finalize.js";

import {
discoverStreamingSettingsRoute,
runStreamingPack,
type StreamingPackResult,
type StreamingSettingsRouteResult,
} from "@tvdoctor/pack-streaming";
import {
runWebPack,
type WebPackResult,
} from "@tvdoctor/pack-web";
import type { Capability,RemoteKey,TVDoctorIssue } from "@tvdoctor/protocol";
import { AuditActionBudget } from "./audit-action-budget.js";
import type {
TestCommandRequest,
TestCommandResult,
} from "./cli.js";
import { applyControlledDemoContract } from "./demo-seeded-proof.js";
import { attachIssueReplayVideos } from "./issue-replay-video.js";
import {
authoredProtectedContentWaitMs,
executeJourney,
loadJourney,
MAX_JOURNEY_ACTIONS,
type JourneyExecutionResult,
type JourneyV1
} from "./journey.js";
import { keyboardActionsForState,safeKeyboardDriver } from "./keyboard-actions.js";
import {
MAX_DEEP_ISSUES_WITH_FRESH_EVIDENCE,
MAX_ISSUES_WITH_FRESH_EVIDENCE,
STREAMING_BUDGETS,
WEB_BUDGETS,
type AuditRunProducts,
type NodeAuditDriverOptions,
type WebStorageState
} from "./node-audit-contracts.js";
import {
captureIssue,
captureIssuesWithinBudget,
type PreparedEvidenceBinding,
} from "./node-audit-evidence.js";
import {
createSafeExplorationDriver,
resolveStartupDecisionThroughFocus
} from "./node-audit-navigation.js";
import {
AuthJourneyExecutionFailure,
reserveAuditOutput,
writeFailedRunReport,
writeProjectRouteMismatchReport,
writeSetupNotStartedReport
} from "./node-audit-output.js";
import { authorizeAuditJourneyReset, bindPreparedAuditRoute } from "./node-audit-prepared-route.js";
import { validateProjectAuthReady, validatePreparedJourneyReady } from "./node-audit-project-readiness.js";
import { ProjectRouteMismatchError,requireOriginalProjectRoute } from "./node-audit-project-route.js";
import {
selectedPacks,
selectedWebStages,
streamingSettingsSequence
} from "./node-audit-selection.js";
import { launchAuditWithStartupReview } from "./node-audit-startup-runtime.js";
import {
createStreamingAuditPointerProbe,
createWebAuditHooks,
} from "./web-audit-hooks.js";
import { independentlyReobserveWebKeyboardErrors,WebKeyboardRuntimeWitnesses,type WebKeyboardRuntimeResult } from "./web-keyboard-runtime.js";
import { createSafeLinkNavigationDriver } from "./web-safe-link-runtime.js";
import { recordedVideoSidecar,videoBundleOptions,videoDetails } from "./web-session-video.js";

class ProjectContentUnprovenError extends Error {
  constructor() { super("The developer-declared protected content could not be proven."); }
}



/**
 * Web traversal restoration mode. Verified-local is the default: it reuses
 * the trusted live state only after a fresh identity match, replays verified
 * edge paths with per-edge checkpoint checks, and falls back to root
 * reconstruction on any divergence, so coverage and evidence are preserved
 * while resets and replay keys drop sharply on reversible routes. Root
 * fallback and self-loop refresh stay enabled in every mode.
 *
 * Set TVDOCTOR_WEB_NAV_RESTORATION=root-only to force root reconstruction,
 * or verified-live-only to reuse live state without local-path replay.
 * Per-scan MCP/CLI requests override this environment default.
 */
export function webNavigationRestorationMode(
  environment: NodeJS.ProcessEnv = process.env,
): ExplorationRestorationMode {
  const value = environment["TVDOCTOR_WEB_NAV_RESTORATION"];
  if (value === undefined || value === "") return "verified-local";
  if (value === "root-only" || value === "verified-live-only" || value === "verified-local") return value;
  throw new TypeError("TVDOCTOR_WEB_NAV_RESTORATION must be root-only, verified-live-only, or verified-local.");
}

export async function runAudit(
  request: TestCommandRequest,
  createDriver: (options?: NodeAuditDriverOptions) => PlaywrightWebDriver,
  createSessionDriver: (storageState: WebStorageState) => PlaywrightWebDriver = () => {
    throw new Error("Prepared-session driver creation is unavailable.");
  },
): Promise<TestCommandResult> {
  const packs = selectedPacks(request);
  const navigationRestorationMode = packs.has("navigation")
    ? request.navigationRestoration ?? webNavigationRestorationMode()
    : "root-only";
  // Validate the opt-in before reserving a unique output directory. An invalid
  // local setting must not leave a report-less directory behind.
  const store = await reserveAuditOutput(request.outputPath);
  const startedAt = new Date();
  const webStages = selectedWebStages(packs);
  const needSettingsRoute = !packs.has("streaming")
    && (webStages.includes("layout") || webStages.includes("performance"));
  const maxAuditActions = (request.journeyPath === undefined ? 0 : MAX_JOURNEY_ACTIONS)
    + (packs.has("navigation") ? request.navigationBudgets?.maxActions ?? EXPLORATION_BUDGET_PROFILES[request.mode].maxActions : 0)
    + (packs.has("streaming") || needSettingsRoute ? STREAMING_BUDGETS[request.mode].maxActions : 0)
    + (webStages.length > 0 ? WEB_BUDGETS[request.mode].maxActions : 0);
  const actionBudget = new AuditActionBudget(maxAuditActions);
  const budgetedDriver = (options?: NodeAuditDriverOptions): PlaywrightWebDriver => {
    const created = createDriver(options);
    return typeof created.press === "function" ? actionBudget.wrap(created) : created;
  };
  const driver = budgetedDriver(request.recordVideo === true
    ? { recordVideoDirectory: join(store.outputRoot, "video") }
    : undefined);
  let capabilities: ReadonlySet<Capability> = new Set();
  let navigation: ExplorationResult | null = null;
  let navigationFindings: readonly NavigationDiagnosticFinding[] = [];
  let runtime: WebKeyboardRuntimeResult = { issues: [], unresolvedCount: 0, unresolvedReasons: {} };
  const startupRuntimeIssues: TVDoctorIssue[] = [];
  const safeLinkIssues: TVDoctorIssue[] = [];
  let navigationStartup: StartupPreparationResult | null = null;
  let startupFindings: readonly NavigationDiagnosticFinding[] = [];
  let startupPreparationMs = 0;
  let navigationDriverPerformance: WebDriverPerformanceProfile | null = null;
  let navigationExplorationMs = 0;
  let navigationDiagnosticsMs = 0;
  let streaming: StreamingPackResult | null = null;
  let settingsRouteDiscovery: StreamingSettingsRouteResult | null = null;
  let playerSettingsSequence: readonly RemoteKey[] | undefined;
  let web: WebPackResult | null = null;
  let runFailure: { readonly error: unknown } | null = null;
  let projectRouteMismatch = false;
  let projectContentUnproven = false;
  let journey: JourneyV1 | null = null;
  let journeyExecution: JourneyExecutionResult | null = null;
  let sessionState: WebStorageState | null = null;
  let preparedBinding: PreparedEvidenceBinding | undefined;
  let setupNotStarted: { readonly startup: StartupPreparationResult; readonly findings: readonly NavigationDiagnosticFinding[] } | null = null;
  const createIsolatedDriver = (): PlaywrightWebDriver => {
    const preparedState = sessionState;
    const created = preparedState === null ? budgetedDriver() : createSessionDriver(preparedState);
    return typeof created.press === "function" ? actionBudget.wrap(created) : created;
  };
  const requireProjectContent = async (): Promise<void> => {
    requireOriginalProjectRoute(driver, request);
    if (request.authReady !== undefined) {
      const authoredWaitMs = journey === null ? null : authoredProtectedContentWaitMs(journey, {
        path: new URL(request.target).pathname, ...request.authReady,
      });
      if (!await validateProjectAuthReady(driver.getPage(), {
        expectedUrl: request.target,
        ...request.authReady,
        ...(authoredWaitMs === null ? {} : { authoredWaitMs }),
      })) {
        throw new ProjectContentUnprovenError();
      }
    }
  };
  try {
    startupRuntimeIssues.push(...await launchAuditWithStartupReview(driver,
      { id: "cli-web-audit", launchUri: request.target }, {
        ...(request.inputMode === undefined ? {} : { inputMode: request.inputMode }),
        navigation: packs.has("navigation"),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }));
    if (request.journeyPath !== undefined) {
      try {
        journey = await loadJourney(request.journeyPath);
        journeyExecution = await executeJourney(driver, journey, process.env, request.signal, request.target,
          () => actionBudget.chargeNonKeyActions(1));
      } catch {
        // Raw Playwright and authored journey failures can embed URLs, DOM text
        // and private env keys. A typed outcome is enough for repair guidance.
        throw new AuthJourneyExecutionFailure();
      }
    }
    // Successful journey assertions alone do not prove that a subsequent
    // root reload is still on the same protected SPA route.
    await requireProjectContent();
    if (journey !== null && !await authorizeAuditJourneyReset(driver, request, journey)) {
      throw new ProjectContentUnprovenError();
    }
    capabilities = await driver.capabilities(
      request.signal === undefined ? undefined : { signal: request.signal },
    );
    if (packs.has("navigation") || journey !== null) {
      const preparationStartedAt = performance.now();
      navigationStartup = await prepareStartup(driver, {
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        policy: request.startupActions === undefined
          ? { kind: "observe" }
          : { kind: "remote-sequence", actions: request.startupActions as RemoteKey[] },
        // prepareStartup captures this reset in restoreToPreparedState; use
        // relaunch so replay returns to launchUri after a nested SPA route.
        resetStrategy: "relaunch",
        stability: request.mode === "quick"
          ? { maxSnapshots: 4, requiredStableSnapshots: 2, pollIntervalMs: 100, timeoutMs: 8_000 }
          : { maxSnapshots: 8, requiredStableSnapshots: 2, pollIntervalMs: 200, timeoutMs: 20_000 },
      });
      startupPreparationMs = Math.max(0, performance.now() - preparationStartedAt);
      if (
        request.startupDecision !== undefined
        && navigationStartup.status === "setup-blocker"
        && navigationStartup.blockers[0] !== undefined
      ) {
        const blocker = navigationStartup.blockers[0];
        if (blocker === undefined) throw new TypeError("Startup blocker disappeared before preparation.");
        const actions = await resolveStartupDecisionThroughFocus(
          driver,
          request.startupDecision,
          blocker.kind,
          navigationStartup.representativeSnapshot,
          request.signal === undefined ? undefined : { signal: request.signal },
        );
        request.signal?.throwIfAborted();
        if (actions !== null && actions.length > 0) {
          navigationStartup = await prepareStartup(driver, {
            ...(request.signal === undefined ? {} : { signal: request.signal }),
            policy: { kind: "remote-sequence", actions },
            resetStrategy: "relaunch",
            stability: request.mode === "quick"
              ? { maxSnapshots: 4, requiredStableSnapshots: 2, pollIntervalMs: 100, timeoutMs: 8_000 }
              : { maxSnapshots: 8, requiredStableSnapshots: 2, pollIntervalMs: 200, timeoutMs: 20_000 },
          });
        }
      }
      await requireProjectContent();
      if (navigationStartup.status === "ready" && navigationStartup.restoreToPreparedState !== undefined
        && request.requireTargetRoute === true) {
        const restore = navigationStartup.restoreToPreparedState;
        navigationStartup = {
          ...navigationStartup,
          restoreToPreparedState: async (options) => {
            const snapshot = await restore(options);
            await requireProjectContent();
            return snapshot;
          },
        };
      }
      if (navigationStartup.status === "ready" && journey !== null) {
        sessionState = await driver.getPage().context().storageState();
      }
      if (navigationStartup.status === "ready") {
        preparedBinding = await bindPreparedAuditRoute(driver, request, journey, navigationStartup.representativeSnapshot);
        if (request.requirePreparedJourneyRoute === true
          || (request.authReady === undefined && preparedBinding?.authReady !== undefined)) {
          if (preparedBinding?.authReady === undefined) throw new ProjectContentUnprovenError();
          const binding = preparedBinding;
          const marker = preparedBinding.authReady;
          const restore = navigationStartup.restoreToPreparedState;
          if (restore === undefined) throw new ProjectContentUnprovenError();
          navigationStartup = {
            ...navigationStartup,
            restoreToPreparedState: async (options) => {
              const snapshot = await restore(options);
              if (snapshot.location.status !== "available" || snapshot.location.value !== binding.snapshotRoute
                || !await validatePreparedJourneyReady(driver.getPage(), { expectedUrl: binding.rawUrl, ...marker })) {
                throw new ProjectContentUnprovenError();
              }
              return snapshot;
            },
          };
        }
      }
    }
    if (request.inputMode !== "keyboard"
      && packs.has("navigation")
      && navigationStartup !== null
      && navigationStartup.representativeSnapshot !== undefined
      && navigationStartup.blockers.length > 0) {
      const startupBlocker = navigationStartup.blockers[0];
      if (startupBlocker === undefined) throw new TypeError("Startup blocker evidence disappeared.");
      startupFindings = [{
        classification: "deterministic",
        issue: createStartupBlockerFinding(
          startupBlocker,
          navigationStartup.representativeSnapshot,
          navigationStartup.resetStrategy,
          navigationStartup.status === "ready",
          navigationStartup.policy.kind === "remote-sequence"
            ? navigationStartup.policy.actions
            : [],
        ).issue,
        source: {
          kind: "screen-analysis",
          screenStateId: "startup-blocker",
          focusStateId: null,
          element: startupBlocker.element,
          actionAttemptId: null,
          relatedActionAttemptId: null,
          actionSequence: [],
          locallyComplete: null,
        },
        target: {
          screenStateId: "startup-blocker",
          focusStateId: null,
          element: startupBlocker.element,
          expectedElement: null,
          observedElement: startupBlocker.focusedElement,
        },
      }];
    }
    if (packs.has("navigation") && navigationStartup?.status === "ready" && navigationStartup.restoreToPreparedState !== undefined) {
      const explorationStartedAt = performance.now();
      const useKeyboardInteractions = request.inputMode === "keyboard" && request.keyboardInteractions === true;
      const keyboardKeys = useKeyboardInteractions ? (["TAB", "SHIFT_TAB", "BACK", "SELECT"] as const) : (["TAB", "SHIFT_TAB"] as const);
      const explorationDriver = createSafeExplorationDriver(driver, { fixtureProfileSelection: request.fixtureProfileSelection === true });
      // An explicitly authorized journey may prepare an authenticated route.
      // The prepared-state restore below independently validates its canonical
      // identity; only then is a safe keyboard runtime event reobserved.
      const runtimeWitnesses = request.inputMode === "keyboard"
        ? new WebKeyboardRuntimeWitnesses(driver) : null;
      if (runtimeWitnesses !== null) driver.consumeActionRuntimeErrors();
      const keyboardExplorationDriver = safeKeyboardDriver(explorationDriver);
      const chosenDriver = useKeyboardInteractions && request.safeLinkNavigation === true
        ? createSafeLinkNavigationDriver({
          browser: driver, safeKeyboard: keyboardExplorationDriver,
          policyDriver: explorationDriver, issues: safeLinkIssues,
        })
        : useKeyboardInteractions ? keyboardExplorationDriver : explorationDriver;
      navigation = await explore(chosenDriver, {
        profile: request.mode,
        ...(request.inputMode === "keyboard" ? {
          actions: keyboardKeys,
          replayActions: keyboardKeys,
          ...(useKeyboardInteractions ? { actionsForState: ({ snapshot }: { readonly snapshot: import("@tvdoctor/protocol").StateSnapshot }) => keyboardActionsForState(snapshot, { safeLinks: request.safeLinkNavigation === true }) } : {}),
        } : {}),
        restorationMode: navigationRestorationMode,
        // With verified restoration, expanding the currently-live branch
        // first spends fewer replay keys; root-only keeps configured order.
        opportunisticFrontier: navigationRestorationMode !== "root-only",
        allowRootRestorationFallback: true,
        refreshVisibleSelfLoops: true,
        // Restore the initial launch route even after the app pushes a new
        // history pathname; reload would preserve the current nested route.
        // Web relaunch uses the original tab and retains sessionStorage.
        resetStrategy: "relaunch",
        restoreInitialSnapshot: navigationStartup.restoreToPreparedState,
        ...(runtimeWitnesses === null ? {} : { onActionObserved: ({ key, afterSnapshot }) => {
          runtimeWitnesses.observe(key, afterSnapshot);
        } }),
        ...((request.maxDurationMs === undefined && request.navigationBudgets === undefined)
          ? {}
          : { budgets: {
            ...request.navigationBudgets,
            ...(request.maxDurationMs === undefined ? {} : { maxDurationMs: request.maxDurationMs }),
          } }),
        ...(request.disableRepetitionCompression === true
          ? { repetitionCompression: { enabled: false } }
          : {}),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        settling: {
        strategy: "stable-snapshot",
        maxSnapshots: 3,
        pollIntervalMs: 20,
        requiredStableSnapshots: 2,
        },
      });
      navigationExplorationMs = Math.max(0, performance.now() - explorationStartedAt);
      navigationDriverPerformance = driver.getPerformanceProfile();
      const diagnosticsStartedAt = performance.now();
      navigationFindings = [
        ...startupFindings,
        ...(request.inputMode === "keyboard"
          ? diagnoseKeyboardNavigation(navigation).findings
          : diagnoseNavigation(navigation).findings),
      ];
      navigationFindings = applyControlledDemoContract(request, navigation, navigationFindings);
      if (runtimeWitnesses !== null && request.signal?.aborted !== true) {
        const prepared = navigationStartup;
        runtime = await independentlyReobserveWebKeyboardErrors({
          driver, navigation, witnesses: runtimeWitnesses,
          restore: async (signal) => {
            driver.consumeActionRuntimeErrors();
            const restored = await prepared.restoreToPreparedState?.({ signal });
            const originalLocation = prepared.representativeSnapshot?.location;
            if (restored?.location.status !== "available"
              || originalLocation?.status !== "available"
              || restored.location.value !== originalLocation.value
              || preparedBinding === undefined || driver.getPage().url() !== preparedBinding.rawUrl) {
              throw new Error("Original prepared route or authenticated state changed.");
            }
            await requireProjectContent();
            if (preparedBinding.authReady !== undefined
              && !await validatePreparedJourneyReady(driver.getPage(), { expectedUrl: preparedBinding.rawUrl, ...preparedBinding.authReady })) {
              throw new Error("Original prepared authenticated content changed.");
            }
            signal.throwIfAborted();
            if (driver.getPage().url() !== preparedBinding.rawUrl) {
              throw new Error("Original prepared route changed during validation.");
            }
            return restored;
          },
          fixtureProfileSelection: request.fixtureProfileSelection === true,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      }
      navigationDiagnosticsMs = Math.max(0, performance.now() - diagnosticsStartedAt);
    }
    if ((packs.has("navigation") || journey !== null) && navigationStartup?.status !== "ready") {
      navigationFindings = startupFindings;
      if (navigationStartup !== null) {
        setupNotStarted = { startup: navigationStartup, findings: navigationFindings };
      }
    }
    // A deadline can return before a non-cooperative driver operation settles.
    // Do not launch another pack on that same browser session.
    let canReuseBrowser = (runtime.unresolvedReasons.deadline ?? 0) === 0
      && !["max-duration", "interrupted", "restoration-failed", "driver-error",
        "prepared-state-diverged", "replay-diverged", "target-foreground-lost", "settling-exhausted"]
        .includes(navigation?.termination.reason ?? "");
    if (canReuseBrowser && setupNotStarted === null && request.signal?.aborted !== true && packs.has("streaming")) {
      streaming = await runStreamingPack(driver, {
        budgets: STREAMING_BUDGETS[request.mode],
        resetStrategy: "relaunch",
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(navigationStartup?.restoreToPreparedState === undefined
          ? {}
          : { restoreInitialState: async (options) => { await navigationStartup?.restoreToPreparedState?.(options); } }),
        pointerProbe: createStreamingAuditPointerProbe(request.target, createIsolatedDriver),
      });
      if (["max-duration", "cancelled", "restoration-failed", "driver-error", "replay-diverged"]
        .includes(streaming.termination.reason)) canReuseBrowser = false;
      playerSettingsSequence = streamingSettingsSequence(streaming);
    } else if (canReuseBrowser && setupNotStarted === null && request.signal?.aborted !== true && needSettingsRoute) {
      settingsRouteDiscovery = await discoverStreamingSettingsRoute(driver, {
        budgets: STREAMING_BUDGETS[request.mode],
        resetStrategy: "relaunch",
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(navigationStartup?.restoreToPreparedState === undefined
          ? {}
          : { restoreInitialState: async (options) => { await navigationStartup?.restoreToPreparedState?.(options); } }),
      });
      if (settingsRouteDiscovery.status === "error") canReuseBrowser = false;
      if (settingsRouteDiscovery.status === "found") {
        playerSettingsSequence = settingsRouteDiscovery.sequence;
      }
    }
    if (canReuseBrowser && setupNotStarted === null && request.signal?.aborted !== true && webStages.length > 0) {
      web = await runWebPack(driver, {
        stages: webStages,
        budgets: WEB_BUDGETS[request.mode],
        resetStrategy: "reload",
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(navigationStartup?.restoreToPreparedState === undefined
          ? {}
          : { restoreInitialState: async (options) => { await navigationStartup?.restoreToPreparedState?.(options); } }),
        searchQuery: request.searchQuery,
        ...(playerSettingsSequence === undefined
          ? {}
          : { playerSettingsSequence }),
        ...(webStages.includes("performance") ? { menuResponseThresholdMs: 1_000 } : {}),
        hooks: createWebAuditHooks({ target: request.target, driver, createDriver: createIsolatedDriver }),
      });
    }
  } catch (error) {
    if (error instanceof ProjectRouteMismatchError) projectRouteMismatch = true;
    else if (error instanceof ProjectContentUnprovenError) projectContentUnproven = true;
    else runFailure = { error };
  } finally {
    await driver.close().catch((error: unknown) => {
      if (runFailure === null && !projectRouteMismatch && !projectContentUnproven
        && request.signal?.aborted !== true) throw error;
    });
  }
  const video = await recordedVideoSidecar(store, driver, request.recordVideo === true);
  const bundleSidecars = videoBundleOptions(video);
  const recordingDetails = videoDetails(request.recordVideo === true, video);
  const actionCounts = { used: actionBudget.used, maximum: maxAuditActions, denied: actionBudget.denied };
  if (projectRouteMismatch || projectContentUnproven) {
    const incomplete = await writeProjectRouteMismatchReport(store, request, startedAt, bundleSidecars,
      projectContentUnproven ? "content-unproven" : "redirected", actionCounts);
    return { ...incomplete, details: [...incomplete.details, ...recordingDetails] };
  }
  if (runFailure !== null) {
    const failed = await writeFailedRunReport(store, request, startedAt, runFailure.error, bundleSidecars, actionCounts);
    return { ...failed, details: [...failed.details, ...recordingDetails] };
  }
  if (setupNotStarted !== null) {
    const setup = await writeSetupNotStartedReport(
      store,
      request,
      startedAt,
      setupNotStarted.startup,
      setupNotStarted.findings,
      bundleSidecars,
      actionCounts,
    );
    return { ...setup, details: [...setup.details, ...recordingDetails] };
  }

  const products: AuditRunProducts = {
    navigation,
    navigationStartup,
    navigationFindings,
    streaming,
    web,
  };
  const rawIssues = [
    ...navigationFindings.map((finding) => finding.issue),
    ...(packs.has("streaming") ? streaming?.issues ?? [] : []),
    ...(web?.issues ?? []),
  ];
  const uniqueIssues = rawIssues.filter((issue, index) =>
    rawIssues.findIndex((candidate) => candidate.id === issue.id) === index
  );
  const evidenceStartedAt = performance.now();
  const captured = await captureIssuesWithinBudget(
    store,
    request.target,
    products,
    uniqueIssues,
    createIsolatedDriver,
    captureIssue,
    () => performance.now(),
    request.signal,
    request.screenshots !== false,
    request.targetRedaction,
    request.fixtureProfileSelection === true,
    request.mode === "deep"
      ? MAX_DEEP_ISSUES_WITH_FRESH_EVIDENCE
      : MAX_ISSUES_WITH_FRESH_EVIDENCE,
    preparedBinding,
  );
  const capturedWithClips = await attachIssueReplayVideos(store, captured, request, budgetedDriver);
  const evidenceGenerationMs = Math.max(0, performance.now() - evidenceStartedAt);
  return finalizeAudit({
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
  });
}
