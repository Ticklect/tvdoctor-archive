# Independent keyboard reliability reproductions

These are three independent, controlled local-browser surfaces, not public
websites or accounts. The integration tests in
`packages/cli/test/playwright-test-export.test.ts` serve the HTML from an
ephemeral loopback HTTP server and use real Chromium keyboard input.

| Surface | Broken state | Correct/review comparison |
| --- | --- | --- |
| Docs portal | Tab leaks out after a delayed task; original modal is replaced after Tab | Focus stays in the original modal; a hidden duplicate is not an active modal |
| Docs portal | Visible but aria-hidden dialog decoy; non-modal native `<dialog open>` | Both must fail closed, not be treated as genuine active modal coverage |
| Project board | Tab and Shift+Tab trap; async DOM replacement removes focused control | Natural sequential focus moves in each direction; replacement restores focus |
| Account drawer | Escape/Enter dismissals leave focus unreturned | Escape/Enter return focus to the opener |
| Docs portal | Arrow-key replay can alter a focused number input | Generated replay refuses editable-control keyboard mutation |

The existing exporter cannot prove a generic keyboard trap, Enter/Escape focus
restoration or async focus loss from the portable V1 transition schema. Those
remain **REVIEW-only**; no unverified deterministic Playwright assertions are
generated. The exported modal assertion requires an actual visible active
modal, its original DOM identity, and sustained focus containment over a
bounded settling window.

The broken portal delayed-leak case was verified **before** the exporter
correction: a generated Playwright test returned exit 0 (false pass) because
its first focus-containment poll succeeded before the 120 ms timer fired.
After correction it fails; fixed and hidden-template cases pass, while
replacement and deceptive-dialog cases fail closed.

These fixtures deliberately avoid credential submission, actual payment,
purchase or mutation endpoints. Do not generalise fixture success to full
coverage of arbitrary websites.
