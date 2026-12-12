import { sanitiseSnapshotUrl, type PlaywrightWebDriver, type WebLogEntry } from "@tvdoctor/driver-web";
import type { ActionResult, RemoteKey, StateSnapshot } from "@tvdoctor/protocol";
import { EVIDENCE_CAPTURE_PER_ISSUE_TIMEOUT_MS } from "./node-audit-contracts.js";
import { createSafeExplorationDriver } from "./node-audit-navigation.js";
import { validatePreparedJourneyReady } from "./node-audit-project-readiness.js";
import { EvidenceCaptureFailure } from "./node-audit-evidence-failure.js";
import { matchesPrivateRoute, modalCheckpoint, type ModalSourceWitness } from "./node-audit-evidence-witness.js";

const MODAL_FOCUS_READY_TIMEOUT_MS = 2_500;
const MODAL_FOCUS_POLL_MS = 80;
/** Private runner-proven prepared target. Never emit these values into reports. */
export interface PreparedEvidenceBinding {
  readonly rawUrl: string;
  readonly snapshotRoute: string;
  readonly authReady?: {
    readonly role: "heading" | "region" | "button" | "dialog" | "alertdialog" | "tabpanel";
    readonly name: string;
    /** Only a validated terminal read-only wait from the original journey. */
    readonly authoredWaitMs?: number;
  };
  readonly signal?: AbortSignal;
}

function expectedRoute(target: string, binding?: PreparedEvidenceBinding): { rawUrl: string; snapshotRoute: string } {
  try {
    const origin = new URL(target);
    const rawUrl = new URL(binding?.rawUrl ?? target);
    const route = sanitiseSnapshotUrl(rawUrl.href);
    if ((origin.protocol !== "https:" && origin.protocol !== "http:")
      || rawUrl.origin !== origin.origin
      // A public unbound target may omit the canonical root slash. An
      // explicitly approved private prepared URL must remain byte-exact.
      || (binding !== undefined && (rawUrl.href !== binding.rawUrl
        || binding.snapshotRoute !== route
        || (rawUrl.href !== origin.href && binding.authReady === undefined)))) {
      throw new Error("Invalid private binding.");
    }
    return { rawUrl: rawUrl.href, snapshotRoute: route };
  } catch {
    throw new EvidenceCaptureFailure("evidence-prepared-route-invalid");
  }
}

function checkedRoute(driver: PlaywrightWebDriver, expected: { rawUrl: string; snapshotRoute: string }): string {
  try {
    const live = driver.getPage().url();
    if (live !== expected.rawUrl) throw new Error("unexpected route");
    return live;
  } catch {
    throw new EvidenceCaptureFailure("evidence-route-mismatch");
  }
}

/** Ordinary web stages can deliberately enter nested paths after launch, but
 * they must never gather evidence from a different origin. An initial redirect
 * is not an authorised substitute for the requested target. */
function checkedStageRoute(driver: PlaywrightWebDriver,
  expected: { rawUrl: string; snapshotRoute: string }, initial: boolean): string {
  try {
    const observed = new URL(driver.getPage().url());
    const launch = new URL(expected.rawUrl);
    if ((observed.protocol !== "http:" && observed.protocol !== "https:")
      || observed.origin !== launch.origin || observed.username !== "" || observed.password !== ""
      || (initial && observed.href !== launch.href)) {
      throw new Error("Stage route changed outside its authorised scope.");
    }
    return observed.href;
  } catch {
    throw new EvidenceCaptureFailure("evidence-route-mismatch");
  }
}

function checkedStageSnapshot(snapshot: StateSnapshot, rawUrl: string): void {
  if (!matchesPrivateRoute(snapshot, rawUrl, sanitiseSnapshotUrl(rawUrl))
    // Legacy synthetic drivers may retain the raw URL in their observation;
    // it must still agree exactly with the fresh, same-origin browser URL.
    && !(snapshot.location.status === "available" && snapshot.location.value === rawUrl)) {
    throw new EvidenceCaptureFailure("evidence-route-mismatch");
  }
}

function checkedSnapshotRoute(snapshot: StateSnapshot,
  expected: { rawUrl: string; snapshotRoute: string }, binding?: PreparedEvidenceBinding): void {
  // Some in-memory driver fixtures retain raw same-route strings. Authenticated
  // evidence requires the production opaque URL representation without exception.
  if (!matchesPrivateRoute(snapshot, expected.rawUrl, expected.snapshotRoute)
    && !(binding === undefined && snapshot.location.status === "available"
      && snapshot.location.value === expected.rawUrl)) {
    throw new EvidenceCaptureFailure("evidence-route-mismatch");
  }
}

async function readyModalFocus(driver: PlaywrightWebDriver,
  expected: { rawUrl: string; snapshotRoute: string }, source: ModalSourceWitness,
  evidenceDeadline: number, binding?: PreparedEvidenceBinding, parentSignal?: AbortSignal): Promise<StateSnapshot> {
  const deadline = Math.min(evidenceDeadline, performance.now() + MODAL_FOCUS_READY_TIMEOUT_MS);
  let lastSignature: string | null = null;
  let stable = 0;
  while (performance.now() < deadline) {
    const snapshot = await withinDeadline(
      (signal) => driver.snapshot({ signal }), deadline, "Bounded modal focus readiness", parentSignal ?? binding?.signal,
    );
    checkedRoute(driver, expected);
    checkedSnapshotRoute(snapshot, expected, binding);
    const signature = modalCheckpoint(snapshot, source);
    stable = signature !== null && signature === lastSignature ? stable + 1 : signature === null ? 0 : 1;
    lastSignature = signature;
    if (stable >= 2) return snapshot;
    const remaining = deadline - performance.now();
    if (remaining <= MODAL_FOCUS_POLL_MS) break;
    await withinDeadline(
      (signal) => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, MODAL_FOCUS_POLL_MS);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      }), deadline, "Bounded modal focus wait", parentSignal ?? binding?.signal,
    );
  }
  throw new EvidenceCaptureFailure("evidence-modal-state-drift");
}

async function withinDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  _label: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted === true) throw new EvidenceCaptureFailure("evidence-interrupted");
  const remainingMs = deadlineMs - performance.now();
  if (remainingMs <= 0) throw new EvidenceCaptureFailure("evidence-timeout");
  const controller = new AbortController();
  const deadlineError = new EvidenceCaptureFailure("evidence-timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        return operation(controller.signal);
      }),
      new Promise<never>((_resolve, reject) => {
        if (parentSignal !== undefined) {
          onAbort = () => {
            const interrupted = new EvidenceCaptureFailure("evidence-interrupted");
            controller.abort(interrupted);
            reject(interrupted);
          };
          parentSignal.addEventListener("abort", onAbort, { once: true });
          if (parentSignal.aborted) onAbort();
        }
        timer = setTimeout(
          () => {
            controller.abort(deadlineError);
            reject(deadlineError);
          },
          remainingMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (parentSignal !== undefined && onAbort !== undefined) parentSignal.removeEventListener("abort", onAbort);
  }
}

export async function captureContext(
  target: string,
  sequence: readonly RemoteKey[],
  driver: PlaywrightWebDriver,
  closeDriver: boolean,
  maximumDurationMs = EVIDENCE_CAPTURE_PER_ISSUE_TIMEOUT_MS,
  captureScreenshots = true,
  fixtureProfileSelection = false,
  originalModalFocus: ModalSourceWitness | null = null,
  binding?: PreparedEvidenceBinding,
  parentSignal?: AbortSignal,
): Promise<{
  readonly before: StateSnapshot;
  readonly after: StateSnapshot;
  readonly beforePng: Uint8Array | null;
  readonly afterPng: Uint8Array | null;
  readonly action: ActionResult | null;
  readonly logs: readonly WebLogEntry[];
}> {
  const deadlineMs = performance.now() + maximumDurationMs;
  const signal = parentSignal ?? binding?.signal;
  // Use the same per-press semantic SELECT guard as exploration. It captures a
  // fresh focus snapshot and refuses an ambiguous or unsafe activation before
  // forwarding the key to the browser, including during setup replay.
  const safeDriver = createSafeExplorationDriver(driver, { fixtureProfileSelection });
  try {
    // Include binding validation in the driver lifecycle finally block: a
    // rejected binding must retire an existing pooled session too.
    const prepared = expectedRoute(target, binding);
    const exactRouteRequired = binding !== undefined || originalModalFocus !== null;
    const checkLiveRoute = (initial = false): string => exactRouteRequired
      ? checkedRoute(driver, prepared)
      : checkedStageRoute(driver, prepared, initial);
    const checkSnapshot = (snapshot: StateSnapshot): void => {
      const live = checkLiveRoute();
      if (exactRouteRequired) checkedSnapshotRoute(snapshot, prepared, binding);
      else checkedStageSnapshot(snapshot, live);
    };
    await withinDeadline(
      (operationSignal) => driver.launch({ id: "cli-issue-evidence", launchUri: prepared.rawUrl }, { signal: operationSignal }),
      deadlineMs,
      "Evidence browser launch",
      signal,
    );
    checkLiveRoute(true);
    const authReady = binding?.authReady;
    const verifyProtectedMarker = async (): Promise<void> => {
      if (authReady === undefined) return;
      const verified = await withinDeadline(() => validatePreparedJourneyReady(driver.getPage(), {
        expectedUrl: prepared.rawUrl, ...authReady,
      }), deadlineMs, "Protected page readiness", signal);
      if (!verified) throw new EvidenceCaptureFailure("evidence-auth-unproven");
      checkedRoute(driver, prepared);
    };
    // Terminal journey markers for a dialog/tabpanel can be created by the
    // bounded setup keys themselves. Never require them before those keys,
    // but never permit the final evidence assertion until freshly proven.
    const markerAppearsDuringSetup = authReady !== undefined
      && (authReady.role === "dialog" || authReady.role === "alertdialog"
        || authReady.role === "tabpanel");
    if (authReady !== undefined && !markerAppearsDuringSetup) await verifyProtectedMarker();
    const setup = sequence.length === 0 ? [] : sequence.slice(0, -1);
    for (const key of setup) {
      checkLiveRoute();
      const result = await withinDeadline(
        (operationSignal) => safeDriver.press(key, { signal: operationSignal }), deadlineMs, `Evidence setup ${key}`, signal,
      );
      if (result.outcome !== "applied") throw new EvidenceCaptureFailure("evidence-input-unavailable");
      checkLiveRoute();
    }
    if (markerAppearsDuringSetup) await verifyProtectedMarker();
    const before = originalModalFocus === null
      ? await withinDeadline((operationSignal) => driver.snapshot({ signal: operationSignal }),
        deadlineMs, "Evidence before snapshot", signal)
      : await readyModalFocus(driver, prepared, originalModalFocus, deadlineMs, binding, signal);
    checkSnapshot(before);
    const beforePng = captureScreenshots
      ? await withinDeadline(
        (operationSignal) => driver.getPage().screenshot({ type: "png", animations: "disabled", signal: operationSignal }),
        deadlineMs,
        "Evidence before screenshot",
        signal,
      )
      : null;
    checkLiveRoute();
    if (originalModalFocus !== null) {
      // A late hydration/ref-focus update after the screenshot invalidates the
      // checkpoint. Withhold Tab; never retry or replay an assertion action.
      const latest = await withinDeadline(
        (operationSignal) => driver.snapshot({ signal: operationSignal }), deadlineMs, "Evidence final focus checkpoint", signal,
      );
      checkSnapshot(latest);
      const signature = modalCheckpoint(latest, originalModalFocus);
      const original = modalCheckpoint(before, originalModalFocus);
      if (signature === null || signature !== original) {
        throw new EvidenceCaptureFailure("evidence-modal-state-drift");
      }
    }
    if (authReady !== undefined) await verifyProtectedMarker();
    checkLiveRoute();
    const assertion = sequence.at(-1);
    const action = assertion === undefined
      ? null
      : await withinDeadline(
        (operationSignal) => safeDriver.press(assertion, { signal: operationSignal }),
        deadlineMs, `Evidence assertion ${assertion}`, signal,
      );
    if (action !== null && action.outcome !== "applied") {
      throw new EvidenceCaptureFailure("evidence-input-unavailable");
    }
    checkLiveRoute();
    const after = await withinDeadline(
      (operationSignal) => driver.snapshot({ signal: operationSignal }), deadlineMs, "Evidence after snapshot", signal,
    );
    checkSnapshot(after);
    const afterPng = captureScreenshots
      ? await withinDeadline(
        (operationSignal) => driver.getPage().screenshot({ type: "png", animations: "disabled", signal: operationSignal }),
        deadlineMs,
        "Evidence after screenshot",
        signal,
      )
      : null;
    checkLiveRoute();
    const logs = await withinDeadline((operationSignal) => driver.getLogs({ signal: operationSignal }),
      deadlineMs, "Evidence log capture", signal);
    checkLiveRoute();
    return { before, after, beforePng, afterPng, action, logs };
  } catch (error) {
    // A pooled session that fails mid-operation is retired before reuse. The
    // next launch may create a new browser process, while successful captures
    // keep the process alive and receive a fresh BrowserContext on launch().
    if (!closeDriver) {
      await withinDeadline(
        () => driver.close(),
        performance.now() + 5_000,
        "Evidence browser retirement",
      ).catch(() => undefined);
    }
    throw error;
  } finally {
    if (closeDriver) {
      await withinDeadline(
        () => driver.close(),
        performance.now() + 5_000,
        "Evidence browser cleanup",
      ).catch(() => undefined);
    }
  }
}
