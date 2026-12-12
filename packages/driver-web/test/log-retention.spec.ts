import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "../src/index.js";

test("bounded log ring preserves chronological reads and reset/launch loss accounting", async () => {
  const driver = new PlaywrightWebDriver({ maxLogEntries: 3 });
  try {
    await driver.launch({ id: "log-retention-regression", launchUri: "about:blank" });
    await driver.getPage().evaluate(() => {
      for (let index = 0; index < 5; index += 1) console.info(`retained-${index}`);
    });
    await expect.poll(async () => (await driver.getLogs()).at(-1)?.message).toBe("retained-4");

    const overflow = await driver.getLogSnapshot();
    expect(overflow.logs.map((entry) => entry.message)).toEqual(["retained-2", "retained-3", "retained-4"]);
    expect(overflow.droppedEntries).toBe(2);
    expect(await driver.getLogs()).toEqual(overflow.logs);

    await driver.reset("reload");
    expect(await driver.getLogSnapshot()).toEqual({ logs: [], droppedEntries: 5 });

    await driver.launch({ id: "log-retention-relaunch", launchUri: "about:blank" });
    expect(await driver.getLogSnapshot()).toEqual({ logs: [], droppedEntries: 0 });
  } finally {
    await driver.close();
  }
});
