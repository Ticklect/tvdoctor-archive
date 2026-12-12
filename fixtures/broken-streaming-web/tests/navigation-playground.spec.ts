import { expect, test } from "@playwright/test";

test.describe("navigation playground — intentionally broken example", () => {
  test("Tab escapes an open modal onto a background control", async ({ page }) => {
    await page.goto("/navigation-playground.html");
    const dialog = page.getByRole("dialog", { name: "There’s more to discover." });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#dialog-close")).toBeFocused();

    await page.keyboard.press("Tab");

    await expect(page.locator("#open-dialog")).toBeFocused();
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  test("mobile cards overflow the document at a narrow viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/navigation-playground.html");
    const width = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(width.document).toBeGreaterThan(width.viewport);
  });
});

test.describe("navigation playground — repaired example", () => {
  test("Tab and Shift+Tab stay in an open modal and Escape restores background focus", async ({ page }) => {
    await page.goto("/navigation-playground.html?fixed=1");
    const dialog = page.getByRole("dialog", { name: "There’s more to discover." });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#app-shell")).toHaveAttribute("inert", "");
    await expect(page.locator("#dialog-close")).toBeFocused();

    await page.keyboard.press("Tab");
    await expect(page.locator("#dialog-play")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#dialog-close")).toBeFocused();
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#app-shell")).not.toHaveAttribute("inert", "");
    await expect(page.locator("#open-dialog")).toBeFocused();
  });

  test("mobile rail scrolls inside its container without overflowing the page", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/navigation-playground.html?fixed=1");
    const metrics = await page.evaluate(() => {
      const rail = document.querySelector(".poster-scroller");
      if (!(rail instanceof HTMLElement)) throw new Error("Missing demo poster rail");
      return {
        document: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        railContent: rail.scrollWidth,
        railViewport: rail.clientWidth,
      };
    });
    expect(metrics.document).toBeLessThanOrEqual(metrics.viewport);
    expect(metrics.railContent).toBeGreaterThan(metrics.railViewport);
  });
});
