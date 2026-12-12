import { expect, test } from "@playwright/test";
import {
  confirmWebSafeKeyboardPageError,
  PlaywrightWebDriver,
  type WebRuntimeErrorActionWitness,
} from "../src/web-driver.js";

function driver(): PlaywrightWebDriver {
  return new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 15, quietWindowMs: 15, timeoutMs: 500 },
    maxLogEntries: 3,
  });
}

test("records real uncaught keyboard-handler pageerror in bounded sanitized action telemetry", async () => {
  const web = driver();
  await web.launch({ id: "runtime-keyboard", launchUri: "about:blank" });
  try {
    const page = web.getPage();
    await page.setContent(`<button id="source">Safe control</button><script>
      document.getElementById("source").addEventListener("keydown", (event) => {
        if (event.key === "Tab") throw new TypeError("secret-access-token=PRIVATE-123");
      });
      document.getElementById("source").focus();
    </script>`);
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    const pressed = await web.press("TAB");
    expect(pressed.outcome).toBe("applied");
    const observed = web.consumeActionRuntimeErrors();
    expect(web.getLastActionRuntimeEvidence()).toEqual(observed.events[0]);
    expect(observed.droppedRecords).toBe(0);
    expect(observed.events).toEqual([{
      token: expect.any(Number), generation: expect.any(Number),
      key: "TAB", inputSentAtMs: pressed.timing.inputSentAtMs,
      outcome: "applied", correlation: "press-window",
      pageErrorCount: 1, errorNames: ["TypeError"], truncated: false,
    }]);
    expect(JSON.stringify(observed)).not.toContain("PRIVATE-123");
    expect(JSON.stringify(observed)).not.toContain("about:blank");
    expect(JSON.stringify(observed)).not.toContain("stack");
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
  } finally {
    await web.close();
  }
});

test("high-confidence browser issue requires same real error and control after distinct browser restoration", async () => {
  const web = driver();
  try {
    const witnesses: WebRuntimeErrorActionWitness[] = [];
    const makeWitness = async (
      launch: number, id: string, name: string, errorClass: "TypeError" | "RangeError",
    ): Promise<WebRuntimeErrorActionWitness> => {
      await web.launch({ id: `runtime-confirmation-${String(launch)}`, launchUri: "about:blank" });
      const page = web.getPage();
      await page.setContent(`<button id="${id}">${name}</button><script>
        const source = document.querySelector("button");
        source.addEventListener("keydown", (event) => {
          if (event.key === "Tab") throw new ${errorClass}("private-original-error-message");
        });
        source.focus();
      </script>`);
      const before = await web.snapshot();
      const press = await web.press("TAB");
      expect(press.outcome).toBe("applied");
      const after = await web.snapshot();
      return { before, after, sequence: ["TAB"], runtime: web.consumeActionRuntimeErrors() };
    };

    const original = await makeWitness(1, "source", "Safe control", "TypeError");
    const confirmed = await makeWitness(2, "source", "Safe control", "TypeError");
    witnesses.push(original, confirmed);
    const finding = confirmWebSafeKeyboardPageError(original, confirmed);
    expect(finding).toEqual({
      rule: "web.safe-keyboard-page-error",
      confidence: "deterministic",
      severity: "high",
      action: "TAB",
      source: { stableId: "source", role: "button", name: "Safe control" },
      errorClass: "TypeError",
      originalSequence: ["TAB"],
      evidence: "pageerror-after-input-reobserved-on-distinct-restoration",
    });
    expect(JSON.stringify(finding)).not.toContain("private-original-error-message");
    expect(confirmWebSafeKeyboardPageError(original, original)).toBeNull();

    const differentClass = await makeWitness(3, "source", "Safe control", "RangeError");
    expect(confirmWebSafeKeyboardPageError(original, differentClass)).toBeNull();
    const changedSource = await makeWitness(4, "other", "Different source", "TypeError");
    expect(confirmWebSafeKeyboardPageError(original, changedSource)).toBeNull();
    const mismatchedSequence: WebRuntimeErrorActionWitness = {
      ...confirmed, sequence: ["SHIFT_TAB"],
    };
    expect(confirmWebSafeKeyboardPageError(original, mismatchedSequence)).toBeNull();
    const truncated: WebRuntimeErrorActionWitness = {
      ...confirmed, runtime: { ...confirmed.runtime, droppedRecords: 1 },
    };
    expect(confirmWebSafeKeyboardPageError(original, truncated)).toBeNull();
    expect(witnesses).toHaveLength(2);
  } finally {
    await web.close();
  }
});

test("excludes startup errors, console errors and late uncaught exceptions from following action evidence", async () => {
  const web = driver();
  await web.launch({ id: "runtime-background", launchUri: "about:blank" });
  try {
    const page = web.getPage();
    await page.setContent(`<button id="source">Safe control</button><script>
      document.getElementById("source").addEventListener("keydown", (event) => {
        console.error("ordinary application console error");
        if (event.key === "Tab") setTimeout(() => { throw new RangeError("late"); }, 300);
      });
      document.getElementById("source").focus();
      setTimeout(() => { throw new ReferenceError("startup"); }, 0);
    </script>`);
    await expect.poll(async () => (await web.getLogs()).some((entry) =>
      entry.source === "page-error" && entry.message === "startup")).toBe(true);
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    const pressed = await web.press("TAB");
    expect(pressed.outcome).toBe("applied");
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    expect(web.getLastActionRuntimeEvidence()?.pageErrorCount).toBe(0);
    await expect.poll(async () => (await web.getLogs()).some((entry) =>
      entry.source === "page-error" && entry.message === "late")).toBe(true);
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    await web.press("SHIFT_TAB");
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
    await page.close();
    const failed = await web.press("TAB");
    expect(failed.outcome).toBe("failed");
    expect(web.getLastActionRuntimeEvidence()).toBeNull();
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
  } finally {
    await web.close();
  }
});

test("does not attribute a background timer exception occurring DURING the key settlement window", async () => {
  const web = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 200, quietWindowMs: 200, timeoutMs: 1_200 },
  });
  await web.launch({ id: "late-pageerror-during-settle", launchUri: "about:blank" });
  try {
    const page = web.getPage();
    await page.setContent(`<button id="source">Safe control</button>
      <script>
        const source = document.getElementById("source");
        source.focus();
        source.addEventListener("keydown", event => {
          if (event.key !== "Tab") return;
          setTimeout(() => { throw new RangeError("private-async-timer-throw"); }, 65);
          const mark = document.createElement("span");
          mark.textContent = "processing";
          document.body.append(mark);
        });
      </script>`);
    let pending = true;
    let errorDuringPress = false;
    page.on("pageerror", (error) => {
      if (pending && error.name === "RangeError") errorDuringPress = true;
    });
    const input = await web.press("TAB");
    pending = false;
    expect(input.outcome).toBe("applied");
    // This exception happened before press() completed, *while settling*.
    // It was nevertheless dispatched by an unrelated timer, not by Tab.
    expect(errorDuringPress).toBe(true);
    expect((await web.getLogs()).some((entry) => entry.source === "page-error"
      && entry.message.includes("private-async-timer-throw"))).toBe(true);
    expect(web.getLastActionRuntimeEvidence()).toMatchObject({
      key: "TAB", outcome: "applied", pageErrorCount: 0, errorNames: [],
    });
    expect(web.consumeActionRuntimeErrors()).toEqual({ events: [], droppedRecords: 0 });
  } finally {
    await web.close();
  }
});
