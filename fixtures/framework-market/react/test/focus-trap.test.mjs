/* global URL */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { trapRepairedInvoiceTab } from "../src/focus-trap.mjs";

function fixtureEvent(key = "Tab", shiftKey = false) {
  let prevented = 0;
  const event = { key, shiftKey, preventDefault: () => { prevented += 1; } };
  return { event, prevented: () => prevented };
}

function focusButton() {
  let focused = 0;
  const button = { focus: () => { focused += 1; } };
  return { button, focused: () => focused };
}

test("a repaired invoice keeps forward and backward Tab on the sole modal button", () => {
  for (const shiftKey of [false, true]) {
    const { event, prevented } = fixtureEvent("Tab", shiftKey);
    const { button, focused } = focusButton();
    assert.equal(trapRepairedInvoiceTab(event, "/app/invoices", true, button, button), true);
    assert.equal(prevented(), 1);
    assert.equal(focused(), 1);
  }
});

test("the original broken invoice deliberately allows focus to escape", () => {
  const { event, prevented } = fixtureEvent();
  const { button, focused } = focusButton();
  assert.equal(trapRepairedInvoiceTab(event, "/app/invoices", false, button, button), false);
  assert.equal(prevented(), 0);
  assert.equal(focused(), 0);
});

test("settings regression and unrelated keys cannot be accidentally repaired", () => {
  for (const [key, route] of [["Tab", "/app/settings"], ["Escape", "/app/invoices"],
    ["Enter", "/app/invoices"]]) {
    const { event, prevented } = fixtureEvent(key);
    const { button, focused } = focusButton();
    assert.equal(trapRepairedInvoiceTab(event, route, true, button, button), false);
    assert.equal(prevented(), 0);
    assert.equal(focused(), 0);
  }
});

test("no modal button or focus outside the dialog cannot be claimed as trapped", () => {
  const { event, prevented } = fixtureEvent();
  const { button, focused } = focusButton();
  assert.equal(trapRepairedInvoiceTab(event, "/app/invoices", true, null, button), false);
  assert.equal(trapRepairedInvoiceTab(event, "/app/invoices", true, button, {}), false);
  assert.equal(prevented(), 0);
  assert.equal(focused(), 0);
});

test("React JSX attaches one stable ref to the button and invokes the tested handler", async () => {
  const jsx = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");
  assert.match(jsx, /trapRepairedInvoiceTab\(event, route, scenario\?\.invoiceRepaired,\s*focusButton\.current, document\.activeElement\)/u);
  assert.match(jsx, /<button type="button" ref=\{focusButton\}>/u);
  assert.doesNotMatch(jsx, /<section[^>]*ref=\{focusButton\}/u);
  assert.doesNotMatch(jsx, /querySelector\(["']button["']\)/u);
  assert.doesNotMatch(jsx, /ref=\{\(node\)/u);
});
