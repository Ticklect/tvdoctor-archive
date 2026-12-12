# Browser navigation playground (source checkout)

The **Northstar Play navigation playground** is a local, self-contained streaming-style page with two controlled variants. It gives developers a visually inspectable way to reproduce a keyboard-focus defect and a mobile overflow problem. The issues are **deliberately seeded**; this fixture does not measure detection accuracy on third-party applications.

| Variant | URL | Observable behaviour |
| --- | --- | --- |
| Seeded defects | /navigation-playground.html | An open modal allows the first Tab from **Maybe later** to move focus to the **Explore picks** button behind it, while the dialog stays open. On a 390px-wide viewport, the poster row makes the document horizontally overflow. |
| Repaired example | /navigation-playground.html?fixed=1 | With the modal open, background controls are inert; Tab from the last modal control wraps to its first control and Shift+Tab wraps back. The mobile poster row scrolls inside its own container without making the document wider than the viewport. |

Both pages use the same code, visual structure and controlled content. The URL switches the behaviour. Each variant starts with the dialog open and **Maybe later** focused, making the keyboard escape reproducible without a preliminary click. The UI labels its mode explicitly.

## Run locally

Use a Node 22.13+ or 24 checkout with workspace dependencies installed. From the repository root:

~~~sh
npm ci
npm run dev --workspace @tvdoctor/broken-streaming-web
~~~

Vite prints the local port (normally 5173 if free). Open:

- http://127.0.0.1:5173/navigation-playground.html
- http://127.0.0.1:5173/navigation-playground.html?fixed=1

On the seeded page, press Tab once. The keyboard focus outline should land on **Explore picks** behind the still-open modal. On the repaired page, the same key press moves focus to **Browse the collection** inside the modal. Press Shift+Tab to wrap back. Set browser responsive mode to 390 × 844 and compare whether the entire page scrolls horizontally or only the poster row.

Run the independent Playwright fixture assertions from the repository root:

~~~sh
npm test --workspace @tvdoctor/broken-streaming-web -- tests/navigation-playground.spec.ts
~~~

The tests check actual DOM focus after keyboard events, continued dialog visibility and document/viewport width at a specified mobile viewport. These are fixture contracts, not proof that an audit has found either issue.

## Scan keyboard focus with UIProof

The --input keyboard option exists in the **current source checkout** but is not part of the published v0.1.0 Windows ZIP. Build the CLI and install its matching Chromium runtime first:

~~~sh
npm run build
npm run uiproof -- setup
npm run uiproof -- scan --help
~~~

Leave Vite running and, in another terminal at the repo root, scan the intentionally broken variant:

~~~sh
npm run uiproof -- scan http://127.0.0.1:5173/navigation-playground.html --input keyboard --mode quick
~~~

Compare with the repaired variant:

~~~sh
npm run uiproof -- scan "http://127.0.0.1:5173/navigation-playground.html?fixed=1" --input keyboard --mode quick
~~~

Open each generated report and inspect observed focus transitions, evidence, action count, termination reason and any remaining frontier. The page is arranged so a modal focus escape is immediately reachable, but an audit finding must still be backed by observed evidence. **Do not interpret zero findings in a partial scan as a clean result.**

The separate mobile overflow defect is covered by Playwright browser-width assertions and manual responsive inspection. **Keyboard navigation scanning does not currently establish responsive layout correctness.** The TV remote/D-pad mode also has a different contract; do not use this playground to claim remote navigation detection coverage.

See [keyboard mode](keyboard-navigation.md), [fixture guidance](fixtures.md) and [benchmarking](BENCHMARKING.md) for coverage limits and the difference between controlled fixtures and real applications.
