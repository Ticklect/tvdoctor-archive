# Project checks: reusable web QA for a whole development app

This **unreleased source-checkout** capability runs UIProof's existing independent
Chromium keyboard check across a small explicit list of project routes. It is
intended for an ordinary developer, a coding-agent handoff or a CI job that
already starts the web app. It is not a crawler, an AI code editor or a claim
that every interaction has been tested.

## First run (PowerShell)

```powershell
npm ci
npm run build:packages
npm run uiproof -- setup

# Start your own app at http://127.0.0.1:3000 in another terminal.
# Copy examples/tvdoctor-project.json and edit the local origin and routes.
npm run uiproof -- project --config examples/tvdoctor-project.json --authorized --json
```

### Browser-first local project workflow

From this **source checkout**, start the app to test and run
`npm run uiproof -- ui`. Choose **Project QA · multiple routes** in the
loopback-only dashboard. Enter the origin (`http://127.0.0.1:3000`), add
1–8 distinct route IDs and absolute paths, select quick/standard/deep mode,
and explicitly confirm authorization. For protected routes, enter only the
`TVDOCTOR_JOURNEY_*` environment **variable name** that points to your
pre-authored JSON journey. Set that environment variable and its disposable
test-account secret in the terminal **before launching the dashboard**. The
browser never receives journey file contents, environment values or cookies.

After the run, review original per-route VERIFIED/REVIEW/UNTESTED counts,
incomplete routes, evidence reports and the **project coding-agent handoff**.
Only a complete original with independently supported VERIFIED findings offers
the separate **After repair: independently verify project + fresh QA** action.
Click it after deploying a real fix. The original report remains unchanged;
the UI displays original FIXED/REPRODUCED/INCONCLUSIVE separately from fresh
VERIFIED/REVIEW/UNTESTED across all routes. Newly observed VERIFIED issues
do not prove the repair caused them. Incomplete routes show INCONCLUSIVE.

Use **Download audited project configuration for CI** to save the exact
validated `tvdoctor.project/v1` manifest. It contains no secret values but
does include the chosen origin, routes and environment variable names. Copy
it only when those identifiers are appropriate to share. Adapt the source-only
[`project-accept` GitHub Actions example](../examples/github-actions/tvdoctor-project-accept.yml)
for your own local test app and environment-backed journey. The example has
placeholders and has **not** run on hosted GitHub Actions. Restarting the UI
loses the in-memory acceptance-button relationship; saved original evidence
and downloaded manifest remain usable in public CLI `project-accept`.

The shipped example manifest includes an **authenticated** `/workspace` route.
If your app does not implement it, replace the route with one that actually
exists. For a protected route, create a local, secret-free journey JSON such as
the following **illustrative example**. The accessible textbox/button names,
post-login path and named region must be replaced with the actual values from
your app; an assertion is useful only when it is specific to that app.
The example manifest's `authReady` marker is `{"role":"region","name":"Workspace"}`;
replace it with your app's real unique protected landmark as well. Leaving an
example marker that matches nothing returns INCONCLUSIVE rather than a clean
original or a successful post-repair gate.

```json
{
  "schemaVersion": "tvdoctor.journey/v1",
  "name": "Authenticate disposable workspace test user",
  "maxDurationMs": 30000,
  "steps": [
    { "action": "expect-focus", "role": "textbox", "name": "Workspace passphrase" },
    { "action": "type-from-env", "env": "TVDOCTOR_JOURNEY_PASSWORD" },
    { "action": "press", "key": "TAB" },
    { "action": "expect-focus", "role": "button", "name": "Sign in" },
    { "action": "press", "key": "SELECT" },
    { "action": "wait-for-route", "path": "/workspace", "timeoutMs": 10000 },
    { "action": "expect-route", "path": "/workspace" },
    { "action": "wait-for-ui", "role": "region", "name": "Workspace", "state": "visible", "timeoutMs": 10000 }
  ]
}
```

Save this file privately, for example at `D:\my-app\tvdoctor-login.json`.
The `expect-focus` check addresses the accessible **role and name**, so the
`Sign in` button does not need a DOM ID. If the app requires a separate `/login`
page, a second route, or an SPA navigation action, configure those steps
explicitly and assert the final protected **pathname and content**. For a
multi-route SPA, each route can use its own journey file; add `navigate-route`
or an explicitly focused `press` action as appropriate, then verify that
route's path and accessible page content. `wait-for-route` or `wait-for-ui`
requires stable evidence; a mere sleep or the absence of a login error is not
proof of authentication. See [stateful-journeys.md](stateful-journeys.md) for
the complete bounded action schema and same-origin restrictions.

Set the **manifest's journey environment variable to the file path**, and
set the **typed secret environment variable to the value**, in the same
PowerShell session that will start UIProof:

```powershell
$env:TVDOCTOR_JOURNEY_WORKSPACE_PATH = "D:\my-app\tvdoctor-login.json"
# Supply the disposable credential from your private secret store or prompt;
# this placeholder is not a real credential and must not be committed.
$env:TVDOCTOR_JOURNEY_PASSWORD = "<disposable-test-account-secret>"
npm run uiproof -- project --config examples/tvdoctor-project.json --authorized --json
# Or start the local dashboard from this same session:
npm run uiproof -- ui
```

Never put passwords, cookies, API keys or a full authenticated storage-state
file in the manifest. A journey references secret input by `TVDOCTOR_JOURNEY_*`
name; no typed secret is recorded in the manifest or the resulting project
summary. The journey file may contain the step **names**, but never its typed
values. The journey's original raw bytes are pinned and privately staged
outside the archived reports, then deleted after the check. A resumed replay
must use the exact original journey and application state.

### Authentication preflight and protected redirects

The localhost **Run project QA** request first validates the 1–8 declared
routes, their journey files, each protected route's `authReady` marker,
and every `type-from-env` value. A missing
`TVDOCTOR_JOURNEY_*` path, an inaccessible/invalid journey JSON file, or an
unset/empty/oversized typed secret, or a missing `authReady` for a journey-backed
route causes **HTTP 422** and a safe, actionable
form error. **No scanner browser has started** at this point. Fix the
environment variables in the dashboard process and start a new submission;
typing secrets into the webpage or manifest does not repair this configuration.
Invalid project form syntax, unsupported paths or missing authorization have
their own 400/403 responses. These status codes apply to the **localhost HTTP
API**; the public `project` CLI uses its documented numeric process exit codes.

Preflight confirms only that inputs are present and parse correctly. The
**project author** must choose an exact, uniquely visible protected-content
marker that distinguishes the logged-in page from a login shell. The v1
`authReady` object accepts `role: "heading" | "region" | "button"` and a
1–128-character exact accessible `name`. It is required for every **new**
project scan route with a `journeyEnv`. It is not an expression, CSS selector,
password, URL or evidence of a successful login merely because it was configured.
After the journey or browser restoration, UIProof allows up to **2 seconds**
for asynchronous protected-content hydration, then requires **two consecutive
unique, visible exact-name observations** at the exact route, at least 150ms
apart. A redirect, duplicated marker, browser observation error or marker that
disappears after a positive observation fails closed. A marker that never
appears remains **INCONCLUSIVE**. The wait is not an authentication bypass or
a substitute for choosing a marker exclusive to signed-in content.
During the real
route check, a still-protected route may redirect back to `/login`, render an
unready page, or fail an authored route/content assertion. These observed
failures must remain **INCONCLUSIVE**, rather than counting a logged-out
screen as success. When a matching saved partial report
proves a protected-route redirect, the localhost route status exposes the
sanitized reason `protected-route-redirected` and recommends configuring the
authentication journey and route assertion. A missing or unready route can
have a different incomplete-scan reason. If the route remains on the exact same
URL but the protected marker is not observed, the validated partial report
supports `protected-content-unproven`, and the dashboard explains how to
correct the exact marker or journey rather than claiming a clean authenticated
page. No raw redirect URL, marker name, session token,
credential, DOM content or screenshot belongs in that status API. Route
counts of zero for an inconclusive route mean **unknown coverage**, not proof
of zero defects. A failed original or changed login state also blocks
independent acceptance. A same-path login shell missing the required content
marker now fails closed as **INCONCLUSIVE**, rather than a false clean pass.
The completed original report pins the authored role/name landmark with a
SHA-256 `authReadySha256` value, without storing the raw accessible name as
public report metadata. Independent project verification and acceptance must
match the current manifest to that original binding and prove the landmark
after each authenticated replay restoration. Changing the marker to a login
shell's heading cannot constitute a genuine repair. Older protected originals
without the binding cannot earn FIXED/PASS; recapture the original on the
*unrepaired* application revision or report INCONCLUSIVE.
An incorrect marker that is also visible on the login page is still a bad
test assertion; no tool can infer that the chosen name uniquely identifies an
authenticated session. Existing v1 protected manifests without `authReady`
remain readable as historical evidence but **new** project runs with such
routes fail closed (exit 3). Add a meaningful marker and recapture the original
before using project acceptance.

**If the approved login journey fails:** the public project command now
distinguishes a genuine source-validated `authentication-journey-failed` route
from an ordinary incomplete scan. The route remains **INCONCLUSIVE/exit 3**
with zero verified findings, no report link that could be mistaken for a
completed test, and no independent FIXED certificate. Review the private
journey's form-focus and login assertions, disposable account, expected route
and `authReady` marker. The localhost Project QA dashboard shows corresponding
guidance and allows downloading the **unchanged project configuration** even
when a validated original project is partial. That partial download is marked
**NOT verified** and is for fixing setup and rerunning, not claiming CI PASS.
Password values and journey file paths are not included in the downloaded
manifest. A different application failure without matching private source
evidence is only `scan-incomplete`; the dashboard does not speculate about
authentication. The project manifest is SHA-pinned and changed or unknown
download requests are denied.

**Explicit journey actions are different from autonomous exploration.** An
authorised, user-written login journey may intentionally press a `Sign in`
button or another form control even when the button has no DOM `id`; use
`expect-focus` with its exact accessible role/name, and explicit route/UI
assertions to make the intended destination observable. These scripted actions
can submit data. Use a disposable test account and a controlled app, inspect
the journey before authorising it, and do not put destructive actions in it.
For an application that takes longer than the automatic two-second protected
content readiness window to hydrate, an authored `wait-for-ui` step may wait
up to 30 seconds for a **unique, visible, exact-name** `heading`, `button`,
`region`, `dialog`, `alertdialog` or `tabpanel`. The step is observation-only
and requires two stable observations; duplicate controls or a missing marker
fail closed. Add it after an explicit `wait-for-route` and before the terminal
authenticated state assertions. For example, use
`{"action":"wait-for-ui","role":"heading","name":"Account overview","state":"visible","timeoutMs":10000}`.
It must occur **after the journey's last state-changing step** to authorize an
extended `authReady` window. The journey's own `maxDurationMs` remains an upper
bound, including during replay; restoration also requires unchanged route and
full structural UI identity after readiness. When every restored page takes
several seconds to hydrate, use `mode: "standard"` rather than assuming quick's
30-second entire-navigation budget will cover repeated restorations. A quick
scan that exhausts that budget is **INCONCLUSIVE**, never PASS.
The original journey configuration is SHA-pinned, so changing a journey after
the original capture does not preserve independent repair comparability:
recapture the unrepaired original or report INCONCLUSIVE.
Outside the explicit journey, independent replay and exploratory SELECT remain
restricted by the safe-interaction policy. The restored authenticated route
must continue to match the original state or verification is inconclusive.

## Project manifest

```json
{
  "schemaVersion": "tvdoctor.project/v1",
  "baseUrl": "http://127.0.0.1:3000/",
  "mode": "quick",
  "failOn": "high",
  "interactions": false,
  "routes": [
    { "id": "home", "path": "/" },
    { "id": "workspace", "path": "/workspace",
      "journeyEnv": "TVDOCTOR_JOURNEY_WORKSPACE_PATH",
      "authReady": { "role": "region", "name": "Workspace" } }
  ]
}
```

`mode` is `quick`, `standard` or `deep`; `failOn` is `any`, `critical`,
`high`, `medium`, `low`, `info` or `never`. Without `interactions`, UIProof
tests bounded Tab/Shift+Tab focus navigation. When set to `true`, it additionally
tries **policy-approved** navigation menu opening/dismissal, not arbitrary
button clicks, form submissions, purchases or admin mutations. Configure one
to eight **same-origin** safe routes; no query strings, hash fragments,
credentials, encoded traversal or duplicate IDs. The configured routes are
same-origin; application-initiated redirects and authentication changes still
need their own validity checks and can make a scan INCONCLUSIVE.

With `--output NEW_DIRECTORY`, each route writes its original report to
`NEW_DIRECTORY/<route-id>/report.json` and `report.html`. An aggregate
`summary.json` contains only bounded route IDs, counts, report-relative paths,
status and CI exit information. It cannot be mistaken for an original finding
or an independent fix-verification artifact; keep the original per-route report
unchanged for `uiproof findings` and `uiproof verify-fix`.

| Exit | Meaning |
| --- | --- |
| `0` | Completed checks found no **policy-violating VERIFIED** failure. A REVIEW observation may still require attention. |
| `1` | At least one independently observed VERIFIED finding met the configured failure policy. |
| `2` | Invalid manifest, missing required journey configuration or bad command usage. |
| `3` | A route, observation or report was incomplete, inconsistent or otherwise inconclusive. |
| `4` | Execution or report-writing failure. |

The project runner reuses one existing Chromium scanner **sequentially per
route**; no parallel browser storm. It validates each native check's JSON
status, report location, completeness, evidence integrity and exit code before
aggregating it. Any partial route fails closed. A repeat run requires a **new**
output directory, and an original `FIXED` classification never follows merely
from the issue disappearing in a later route scan.

## Move from discovery to independent acceptance

1. Open `summary.json`, then the affected route's `report.html`. Its top web
   developer panel provides the highest-priority source finding and next
   commands.
2. Save the **original** route's `report.json` and optional SHA-256 checksum.
3. Let your coding agent or developer repair the web app at the same route.
4. Run the exact `uiproof verify-fix <original-issue-id> --report <original-report>
   --authorized [--sha256 ...] [--journey <same-journey>]`. Only the three
   source-proven modal keyboard rules currently have a positive fix oracle.
5. Optionally request `--scan-output NEW_DIR --compare`; missing, partial or
   changed inventories result in `INCONCLUSIVE`, not a false no-regression pass.

For one-command handoff and post-repair verification across the original
project routes, use:

```powershell
npm run uiproof -- handoff --project "Tests/original-project/summary.json"
npm run uiproof -- project-verify --config "examples/tvdoctor-project.json" `
  --original "Tests/original-project/summary.json" `
  --authorized --output "Tests/new-project-verification" --json

# Preferred: one acceptance command performs original independent verification
# AND a separate full fresh scan on each declared project route.
npm run uiproof -- project-accept `
  --config "examples/tvdoctor-project.json" `
  --original "Tests/original-project/summary.json" `
  --authorized --output "Tests/new-project-acceptance" --json
```

The first command is **offline** and ranks up to three saved original findings.
It preserves VERIFIED originals first, then fills any remaining slots with
source-proven **REVIEW_ORIGINAL** nonmodal leads, such as safe-keyboard JavaScript
exceptions or safe-link HTTP errors. Each REVIEW lead carries its original
route ID, bounded untrusted evidence and manual inspection guidance; it is
**not** a reproduced defect, and offers no runnable replay or FIXED claim.
Some reports contain additional observations beyond the three displayed.
The second invokes the existing independent `verify-fix` engine only for
originally VERIFIED, supported modal keyboard rules, with per-issue report
SHA-256 and exact route/journey checks. It creates a separate summary and never
modifies original evidence. Exit `0` means all eligible original issues were
positively verified FIXED; unsupported findings, no eligible issues, changed
auth/state, incomplete reports or contradictory verdicts fail closed (usually
exit `3`), not as a clean project. This is not whole-site regression coverage.

`project-accept` is the *two-gate post-repair* workflow for the same controlled
authenticated routes. The first gate replays original issues through the
individual independent `verify-fix` oracle (original report hashes and
environment-named login journeys retained). The second opens new, separate
browser contexts and re-scans every declared route; a VERIFIED post-repair
finding blocks a green acceptance even when originals are positively FIXED.
Only complete fresh route evidence can pass. Every old and new route report is
stored separately, and original bundles are never overwritten.

If original independent verification remains `INCONCLUSIVE`, a fresh VERIFIED
issue is still shown with its counts, but it cannot promote the overall result
to `NEW_VERIFIED` or `PASS`: acceptance remains `INCONCLUSIVE` (exit `3`)
unless an original issue has positively reproduced. `NEW_VERIFIED` requires
conclusively FIXED originals and completed fresh QA, and means *observed after
the repair*, not proof that the repair caused the failure.

**Interpretation is narrower than regression causation.** A VERIFIED issue
observed after the fix need not have been *introduced by that fix*. A REVIEW
lead is not independently VERIFIED. Disappearance from a later scan does not
prove the original FIXED, an authentication journey that changed cannot be
quietly substituted, and a completed bounded scan is not whole-app coverage.
Never upload cookies, journey file contents or generated screenshots to a
public CI artifact. A fresh empty report from a logged-out page is not proof
of a successful protected-route scan.

The new `web.safe-keyboard-page-error` finding can independently **reobserve**
an uncaught JavaScript exception during the same safe keyboard action after a
fresh restoration. It remains **REVIEW-only** because temporal coincidence
does not prove causality and it does not have an independently positive fixed
oracle. It does not produce a generic transition replay claiming FIXED.

For single-URL QA, the newer `qa-accept` additionally requires the original
`qa-summary.json` to carry a `tvdoctor.qa-scan-policy/v1` record pinned to the
**SHA-256 of the original `report.json`**. That record covers scan mode,
failure threshold, safe keyboard interactions and optional safe-link navigation.
Fresh QA must use and revalidate the **same** settings; omitting safe links on
the second scan cannot silently produce a green comparison. A legacy capture
without this scan-policy record cannot be retroactively certified: **recapture
the original using the current public `qa` command**, keep that new original
bundle unchanged, then perform a repair and `qa-accept` with a separate fresh
output directory. Historical handoffs which predate the REVIEW_ORIGINAL
selection can likewise be rejected as inconsistent with the saved report by
strict verification. Regenerate the full original QA/handoff from a fresh,
authorized baseline rather than editing its old JSON or Markdown in place.

```powershell
# Single-URL example; both output directories must be NEW.
npm run uiproof -- qa http://127.0.0.1:3000/ --mode standard `
  --safe-links --output "Tests/original-qa-new" --json
# After making an actual repair, with the same app origin running:
npm run uiproof -- qa-accept --original "Tests/original-qa-new" `
  --target http://127.0.0.1:3000/ --authorized `
  --output "Tests/post-repair-qa-new" --json
```

`qa-accept` verifies eligible supported originals and runs separate fresh QA;
`REVIEW_ORIGINAL` remains manual investigation evidence in either stage. An
original `qa` with zero VERIFIED issues is not a candidate for a positive
FIXED verdict. Scan-policy pinning and both acceptance gates restrict what
PASS means; they do not establish whole-site coverage or causation of a later
observed issue. **Known verifier limitation:** a current adversarial Chromium
test exposed a false FIXED result when an unrelated modal replaced the
original after a delay **while reusing the same DOM ID**. The original verifier
has since been hardened, and that targeted real Chromium regression test now
returns **INCONCLUSIVE**. This is a specific negative case proven safer, not
a blanket guarantee that all modal identity changes will be detected.

For a minimal GitHub check using one URL, see
[github-web-check-ci.md](github-web-check-ci.md). `uiproof project` is the
manual/CI-friendly multi-route local variant; reusable external installation
is not published yet. Restrict CI artifacts containing screenshots or app UI
content, use disposable accounts and local authorized test deployments, and
never point the safe interaction explorer at production workflows with side
effects.

The local dashboard additionally validates original `report.json` bytes against
their saved SHA-bound QA policy, actual per-rule actionability counts, target,
mode and source coverage before exposing completed QA or acceptance readiness.
An INCONCLUSIVE original with valid partial report data may still display
observed counts, but cannot be accepted as repaired. The dashboard rechecks
the original report and QA summary hashes when starting an acceptance run;
changing either file requires a completely fresh original scan. Issue cards
are redacted source-derived previews, not independent proof of FIXED.

`--safe-links` may press Enter on an explicitly opted-in physical anchor.
Delegated JavaScript handlers can still send POST or beacon requests even when
the anchor itself appears ordinary, and a buggy server can mutate state during
a GET. **Do not use this option on non-disposable production systems.** Where
reused DOM IDs are encountered, same-error REVIEW observations are now
distinguished by a private source+destination fingerprint; their opaque IDs
may change between independent processes and are not replay assertions.

## Authored public document-route recovery (source checkout only)

### Localhost dashboard: end-to-end original → repair → regression

Start `uiproof ui` from an installed checkout, then choose **Public route
repair**. This is a separate workflow from ordinary single-page QA, multi-route
Project QA and the TV navigation tools. Enter the exact origin (localhost is
supported and recommended for authorised local development), missing public
document path, unique expected repaired heading and previously authored SHA-256
of the healthy `<main>` text. An optional **local-only healthy MAIN text**
helper can calculate that hash using browser Web Crypto (NFKC + whitespace
normalisation) from text you know independently; it clears the entered text
after generating the hash and does not upload it. Never derive the expectation
from the currently broken or untrusted repaired page. A manual hash is also
accepted when Web Crypto is unavailable. Explicitly confirm authorization. No route,
heading or expected content text is included in dashboard status JSON; the
private route configuration is written as a create-only SHA-pinned local file
outside the HTTP report-serving directory.

The **Capture original 404/410** action must finish with a real source-backed
`VERIFIED_ORIGINAL`; a wrong target, redirect, missing evidence or 200 login
shell cannot enable the next step. Preserve the original SHA and report.
After fixing the code or deployment, select **Verify repair and scan fresh**.
The server independently validates its private configuration and original
bytes before starting the public acceptance engine. The UI presents the
original result, separate fresh VERIFIED/REVIEW/UNTESTED counts, and the final
post-regression route check. This is not a whole-application health assertion.

If the first repaired-state check is **INCONCLUSIVE**, **REPRODUCED** or finds
fresh VERIFIED issues, correct the application and use **Retry verification
after repair**. It must reuse the same server-owned original capture UUID,
not rebaseline by capturing a new 404 (which may no longer exist). Every retry
gets a fresh output directory and revalidates the immutable original/config
hashes. The local job registry is session-memory-bound; after restarting the
dashboard, use the public CLI with the retained original.json and independent
out-of-band `originalSha256` rather than assuming the previous UI job persists.

The route workflow is for **unauthenticated document GET**, not necessarily a
publicly routable internet domain. Private networks and localhost can be
tested only when the operator owns or is explicitly authorized to test them.
GET endpoints on incorrectly designed servers can still mutate state. Do not
run against live production business workflows without safe authorization.

`route-health` is a **separate, narrow positive oracle** for ordinary PUBLIC
document routes which are expected to return HTTP 200 and authored substantive
content but currently produce a real HTTP **404 or 410**. Unlike a link REVIEW
hint, the original has its own versioned, SHA-pinned Chromium main-frame HTTP
failure witness. This does **not** extend the existing keyboard/modal replay
protocol and is not a claim that every HTTP 404 is necessarily a product defect.
The developer must independently know the *healthy* document's content before
creating the original evidence. Authenticated, redirected, SPA-only soft-404,
query-bearing, and other unknown-health routes are not in this v1 contract.

In a private `route.json` configuration, specify the canonical origin ending
in `/`, exact public path, exact accessible heading, and SHA-256 of the
**expected visible text inside a single `<main>`** after applying Unicode NFKC,
collapsing whitespace and trimming. The expected fingerprint is authored from
the intended healthy page, **not calculated from the broken page or learned
from a purported repair**. The config format is:

```json
{
  "schemaVersion": "tvdoctor.public-route-health-config/v1",
  "baseUrl": "http://127.0.0.1:3000/",
  "path": "/public-recovery",
  "heading": "Recovered public invoices",
  "expectedMainTextSha256": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
}
```

Compute the fingerprint from the intended main text with Node's built-in
`crypto.createHash('sha256').update(text.normalize('NFKC').replace(/\s+/g,' ').trim()).digest('hex')`.
Keep the private config and original witness in trusted development storage.
Each output path below must be a new directory; avoid external customer data.

```powershell
# Before repair: must observe an exact HTTP404/410 with no redirect.
node packages/cli/dist/bin.js route-health capture --config route.json `
  --authorized --output Tests/route-original --json

# Save the returned originalSha256 outside the report bundle.
# After a real code repair, use its exact hash (64 lowercase hex characters).
node packages/cli/dist/bin.js route-health verify --config route.json `
  --original Tests/route-original/original.json --sha256 ORIGINAL_SHA256 `
  --authorized --output Tests/route-verification --json

# For acceptance, also run a NEW independent bounded source-validated QA scan.
node packages/cli/dist/bin.js route-health accept --config route.json `
  --original Tests/route-original/original.json --sha256 ORIGINAL_SHA256 `
  --authorized --output Tests/route-acceptance --json
```

Standalone `verify` returns `REPRODUCED`, `FIXED`, or `INCONCLUSIVE`; it
explicitly has **no** fresh regression gate. `accept` requires the independent
repaired-content check, then runs public `qa` once with `--mode quick
--no-interactions --fail-on any` into a separate new directory. It validates
the QA summary, original report SHA/policy, actual counts, source-derived
handoff/brief, artifacts and complete coverage. It then opens **another new
Chromium context after QA** to ensure the route still matches the original
authored content. A route that breaks again during QA cannot be accepted just
because the scan happened to observe zero VERIFIED findings.

`ROUTE_RESTORED` means that *only this* original document failure was checked
and the bounded regression scan completed with zero VERIFIED issues; REVIEW
and UNTESTED findings remain. Altered original/config, missing or mismatched
expected content, reused/changed heading DOM, login/error shells, redirects,
incomplete QA, fresh VERIFIED findings and late route breakage all fail
closed. A malicious page that perfectly imitates **all** independently
trusted content and structure cannot be distinguished by this browser oracle;
do not market it as an authentication, anti-counterfeit or general security
certificate. GET itself is not guaranteed side-effect-free on a broken server.

Real source validation: a genuine Next.js 15 server-rendered route exercised
404 capture, repeat REPRODUCED, redirect and counterfeit-content denial,
independent FIXED, completed fresh QA, and a deliberate post-QA 404
regression that was rejected as REPRODUCED. The clean Windows npm consumer
also exercised capture, REPRODUCED, repair and ROUTE_RESTORED with the packaged
CLI against a disposable local server. External customer OAuth, published npm
v0.1.0, and general SPA nonmodal FIXED coverage remain unverified.
