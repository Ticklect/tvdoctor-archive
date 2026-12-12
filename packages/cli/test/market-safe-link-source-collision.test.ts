import { describe, expect, it, vi } from "vitest";
import type { Page, Request, Response } from "playwright";
import { availableObservation, type ActionResult, type StateSnapshot, type TVDoctorDriver, type TVDoctorIssue } from "@tvdoctor/protocol";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { observeSafeFocusedLinkDocumentFailure } from "../../driver-web/src/safe-link-navigation-diagnostics.js";
import { createSafeLinkNavigationDriver } from "../src/web-safe-link-runtime.js";

// The checkout's driver-web dist can lag source until prime rebuilds it.
// Exercise the updated real observer through the public CLI wrapper in Vitest
// without modifying generated dist outside this worker's owned files.
vi.mock("@tvdoctor/driver-web", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tvdoctor/driver-web")>(),
  observeSafeFocusedLinkDocumentFailure: observeSafeFocusedLinkDocumentFailure,
}));

const applied: ActionResult = {
  key: "SELECT", outcome: "applied", timing: { inputSentAtMs: 1 },
};

/**
 * A passive Page/Response seam exercises the REAL browser observer and CLI
 * report writer without launching Chromium or firing an actual keyboard key.
 */
class FakeDocumentPage {
  #source = "https://example.test/workspace/one";
  #destination = "https://example.test/help";
  #current = this.#source;
  #id = "help";
  #status = 404;
  #redirect = false;
  #listeners = new Set<(response: Response) => void>();
  readonly main = {};

  select(source: string, destination: string, options: {
    readonly id?: string;
    readonly status?: number;
    readonly redirect?: boolean;
  } = {}): void {
    this.#source = source;
    this.#destination = destination;
    this.#current = source;
    this.#id = options.id ?? "help";
    this.#status = options.status ?? 404;
    this.#redirect = options.redirect ?? false;
  }

  url(): string { return this.#current; }
  isClosed(): boolean { return false; }
  mainFrame(): object { return this.main; }
  async evaluate(): Promise<{ stableId: string; href: string; accessibleLabel: string }> {
    return { stableId: this.#id, href: this.#destination, accessibleLabel: "" };
  }
  on(_event: "response", listener: (response: Response) => void): void { this.#listeners.add(listener); }
  off(_event: "response", listener: (response: Response) => void): void { this.#listeners.delete(listener); }
  activate(): void {
    const expected = this.#destination;
    const request = {
      isNavigationRequest: () => true,
      resourceType: () => "document",
      frame: () => this.main,
      method: () => "GET",
      redirectedFrom: () => this.#redirect ? {} : null,
      redirectedTo: () => null,
    } as unknown as Request;
    const response = {
      request: () => request,
      url: () => expected,
      status: () => this.#status,
    } as unknown as Response;
    this.#current = expected;
    for (const listener of this.#listeners) listener(response);
  }
  get listenerCount(): number { return this.#listeners.size; }
  asPage(): Page { return this as unknown as Page; }
}

function runtime(page: FakeDocumentPage): {
  readonly issues: TVDoctorIssue[];
  readonly press: ReturnType<typeof vi.fn>;
  readonly safe: TVDoctorDriver;
} {
  const issues: TVDoctorIssue[] = [];
  const press = vi.fn(async (): Promise<ActionResult> => {
    page.activate();
    return applied;
  });
  const deny = vi.fn(async (): Promise<ActionResult> => ({ ...applied, outcome: "unsupported" }));
  const snapshot = async (): Promise<StateSnapshot> => ({
    capturedAt: "2026-11-02T00:00:00.000Z",
    location: availableObservation(page.url()),
    focusedElement: availableObservation({ stableId: "help", role: "link", name: "Help" }),
    uiTree: availableObservation([]),
  });
  const browser = {
    getPage: () => page.asPage(),
    snapshot,
    press,
  } as unknown as PlaywrightWebDriver;
  const driver: TVDoctorDriver = {
    capabilities: async () => new Set(),
    snapshot,
    press: deny,
  };
  const safe = createSafeLinkNavigationDriver({
    browser, safeKeyboard: driver,
    policyDriver: { ...driver, press }, issues,
  });
  return { issues, press, safe };
}

describe("privacy-safe IDful document source identity and REVIEW deduplication", () => {
  it("distinguishes same ID/status across source routes AND destination routes", async () => {
    const page = new FakeDocumentPage();
    const { issues, safe, press } = runtime(page);
    const privateSource = "https://example.test/workspace/customer-SECRET?session=PRIVATE";
    const sameTarget = "https://example.test/guide";
    const destinations = [
      [privateSource, sameTarget],
      ["https://example.test/workspace/other-customer", sameTarget],
      [privateSource, "https://example.test/manual"],
      [privateSource, sameTarget],
    ] as const;
    for (const [source, destination] of destinations) {
      page.select(source, destination);
      expect((await safe.press("SELECT")).outcome).toBe("applied");
      expect(page.listenerCount).toBe(0);
    }
    expect(press).toHaveBeenCalledTimes(4);
    expect(issues).toHaveLength(3);
    expect(new Set(issues.map((issue) => issue.id)).size).toBe(3);
    for (const issue of issues) {
      expect(issue).toMatchObject({
        rule: "web.safe-link-document-failure",
        confidence: "heuristic", transition: null, screen: null,
        reproduction: { status: "unavailable" },
      });
      expect(issue.id).toMatch(/^TVDOCTOR-WEB-[A-F0-9]{32}$/u);
    }
    const published = JSON.stringify(issues);
    for (const secret of ["customer-SECRET", "session=PRIVATE", "/guide", "/manual",
      "/workspace", "https://example.test", "help"]) {
      expect(published).not.toContain(secret);
    }
    expect(published).toContain("REVIEW");
  });

  it("derives an opaque source identity without changing the public observer witness", async () => {
    const page = new FakeDocumentPage();
    const source = "https://example.test/workspace/private-customer";
    const destination = "https://example.test/help";
    page.select(source, destination);
    const first = await observeSafeFocusedLinkDocumentFailure(page.asPage());
    expect(first).not.toBeNull();
    expect(first?.sourceIdentityHmac).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(first)).not.toContain(source);
    expect(JSON.stringify(first)).not.toContain(destination);
    const same = await observeSafeFocusedLinkDocumentFailure(page.asPage());
    expect(same?.sourceIdentityHmac).toBe(first?.sourceIdentityHmac);
    page.activate();
    const witness = first?.finish({ key: "SELECT", outcome: "applied" });
    expect(witness).toEqual({
      rule: "web.safe-link-document-failure", classification: "review", severity: "high",
      sourceStableId: "help", action: "SELECT", status: 404,
      evidence: "main-frame-get-document-http-error", reproduction: "unavailable",
    });
    expect(JSON.stringify(witness)).not.toContain(source);
    expect(JSON.stringify(witness)).not.toContain(destination);
    first?.dispose();
    same?.dispose();
    page.select("https://example.test/workspace/another", destination);
    const second = await observeSafeFocusedLinkDocumentFailure(page.asPage());
    expect(second?.sourceIdentityHmac).not.toBe(first?.sourceIdentityHmac);
    second?.dispose();
    page.select(source, "https://example.test/another");
    const third = await observeSafeFocusedLinkDocumentFailure(page.asPage());
    expect(third?.sourceIdentityHmac).not.toBe(first?.sourceIdentityHmac);
    third?.dispose();
    expect(page.listenerCount).toBe(0);
  });

  it("keeps unsafe GET paths and ambiguous redirects out of REVIEW and never promotes FIXED", async () => {
    const page = new FakeDocumentPage();
    const { issues, safe, press } = runtime(page);
    page.select("https://example.test/workspace", "https://example.test/delete");
    expect((await safe.press("SELECT")).outcome).toBe("unsupported");
    expect(press).not.toHaveBeenCalled();
    page.select("https://example.test/workspace", "https://example.test/redirect", { redirect: true });
    expect((await safe.press("SELECT")).outcome).toBe("applied");
    page.select("https://example.test/workspace", "https://example.test/healthy", { status: 200 });
    expect((await safe.press("SELECT")).outcome).toBe("applied");
    expect(issues).toHaveLength(0);
    expect(page.listenerCount).toBe(0);
  });
});
