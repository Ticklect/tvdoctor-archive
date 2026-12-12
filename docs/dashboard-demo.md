# UIProof audits its own dashboard

We connected a local MCP client to the built server over stdio and tested the
dashboard served by `npm run uiproof -- ui`. This was a self-test of a running
application. The dashboard had no seeded defects.

## What the agent found

The first responsive scan flagged **Copy agent prompt** at 768 × 1024.
Three of five sampled points hit the panel below it. The finding was marked
for review, so we checked the control in Chromium before editing the page.

The prompt section was collapsed. Chromium still returned a rectangle for the
button, even though the button was hidden. The panel underneath was behaving
correctly. We fixed UIProof's visibility check and repeated the scan against
the unchanged page. The warning disappeared. A separate regression test opens
the section and covers the button to confirm real obstructions still register.

| Check | Observed result |
| --- | --- |
| Responsive, one page | Completed at 390 × 844, 768 × 1024 and 1280 × 720. No warnings after the scanner fix. |
| Keyboard, same page | Partial. The depth limit stopped exploration after 40 inputs, 12 focus states and 22 transitions. |

The keyboard scan found no issues on the paths it tested. The number of
remaining actions was unavailable. This run cannot establish full coverage.

## Repeat the check

Follow the [MCP setup guide](mcp-server.md), then run `npm run tvdoctor -- ui`
from the checkout. Give your agent the following prompt with the printed URL.

> I authorize testing my local dashboard at [URL]. Call tvdoctor_responsive
> with max_pages 1 and authorized true. Read tvdoctor_findings with the returned
> scan_id and wait_ms 15000. Repeat the read while pending. Inspect
> tvdoctor_responsive_index for viewport coverage. Then call tvdoctor_scan on
> the same URL with authorized true, input keyboard, max_actions 300,
> max_duration_ms 90000 and screenshots false. Read its findings the same way.
> Report observed issues, review leads and anything left untested. Do not
> change the app based on a geometry warning alone.
