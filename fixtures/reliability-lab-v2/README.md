# Reliability lab v2: heterogeneous local UI scenarios

This lab provides **four new** browser applications, independent of reliability-lab v1. Each is a realistic but entirely synthetic, self-contained client-side application with broken and repaired variants. The HTTP server binds only to 127.0.0.1 and accepts only GET/HEAD. No account sign-in, requests to external origins, purchases, server-side write endpoints or form submissions exist. These are controlled fixture measurements, not production coverage claims.

| Scenario | Broken target | Repaired target | Known browser-ground-truth defects |
| --- | --- | --- | --- |
| Knowledge workspace | /knowledge | /knowledge-fixed | Nested topic tree reports expanded after collapsing; /knowledge/dialog leaks keyboard modal focus and fails Escape focus restoration. Hash routes #guide/start, #guide/advanced, #policy support browser Back |
| Kanban/team inbox | /inbox | /inbox-fixed | Optimistic 180ms filter update destroys the focused control; /inbox/dialog loses focus on Escape and allows Tab escape |
| Event discovery | /events | /events-fixed | At 390px, the sticky filter drawer extends past the viewport, and its sticky action obscures the last label inside a nested scroll. The repaired drawer fits and contains overscroll |
| Admin data explorer | /explorer | /explorer-fixed | Nested menu keeps aria-expanded=true when collapsed; History API Back leaves a stale heading. /explorer/dialog tests modal focus. Explicit /explorer/delete is a *blocked* unsafe-navigation canary |

Use the queryless **-fixed** variants with SPA discovery. Nested paths such as /explorer/reports, /explorer/teams, /knowledge/dialog, /inbox/dialog and /events/drawer (also -fixed) resolve to the same entry document. All links intended for navigation use local History API or hash navigation. The unsafe canary has no server handler and must never be activated by scanners.

## Start and test

From the repository root with workspace dependencies installed:

~~~sh
node fixtures/reliability-lab-v2/server.mjs
~~~

The server defaults to http://127.0.0.1:4191. Override TVDOCTOR_LAB_V2_PORT if the port is busy. Available readiness/traffic endpoints: /health, /metrics. Metrics include local request path and method/path counts, total non-GET attempts, and GET requests to action-like or destructive route names. No server-side write endpoints exist.

Browser ground truth:

~~~sh
npx playwright test --config fixtures/reliability-lab-v2/playwright.config.mjs
~~~

The tests operate real Chromium on both variants: inspect modal focus after Tab/Escape, menu semantic expanded state, hash and History API navigation, Back correctness, async focus restoration, nested-scroll placement, mobile overflow, and successful in-memory filtering. Tests assert no form submission and server mutation traffic.

### Independent follow-up challenges and numerical baseline

These routes are **additional controlled entry points**; original root pages and their defects remain available:

| Scenario | Broken deep state | Repaired deep state | Browser oracle |
| --- | --- | --- | --- |
| Scrolled event filter | /events/scroll-end | /events-fixed/scroll-end | On load, the inner drawer and main document scroll to show the final option. Check actual elementFromPoint hit interception, overlap area and document overflow at 390px |
| Isolated nested scroll | /events/scroll-clean | /events-fixed/scroll-clean | Same obstruction without document overflow on either variant. The broken CTA covers the final radio input's browser hit target, repaired is unobstructed |
| Optimistic inbox SPA | /inbox/journey | /inbox-fixed/journey | Open Browse folders, navigate to /journey/team, then browser Back; the broken heading stays on Team inbox while the URL returns to /journey |
| Event filtering SPA | /events/journey | /events-fixed/journey | Same-document nested Browse folders navigation to /journey/music, then browser Back; broken heading remains Music events, repaired heading returns to All activity |
| Isolated browser Back | /explorer/back-state, /explorer/back-state/reports | Matching -fixed routes | Each page has exactly one directly visible safe anchor to the other: **Review reports** or **Records overview**. After 140ms forward settle, browser Back restores the initial URL; the broken heading/status/view-state retain the *forward* page after 250ms in **either direction**, while repaired handles popstate with a 90ms render back to the initial view |
| Nested and interrupted Back | /explorer/nested-history → /explorer/nested-history/projects → /explorer/nested-history/projects/report | Identical -fixed nested paths | Two nested safe History API pushes, then real sequential Back or an interrupted second Back (75ms after the first, before 680ms project restoration). Broken leaves/stale-paints **Product team** on the root URL; fixed cancels the pending restoration and correctly shows **Workspaces overview**. The report also links directly to root, providing a third eligible safe History API forward edge for deferred-frontier accounting |

To produce a **numeric ground-truth JSON** against a real Chromium instance (one reused browser, free-port loopback server, no external network) run:

~~~sh
node fixtures/reliability-lab-v2/browser-baseline.mjs
~~~

The generated ignored .results/ground-truth-*/browser-ground-truth.json includes fixture file SHA-256 digests, **390px, 768px and 1280px** viewport measurements, the exact input bounds and element at each radio input's centre, inner scroll maximum/position, overflow, button/option overlap, **both Back-state navigation directions plus nested sequential/interrupted Back** with heading, URL, view state, history length, document identity, observed popstate timings, origin and settle delays, plus local method-specific GET/non-GET / dangerous GET counters. The script checks its mobile and History oracle conditions before writing success and records tablet/desktop geometry independently. It does **not** infer what a scanner has seen.

### Screenshot/video proof versus actual browser Back

SPA Back issues must not reuse screenshots or replay clips from an unrelated keyboard or forward-click finding. Independent ground-truth visual evidence is generated using one real Chromium instance with **actual browser page.goBack() operations**:

~~~sh
node fixtures/reliability-lab-v2/visual-back-proof.mjs
~~~

The ignored .results/visual-back-*/visual-provenance.json indexes **four** controlled nested journeys (broken/fixed × sequential/interrupted), stage-by-stage 1280×720 browser screenshots (20 total), and two short WebM videos for the interrupted cases. Screenshot/video assets are only from this synthetic localhost fixture; every PNG and video is checked for signature, nontrivial byte length and SHA-256. Each stage records its URL pathname, heading, status, view state, document sentinel and actual observed popstate events. The interrupted journeys record two consecutive Back events before the pending 680ms project restoration and show the broken/fixed outcomes after settling. Origin, browser method restrictions and zero GETs to pushed document routes are asserted.

**Evidence boundary:** Playwright videos show page content, **not the browser's address bar**; URL and genuine Back provenance come from the recorded browser events and observations, not from the video pixels alone. A screenshot after Back does not itself establish that Back occurred. This independent fixture evidence is **not a scanner issue attachment** and may not be passed off as one.

The fixture also contains two spoof-resistance Chromium assertions (broken/fixed). They deliberately replace the page's JavaScript history.back method with a no-op that increments a counter, then call the browser-owned Playwright page.goBack operation. Both observed real popstate and restored URLs, while the overridden method counter remained zero. This proves the *fixture browser oracle*, not necessarily a different scanner version, uses real browser Back rather than an app-controllable JavaScript history.back or a forward replay.

After a separate stable source build that generates issue-specific Back screenshots, validate that scanner evidence independently with:

~~~sh
node fixtures/reliability-lab-v2/verify-scanner-back-evidence.mjs fixtures/reliability-lab-v2/.results/<new-scan-folder>/summary.json
~~~

The fixture-side verifier checks each actual spa.history-back-stale-view finding's optional Back screenshot metadata, safe relative path inside the SPA report, PNG signature and dimensions, exact file bytes/SHA-256, heuristic/review status, repeated Back evidence and absence of repaired-variant findings. It deliberately rejects the older Back matrix lacking scanner-owned screenshots. **It does not identify text from image pixels or establish that a human reviewed the captured viewport.** Visual screenshot inspection and actual browser-Back provenance remain separate checks.

For screenshot optout, use the fixture runner option --spa-screenshots off (source CLI flag --no-spa-screenshots) on a broken SPA entry, then run the same verifier with --expect-no-screenshots. The optout check demands a witnessed Back issue but no screenshot metadata or Back PNG file. The successful screenshot and optout matrix locations, matching compiled SHA, exact verified PNG digest, deferred coverage and safety counts are documented in [BENCHMARK.md](./BENCHMARK.md). Do not rerun the already successful four-cell matrix unless source changes justify it.

## Invoke source UIProof scanners

Build the source checkout CLI, then run scoped benchmark subsets. The runner starts a local server on a free port, calls the real compiled CLI for SPA, keyboard or responsive, saves bounded JSON and summary artifacts under .results/ (gitignored), and closes the server.

~~~sh
npm run build:packages
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps knowledge,explorer --variants both --scanners spa
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps knowledge,inbox,explorer --variants both --scanners keyboard
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps events --variants both --scanners responsive
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps events --variants both --scanners responsive --entry scroll-end --repeat 2
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps events --variants both --scanners responsive --entry scroll-clean --repeat 2
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps inbox,events --variants both --scanners spa --entry journey
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps explorer --variants both --scanners spa --entry back-state --repeat 2
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps explorer --variants both --scanners spa --entry nested-history --repeat 2
~~~

Options: --apps knowledge,inbox,events,explorer; --scanners spa,keyboard,responsive; --variants broken,fixed; --entry root|journey|back-state|nested-history|scroll-end|scroll-clean; --repeat 1..3. Default runs all app/scanner/variant pairs once against root. Journey entry is restricted to inbox/events, back-state and nested-history to explorer, and both scroll states to events. Repeats use fresh source scanner invocations and report paths, making drift and reproducibility measurable.

The summary retains total states and observed SPA transitions, checkpoint drift, action/replay counts, deferred frontier size and reasons, blocked unsafe requests, skipped candidates, raw findings and confidence, and localhost GET/non-GET counts. It also hashes the compiled CLI scanner modules before the run and after each case: sameCompiledSource=false means the source binary changed mid-benchmark and that case must be rerun after stabilization.

Fixed-variant findings are *candidate* false positives; a missed expected rule in an incomplete scan remains *unverified* unless the relevant route and action were actually reached. SPA discovery does not test arbitrary data-filter buttons and does not exhaustively test browser Back: it probes **at most two eligible same-document History.pushState transitions with distinct headings** after a safely observed forward path. Arbitrary browser Back paths are not explored without that prerequisite; incomplete or unstable restoration is deferred rather than promoted to a finding. Mobile geometry findings are review leads even if these Playwright tests independently reproduce a corresponding defect. In particular, a responsive scan that reports geometryPairsChecked=0 cannot be credited with inspecting a deeply scrolled geometry pair based solely on a separate document overflow finding.

Verified controlled baseline counts and fixed-source comparisons are in [BENCHMARK.md](./BENCHMARK.md). Reports under .results/ are ignored and may not be present in another checkout until the commands above have been run locally.
