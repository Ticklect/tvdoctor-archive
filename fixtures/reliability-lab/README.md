# UIProof reliability lab

Three independent, realistic but **controlled local** browser applications exercise actual keyboard, responsive and experimental SPA scanners. All labels and records are fictional. Nothing is purchased, submitted, sent, saved to a remote service or authenticated.

| App | Broken default | Repaired variant | Deterministic scanner URLs |
| --- | --- | --- | --- |
| Pulse Analytics dashboard | Nested menu remains incorrectly reported as expanded when hidden; Tab escapes a still-open modal | ARIA expanded state follows menu visibility; modal traps focus and background is inert | /dashboard, /dashboard/dialog, /dashboard/insights, /dashboard/team |
| Atelier Goods catalogue | Mobile product grid exceeds document width; product-detail dialog leaks Tab focus | Mobile grid fits viewport; modal contains focus | /catalog, /catalog/product-1 |
| Orbit project board | At 390px, the tips button overlays the Urgent filter; delayed task filtering destroys the focused filter button | Controls do not intersect and keyboard focus survives a simulated asynchronous update | /board, /board/activity |

Each path also has a repaired alias by adding **-fixed to the first segment**: /dashboard-fixed, /dashboard-fixed/dialog, /catalog-fixed, /catalog-fixed/product-1, /board-fixed, /board-fixed/activity. The alternative aliases /dashboard/fixed, /catalog/fixed, /board/fixed and query parameter ?fixed=1 are available for human inspection. Use the queryless -fixed aliases with the experimental SPA scanner because it blocks query-bearing scan targets.

The dashboard and project board use client-side History API navigation and browser Back restoration, and the dashboard supports a nested menu, modal dialogs and distinct visible routes. The catalogue filters products in memory and opens only simulated detail views. The board updates filtered task records after a deterministic 120ms delay.

## Start a disposable local server

From the repository root, with the current project dependencies and Playwright Chromium installed:

~~~sh
node fixtures/reliability-lab/server.mjs
~~~

The standalone HTTP server listens on 127.0.0.1:4187 by default. Override TVDOCTOR_LAB_PORT to choose another port. /health returns a JSON readiness indicator. The server returns its app shell for every declared nested application route.

## Run Chromium browser contracts

~~~sh
npx playwright test --config fixtures/reliability-lab/playwright.config.mjs
~~~

Tests start their own loopback server and verify actual Tab/Escape focus behaviour, modal visibility, History API route continuity, browser Back navigation, menu state, responsive document width, geometric control overlap, asynchronous focus loss, and product details that have no purchase action. They check each broken/fixed pair.

## Test with actual UIProof scanners

Build the source CLI first:

~~~sh
npm run build:packages
~~~

The runner starts a free-port local server, invokes the built UIProof CLI as a child process with bounded mode, captures reports within .results/, and shuts the server down. It never calls mocks.

~~~sh
node fixtures/reliability-lab/scanner-runner.mjs --scenario catalog --variant both --scanners responsive
node fixtures/reliability-lab/scanner-runner.mjs --scenario dashboard --variant both --scanners spa,keyboard
node fixtures/reliability-lab/scanner-runner.mjs --scenario board --variant both --scanners responsive,spa
~~~

Use comma-separated dashboard,catalog,board with --scenario, broken|fixed|both with --variant and spa,responsive,keyboard with --scanners. Omitting arguments runs all scenarios, variants and scanner families. Scanner reports plus a machine-readable audit-summary.json index are saved in an ignored time-stamped .results/scanner-... directory.

The spa selector invokes **site --spa --input keyboard**: this performs a bounded static link scan plus a separately bounded SPA journey scan, which writes spa/spa-journey.json. The responsive selector invokes **responsive** at mobile (390px), tablet (768px) and desktop (1280px). Keyboard uses **scan --input keyboard**, opening /dashboard/dialog or /catalog/product-1 initially so modal focus escape is directly observable.

For both baseline and repaired scans, use `--capture-comparison-evidence` to retain all three first-route screenshots (including otherwise clean viewports). To create a responsive side-by-side browser report once both catalogue variants have been scanned, run:

~~~sh
npm run uiproof -- responsive compare BEFORE_REPORT_DIR AFTER_REPORT_DIR --output NEW_OUTPUT_DIR
~~~

Any scanner exit code 3 and status partial must retain its termination reason and deferred work. A detected responsive finding remains **heuristic / review required**, even where direct browser tests prove a defect in this specific fixture. Lack of an expected issue during partial coverage is not automatically a miss; findings on fixed variants need direct review before classification as false positives. This lab is controlled synthetic evidence, not a production recall or accessibility certification benchmark.
