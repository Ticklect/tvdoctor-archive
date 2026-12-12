import { performance } from "node:perf_hooks";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/index.js";
import { readSettleBaseline, waitForPageSettle, type SettleConfiguration } from "../src/settling.js";

const configuration: SettleConfiguration = {
  noResponseGraceMs: 75,
  quietWindowMs: 60,
  timeoutMs: 800,
  ambientChurnEscape: false,
};

type Scenario = "dynamic" | "deep" | "animated" | "no-response";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function range(values: readonly number[]): readonly [number, number] {
  return [Math.min(...values), Math.max(...values)];
}

test("profile complete Chromium keypress and settle for dynamic, deep, animated, and unchanged DOM", async () => {
  test.setTimeout(100_000);
  const driver = new PlaywrightWebDriver({ settle: configuration });
  try {
    await driver.launch({ id: "settling-complete-operation-profile", launchUri: "about:blank" });
    const page = driver.getPage();

    for (const scenario of ["dynamic", "deep", "animated", "no-response"] as const satisfies readonly Scenario[]) {
      // A fresh document removes prior scenarios' keyboard listeners and
      // reinstalls the production settling tracker through its init script.
      await page.goto("about:blank");
      await page.setContent(`<main data-tv-id="root"><button id="origin">Start</button><button id="target">Next</button><section id="panel"></section><output id="status"></output></main>`);
      await page.evaluate((mode) => {
        const origin = document.getElementById("origin");
        const target = document.getElementById("target");
        const panel = document.getElementById("panel");
        const status = document.getElementById("status");
        if (!origin || !target || !panel || !status) throw new Error("Missing benchmark elements");

        if (mode !== "no-response") {
          if (mode === "deep") {
            let parent = panel;
            for (let depth = 0; depth < 80; depth += 1) {
              const wrapper = document.createElement("div");
              wrapper.setAttribute("data-depth", String(depth));
              parent.append(wrapper);
              parent = wrapper;
            }
            for (let index = 0; index < 2_500; index += 1) {
              const span = document.createElement("span");
              span.textContent = `Display cell ${index} • navigation test`;
              parent.append(span);
            }
          }
          if (mode === "animated") {
            const style = document.createElement("style");
            style.textContent = "@keyframes settle-reveal { from { transform:translateX(5px) } to { transform:translateX(0) } } .moving { animation: settle-reveal 90ms linear 1; }";
            document.head.append(style);
            for (let index = 0; index < 150; index += 1) {
              const span = document.createElement("span");
              span.textContent = `Chip ${index}`;
              panel.append(span);
            }
          }
        }

        const log: string[] = [];
        (window as Window & { __settleEvents?: string[] }).__settleEvents = log;
        document.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowRight") return;
          log.push("keydown:ArrowRight");
          if (mode === "no-response") return;
          target.focus();
          document.body.setAttribute("data-screen", "detail");
          status.textContent = "Opened details";
          if (mode === "animated") {
            panel.classList.remove("moving");
            void panel.offsetWidth;
            panel.classList.add("moving");
          }
        });
        document.addEventListener("keyup", (event) => {
          if (event.key === "ArrowRight") log.push("keyup:ArrowRight");
        });
      }, scenario);

      const samples: number[] = [];
      const payloads: string[] = [];
      for (let iteration = 0; iteration < 9; iteration += 1) {
        await page.evaluate(() => {
          document.getElementById("origin")?.focus();
          document.body.setAttribute("data-screen", "home");
          const panel = document.getElementById("panel");
          panel?.classList.remove("moving");
          const status = document.getElementById("status");
          if (status) status.textContent = "";
          (window as Window & { __settleEvents?: string[] }).__settleEvents?.splice(0);
        });
        const started = performance.now();
        const result = await driver.press("RIGHT");
        samples.push(performance.now() - started);
        const observed = await page.evaluate(() => ({
          focus: document.activeElement?.id ?? "",
          screen: document.body.getAttribute("data-screen") ?? "",
          events: (window as Window & { __settleEvents?: string[] }).__settleEvents ?? [],
          status: document.getElementById("status")?.textContent ?? "",
          animationRunning: document.getAnimations().some((animation) => animation.playState === "running"),
        }));
        expect(result.outcome).toBe("applied");
        expect(result.message).toBeUndefined();
        expect(observed.events).toEqual(["keydown:ArrowRight", "keyup:ArrowRight"]);
        expect(observed.focus).toBe(scenario === "no-response" ? "origin" : "target");
        expect(observed.screen).toBe(scenario === "no-response" ? "home" : "detail");
        expect(observed.status).toBe(scenario === "no-response" ? "" : "Opened details");
        if (scenario === "animated") expect(observed.animationRunning).toBe(false);
        payloads.push(JSON.stringify({
          outcome: result.outcome,
          hasMessage: result.message !== undefined,
          ...observed,
        }));
      }

      await page.evaluate(() => {
        document.getElementById("origin")?.focus();
        document.body.setAttribute("data-screen", "home");
        const panel = document.getElementById("panel");
        panel?.classList.remove("moving");
        const status = document.getElementById("status");
        if (status) status.textContent = "";
      });
      const baseline = await readSettleBaseline(page);
      await page.keyboard.press("ArrowRight");
      const directResult = await waitForPageSettle(page, baseline, configuration);
      expect(directResult.timedOut).toBe(false);
      expect(directResult.boundedByAmbientChurn).toBe(false);
      expect(directResult.focusChanged).toBe(scenario !== "no-response");
      expect(directResult.firstResponseAtMs === null).toBe(scenario === "no-response");

      console.log("SETTLING_COMPLETE_OPERATION", JSON.stringify({
        scenario,
        iterations: samples.length,
        medianMs: Number(median(samples).toFixed(2)),
        rangeMs: range(samples).map((time) => Number(time.toFixed(2))),
        allOutputsIdentical: new Set(payloads).size === 1,
        settled: {
          timedOut: directResult.timedOut,
          boundedByAmbientChurn: directResult.boundedByAmbientChurn,
          focusChanged: directResult.focusChanged,
          responded: directResult.firstResponseAtMs !== null,
        },
      }));
    }
  } finally {
    await driver.close();
  }
});
