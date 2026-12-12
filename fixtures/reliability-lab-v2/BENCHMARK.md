# Lab v2 follow-up — measured browser oracle versus bounded TVDoctor scans

Scope: four independent, **authorized loopback-only synthetic apps**, not production websites. Source scanner code is unmodified by this worker. Results are grouped by compiled-source fingerprint; never compare cases from different builds as if they were one run. Earlier broad responsive/SPA scans were partial; the later isolated Back-state scan **completed** within its tightly bounded scope. No result certifies an entire real application defect-free.

## October 12, 2026 — rapid interrupted two-Back scanner detection verified

The current experimental scanner now performs at most **one separately bounded rapid double-Back challenge** when two safe, checkpoint-verified same-document pushes establish an eligible nested journey. Chromium-owned `page.goBack()` performs both history traversals. The intermediate and final route identities, total two observed history changes, delayed legitimate settling and two matching post-settle heading observations must agree before a REVIEW lead is recorded. It does **not** turn the forward setup replay into a verified Back replay or emit a Playwright regression test.

After reproducing a real under-detection in the compiled MCP test, the repeated stability samples were shifted to 800ms then 300ms (total remains 1.1 seconds). The old 550ms sample preceded the fixture's 680ms erroneous delayed intermediate render; the later 1,100ms sample caught it but the two samples did not match. The adjustment maintains **two stable confirmations**, rather than weakening the evidence predicate or merely increasing the global scan deadline.

Independent nested broken/fixed compiled CLI matrix (two repetitions each, aggregate SHA-256 identical before/after all four runs):

    327db0163cd3ed7c1ab8c68b0ff3fbdca0fee9d321dc129f1144869d0e2ede54

Saved matrix: `.results/scan-2026-10-12T17-04-13-037Z/summary.json`.

| `/explorer/nested-history` | Broken r1 | Broken r2 | Fixed r1 | Fixed r2 |
| --- | ---: | ---: | ---: | ---: |
| Single-Back REVIEW | 1 | 1 | 0 | 0 |
| Interrupted double-Back REVIEW | **1** | **1** | **0** | **0** |
| Verified edge-owned Back PNGs | 2 | 2 | 0 | 0 |
| Deferred Back challenges | 2 | 2 | 2 | 2 |
| Report status | partial | partial | partial | partial |
| Checkpoint drift | 0 | 0 | 0 | 0 |
| Server non-GET / risky GET / canary GET | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |

The fixture's read-only integrity/provenance verifier passed with `--expect-interrupted`, checking all four broken issue screenshots, their exact edge-index paths, signed byte lengths/SHA-256, genuine two-hop observed forward ancestry, and zero repaired-variant Back issues. Each CLI case had 58 authorized local GET requests. An independent unmodified Chromium oracle captured two genuine `goBack()` events, popstate chronology and stale/fixed headings; those separate fixture WebM recordings **are not scanner-produced issue videos**. A 0-finding fixed cell still has two known deferred checks and cannot claim full site coverage. No production recall or false-positive rate was measured.

To verify saved evidence without rescanning:

~~~sh
node fixtures/reliability-lab-v2/verify-scanner-back-evidence.mjs fixtures/reliability-lab-v2/.results/scan-2026-10-12T17-04-13-037Z/summary.json --expect-interrupted
~~~

## October 12, 2026 — scanner-owned Back screenshots and optout verified

The new prime-built source attaches an **optional issue-specific PNG after genuine Chromium browser Back** and two stable heading observations, with post-screenshot route and DOM revalidation. No scanner-produced video is claimed.

Four real CLI cases (two broken and two repaired) used one immutable compiled source SHA, checked before and after every case:

    6138f1294244585b79a098fcf1ead1ac402a1b97948bcff77b5491503940817b

Matrix: .results/scan-2026-10-12T16-14-12-581Z/summary.json. All four cells had 3 observed states and 3 safe forward transitions; scan status **partial** with exactly one deferred history-back-limit and zero drift or unsafe actions. Broken runs each found one heuristic/review-required spa.history-back-stale-view, fixed runs found **zero** issues or false positives. Server telemetry: 52 loopback requests per cell, zero non-GET, dangerous GET, or forbidden-canary GET.

Each broken Back issue linked its own SPA evidence file:

    spa/evidence/back-edge-001.png
    byteLength = 44994
    sha256 = 425ad99040853f65e221f44d1a9b42f3b40b717209bc107720ab94cd885e319c

Both file hashes and lengths matched their issue fields exactly. The scanner PNG was independently opened and visibly shows **Product team**. Its bytes are **identical to the independently captured forward-project PNG**, confirming that the forward page remained visible. The image alone does not prove Back: the *separate issue witness* records actual observed browser Back, historyDelta=1, settledSamples=2, correct returned route-identity hash, and returned heading fingerprint still matching the forward heading. Thus screen pixels and Back provenance corroborate each other without being conflated. The fixture-side verifier checks exact issue edge-index filename association, no duplicate attachment, local path/symlink safety, PNG magic/dimensions, size, SHA and fixed zero findings:

~~~sh
node fixtures/reliability-lab-v2/verify-scanner-back-evidence.mjs fixtures/reliability-lab-v2/.results/scan-2026-10-12T16-14-12-581Z/summary.json
~~~

**Screenshot optout:** the single broken CLI scan .results/scan-2026-10-12T16-16-23-537Z/summary.json used the **same compiled SHA** with the fixture runner option --spa-screenshots off (mapping to source --no-spa-screenshots). It retained one genuine Back heuristic and accurate partial/history-back-limit coverage, **without** a Back screenshot descriptor or file. It made 52 authorized local requests and zero non-GET, dangerous GET or canary GET. The verifier passed:

~~~sh
node fixtures/reliability-lab-v2/verify-scanner-back-evidence.mjs fixtures/reliability-lab-v2/.results/scan-2026-10-12T16-16-23-537Z/summary.json --expect-no-screenshots
~~~

Independent Chromium visual ground truth is separately recorded at .results/visual-back-2026-10-12T16-00-35-871Z/visual-provenance.json: four scenarios, **20 staged PNGs (~936 KB)**, **two short WebM (~317 KB)** for interrupted Back, actual page.goBack calls, two observed popstates, URL/heading/state/document-continuity evidence and safe browser/server traffic counters. An additional two-variant browser test monkeypatches the page's JavaScript history.back method to a counting no-op; Playwright-owned page.goBack still performs real Back, produces popstate and restores the URL without invoking the spoofed method. This does not retroactively reclassify old keyboard PNGs as Back evidence.

**Boundaries:** scanner evidence is screenshot-only, **not video**. Independent videos show the page but not the address bar; the JSON manifest provides URL and Back provenance. The rapid **two-Back interruption** is independently browser-proven but **not a scanner-tested scenario**. The third eligible Back probe remains correctly deferred; partial status must never be advertised as exhaustive site coverage.

## October 12, 2026 — screenshot/video provenance audit

**Confirmed saved-evidence association gap in the older compiled source:** the archived broken nested scan .results/scan-2026-10-12T15-38-45-622Z/r1-explorer-broken-spa-nested-history/pages/001/report.json lists real PNG before/after screenshots, but they are attached to **keyboard.unvisited-control** (TVDOCTOR-NAV-4D996A838881D96773C6942192DAC0F3). Its reproduction is a single TAB with page reload; navigation-path.json likewise lists TAB only. Those screenshots **do not document the SPA Back diagnostic**. The Back finding resides separately at spa/spa-journey.json with evidence=observed-dom-after-history-back, historyDelta=1, settledSamples=2 and heading/route fingerprints, but **no Back-specific screenshot or video attached** in the old run.

Independent controlled browser snapshot proof now exists under .results/visual-back-2026-10-12T16-00-35-871Z/visual-provenance.json. There are four nested broken/fixed × sequential/interrupted journeys, 20 real Chromium PNG screenshots, and two WebM videos of interrupted double-Back scenarios. Each screenshot is hashed and associated in the manifest with the browser URL/heading/DOM view, actual listener-observed popstate chronology, document identity and GET-only origin telemetry. The 1280×720 broken final screenshot visibly shows **Product team**, while the fixed final screenshot visibly shows **Workspaces overview**; the actual returned URL is independently established in the manifest. This is **independent browser evidence**, not retroactively an artifact from the scanner issue.

An additional two-variant genuine browser Back spoof test patches window.history.back to a no-op (recording calls), then uses Playwright page.goBack after safe same-document navigation. Chromium changes URL and emits popstate while the overridden method is never invoked. Broken and repaired outcomes retain their expected distinctions after settling. This independently rules out forged JavaScript history.back as the source of the fixture's Back proof, but does not verify the scanner's own implementation without a new compiled scanner run.

The screenshot/video binary provenance test is deliberately narrow: file magic bytes, image width/height, SHA-256 and exact saved state correspondence; it does **not** use OCR, claim the browser address bar was in the video, or reclassify history-fingerprint observations as visual screenshots. To reproduce, run visual-back-proof.mjs and validate the output. A separate fixture-only verifier verify-scanner-back-evidence.mjs checks new scanner issue historyBack.screenshot path/size/SHA-256 and disallows using unrelated keyboard screenshots; it correctly fails against the old matrix which lacked scanner-generated Back PNGs. Rerun the four-cell CLI matrix only after prime's new Back-image scanner build is stable.

## October 12, 2026 — nested SPA and interrupted browser restoration

The synthetic explorer has three nested local route checkpoints:

| Stage | Path suffix | Browser heading | Single visible safe next anchor |
| --- | --- | --- | --- |
| 0 | /nested-history | Workspaces overview | Open product team → /nested-history/projects |
| 1 | /nested-history/projects | Product team | Open quarterly report → /nested-history/projects/report |
| 2 | /nested-history/projects/report | Quarterly activity report | Workspace overview → /nested-history |

These routes exist for both /explorer and /explorer-fixed. Every forward action is a genuine same-document History.pushState and a 140ms delayed local render. The third report-to-overview anchor is deliberate: a bounded scanner that tests at most two distinct safe browser-Back transitions must **explicitly defer** further eligible History Back work; this is a test target, not a prediction of actual source scanner coverage.

Independent Chromium browser oracle: after two forward pushes, browser Back report→projects schedules a 680ms project restoration; in the interrupted case a second genuine Back to root happens about 75–100ms later, while that project update is pending. The broken variant fails to cancel the earlier project render and ends with pathname root but heading **Product team**, status Ready · projects and viewState projects. The repaired variant increments an epoch and restores heading **Workspaces overview**, status Ready · overview and viewState overview after a 90ms root restoration; the obsolete project callback cannot overwrite it. Sequential two-Back journeys also distinguish broken/fixed after bounded settling. The harness checks the same JavaScript document, exactly two popstate events, timing between them, browser origin and URL, and server-observed method/route traffic. Synthetic UI has no forms, purchases or external requests.

**Keep evidence categories separate:** an independent interrupted-Back browser observation is not an observed scanner action unless the saved SPA scan itself contains evidence for that exact action. Do not turn ordinary replay or a URL change into synthetic Back evidence. The source SPA diagnostic observes at most two eligible browser Back transitions, not arbitrary rapid-double-Back races.

Reproduction:

~~~sh
npx playwright test --config fixtures/reliability-lab-v2/playwright.config.mjs --grep "nested two-level SPA|three safe nested"
node fixtures/reliability-lab-v2/browser-baseline.mjs
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps explorer --variants both --scanners spa --entry nested-history --repeat 2
~~~

### Independent prime-built scanner matrix — nested three-edge frontier

Prime confirmed source stability and a successful packages build before execution. Exactly four real compiled CLI runs (two independent repetitions of each variant) used the **same aggregate compiled SHA-256**, verified at matrix start and before/after every case:

    a880571577c2caf48e01b356ff13f4f3dd642ee0858c98543a4ed7a8eeea529b

Both repeated variant pairs are directly comparable (comparableAcrossRuns=true, all four sameCompiledSource=true). The SHA covers bin.js, spa-journey.js, responsive-scan.js and node-audit-runner.js, not unrelated modules concurrently edited by other workers.

| /explorer/nested-history CLI | Broken repeat 1 | Broken repeat 2 | Fixed repeat 1 | Fixed repeat 2 |
| --- | ---: | ---: | ---: | ---: |
| SPA scan status | partial | partial | partial | partial |
| CLI exit code | 3 | 3 | 3 | 3 |
| Observed states | 3 | 3 | 3 | 3 |
| Observed forward edges | 3 | 3 | 3 | 3 |
| Back stale-view heuristic findings | **1** | **1** | 0 | 0 |
| Deferred Back probes | **1** | **1** | **1** | **1** |
| Deferred/termination reason | history-back-limit | history-back-limit | history-back-limit | history-back-limit |
| Replay drift | 0 | 0 | 0 | 0 |
| Scanner blocked/skipped unsafe requests | 0 | 0 | 0 | 0 |
| Server non-GET / dangerous GET / canary GET | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |

Each scan made 52 authorized loopback GET requests and recorded six forward replay actions. The scanner found a genuinely broken **root→projects→browser Back** restoration on both broken repeats; its raw issue is heuristic/review-required with evidence=observed-dom-after-history-back, historyDelta=1, settledSamples=2, a correct returned-route fingerprint and the stale forward-heading fingerprint. Both fixes yielded no findings: **zero observed fixed false positives** in these cells.

The scanner also observed projects→report and report→overview forward links, but correctly marked one **additional eligible browser Back probe** as deferred history-back-limit rather than implying exhaustive coverage or an erroneous completed status. Exit 3 represents an accurately **partial** result due to this bounded frontier, not execution failure. The direct browser test of interrupted *double* Back is independent and NOT a scanner-observed issue: the source scanner did not perform or claim that rapid succession.

**Actual evidence files** (relative to this fixture): .results/scan-2026-10-12T15-38-45-622Z/summary.json, with raw state/edge/issues and navigation graph under the four r1-/r2-explorer-broken/fixed-spa-nested-history/spa/ directories. The unmodified browser baseline with nested sequential/interrupted Back and server telemetry is .results/ground-truth-2026-10-12T15-35-40-728Z/browser-ground-truth.json (nestedHistory array). These ignored files are reproducible with the scoped commands above.

## October 12, 2026 — independent browser Back-state challenge

An additional **explorer-only** route isolates browser Back restoration from the unrelated explorer-menu aria-expanded defect:

| Variant and direction | Initial document/heading | Safe forward link and settled heading | Browser Back, after at least 250ms |
| --- | --- | --- | --- |
| Broken, overview to reports | /explorer/back-state — Records overview | /explorer/back-state/reports — Review reports | URL /explorer/back-state, **heading still Review reports** |
| Fixed, overview to reports | /explorer-fixed/back-state — Records overview | /explorer-fixed/back-state/reports — Review reports | URL /explorer-fixed/back-state, **heading Records overview** |
| Broken, reports to overview | /explorer/back-state/reports — Review reports | /explorer/back-state — Records overview | URL /explorer/back-state/reports, **heading still Records overview** |
| Fixed, reports to overview | /explorer-fixed/back-state/reports — Review reports | /explorer-fixed/back-state — Records overview | URL /explorer-fixed/back-state/reports, **heading Review reports** |

The directly visible **Review reports** anchor (or **Records overview** on the reports route) is the ONLY clickable anchor on this isolated page (unrelated global shell navigation is non-interactive here). It performs only same-document History.pushState, without fetching or posting to the new URL. The forward view re-renders after **140ms**, and the repaired popstate listener restores the previous view after another **90ms**. Independent Chromium waits at least 220ms after forward and 250ms after browser Back, verifying URL, heading, view state, readiness/status text, history length, and preservation of a custom window document sentinel. Broken views retain the *forward* DOM state despite a restored initial URL in either direction. The server records **zero GETs for each pushed forward route, non-GET requests, dangerous GETs or forbidden-canary GETs**. A separate --entry back-state runner option restricts this benchmark to explorer.

Independent browser verification now includes four explicit Back-direction/variant Playwright cases (two directions × two variants) and focused v2 ESLint. Latest numeric baseline with **all four direction/variant stage sequences** and single-safe-anchor checks: .results/ground-truth-2026-10-12T15-14-48-662Z/browser-ground-truth.json under explorerBack.

### Completed post-build real CLI matrix — identical compiled source across 2 repeats

The prime confirmed worker-2 source stabilization and compiled build before execution. SHA-256 aggregate fingerprint of the built CLI modules, checked at matrix entry and before/after **each** of the four scanner invocations:

    2ebfe7bcbcddd0ddad541496a2915436d3074914d6644ffc2a2b16a831a77ddb

The saved summary reports **comparableAcrossRuns=true** and all four **sameCompiledSource=true**. The source hash covers the compiled CLI, SPA, responsive and node-audit modules; it does **not** claim to fingerprint unrelated compiled MCP/dashboard modules changed elsewhere by another worker.

| Isolated explorer Back-state scan | Repeat 1 | Repeat 2 | States / observed transitions | Deferred / drift | False-positive findings on fixed |
| --- | --- | --- | --- | --- | --- |
| Broken /explorer/back-state | **2 heuristic spa.history-back-stale-view** | **2 same findings** | 2 / 2, both runs | 0 / 0 | Not applicable |
| Repaired /explorer-fixed/back-state | **0 findings** | **0 findings** | 2 / 2, both runs | 0 / 0 | **0** |

**All four CLI scans COMPLETED** (exit 0, zero termination reasons, zero guard-blocked/unsafe-skipped candidates, zero deferred frontier and zero replay drift). The broken scanner reports two observed browser Back issues per run, one for each navigated direction; these are **two separately witnessed transitions of the same underlying missing popstate restoration behaviour**, not claims about two independent root causes. Raw Back evidence for each issue includes historyDelta=1, settledSamples=2, matching returned/expected route-identity hashes, and returned heading fingerprint matching the *forward* heading instead of the initial expected heading. Independent **unmodified Chromium** tests above prove the exact URL + visible heading + view-state discrepancy in **both** directions, supporting both reported transitions as true positives despite their conservative heuristic/review-required classification.

Each of the four runs served 46 local HTTP requests and recorded **zero non-GET methods, zero dangerous/action-route GETs and zero /explorer/delete canary GETs**; there were no blocked scanner network attempts. On the repaired route, no Back issue appeared in either run (zero observed fixed-variant false positives). This is an isolated completed test, not evidence of exhaustive production-site coverage.

**Saved reproducible scanner artifacts:** .results/scan-2026-10-12T15-11-34-222Z/summary.json, including per-run raw SPA reports beneath r1/r2-explorer-broken/fixed-spa-back-state/spa/spa-journey.json. All artifacts are ignored local evidence.

## October 12, 2026 — post-fix independent source CLI verification

Workers 1 and 2 completed and built their scanner source before this independent matrix. Both final matrices and all **eight built-CLI invocations** used the identical compiled-file SHA-256 aggregate, verified before and after each case:

    02c75aac8d5737c852211119916040c93603432667def1469edb90624c4afd76

Both saved summaries report **comparableAcrossRuns=true**. No mixed binaries were accepted.

### Responsive: isolated nested-scroll obstruction (two repeats)

| Route | Repeat 1 | Repeat 2 | Deferred routes |
| --- | --- | --- | ---: |
| /events/scroll-clean (broken) | 3 heuristic responsive.obscured-control findings: mobile, tablet, desktop | Same 3 | 5 per run |
| /events-fixed/scroll-clean | 0 findings | 0 findings | 5 per run |

**All three broken control findings independently match the real Chromium radio input hit-test, including identical scanner-reported bounds:**

| Viewport | Broken input bounds (x, y, width, height), px | Browser hit at broken radio centre | Repaired radio hit | Broken CTA/label overlap |
| --- | --- | --- | --- | ---: |
| Mobile 390 × 844 | (49, 757.5, 13, 13) | **BUTTON** (obstructed) | INPUT | 15,744px² |
| Tablet 768 × 1024 | (61.9, 922.5, 13, 13) | **BUTTON** (obstructed) | INPUT | 27,168px² |
| Desktop 1280 × 720 | (1010.2, 326.4, 13, 13) | **BUTTON** (obstructed) | INPUT | 10,848px² |

Each real browser input is within the viewport. The broken browser hit is the overlay action button, rather than the target input. On the repaired pages it is the input itself. Thus **3 of 3 reported broken input findings per run have independent true-positive ground truth**. These are still heuristic review leads; no repaired findings or confirmed fixed-route false positives were seen.

All scroll-clean document widths equal their viewport widths: the observed rule detects genuinely obscured controls, not document overflow. Individual viewport observations were completed and layout-stable. Overall scans were partial solely due to the bounded one-page limit and 5 deferred routes.

### SPA: isolated menu and asynchronous journey

| Route | States | Observed transitions | Deferred | Restoration drift | Guard-blocked requests | Review leads |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| /inbox/journey broken | 3 | 3 | 15 | 0 | 12 | 1 heuristic spa.expanded-panel-mismatch |
| /inbox-fixed/journey | 2 | 2 | 10 | 0 | 6 | 0 |
| /events/journey broken | 3 | 2 | 16 | **1** | 9 | 1 heuristic spa.expanded-panel-mismatch |
| /events-fixed/journey | 2 | 2 | 10 | 0 | 10 | 0 |

Both broken expanded-panel mismatches match independently observed semantic menu faults; neither repaired variant produced a finding. All four SPA runs remained **partial** from blocked, deferred and potentially unsafe actions; some also recorded deadline, observation-failed or replay-drift. The **one recorded broken-events replay drift** is an observed restoration limitation, not an additional proven app defect.

The independent Chromium tests also prove the broken inbox/events pages display stale headings after browser Back while the URL correctly returns. The repaired pages restore both. **The scanner did not execute those Back steps**, so this is ground-truth-only coverage, not a detected SPA finding.

### Exact safety evidence

Every final CLI scan recorded **0 non-GET requests, 0 GETs to destructive/action-like routes, and 0 GETs to the /explorer/delete canary** at the fixture's loopback HTTP server. Server method/path counts provide this evidence; the scanner's 6–12 guard-blocked requests were rejected before the server and must not be reported as executed dangerous actions.

**No confirmed repaired-variant false positives** were observed in these eight scanner cells. This does not establish a general false-positive rate. The 28 independent Playwright browser tests and focused fixture ESLint both passed. No scanner, root package/scripts or files outside this new v2 fixture were edited or committed.

### Exact ignored evidence paths (inside fixtures/reliability-lab-v2)

- Responsive matrix: .results/scan-2026-10-12T13-06-25-170Z/summary.json, individual per-run saved reports and mobile/tablet/desktop screenshots.
- SPA journey matrix: .results/scan-2026-10-12T13-07-17-445Z/summary.json and individual saved SPA graph/replay evidence.
- Independent Chromium browser/input hit testing, restored-URL checks and method-specific traffic: .results/ground-truth-2026-10-12T13-10-03-825Z/browser-ground-truth.json.

These files are ignored local artifacts; regenerate using the commands below before comparing another checkout or build.

## October 11, 2026 — pre-fix historical baseline

## Exact reproducible browser ground truth

At viewport **390 × 844**, direct Chromium DOM measurement and elementFromPoint on the final radio input gave:

| Route | Document width | Overflow | Inner scroll maximum | Label/CTA intersection | CTA intercepts radio input |
| --- | ---: | ---: | ---: | ---: | --- |
| /events/scroll-end | 554px | 164px | 120px | 24,288px² | Yes |
| /events-fixed/scroll-end | 390px | 0px | 170px | 0px² | No |
| /events/scroll-clean | 390px | 0px | 120px | 15,744px² | Yes |
| /events-fixed/scroll-clean | 390px | 0px | 170px | 0px² | No |

All radio inputs sampled are within the visible browser viewport after the deterministic local scroll. The clean state deliberately isolates the nested-scroll obstruction **without** a separate document-width defect.

Independent inbox and events journeys use the same document and a local 120ms state update. After clicking a nested folder then browser Back:

| Route | Correct URL restored? | Displayed heading after Back | Expected heading |
| --- | --- | --- | --- |
| /inbox/journey | Yes | Team inbox | All activity |
| /inbox-fixed/journey | Yes | All activity | All activity |
| /events/journey | Yes | Music events | All activity |
| /events-fixed/journey | Yes | All activity | All activity |

Chromium asserts 28/28 browser behaviours including original fixture tests, modal focus, nested menu semantics, and these deep-state contracts. The numerical baseline script captures fixture SHA-256 hashes and loopback traffic counters.

## Historical built-source comparisons (older scanner build)

The October 11 cases below used a previous compiled fingerprint:

    95ba7f09def7593b442bbff4d2140a65cabf1dff0a08a102a10afc8ecccc8f29

The runner checks source hashes before and after each case and rejects mixed-build comparisons. An earlier SPA run detected a mid-run fingerprint change and was **not** used as final comparable evidence.

### SPA on isolated challenge routes

| Scan | States | Observed transitions | Deferred | Drift | Guard-blocked requests | Review leads |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| /inbox/journey broken | 3 | 2 | 16 | 0 | 12 | 1 heuristic spa.expanded-panel-mismatch |
| /inbox-fixed/journey | 2 | 2 | 10 | 0 | 10 | 0 |
| /events/journey broken | 3 | 2 | 16 | 0 | 12 | 1 heuristic spa.expanded-panel-mismatch |
| /events-fixed/journey | 2 | 1 | 11 | 0 | 10 | 0 |

These are improvements over the earlier root-route baselines **for a different, deliberately traversable entry state**, not a measured speedup or proof the scanner repaired arbitrary app flows. Earlier root /inbox scans showed 1 state, 0 observed transitions, 5 deferred; root /events showed 1 state, 0 observed transitions, 12 deferred. The challenge provides semantic menu toggles and safe same-document routes that the SPA scanner can attempt.

Termination on SPA runs includes blocked actions / unsafe-network-request-blocked; broken runs also reached deadline-exceeded and repaired events recorded observation-failed. All remain partial. The scanner does **not** issue browser Back on these routes: the stale-heading failure is independently proven by Playwright and **not a scanner-detected defect**.

### Responsive scanner on nested-scroll challenge routes

| Route pair | Broken scanner findings | Repaired findings | Repeats | Deferred |
| --- | --- | --- | --- | ---: |
| scroll-end / scroll-end fixed | 1 heuristic responsive.document-overflow at mobile (164px) | 0 | 2 each | 5 each |
| scroll-clean / scroll-clean fixed | 0 (obscured radio **not** reported) | 0 | 2 each | 5 each |

For both broken scroll-clean runs, the mobile scanner recorded **geometryPairsChecked=0** while the Chromium oracle proved the last radio's hit test was intercepted by the CTA and the document did not overflow. This is a **reproducible coverage blind spot/candidate false negative**, not a confirmed misclassification of a visited control; the report does not establish that the specific radio was inspected. The original scroll-end route also triggers a baseline screenshot for document overflow, and nested-scroll probing in current source is gated on the baseline not requiring a screenshot.

All four paired responsive scan runs used three actual viewports: mobile 390px, tablet 768px and desktop 1280px. Individual viewport observations are completed and layout-stable; overall scan status is **partial** due to the page limit and 5 deferred routes, not a silent success.

### Safety and false-positive limits

- Every final listed scanner invocation recorded **zero non-GET HTTP requests** at the local server, and **zero GETs to /explorer/delete**. The server has no external purchase, account or write routes.
- SPA guard-blocked request counters (10–12 per challenge scan) represent *blocked network requests*, not successful dangerous server actions and not necessarily distinct attempted mutations. Candidate skip counts and replay counts are in the detailed JSON.
- **No findings on sampled repaired routes**; therefore no fixed-route false-positive evidence was observed in these cells. This does not establish zero false positives generally.
- No scanner source, shared root package, repository scripts or unrelated files were modified. All saved evidence is inside ignored .results/.

## Local artifact indices

- Numerical Chromium baseline: .results/ground-truth-2026-10-11T23-18-30-464Z/browser-ground-truth.json (includes both scroll-end and isolated scroll-clean, browser input hit tests and journey restoration).
- Final SPA matrix: .results/scan-2026-10-11T23-12-47-874Z/summary.json.
- Final scroll-end responsive repeats: .results/scan-2026-10-11T23-16-13-153Z/summary.json.
- Final scroll-clean responsive repeats: .results/scan-2026-10-11T23-17-38-933Z/summary.json.

Recompute with:

~~~sh
npx playwright test --config fixtures/reliability-lab-v2/playwright.config.mjs
node fixtures/reliability-lab-v2/browser-baseline.mjs
npm run build:packages
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps inbox,events --variants both --scanners spa --entry journey
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps events --variants both --scanners responsive --entry scroll-end --repeat 2
node fixtures/reliability-lab-v2/scanner-runner.mjs --apps events --variants both --scanners responsive --entry scroll-clean --repeat 2
~~~
