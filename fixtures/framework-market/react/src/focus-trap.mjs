/**
 * A deliberately minimal repaired modal for the framework market fixture.
 * Its only focusable descendant is the review button: keep both forward and
 * reverse Tab on that button while the repaired invoice dialog is open.
 *
 * This is separate from React's ref wiring so the keyboard behavior can be
 * verified in Node without launching Chromium or changing browser globals.
 */
export function trapRepairedInvoiceTab(event, route, repaired, button, activeElement) {
  if (event.key !== "Tab" || route !== "/app/invoices" || repaired !== true
    || button == null || activeElement !== button) return false;
  event.preventDefault();
  button.focus();
  return true;
}
