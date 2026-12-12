/* global document, window, innerWidth */
import { expect, test } from "@playwright/test";

const base = (app, fixed) => "/" + app + (fixed ? "-fixed" : "");

test("dashboard: client routing, nested menu, and back navigation are actual state changes", async ({ page }) => {
  await page.goto("/dashboard");
  await page.evaluate(() => { window.__testDocumentContinuity = { id: "same-document" }; });
  await expect(page.getByRole("heading", { name: "The big picture" })).toBeVisible();
  await page.getByRole("link", { name: "Insights", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/insights$/u);
  await expect(page.getByRole("heading", { name: "Audience insights" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__testDocumentContinuity?.id)).toBe("same-document");
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("menu", { name: "More analytics destinations" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Team dashboard" }).click();
  await expect(page).toHaveURL(/\/dashboard\/team$/u);
  await expect(page.getByRole("heading", { name: "Team overview" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Audience insights" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__testDocumentContinuity?.id)).toBe("same-document");
});

for (const fixed of [false, true]) {
  test("dashboard " + (fixed ? "fixed" : "broken") + ": menu expanded state matches actual visibility only when repaired", async ({ page }) => {
    await page.goto(base("dashboard", fixed));
    const toggle = page.getByRole("button", { name: "Open menu" });
    const menu = page.getByRole("menu");
    await toggle.click();
    await expect(menu).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    await expect(menu).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", fixed ? "false" : "true");
  });

  test("dashboard " + (fixed ? "fixed" : "broken") + ": modal Tab focus containment", async ({ page }) => {
    await page.goto(base("dashboard", fixed) + "/dialog");
    const dialog = page.getByRole("dialog", { name: "Review this week" });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#dialog-close")).toBeFocused();
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(fixed);
    await expect(dialog).toBeVisible();
    if (fixed) await expect(page.locator("#dialog-secondary")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#open-dialog")).toBeFocused();
  });

  test("catalogue " + (fixed ? "fixed" : "broken") + ": mobile document width", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base("catalog", fixed));
    const sizes = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    expect(sizes[0] > sizes[1]).toBe(!fixed);
    await expect(page.locator(".product")).toHaveCount(6);
  });

  test("catalogue " + (fixed ? "fixed" : "broken") + ": simulated details contain no purchase flow", async ({ page }) => {
    await page.goto(base("catalog", fixed));
    await page.getByRole("button", { name: "Audio" }).click();
    await expect(page.locator(".product")).toHaveCount(2);
    await page.locator(".product").first().getByRole("button", { name: "View details" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect((await dialog.innerText()).toLowerCase()).not.toMatch(/(?:checkout|add to cart|place order)/u);
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(fixed);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator(".product").first().getByRole("button", { name: "View details" })).toBeFocused();
  });

  test("board " + (fixed ? "fixed" : "broken") + ": asynchronous filtering preserves focus only when repaired", async ({ page }) => {
    await page.goto(base("board", fixed));
    const urgent = page.getByRole("button", { name: "Urgent" });
    await urgent.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#board-status")).toContainText("Showing Urgent tasks · data ready");
    await expect(page.locator(".task")).toHaveCount(2);
    expect(await urgent.evaluate((node) => document.activeElement === node)).toBe(fixed);
  });

  test("board " + (fixed ? "fixed" : "broken") + ": narrow viewport control overlap", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base("board", fixed));
    const result = await page.evaluate(() => {
      const a = document.querySelector('[data-filter="Urgent"]').getBoundingClientRect();
      const b = document.querySelector("#board-help").getBoundingClientRect();
      const overlapX = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const overlapY = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      return overlapX * overlapY;
    });
    expect(result > 0).toBe(!fixed);
  });
}

test("board: activity route updates same document and returns through browser Back", async ({ page }) => {
  await page.goto("/board");
  await page.evaluate(() => { window.__routeMarker = 41; });
  await page.getByRole("link", { name: "Team activity" }).click();
  await expect(page).toHaveURL(/\/board\/activity$/u);
  await expect(page.getByRole("heading", { name: "Team activity" })).toBeVisible();
  expect(await page.evaluate(() => window.__routeMarker)).toBe(41);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "The launch board" })).toBeVisible();
});
