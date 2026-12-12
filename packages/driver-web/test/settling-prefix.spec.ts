import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/index.js";
import { readSettleBaseline } from "../src/settling.js";

test("bounded focus text prefix matches textContent.slice across nested nodes and UTF-16 boundaries", async () => {
  const driver = new PlaywrightWebDriver();
  await driver.launch({ id: "settle-prefix-parity", launchUri: "about:blank" });

  try {
    const page = driver.getPage();
    await page.setContent(`<main><div tabindex="0"><span>${"a".repeat(39)}</span><span>${"b".repeat(40)}</span><span>🌍tail</span></div></main>`);
    await page.locator("main > div").focus();

    const expected = await page.evaluate(() => {
      const active = document.activeElement;
      return active instanceof Element
        ? `${active.tagName}:${active.getAttribute("aria-label") ?? active.textContent?.slice(0, 80) ?? ""}`
        : "";
    });
    const baseline = await readSettleBaseline(page);
    expect(baseline.focusKey).toBe(expected);
    expect(baseline.focusKey).toHaveLength(84);
  } finally {
    await driver.close();
  }
});

test("focus-key precedence for stable IDs, element IDs, and empty aria-label is unchanged", async () => {
  const driver = new PlaywrightWebDriver();
  await driver.launch({ id: "settle-prefix-priority", launchUri: "about:blank" });

  try {
    const page = driver.getPage();
    await page.setContent('<div tabindex="0" data-tv-id="stable" id="element-id" aria-label="label">text</div>');
    const element = page.locator("div");
    await element.focus();

    expect((await readSettleBaseline(page)).focusKey).toBe("stable");
    await element.evaluate((node) => node.removeAttribute("data-tv-id"));
    expect((await readSettleBaseline(page)).focusKey).toBe("element-id");
    await element.evaluate((node) => node.removeAttribute("id"));
    expect((await readSettleBaseline(page)).focusKey).toBe("DIV:label");
    await element.evaluate((node) => node.setAttribute("aria-label", ""));
    expect((await readSettleBaseline(page)).focusKey).toBe("DIV:");
    await element.evaluate((node) => node.removeAttribute("aria-label"));
    expect((await readSettleBaseline(page)).focusKey).toBe("DIV:text");
  } finally {
    await driver.close();
  }
});
