import { sanitiseSnapshotUrl, type PlaywrightWebDriver } from "@tvdoctor/driver-web";
import type { StateSnapshot } from "@tvdoctor/protocol";
import type { TestCommandRequest } from "./cli.js";
import type { PreparedEvidenceBinding } from "./node-audit-evidence.js";
import { authoredProtectedContentWaitMs, terminalJourneyMarker, type JourneyV1 } from "./journey.js";
import { validatePreparedJourneyReady, type PreparedJourneyMarker } from "./node-audit-project-readiness.js";

/** Authorize the precise reset destination before startup performs its first
 * relaunch. The login redirect observed at launch is not the prepared root. */
export async function authorizeAuditJourneyReset(
  driver: PlaywrightWebDriver,
  request: TestCommandRequest,
  journey: JourneyV1,
): Promise<boolean> {
  try {
    request.signal?.throwIfAborted();
    const target = new URL(request.target);
    const page = driver.getPage();
    let expected = target.href;
    if (page.url() !== expected) {
      const marker = terminalJourneyMarker(journey);
      if (request.requireTargetRoute === true || marker === null) return false;
      expected = new URL(marker.path, target).href;
      if (!await validatePreparedJourneyReady(page, {
        expectedUrl: expected, role: marker.role, name: marker.name,
      })) return false;
    }
    request.signal?.throwIfAborted();
    if (page.url() !== expected) return false;
    driver.authorizePreparedResetDestination(expected);
    return true;
  } catch { return false; }
}

/** Bind a private browser route to the authorised target or explicit terminal
 * journey assertions. A same-origin redirect alone is not authorisation. */
export async function bindPreparedAuditRoute(
  driver: PlaywrightWebDriver,
  request: TestCommandRequest,
  journey: JourneyV1 | null,
  snapshot: StateSnapshot | undefined,
): Promise<PreparedEvidenceBinding | undefined> {
  try {
    request.signal?.throwIfAborted();
    const page = driver.getPage();
    const rawUrl = page.url();
    const target = new URL(request.target);
    const route = new URL(rawUrl);
    const snapshotRoute = sanitiseSnapshotUrl(rawUrl);
    if (route.origin !== target.origin || route.username || route.password
      || snapshot?.location.status !== "available"
      || snapshot.location.value !== snapshotRoute) return undefined;
    let authReady: PreparedJourneyMarker | undefined = request.authReady;
    const marker = journey === null ? null : terminalJourneyMarker(journey);
    if (route.href !== target.href || request.requirePreparedJourneyRoute === true
      || (authReady === undefined && marker !== null)) {
      if ((request.requireTargetRoute === true && route.href !== target.href)
        || route.search || route.hash) return undefined;
      if (marker === null || marker.path !== route.pathname) return undefined;
      authReady = { role: marker.role, name: marker.name };
    }
    // The initial project readiness guard honours an explicit, terminal
    // developer-authored wait. Preserve that SAME bounded proof obligation
    // through every prepared restore and fresh evidence browser, otherwise a
    // slower hydrated protected route falsely becomes unproven after reset.
    // Neither a login action nor a merely elapsed delay can authorise it.
    const authoredWaitMs = authReady === undefined || journey === null
      || (authReady.role !== "heading" && authReady.role !== "region" && authReady.role !== "button")
      ? null : authoredProtectedContentWaitMs(journey, {
        path: route.pathname, role: authReady.role, name: authReady.name,
      });
    const boundReady = authReady === undefined ? undefined : {
      ...authReady, ...(authoredWaitMs === null ? {} : { authoredWaitMs }),
    };
    if (boundReady !== undefined && !await validatePreparedJourneyReady(page, {
      expectedUrl: rawUrl, ...boundReady,
    })) return undefined;
    request.signal?.throwIfAborted();
    if (page.url() !== rawUrl) return undefined;
    return { rawUrl, snapshotRoute, ...(boundReady === undefined ? {} : { authReady: boundReady }),
      ...(request.signal === undefined ? {} : { signal: request.signal }) };
  } catch { return undefined; }
}
