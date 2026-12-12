import { performance } from "node:perf_hooks";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/index.js";
import { readSettleBaseline } from "../src/settling.js";

test("profiles repeated focus-key reads for a large active subtree", async ({ baseURL }) => {
  test.setTimeout(30_000);
  test.skip(
    process.env["TVDOCTOR_PROFILE_SETTLING"] !== "1",
    "Set TVDOCTOR_PROFILE_SETTLING=1 to run this isolated performance profile.",
  );
  if (baseURL === undefined) throw new Error("The offline fixture baseURL is required.");
  const driver = new PlaywrightWebDriver();

  try {
    await driver.launch({ id: "settle-focus-prefix-profile", launchUri: new URL("/large-dom.html", baseURL).href });
    await driver.getPage().evaluate(() => {
      document.body.replaceChildren();
      const active = document.createElement("div");
      active.tabIndex = 0;
      for (let index = 0; index < 16_000; index += 1) {
        const span = document.createElement("span");
        span.textContent = `segment-${String(index).padStart(5, "0")}:${"x".repeat(512)}`;
        active.append(span);
      }
      document.body.append(active);
      active.focus();
    });

    const pressMs: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const startedAt = performance.now();
      const result = await driver.press("RIGHT");
      pressMs.push(performance.now() - startedAt);
      expect(result.outcome).toBe("applied");
      expect(result.message).toBeUndefined();
      expect(await driver.getPage().evaluate(() => document.activeElement?.tagName)).toBe("DIV");
    }

    const baselineReadMs: number[] = [];
    await readSettleBaseline(driver.getPage());
    for (let index = 0; index < 5; index += 1) {
      const startedAt = performance.now();
      const baseline = await readSettleBaseline(driver.getPage());
      baselineReadMs.push(performance.now() - startedAt);
      expect(baseline.focusKey).toBe(`DIV:${"segment-00000:" + "x".repeat(66)}`);
    }

    const browserTimings = await driver.getPage().evaluate(() => {
      const active = document.activeElement;
      if (!(active instanceof Element)) throw new Error("Expected a focused element.");

      const boundedTextPrefix = (element: Element, maximum: number): string => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let prefix = "";
        while (prefix.length < maximum) {
          const node = walker.nextNode();
          if (node === null) break;
          prefix += (node.nodeValue ?? "").slice(0, maximum - prefix.length);
        }
        return prefix;
      };

      const expectedPrefix = active.textContent?.slice(0, 80) ?? "";
      const boundedPrefix = boundedTextPrefix(active, 80);
      if (boundedPrefix !== expectedPrefix) {
        throw new Error("Bounded text traversal changed the legacy focus-key prefix.");
      }

      const iterations = 12;
      let oldResult = "";
      let boundedResult = "";
      // Prefix equality above warms both code paths before timing.
      const oldStartedAt = performance.now();
      for (let index = 0; index < iterations; index += 1) {
        oldResult = active.textContent?.slice(0, 80) ?? "";
      }
      const oldTextContentMs = performance.now() - oldStartedAt;
      const boundedStartedAt = performance.now();
      for (let index = 0; index < iterations; index += 1) {
        boundedResult = boundedTextPrefix(active, 80);
      }
      const boundedTraversalMs = performance.now() - boundedStartedAt;
      return {
        activeTextLength: active.textContent?.length ?? 0,
        iterations,
        oldTextContentMs,
        boundedTraversalMs,
        prefixesIdentical: oldResult === boundedResult,
        prefixLength: boundedResult.length,
      };
    });

    const median = (values: number[]): number => {
      const sorted = values.toSorted((left, right) => left - right);
      return sorted[Math.floor(sorted.length / 2)] ?? 0;
    };
    console.log("SETTLING_FOCUS_PREFIX_PROFILE", JSON.stringify({
      workload: "offline large-dom fixture replaced by 16,000 nested-text spans (~8.4 MB) on a focused generic element",
      ...browserTimings,
      baselineReadMedianMs: median(baselineReadMs),
      pressMedianMs: median(pressMs),
      focusPreserved: await driver.getPage().evaluate(() => document.activeElement?.tagName === "DIV"),
    }));
  } finally {
    await driver.close();
  }
});
