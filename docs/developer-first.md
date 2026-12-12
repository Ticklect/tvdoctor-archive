# UIProof for everyday web development (unreleased source checkout)

**Your coding agent writes code. UIProof independently tests its UI.**

Connect UIProof directly to your agent to scan, inspect findings, and verify
supported repairs in one session. This guide covers the dashboard and CLI paths
for the same evidence workflow. [UIProof MCP setup](mcp-server.md)

UIProof is not another AI code generator, a scripted Playwright test recorder,
or a WCAG-compliance certificate. Its most useful current task is discovering
keyboard/focus/navigation failures in a *running* Chromium web app without
requiring the developer to write a test for each failure first, recording what
actually happened, then independently replaying eligible original failures
after the application code changes. This is complementary to Playwright and
axe-core, not a replacement for either.

## 1. Install locally and discover defects

This flow currently requires a **built source checkout**; the public v0.1.0
Windows ZIP and npm registry do not contain this unreleased implementation.
You need Node 22.13+ or 24, npm, and a web app you are authorized to test.

```powershell
npm ci
npm run build
npm run uiproof -- setup

# Optional visual first run: starts a loopback server; open its printed URL.
npm run uiproof -- ui

# Start your own app in a separate terminal using its ordinary dev command.
# The URL below is an example; replace it with your actual running URL.
npm run uiproof -- qa http://127.0.0.1:3000 --source-root .
```

`qa` uses the standard scan profile and safe-policy-checked reversible
menu/dialog keyboard activation by default; its `--no-interactions` option
restricts it to Tab/Shift+Tab. The lower-level `check` still requires explicit
`--interactions` for that broader safe navigation. These controls still do
**not** make UIProof a general interaction crawler. Do not aim it at an
application where apparently navigational inputs can trigger destructive
side effects. `--source-root .` opts into local bounded identifier matching;
the source tree is read but not changed, and no data is sent to a UIProof
cloud service. Omit that option if you do not want any source inspection.
The loopback dashboard's **Developer QA** mode uses this same public `qa`
engine, displays separate VERIFIED/REVIEW/UNTESTED findings and lets you open
the original report and private repair brief. After a real code repair, the
dashboard requires a separate explicit click to run the production `qa-accept`
verifier plus a new QA scan, preserving original evidence. No arbitrary input
path, credentials or application-authored browser messages are accepted as
verification results by its public API. The dashboard now also offers
**Project QA · multiple routes**: enter one HTTP(S) origin, add 1–8 explicit
route IDs and paths, choose scan mode/fail policy, and confirm permission for
the routes and any scripted setup journey. Optional `TVDOCTOR_JOURNEY_*` fields
are environment variable **names**, never the private journey files or secret
values; set those variables **before launching** `uiproof ui`. Project QA
uses the public `project` runner to display original VERIFIED/REVIEW/UNTESTED
and partial results **per route**. After deploying a repair, a separate click
invokes the public `project-accept`: independent original issue replay and
fresh QA across all configured routes. The dashboard offers a local, offline
coding-agent handoff and a download of the audited source-CI project manifest.
This contains the chosen origin/routes and environment variable names (not
secret values); review before sharing. See [project QA](project-web-qa.md).

The single `qa` command writes a fresh directory containing
`original/report.json`, `original/report.html`, `handoff.json`, a portable
`AGENT_REPAIR_BRIEF.md`, and `qa-summary.json` (the validated original browser
graph, screenshots and replay evidence remain under `original/`). The
coding-agent brief contains issue IDs, observed failure, suggested investigation,
and SHA-pinned independent verification for eligible original modal defects.
It is not evidence that a repair has already been made.
The lower-level `check` writes a normal UIProof report bundle, including
`report.json`, `report.html`, navigation graph artifacts and reproduction evidence.
If source matching succeeds it also writes `exports/source-correlation.md`.
The output directory is uniquely named unless you supply `--output NEW_PATH`.
Existing outputs are never overwritten by the audit.

For multi-page development applications, create an explicit
[`tvdoctor.project/v1` route manifest](project-web-qa.md) and run
`npm run uiproof -- project --config PATH --authorized --json`. This reuses
the same original Chromium check sequentially, with route-level reports,
optional environment-sourced authenticated journeys, fail-closed aggregate
exit codes, and no claim to have crawled every page. The example manifest is
`examples/tvdoctor-project.json`. For a copyable GitHub source-checkout job,
see [the integrated GitHub QA workflow](../examples/github-actions/tvdoctor-qa.yml)
or the lower-level [GitHub web CI](github-web-check-ci.md).

`qa --config PATH --authorized` also runs the same project engine and emits a
single project-level agent brief and CI verdict; it does not automatically
discover new authenticated routes or bypass login. `qa URL --safe-links` opts
into narrowly guarded, real top-level same-origin document-link GETs. An HTTP
404/410/5xx observed through this path is only a REVIEW lead; it cannot be
promoted to independently `FIXED`. Since a GET handler itself can have effects,
this opt-in must only be used against a disposable authorized test application.
Raw browser error text/stacks/locations are not persisted into console-log
evidence; screenshots and visible application DOM can still contain sensitive
test data and require artifact retention controls.

A source-observed `web.safe-keyboard-page-error` requires the same uncaught
JavaScript error *class* to recur during the same safe input and identified
control after a separate browser restoration. It is **REVIEW-only** until a
sound independent fixed-state oracle exists. It never becomes a `FIXED`
verdict just because a later scan lacks that exception.

What the terminal shows first: the count of evidence-backed `VERIFIED`
failures versus heuristic `REVIEW` leads and `UNTESTED` items, the top original
issue IDs with actual observations, the HTML report path, and the safest next
replay/verify command. A verified original failure is **not yet a verified fix**.

## 2. Give a coding agent actionable evidence

```powershell
npm run uiproof -- findings --report "Tests/your-run/report.json" --json
npm run uiproof -- handoff --report "Tests/your-run/report.json"
# Or rank the original issues across routes without opening Chromium:
npm run uiproof -- handoff --project "Tests/your-project/summary.json" --json
```

This works offline and never opens a browser. The JSON report inspection
(`tvdoctor.triage/v1`) includes the original issue ID, rule, severity,
confidence, expected/observed states, saved deterministic replay availability,
bounded verified artifact paths, run completeness and evidence integrity.
Tampered, missing or unverified artifacts are not exposed as usable evidence.
JSON findings are ordered by *actionability* and then severity. Source file
matches are suggestions only: inspect the actual code before editing.

`handoff` condenses the existing verified source reports into one offline,
ranked top-three repair handoff: original issue IDs, expected/observed evidence,
saved replay availability, and **SHA-256-pinned** `verify-fix` commands for
eligible keyboard modal rules. A missing or tampered source gives an
`INCONCLUSIVE` result. It never marks an original issue FIXED, and it does not
print login secrets or embed private target paths in generated commands.

For CI or agent integrations, `check` itself can emit one JSON result:

```powershell
npm run uiproof -- check http://127.0.0.1:3000 --interactions `
  --mode quick --fail-on high --json --output "Tests/ci-check-001" > check.json
$exit = $LASTEXITCODE
if ($exit -ne 0) { throw "UIProof check failed or was inconclusive (exit $exit)" }
```

Use a new directory every run and upload `check.json` plus the report bundle
as CI artifacts according to your own retention/privacy policy. A `check`
exit of `0` means no **verified** finding met the requested threshold within
the tested scope. Exit `1` means a verified finding or approved-baseline
regression failed policy. Exit `3` means incomplete or inconsistent evidence;
CI must not treat this as a pass. Exit `2` is invalid command usage, and `4`
is execution failure. To compare to an approved semantic baseline, use
`--baseline PATH` (the same existing baseline engine as `uiproof baseline`).
Comparison refuses incomplete/changed inventories. A missing finding in a
repeat scan does not establish a fix.

## 3. Repair, independently verify, then check regressions

When a `VERIFIED` finding has a deterministic saved replay, capture the
original report, its issue ID and SHA-256, then have your coding agent change
the *application* code and restart the same URL. Diagnose via replay:

```powershell
npm run uiproof -- replay EXACT_ORIGINAL_ISSUE_ID `
  --report "Tests/your-run/report.json" --target http://127.0.0.1:3000
```

For eligible original `keyboard.modal-focus-escape`,
`keyboard.modal-tab-focus-loss`, or `keyboard.modal-open-focus-not-transferred`
findings, require an independently checked
corrected-state predicate:

```powershell
$sha = (Get-FileHash "Tests/your-run/report.json" -Algorithm SHA256).Hash.ToLowerInvariant()
npm run uiproof -- verify-fix EXACT_ORIGINAL_ISSUE_ID `
  --report "Tests/your-run/report.json" --target http://127.0.0.1:3000 `
  --sha256 $sha --authorized
```

The verifier returns exactly `FIXED`, `REPRODUCED` or `INCONCLUSIVE`. It
replays the original recorded action and independently checks stable focus
containment in the same semantically identified dialog. It does not declare a
fix just because a later scan no longer lists the finding. Optional
`--scan-output NEW_PATH --compare` also runs a fresh Chromium scan and tests
whether the *entire* navigation inventories are comparable. A valid specific
fix can coexist with an inconclusive broader comparison; keep both results.
See [the exact CLI/CI verification contract](cli-workflow.md).

The integrated first-run command can batch the same independent verification
without manually collecting issue IDs or report SHA hashes:

```powershell
npm run uiproof -- qa-verify `
  --original "Tests/your-first-run-qa" `
  --target http://127.0.0.1:3000 `
  --authorized --output "Tests/your-post-repair-qa-verification" --json
```

It checks every originally VERIFIED eligible modal finding (up to a bounded
limit), returns a per-issue verdict and preserves the original report bytes.
Unsupported rules and incomplete or altered evidence are INCONCLUSIVE. This
checks original repairs, not unrelated regressions; run a separate fresh `qa`
with a new output directory after applying the fix, and inspect both results.
In CI, `scripts/tvdoctor-qa-verify-ci.mjs` wraps the same native verification
without echoing application-authored messages or dropping exit 1/3/4.

The preferred **single post-agent-repair acceptance gate** runs these *two*
different checks in sequence, rather than asking the developer to remember to
scan again:

```powershell
npm run uiproof -- qa-accept `
  --original "Tests/your-first-run-qa" `
  --target http://127.0.0.1:3000 `
  --authorized --output "Tests/repair-acceptance" --json
```

It uses the same SHA-pinned independent `qa-verify` for original supported
modal defects, followed by a separately validated fresh `qa` regression run.
Output contains `verification/qa-verification.json`,
`regression/qa-summary.json`, `regression/original/report.json`, and one
`qa-accept.json` for CI. `PASS` (exit 0) requires **both** independently FIXED
original defects and zero VERIFIED failures under complete fresh bounded QA
coverage. `REPRODUCED` and `REGRESSION_FOUND` (exit 1) distinguish original
failure persistence from a VERIFIED failure in the post-repair scan. A fresh
observation is **not** proof the repair introduced that issue; partial evidence,
unsupported rules, missing proof or failed browser operations never go green.
REVIEW findings remain distinct from VERIFIED. Currently only single-URL
first-run QA bundles are supported; authenticated multi-route projects still
use `project-verify` with their declared environment-named journeys.
The source-only GitHub example is
[`tvdoctor-qa-accept.yml`](../examples/github-actions/tvdoctor-qa-accept.yml).

For a completed multi-route project with eligible original findings, run the
public **batch independent post-repair verification**, not a generic clean scan:

```powershell
npm run uiproof -- project-verify `
  --config "examples/tvdoctor-project.json" `
  --original "Tests/your-project/summary.json" `
  --output "Tests/project-verify-001" --authorized --json

# Prefer post-repair acceptance when you need a fresh multi-route defect gate:
npm run uiproof -- project-accept `
  --config "examples/tvdoctor-project.json" `
  --original "Tests/your-project/summary.json" `
  --authorized --output "Tests/project-accept-001" --json
```

This uses the original project manifest and unmodified route reports, verifies
report digests and route identity, restores any environment-named journeys
privately, and invokes the same individual `verify-fix` engine sequentially.
Exit `0` requires every originally VERIFIED eligible issue to be independently
FIXED with no unsupported or missing issue. Exit `1` means a defect reproduced,
`3` means missing/changed evidence, unsupported rules or no eligible issues,
and `4` means execution failed. Save the new verification `summary.json`
separately; do not replace the original project report. This command is only
in the current source checkout, not the existing public Windows archive.
`project-accept` additionally checks for VERIFIED post-repair failures in a
separate full `project` run of the same configured routes; it does not certify
that a fresh observation was *caused by the repair*. Authenticated journeys
must still be provided privately from exactly the original configuration.

## What it currently detects, and what it does not

UIProof can explore observed keyboard focus targets, Tab/Shift+Tab behavior,
and optionally restricted menu/dialog activation; it records evidence-backed
navigation issues such as modal focus escapes and unreachable focus targets.
Its existing separate `site` and `responsive` commands provide bounded
same-origin route exploration and *review-only* viewport geometry leads.
`accessibility` offers a focused diagnostic profile, not full WCAG auditing.
The `keyboard.modal-focus-escape`, `keyboard.modal-tab-focus-loss`, and
`keyboard.modal-open-focus-not-transferred` rules have separate, positive
independent fix oracles; the third also requires a source-backed modal/opener
semantic identity witness. Other diagnostic replay
rules are not automatically certified: a clean later scan cannot establish
that an original failure is fixed. For authenticated or routed applications,
use a matching, environment-secret-based `--journey` setup; see
[stateful journeys](stateful-journeys.md). The journey must reconstruct the
original state, not merely load a page that happens to look similar.

The tool **does not currently promise** comprehensive accessibility coverage,
arbitrary SPA reproduction, authenticated workflows without explicit journeys,
full user behavior, cross-browser consistency, pixel-perfect visual regression,
native Windows/macOS/iOS support, or physical Fire TV/Roku device compatibility.
Screenshots and saved report evidence may contain sensitive UI data: keep report
bundles private and review them before sharing.

## Why use it alongside other testing tools?

Playwright and Cypress excel at scripts you already know to write. axe-core and
accessibility tools scan many programmatic rules but cannot determine every
user-interaction defect. Percy measures visual differences against approved
screenshots. UIProof's differentiated current value is **automatically
exploring bounded keyboard navigation to find *unknown* focus/state failures,
capturing original replays, and independently verifying the one supported
failure oracle without delegating the QA judgment back to the coding agent.**
This is intentionally a narrow evidence-based claim, not superiority across
all test types.

Further reading: [Playwright accessibility testing](https://playwright.dev/docs/accessibility-testing),
[Cypress accessibility testing](https://docs.cypress.io/app/guides/accessibility-testing),
[Accessibility Insights FastPass](https://accessibilityinsights.io/docs/web/getstarted/fastpass/),
and [Percy visual testing](https://www.browserstack.com/docs/percy/overview/visual-testing-basics).
