import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REPLAY_SCHEMA_VERSION,
  REPORT_SCHEMA_VERSION_V1,
  availableObservation,
  type ActionResult,
  type AppReference,
  type Capability,
  type RemoteKey,
  type StateSnapshot,
  type TVDoctorDriver,
  type TVDoctorReportV1,
} from "@tvdoctor/protocol";
import { createNodeCliOperations } from "../src/node-replay.js";
import {
  REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY,
  REPLAY_TARGET_OVERRIDE_REQUIRED,
} from "../src/node-audit.js";
import { JOURNEY_HASH_ENVIRONMENT_KEY, parseJourney } from "../src/journey.js";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY,
  projectAuthReadyDigest } from "../src/project-auth-binding.js";

const ISSUE_ID = "TVDOCTOR-NAV-TEST000000000000000000000001";
const AUTH_READY = { role: "region" as const, name: "Workspace" };

function report(
  platform = "web",
  confidence: "deterministic" | "heuristic" = "deterministic",
): TVDoctorReportV1 {
  const issue = {
    id: ISSUE_ID,
    rule: "remote.self-loop",
    title: "DOWN remains on the source",
    description: "The exact witnessed transition does not reach its expected target.",
    severity: "high" as const,
    confidence,
    pack: "navigation",
    screen: "Test",
    expected: "Focus reaches expected-target.",
    observed: "Focus remains on observed-target.",
    transition: {
      fromElement: "source-target",
      action: "DOWN" as const,
      expectedElement: "expected-target",
      observedElement: "observed-target",
    },
    evidence: [],
    reproduction: {
      status: "available" as const,
      resetStrategy: "reload" as const,
      originalSequence: [
        { key: "RIGHT" as const, repeat: 1 },
        { key: "DOWN" as const, repeat: 1 },
      ],
      minimizedSequence: null,
      confidence: confidence === "deterministic" ? "deterministic" as const : "best-effort" as const,
      artifact: null,
    },
  };
  return {
    schemaVersion: REPORT_SCHEMA_VERSION_V1,
    run: {
      id: "run-node-replay-test",
      tvdoctorVersion: "0.0.0",
      mode: "standard",
      status: "partial",
      startedAt: "2026-08-20T10:00:00.000Z",
      completedAt: "2026-08-20T10:00:01.000Z",
      durationMs: 1_000,
    },
    target: {
      name: "Replay target",
      platform,
      location: "https://example.test/app",
      environment: {},
    },
    coverage: {
      screenStatesDiscovered: 1,
      focusStatesDiscovered: 2,
      transitionsTested: 1,
      actionsSent: 2,
      capabilitiesObserved: ["remote-input", "ui-tree"],
      packs: [{ pack: "navigation", status: "partial" }],
      budget: {
        maxActions: 2,
        maxStates: 2,
        maxDepth: 2,
        maxDurationMs: 1_000,
        maxRepetitiveItems: null,
        exhausted: [],
      },
    },
    issues: [issue],
    artifacts: [],
    replays: [{
      schemaVersion: REPLAY_SCHEMA_VERSION,
      id: `replay-${ISSUE_ID}`,
      issueId: ISSUE_ID,
      reset: { strategy: "reload" },
      steps: issue.reproduction.originalSequence,
      assertion: { type: "transition", ...issue.transition },
    }],
  };
}

function snapshot(stableId: string): StateSnapshot {
  return {
    capturedAt: "2026-08-20T10:00:00.000Z",
    location: availableObservation("https://example.test/app"),
    focusedElement: availableObservation({ stableId, role: "button", name: stableId }),
    uiTree: availableObservation([]),
  };
}

class FakeReplayDriver implements TVDoctorDriver {
  closed = false;
  launched: AppReference | null = null;
  focus = "initial-target";
  readonly #drift: boolean;

  constructor(drift = false) {
    this.#drift = drift;
  }

  async capabilities(): Promise<ReadonlySet<Capability>> {
    return new Set(["remote-input", "ui-tree", "launch"]);
  }

  async launch(app: AppReference): Promise<void> {
    this.launched = app;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async reset(): Promise<void> {
    this.focus = "initial-target";
  }

  async press(key: RemoteKey): Promise<ActionResult> {
    if (key === "RIGHT") this.focus = this.#drift ? "drifted-target" : "source-target";
    if (key === "DOWN") this.focus = "observed-target";
    return { key, outcome: "applied", timing: { inputSentAtMs: 1 } };
  }

  async snapshot(): Promise<StateSnapshot> {
    return snapshot(this.focus);
  }
}

class StatefulReplayDriver extends FakeReplayDriver {
  location = "https://example.test/app";
  redactSnapshotLocation = false;
  authenticated = false;
  idlessLogin = false;
  loginSubmissions = 0;
  typedSecrets: string[] = [];
  resets = 0;
  replaySetupActions = 0;
  resetMode: "preserve" | "redirect" | "lose-auth" = "preserve";
  hideProtectedMarkerAfterReset = false;
  transientLoadingShellAfterReset = false;
  waitingForHydration = false;
  hydrationDelayAfterResetMs = 0;
  hydrationReadyAt = 0;
  changeRouteDuringRestoredSnapshot = false;
  authorizedResetDestination: string | null = null;

  authorizePreparedResetDestination(expectedUrl: string): void {
    if (this.location !== expectedUrl || !this.authenticated) throw new Error("Unproven prepared destination");
    this.authorizedResetDestination = expectedUrl;
  }

  override async launch(app: AppReference): Promise<void> {
    await super.launch(app);
    this.location = app.launchUri ?? this.location;
  }

  override async reset(): Promise<void> {
    this.resets += 1;
    await super.reset();
    if (this.transientLoadingShellAfterReset || this.hydrationDelayAfterResetMs > 0) {
      this.waitingForHydration = true;
      this.hydrationReadyAt = Date.now() + this.hydrationDelayAfterResetMs;
    }
    if (this.resetMode === "redirect") {
      this.location = "https://example.test/login";
      this.authenticated = false;
    } else if (this.resetMode === "lose-auth") {
      this.authenticated = false;
    }
  }

  override async press(key: RemoteKey): Promise<ActionResult> {
    if ((key === "RIGHT" && !this.idlessLogin || key === "SELECT" && this.idlessLogin)
      && !this.authenticated && this.resets === 0) {
      this.loginSubmissions += 1;
      this.authenticated = true;
      // This protected SPA renders authenticated content at the same URL;
      // route equality alone must not substitute for the authored landmark.
    } else if (this.resets > 0) {
      this.replaySetupActions += 1;
    }
    return await super.press(key);
  }

  override async snapshot(): Promise<StateSnapshot> {
    const state = await super.snapshot();
    if (this.changeRouteDuringRestoredSnapshot && this.resets > 0) {
      this.location = "https://example.test/account-settings";
    }
    const stableId = this.authenticated ? "authenticated-workspace" : "login-form";
    return {
      ...state,
      ...(this.idlessLogin && !this.authenticated
        ? { focusedElement: availableObservation({ role: "button", name: "Sign in" }) } : {}),
      location: availableObservation(this.redactSnapshotLocation
        ? "https://example.test/__tvroute/r_c52a37f"
        : this.location),
      uiTree: availableObservation([{
        stableId: this.idlessLogin && !this.authenticated ? null : stableId,
        role: this.idlessLogin && !this.authenticated ? "button" : "region",
        name: this.waitingForHydration ? "Workspace loading"
          : this.authenticated ? "Workspace" : this.idlessLogin ? "Sign in" : "Login",
        text: null,
        bounds: null,
        visible: true,
        enabled: true,
        focusable: this.idlessLogin && !this.authenticated,
        focused: this.idlessLogin && !this.authenticated,
        modal: false,
        selectionState: null,
        valueNow: null,
        children: [],
      }]),
    };
  }

  getPage(): ReturnType<PlaywrightWebDriver["getPage"]> {
    return {
      url: () => this.location,
      evaluate: async (_fn: unknown, args: { approvedOrigin: string; value: string }) => {
        if (new URL(this.location).origin !== args.approvedOrigin) return false;
        this.typedSecrets.push(args.value);
        return true;
      },
      getByRole: (role: string, args: { name: string }) => ({
        count: async () => {
          if (role !== "region" || args.name !== "Workspace" || !this.authenticated
            || this.hideProtectedMarkerAfterReset && this.resets > 0) return 0;
          if (this.waitingForHydration && Date.now() < this.hydrationReadyAt) return 0;
          // The fixture's authored terminal readiness assertion observes
          // hydration; a pre-assertion UI fingerprint sees the loading shell.
          this.waitingForHydration = false;
          return 1;
        },
        isVisible: async () => this.authenticated && !(this.hideProtectedMarkerAfterReset && this.resets > 0),
      }),
    } as unknown as ReturnType<PlaywrightWebDriver["getPage"]>;
  }
}

function authenticatedJourney(idlessLogin = false) {
  return {
    schemaVersion: "tvdoctor.journey/v1" as const,
    name: "Private workspace login",
    steps: [
      { action: "expect-route", path: "/app" },
      { action: "type-from-env", env: "TVDOCTOR_JOURNEY_PASSWORD" },
      ...(idlessLogin ? [
        { action: "expect-focus", role: "button", name: "Sign in" },
        { action: "press", key: "SELECT" },
      ] : [{ action: "press", key: "RIGHT" }]),
      { action: "expect-route", path: "/app" },
      { action: "expect-ui", role: "region", name: "Workspace", state: "visible" },
    ],
  };
}

async function authenticatedReplayReport(journeyValue: ReturnType<typeof authenticatedJourney>): Promise<{
  readonly reportPath: string;
  readonly journeyPath: string;
}> {
  const expectedJourney = parseJourney(journeyValue);
  const source = report();
  const reportPath = await writeReport({
    ...source,
    target: {
      ...source.target,
      environment: { [JOURNEY_HASH_ENVIRONMENT_KEY]: expectedJourney.sha256,
        [PROJECT_AUTH_READY_HASH_ENVIRONMENT_KEY]: projectAuthReadyDigest(AUTH_READY) },
    },
  });
  const journeyDirectory = await mkdtemp(join(tmpdir(), "uiproof replay stateful journey "));
  const journeyPath = join(journeyDirectory, "journey.json");
  await writeFile(journeyPath, JSON.stringify(journeyValue));
  return { reportPath, journeyPath };
}

async function writeReport(value: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tvdoctor cli replay "));
  const path = join(directory, "report.json");
  await writeFile(path, JSON.stringify(value), "utf8");
  return path;
}

describe("Node replay operation", () => {
  it("rejects a changed or missing protected-content landmark before creating the browser", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    const operation = createNodeCliOperations({ createDriver: () => driver });
    for (const authReady of [undefined,
      { role: "region" as const, name: "Public login shell canary" }]) {
      const result = await operation.replayIssue({ issueId: ISSUE_ID, reportPath, journeyPath,
        ...(authReady === undefined ? {} : { authReady }) });
      expect(result.status).toBe("inconclusive");
      expect(JSON.stringify(result)).not.toContain("Public login shell canary");
      expect(driver.launched).toBeNull();
      expect(driver.loginSubmissions).toBe(0);
      expect(driver.resets).toBe(0);
    }
  });
  it("accepts a privacy-redacted snapshot route while validating the real browser URL", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    driver.redactSnapshotLocation = true;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "PRIVATE_ROUTE_REGRESSION";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("reproduced");
      expect(driver.location).toBe("https://example.test/app");
      expect(driver.authorizedResetDestination).toBe("https://example.test/app");
      expect(driver.resets).toBe(1);
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.typedSecrets).toEqual(["PRIVATE_ROUTE_REGRESSION"]);
      expect(driver.replaySetupActions).toBe(2);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_ROUTE_REGRESSION");
      expect(JSON.stringify(result)).not.toContain("__tvroute");
      expect(JSON.stringify(result)).not.toContain("https://example.test/dashboard");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it("restores authenticated SPA state without retyping credentials or submitting login twice", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "TEST_ONLY_PRIVATE_PASSWORD";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("reproduced");
      expect(driver.resets).toBe(1);
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.typedSecrets).toEqual(["TEST_ONLY_PRIVATE_PASSWORD"]);
      expect(driver.replaySetupActions).toBe(2);
      expect(JSON.stringify(result)).not.toContain("TEST_ONLY_PRIVATE_PASSWORD");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it("waits for authored post-reset content before comparing the original full UI fingerprint", async () => {
    const original = authenticatedJourney();
    const configured = { ...original, steps: [
      ...original.steps.slice(0, -1),
      { action: "wait-for-ui", role: "region", name: "Workspace", state: "visible", timeoutMs: 5_000 },
      { action: "expect-ui", role: "region", name: "Workspace", state: "visible" },
    ] };
    const { reportPath, journeyPath } = await authenticatedReplayReport(configured);
    const driver = new StatefulReplayDriver();
    driver.transientLoadingShellAfterReset = true;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "DO_NOT_EXPOSE_DELAYED_HYDRATION_SECRET";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("reproduced");
      expect(driver.resets).toBe(1);
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.replaySetupActions).toBe(2);
      expect(driver.waitingForHydration).toBe(false);
      expect(JSON.stringify(result)).not.toContain("DO_NOT_EXPOSE_DELAYED_HYDRATION_SECRET");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it("retains an explicitly authorised 12s hydration wait during replay, beyond the legacy 10s cap", async () => {
    const original = authenticatedJourney();
    const configured = { ...original, maxDurationMs: 25_000, steps: [
      ...original.steps.slice(0, -1),
      { action: "wait-for-ui", role: "region", name: "Workspace", state: "visible", timeoutMs: 16_000 },
      { action: "expect-ui", role: "region", name: "Workspace", state: "visible" },
    ] };
    const { reportPath, journeyPath } = await authenticatedReplayReport(configured);
    const driver = new StatefulReplayDriver();
    driver.hydrationDelayAfterResetMs = 11_000;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "DO_NOT_EXPOSE_LONG_DELAY_SECRET";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("reproduced");
      expect(driver.resets).toBe(1);
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.replaySetupActions).toBe(2);
      expect(driver.waitingForHydration).toBe(false);
      expect(JSON.stringify(result)).not.toContain("DO_NOT_EXPOSE_LONG_DELAY_SECRET");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  }, 25_000);

  it("executes an explicitly authored login on an accessible button without a DOM ID", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney(true));
    const driver = new StatefulReplayDriver();
    driver.idlessLogin = true;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "PRIVATE_IDLESS_LOGIN_TEST";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("reproduced");
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.resets).toBe(1);
      expect(driver.replaySetupActions).toBe(2);
      expect(driver.typedSecrets).toEqual(["PRIVATE_IDLESS_LOGIN_TEST"]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_IDLESS_LOGIN_TEST");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it.each(["redirect", "lose-auth"] as const)(
    "fails closed before replay inputs when reset changes authenticated state (%s)",
    async (resetMode) => {
      const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
      const driver = new StatefulReplayDriver();
      driver.resetMode = resetMode;
      const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "DO_NOT_LEAK_THIS";
      try {
        const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
          issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
        });
        expect(result).toMatchObject({ status: "inconclusive" });
        expect(result.details.join("\n")).toContain("state changed after replay reset");
        expect(driver.resets).toBe(1);
        expect(driver.loginSubmissions).toBe(1);
        expect(driver.replaySetupActions).toBe(0);
        expect(JSON.stringify(result)).not.toContain("DO_NOT_LEAK_THIS");
        expect(driver.closed).toBe(true);
      } finally {
        if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
        else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
      }
    },
  );

  it("rejects same-route authenticated-content loss after reset even when route and UI-tree fingerprint still match", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    driver.hideProtectedMarkerAfterReset = true;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "PRIVATE_RESET_MARKER_CANARY";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result.status).toBe("inconclusive");
      expect(result.details.join(" ")).toContain("state changed after replay reset");
      expect(driver.location).toBe("https://example.test/app");
      expect(driver.authenticated).toBe(true);
      expect(driver.resets).toBe(1);
      expect(driver.replaySetupActions).toBe(0);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_RESET_MARKER_CANARY");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it("fails closed if the SPA redirects during an asynchronous restored UI snapshot", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    driver.changeRouteDuringRestoredSnapshot = true;
    const previous = process.env["TVDOCTOR_JOURNEY_PASSWORD"];
    process.env["TVDOCTOR_JOURNEY_PASSWORD"] = "PRIVATE_ASYNC_ROUTE_DRIFT";
    try {
      const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
        issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      });
      expect(result).toMatchObject({ status: "inconclusive" });
      expect(result.details.join(" ")).toContain("state changed after replay reset");
      expect(driver.resets).toBe(1);
      expect(driver.loginSubmissions).toBe(1);
      expect(driver.replaySetupActions).toBe(0);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_ASYNC_ROUTE_DRIFT");
      expect(JSON.stringify(result)).not.toContain("account-settings");
    } finally {
      if (previous === undefined) delete process.env["TVDOCTOR_JOURNEY_PASSWORD"];
      else process.env["TVDOCTOR_JOURNEY_PASSWORD"] = previous;
    }
  });

  it("rejects substituting a different launch pathname before authenticated login", async () => {
    const { reportPath, journeyPath } = await authenticatedReplayReport(authenticatedJourney());
    const driver = new StatefulReplayDriver();
    const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
      issueId: ISSUE_ID, reportPath, journeyPath, authReady: AUTH_READY,
      targetOverride: "https://example.test/other-login-path",
    });
    expect(result.status).toBe("inconclusive");
    expect(result.details).toContain("Authenticated journey launch route MISMATCH");
    expect(driver.launched).toBeNull();
    expect(driver.resets).toBe(0);
    expect(driver.closed).toBe(true);
  });
  it("requires the exact correlated journey before constructing a replay driver", async () => {
    const expectedJourney = parseJourney({
      schemaVersion: "tvdoctor.journey/v1",
      name: "Expected login",
      steps: [{ action: "press", key: "SELECT" }],
    });
    const differentJourney = {
      schemaVersion: "tvdoctor.journey/v1",
      name: "Different login",
      steps: [{ action: "press", key: "RIGHT" }],
    };
    const source = report();
    const reportPath = await writeReport({
      ...source,
      target: {
        ...source.target,
        environment: {
          [JOURNEY_HASH_ENVIRONMENT_KEY]: expectedJourney.sha256,
        },
      },
    });
    const journeyDirectory = await mkdtemp(join(tmpdir(), "uiproof replay journey "));
    const journeyPath = join(journeyDirectory, "journey.json");
    await writeFile(journeyPath, JSON.stringify(differentJourney));
    let constructions = 0;
    const operation = createNodeCliOperations({
      createDriver: () => {
        constructions += 1;
        return new FakeReplayDriver();
      },
    });

    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath }))
      .resolves.toMatchObject({ status: "inconclusive", details: expect.arrayContaining(["Custom journey REQUIRED"]) });
    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath, journeyPath }))
      .resolves.toMatchObject({ status: "inconclusive", details: expect.arrayContaining(["Custom journey fingerprint MISMATCH"]) });
    expect(constructions).toBe(0);
  });

  it("returns inconclusive when a redacted route requires an explicit target override", async () => {
    const source = report();
    const path = await writeReport({
      ...source,
      target: {
        ...source.target,
        environment: {
          ...source.target.environment,
          [REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY]: REPLAY_TARGET_OVERRIDE_REQUIRED,
        },
      },
    });
    let constructions = 0;
    const operation = createNodeCliOperations({
      createDriver() {
        constructions += 1;
        return new FakeReplayDriver();
      },
    });

    const result = await operation.replayIssue({ issueId: ISSUE_ID, reportPath: path });
    expect(result.status).toBe("inconclusive");
    expect(result.details).toContain("Replay target override REQUIRED");
    expect(result.details.join("\n")).toContain("--target");
    expect(constructions).toBe(0);
  });

  it("uses the complete explicit route when a redacted report requires it", async () => {
    const source = report();
    const path = await writeReport({
      ...source,
      target: {
        ...source.target,
        environment: {
          ...source.target.environment,
          [REPLAY_TARGET_OVERRIDE_ENVIRONMENT_KEY]: REPLAY_TARGET_OVERRIDE_REQUIRED,
        },
      },
    });
    const driver = new FakeReplayDriver();
    const operation = createNodeCliOperations({ createDriver: () => driver });
    const result = await operation.replayIssue({
      issueId: ISSUE_ID,
      reportPath: path,
      targetOverride: "https://example.test/app?route=player#captions",
    });

    expect(result.status).toBe("reproduced");
    expect(driver.launched?.launchUri).toBe("https://example.test/app?route=player#captions");
  });

  it("replays a packaged demo report by serving a fresh local fixture without the original ephemeral URL", async () => {
    const source = report();
    const path = await writeReport({
      ...source,
      target: {
        ...source.target,
        location: "http://127.0.0.1:49152/",
        environment: {
          ...source.target.environment,
          packagedReplayTarget: "northstar-navigation-demo/v1",
        },
      },
    });
    const driver = new FakeReplayDriver();
    let fixtureStarts = 0;
    const operation = createNodeCliOperations({
      createDriver: () => driver,
      withDemoFixtureServer: async (run) => {
        fixtureStarts += 1;
        return await run("http://127.0.0.1:43127/");
      },
    });

    const result = await operation.replayIssue({ issueId: ISSUE_ID, reportPath: path });

    expect(result.status).toBe("reproduced");
    expect(fixtureStarts).toBe(1);
    expect(driver.launched?.launchUri).toBe("http://127.0.0.1:43127/?tvdoctorDemo=navigation");
  });

  it("loads a correlated V1 report, honors a safe target override, and reproduces", async () => {
    const path = await writeReport(report());
    const driver = new FakeReplayDriver();
    const operation = createNodeCliOperations({ createDriver: () => driver });
    const result = await operation.replayIssue({
      issueId: ISSUE_ID,
      reportPath: path,
      targetOverride: "http://127.0.0.1:4185/fixture",
    });

    expect(result.status).toBe("reproduced");
    expect(result.details).toContain("Setup 1/1 remote action(s) PASS");
    expect(result.details).toContain("Checkpoint PASS");
    expect(result.details).toContain("DOWN dispatch PASS");
    expect(driver.launched?.launchUri).toBe("http://127.0.0.1:4185/fixture");
    expect(driver.closed).toBe(true);
  });

  it("reports checkpoint drift without claiming setup or assertion success", async () => {
    const path = await writeReport(report());
    const driver = new FakeReplayDriver(true);
    const result = await createNodeCliOperations({ createDriver: () => driver }).replayIssue({
      issueId: ISSUE_ID,
      reportPath: path,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.details).toContain("Checkpoint INCONCLUSIVE");
    expect(result.details).toContain("DOWN assertion NOT COMPLETED");
    expect(result.details.join("\n")).not.toContain("DOWN dispatch PASS");
  });

  it("rejects non-web targets before constructing a driver", async () => {
    const path = await writeReport(report("tizen"));
    let constructions = 0;
    const operation = createNodeCliOperations({
      createDriver() {
        constructions += 1;
        return new FakeReplayDriver();
      },
    });
    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath: path }))
      .rejects.toThrow("cannot run platform tizen");
    expect(constructions).toBe(0);
  });

  it("rejects heuristic best-effort replays before constructing a driver", async () => {
    const path = await writeReport(report("web", "heuristic"));
    let constructions = 0;
    const operation = createNodeCliOperations({
      createDriver() {
        constructions += 1;
        return new FakeReplayDriver();
      },
    });

    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath: path }))
      .rejects.toThrow("only deterministic issues with deterministic reproductions");
    expect(constructions).toBe(0);
  });

  it.each([
    "https://user:secret@example.test/app",
    "file:///tmp/app.html",
    "not a URL",
  ])("rejects unsafe target override %s and still closes the driver", async (targetOverride) => {
    const path = await writeReport(report());
    const driver = new FakeReplayDriver();
    const operation = createNodeCliOperations({ createDriver: () => driver });
    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath: path, targetOverride }))
      .rejects.toThrow(/HTTP\(S\)|without credentials/u);
    expect(driver.launched).toBeNull();
    expect(driver.closed).toBe(true);
  });

  it("rejects malformed reports and unknown issue ids without launching", async () => {
    const malformedPath = await writeReport({ schemaVersion: REPORT_SCHEMA_VERSION_V1 });
    let constructions = 0;
    const operation = createNodeCliOperations({
      createDriver() {
        constructions += 1;
        return new FakeReplayDriver();
      },
    });
    await expect(operation.replayIssue({ issueId: ISSUE_ID, reportPath: malformedPath }))
      .rejects.toThrow("$report");

    const reportPath = await writeReport(report());
    await expect(operation.replayIssue({ issueId: "TVDOCTOR-NAV-UNKNOWN", reportPath }))
      .rejects.toThrow("Expected exactly one issue");
    expect(constructions).toBe(0);
  });
});
