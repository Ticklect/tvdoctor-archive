/**
 * Help texts for every CLI command, kept in a dependency-free module so
 * the `bin` entrypoint can answer help/version/privacy/unknown-command
 * requests without loading the CLI runtime (drivers, audit packs,
 * Playwright). `cli.ts` re-exports these names for compatibility.
 */

export const HELP_TEXT = `UIProof — UI debugging for coding agents

Connect your agent to the local stdio server to scan, inspect evidence, and
independently verify supported fixes after it changes application code.

  Package binary   uiproof-mcp (also tvdoctor-mcp)
  Source checkout  node packages/cli/dist/mcp-bin.js

Usage:
  uiproof demo [--output PATH]
  uiproof ui [--port PORT]
  uiproof start
  uiproof qa URL [--output NEW_DIRECTORY] [--json] [--mode quick|standard|deep] [--no-interactions]
  uiproof qa --config PATH --authorized [--output NEW_DIRECTORY] [--json]
  uiproof qa-verify --original QA_BUNDLE --target URL --authorized [--output NEW_DIRECTORY] [--json]
  uiproof qa-accept --original QA_BUNDLE --target URL --authorized [--output NEW_DIRECTORY] [--json]
  uiproof check URL [--interactions] [--journey PATH] [--json] [--fail-on LEVEL] [--output PATH]
  uiproof project --config PATH --authorized [--output NEW_DIRECTORY] [--json]
  uiproof project-verify --config PATH --original SUMMARY_PATH --authorized [--output NEW_DIRECTORY] [--json]
  uiproof project-accept --config PATH --original SUMMARY_PATH --authorized [--output NEW_DIRECTORY] [--json]
  uiproof route-health capture --config ROUTE.json --authorized --output NEW_DIRECTORY [--json]
  uiproof route-health verify --config ROUTE.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof route-health accept --config ROUTE.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof spa-route-health capture --config SPA.json --authorized --output NEW_DIRECTORY [--json]
  uiproof spa-route-health verify --config SPA.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof spa-route-health accept --config SPA.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof boot-health capture --config BOOT.json --authorized --output NEW_DIRECTORY [--json]
  uiproof boot-health verify --config BOOT.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof boot-health accept --config BOOT.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIRECTORY [--json]
  uiproof findings --report PATH [--json]
  uiproof handoff (--report PATH | --project SUMMARY_PATH) [--json]
  uiproof scan URL [--input remote|keyboard] [--keyboard-interactions] [options] [--baseline PATH]
  uiproof site URL --input keyboard [--mode quick|standard|deep] [--max-pages N] [--output PATH]
  uiproof responsive URL [--mode quick|standard|deep] [--max-pages N] [--output PATH]
  uiproof test URL [--pack NAME] [--mode MODE] [--output PATH] [--query TEXT]
  uiproof test URL [--startup-actions KEY[,KEY...]] [--max-duration-ms N]
  uiproof test URL [--journey PATH]
  uiproof accessibility URL [--mode MODE] [--output PATH] [--journey PATH]
  uiproof test --apk PATH [--device SERIAL] [--mode quick|deep] [--output PATH]
  uiproof ci URL --fail-on LEVEL [test options]
  uiproof baseline create --report PATH [--inventory PATH] [--output PATH]
  uiproof baseline compare --baseline PATH --report PATH [--inventory PATH] [--output PATH]
  uiproof privacy
  uiproof setup
  uiproof doctor
  uiproof replay ISSUE_ID [--report PATH] [--target URL]
  uiproof verify-fix ISSUE_ID --report PATH --authorized [--target URL] [--sha256 HEX] [--journey PATH] [--scan-output PATH] [--compare]
  uiproof export-test ISSUE_ID --report PATH --output PATH
  uiproof version
  uiproof --version
  uiproof help
  uiproof --help

Source checkout: npm run uiproof -- <command> [...options]

Commands:
  qa        One-command safe web check, saved evidence, agent brief and CI verdict.
  qa-verify Independently verify every eligible original QA defect after a repair.
  qa-accept Verify original repairs AND separately scan the repaired app for new failures.
  demo      Run the deterministic Northstar first-success demo.
  ui        Serve the source-checkout localhost scan dashboard (no account).
  start     Open the guided product flow.
  check     Discover web keyboard UI failures and prioritize reproducible findings.
  project   Check same-origin routes from one reusable application QA manifest.
  project-verify
            Independently verify eligible original project findings after repairs.
  project-accept
            Independently verify original project fixes AND check every configured route again.
  route-health
            Independently check an authored public document route's 404/410 recovery.
  spa-route-health
            Independently check an authored client-side route's blank-content recovery and fresh QA.
  boot-health
            Independently check an authorised HTTP 200 page's persistent blank-first-render recovery.
  findings  Inspect an existing report for actionable evidence without opening a browser.
  handoff   Produce an offline ranked repair handoff from an original report or project.
  scan      Run the fast navigation-first audit.
  site      Scan bounded same-origin pages linked by static safe anchors.
  responsive
            Check layout at mobile, tablet and desktop widths with local evidence.
  test      Check remote/D-pad navigation and write a report bundle.
  accessibility
            Run the focused web accessibility and caption profile.
  ci        Run an audit with an explicit failure policy and CI exports.
  baseline  Create or compare a semantic regression baseline.
  privacy   Explain local capture, redaction, retention, and sharing controls.
  setup     Install the Chromium runtime matched to this UIProof version.
  doctor    Diagnose web and optional Android TV prerequisites.
  replay    Re-run one deterministic issue from a V1 report.
  verify-fix Independently prove supported original keyboard failures; optionally repeat scan and compare.
  export-test
            Export a verified web keyboard issue to a Playwright regression test.
  version   Print the installed UIProof version.
  help      Show this help.

Exit codes:
  0  Command completed successfully under the requested failure policy.
  1  Findings failed policy, a standalone replay reproduced the issue, a baseline regressed,
     or a required local environment/device is unavailable.
  2  Command usage is invalid.
  3  The result is partial or inconclusive.
  4  Execution failed before a trustworthy result was produced.`;

export const VERIFY_FIX_HELP_TEXT = `Usage:
  uiproof verify-fix ISSUE_ID --report PATH --authorized [--target URL] [--sha256 HEX]
    [--journey PATH] [--scan-output PATH] [--compare]
    [--screenshots|--no-screenshots] [--max-duration-ms N] [--max-actions N]
  uiproof verify-fix ISSUE_ID --report PATH --authorized --target URL --journey PATH
    --auth-ready-role heading|region|button --auth-ready-name "Original protected landmark"

Replays an original deterministic keyboard.modal-focus-escape,
keyboard.modal-tab-focus-loss or keyboard.modal-open-focus-not-transferred
finding with rule-specific positive post-fix assertions and repeated
confirmation. The modal-opening oracle checks the same named modal and opener
after the original safe Select action. Heuristic and unsupported issue types
return INCONCLUSIVE; disappearance on a repeat scan never proves a fix.
For an authenticated SPA, pass the exact original --journey PATH (credentials
remain in TVDOCTOR_JOURNEY_* environment variables). Protected original
reports also require the SHA-bound original role/name content assertion.
That uniquely visible landmark is checked after login and each replay reset;
missing, changed or unauthenticated content is INCONCLUSIVE, never FIXED.
Older authenticated evidence without the content proof cannot certify a fix:
recapture the original from an unchanged unrepaired application baseline.
--scan-output requests a fresh independent Chromium scan in a NEW output folder.
--compare additionally requires complete comparable original/current inventories;
missing or changed conditions are INCONCLUSIVE, never a verified resolution.
--sha256 pins the original report's lowercase SHA-256 against stale evidence.
Only HTTP(S) web targets without embedded credentials are supported.
--authorized explicitly permits browser navigation and testing.

Output: one JSON object (tvdoctor.verify-workflow/v1) on stdout.
Exit: 0 verified FIXED with no regression; 1 REPRODUCED or regressed;
      2 invalid invocation; 3 INCONCLUSIVE; 4 unexpected execution error.`;

export const CHECK_HELP_TEXT = `Usage:
  uiproof check URL [--interactions] [--mode quick|standard|deep]
    [--output NEW_DIRECTORY] [--json] [--fail-on LEVEL] [--baseline PATH]
    [--max-duration-ms N] [--max-actions N] [--journey PATH]
    [--source-root YOUR_REPOSITORY]
  uiproof check URL --journey PATH --require-target-route
    --auth-ready-role heading|region|button --auth-ready-name "Visible protected landmark"

An independent Chromium keyboard navigation audit for ordinary web projects.
Start your web app first. No framework plugin, test script or MCP client needed.
Explores Tab/Shift+Tab by default; --interactions explicitly enables restricted,
policy-checked Enter/Escape navigation of menus and dialogs. No autonomous
credential submission, destructive actions or arbitrary forms are promised.
With an explicitly approved private journey and exact target route, protected
scanning also requires the authored accessible role/name marker to be uniquely
visible after login AND after each restoration. Same-URL login/403 shells lacking
that marker produce INCONCLUSIVE, not a successful authenticated check.
Keep journey paths and private values outside shared logs and CI output.
Use --json for one machine-readable result on stdout; otherwise prints a small
prioritized finding list, evidence pointers and exact next commands.
--baseline PATH adds the existing semantic comparison against an approved baseline.
--source-root explicitly enables bounded local code-identifier matching and
adds source-correlation evidence to the report bundle (not source-code fixes).
--fail-on LEVEL: any (default), critical, high, medium, low, info, never;
applies to VERIFIED findings, not review-only heuristics.
--output must be a fresh directory; otherwise a unique run folder is created.

Exit: 0 no verified findings violating policy under completed coverage;
      1 verified findings failed policy or regression detected;
      2 invalid arguments; 3 partial/ambiguous comparison or unavailable evidence;
      4 execution failure. Exit 0 never certifies an entirely bug-free website.`;

export const QA_HELP_TEXT = `Usage:
  uiproof qa URL [--output NEW_DIRECTORY] [--json]
    [--mode quick|standard|deep] [--fail-on any|critical|high|medium|low|info|never]
    [--no-interactions] [--safe-links] [--source-root REPOSITORY] [--baseline PATH]
  uiproof qa --config PROJECT_MANIFEST --authorized [--output NEW_DIRECTORY] [--json]

First use: run your web app, then point uiproof qa at its local URL.
Defaults to the standard bounded scan profile, not the quick sampling profile;
use --mode quick explicitly when shorter scans are more important than recall.
The default explores bounded Tab/Shift+Tab plus restricted policy-checked safe
menu/dialog keyboard activation. --no-interactions disables safe activation.
--safe-links additionally opts into narrow same-origin GET document-link
navigation and REVIEW-only observations of actual HTTP 404/410/5xx responses.
Even harmless-looking GET links can have side effects in flawed apps: use only
on a development/test instance; risky paths/queries and actions are withheld.
It never freely clicks forms, logs in, submits orders or mutates server data.
Project manifests with private environment-named journeys require --authorized.

One owned fresh run directory contains original/report.json or summary.json,
HTML and replay evidence, handoff.json, AGENT_REPAIR_BRIEF.md and qa-summary.json.
The agent brief is saved original evidence, NOT a claim that any repair was
independently FIXED. Use the supported SHA-pinned verify-fix command after editing.
--json produces one tvdoctor.qa/v1 object with safe paths, counts and native
CI exit: 0 bounded no policy failure; 1 original policy failure/regression;
2 invalid arguments; 3 incomplete/untrustworthy evidence; 4 execution failure.
The current published Windows v0.1.0 TV preview does not contain this command.`;

export const QA_VERIFY_HELP_TEXT = `Usage:
  uiproof qa-verify --original ORIGINAL_QA_BUNDLE_OR_qa-summary.json
    --target REPAIRED_RUNNING_APP_URL --authorized
    [--output NEW_DIRECTORY] [--json]

The developer repairs the app first, then this checks ALL originally VERIFIED
modal issues in the immutable QA bundle. Uses saved original evidence and the
existing SHA-pinned independent Chromium verify-fix for each supported rule,
not disappearing issue counts in a fresh scan. An original REPRODUCED finding
means the attempted repair still fails. Missing, unsupported, changed,
incomparable or partial evidence is INCONCLUSIVE, never FIXED.

--authorized explicitly permits live browser replay. Target must be a safe
credential-free HTTP(S) URL on the original origin with no query or fragment.
The original QA directory is read-only and may have been copied from CI.
One new output directory stores qa-verification.json with bounded issue IDs,
rule-specific verdicts and status, with no browser app messages or secrets.
--json emits exactly one tvdoctor.qa-verification/v1 object on stdout.
Exit: 0 all originally verified issues independently FIXED;
      1 at least one independently REPRODUCED;
      2 invalid arguments;
      3 INCONCLUSIVE/unsupported/no verifiable original issue;
      4 execution failure.
Exit 0 only covers these supported original issues, not new regressions or
the entire web app. Re-run qa after repair for a separate regression audit.`;

export const QA_ACCEPT_HELP_TEXT = `Usage:
  uiproof qa-accept --original ORIGINAL_QA_BUNDLE_OR_qa-summary.json
    --target REPAIRED_RUNNING_APP_URL --authorized
    [--output NEW_DIRECTORY] [--json]

One independent post-repair acceptance command runs two distinct checks:
  1. SHA-pinned independent original-issue verification via qa-verify;
  2. A NEW bounded qa Chromium scan for regressions in the repaired app.

The original report is read-only, with its unchanged SHA checked; verification
and regression create distinct new evidence directories. An absent original
issue in the new scan does not count as FIXED: only the rule-specific verifier
can determine the original FIXED/REPRODUCED/INCONCLUSIVE outcome. REVIEW
observations are reported but never promoted to independently VERIFIED defects.
The new scan cannot establish whole-app regression freedom or WCAG compliance.

The authorized target must be same-origin as the original, credential-free,
HTTP(S), and without query or fragment. Use only a controlled development/test
app; safe browser interactions are bounded and non-destructive by policy.
Output may include private rendered UI in report artifacts: retain securely.

--json writes one bounded tvdoctor.qa-accept/v1 result for agents/CI.
Exit: 0 originals independently FIXED and fresh scan completed with no new
        VERIFIED failures in observed coverage;
      1 original REPRODUCED or new VERIFIED regression;
      2 invalid arguments; 3 incomplete, unsupported, unsafe or untrusted;
      4 execution failure. Published Windows v0.1.0 lacks this command.`;

export const FINDINGS_HELP_TEXT = `Usage:
  uiproof findings --report PATH [--json] [--limit N] [--offset N]

Read an existing V1 report locally without a browser. Prioritizes bounded
findings with exact issue IDs, confidence, deterministic reproduction status,
safe evidence pointers and the supported next replay/verify-fix commands.
Unknown or malformed evidence is inconclusive, never a clean bill of health.
--json prints structured evidence for coding agents and CI. No network access.`;

export const PROJECT_HELP_TEXT = `Usage:
  uiproof project --config PATH --authorized [--output NEW_DIRECTORY] [--json]

Run the existing independent Chromium check sequentially across up to eight
same-origin routes from a tvdoctor.project/v1 JSON manifest. A route can name
an environment variable holding the path of its authenticated journey; the
manifest never stores passwords, cookies or session material.
For every new protected route with a journeyEnv, provide an authReady object
with exact unique visible role (heading|region|button) and accessible name.
Configure that marker to distinguish protected content from a login/403 shell;
if absent, redirected, hidden or not restored, route coverage is INCONCLUSIVE.
Legacy protected manifests without authReady remain readable for historical
inspection but cannot produce a new clean authenticated project scan.
Each route creates an original report; the project creates summary.json.
Only verified failures can violate the selected severity policy. REVIEW leads
do not prove defects; incomplete coverage fails closed as INCONCLUSIVE (exit 3).
--authorized gives explicit consent to browse all configured routes.
--output must be a fresh directory. --json prints a bounded summary for CI.
Exit: 0 clean within policy, 1 verified findings, 2 invalid config or usage,
      3 incomplete/inconclusive, 4 execution error.`;

export const PROJECT_VERIFY_HELP_TEXT = `Usage:
  uiproof project-verify --config PATH --original SUMMARY_PATH --authorized
    [--output NEW_DIRECTORY] [--json]

Verify supported, originally VERIFIED keyboard modal issues across a completed
project-check bundle by individually running the existing original-evidence
verify-fix command, not by comparing disappearing findings in a fresh scan.
--config is the original tvdoctor.project/v1 manifest; --original is the
unchanged project's summary.json. Journey files are sourced by environment
variable names in the manifest and are kept out of the output bundle.
Original report hashes, route identity, complete evidence, and original journey
comparability are mandatory. Unsupported issues or missing evidence do not
count as FIXED. --authorized permits browser operation on configured routes.
--output must be a fresh directory; --json emits a bounded project verdict.
Exit: 0 all original eligible findings independently FIXED;
      1 any REPRODUCED; 2 invalid usage; 3 INCONCLUSIVE/no eligible findings;
      4 execution failure. No result certifies a whole app defect-free.`;

export const PROJECT_ACCEPT_HELP_TEXT = `Usage:
  uiproof project-accept --config PROJECT_MANIFEST --original ORIGINAL_PROJECT_SUMMARY.json
    --authorized [--output NEW_DIRECTORY] [--json]

For existing tvdoctor.project/v1 manifests (including authenticated same-origin
SPA routes with environment-named journeys), independently verify all original
eligible VERIFIED modal issues using their immutable saved replay evidence,
then run one NEW independent project scan of every configured route.

Original verification and fresh regression coverage are DIFFERENT gates.
A missing issue after the repair does not establish FIXED. A new VERIFIED issue
observed post-repair is not automatically proven introduced by the repair;
REVIEW hints do not become VERIFIED. Partial, altered, unsupported, changed
authentication/route, or incomplete evidence can never pass the acceptance.

--authorized is required because the verifier and fresh scan open real browsers
and replay only bounded policy-gated interactions. Environment-sourced journeys
remain private; never put passwords or cookies in your manifest. Use a disposable
authorised testing application. Reports/screenshots/visible DOM may expose
private application data: restrict artifact retention and sharing.

Original bundle and every new output directory are strictly separate and
create-only. --json emits bounded tvdoctor.project-accept/v1 evidence.
Exit: 0 all original supported findings independently FIXED and fresh routes
        fully observed with zero VERIFIED new findings in bounded coverage;
      1 REPRODUCED original or observed post-repair VERIFIED failure;
      2 invalid options; 3 inconclusive/unsupported/partial/altered evidence;
      4 execution failure. A pass is not whole-app/WCAG certification.
This is current unreleased source, not public Windows v0.1.0.`;

export const HANDOFF_HELP_TEXT = `Usage:
  uiproof handoff (--report REPORT_JSON_OR_DIR | --project SUMMARY_JSON_OR_DIR) [--json]

Offline original-evidence repair handoff. Prioritizes three actionable issues
from an existing check/project, with verified artifact references and supported
SHA-pinned fix-verification commands. Never claims that a fix was tested.
No browser, credentials, or authorization flag required.
Exit: 0 usable handoff; 2 invalid usage; 3 missing/inconclusive evidence.`;

export const TEST_HELP_TEXT = `Usage:
  uiproof test URL [options]
  uiproof test --apk PATH [--device SERIAL] [--mode quick|deep] [--output PATH]

Run a bounded remote-navigation audit against an absolute HTTP(S) URL.
The default checks D-pad/focus navigation. Extra packs remain opt-in.

Options:
  --pack NAME    navigation (default), streaming, search, settings, accessibility,
                 layout, performance, crashes, or all. Repeat to select packs.
                 Use all for the legacy full pack set.
  --mode MODE    quick, standard, or deep for web. Defaults to standard.
  --output PATH  Report bundle directory. Defaults under Tests with a readable name.
  --query TEXT   Non-sensitive search query. Defaults to N.
  --startup-actions KEY[,KEY...]
                 Explicit caller-selected remote keys used only to prepare a
                 detected startup setup screen. Defaults to observation-only.
  --max-duration-ms N
                 Navigation exploration ceiling only; setup, extra packs,
                 evidence capture and report generation take additional time.
  --max-actions N  Maximum physical remote inputs including replay (up to 1000000).
  --max-states N   Maximum distinct visited focus states (up to 100000).
  --max-depth N    Maximum path depth (0 to 4096).
  --no-compression
                 Explore every discovered distinct repeated focus target
                 within the selected action, state, depth and time limits.
  --fixture-profile-select
                 Fixture testing only: permit Northstar profile buttons on
                 localhost/loopback when their exact fixture markers match.
  --journey PATH  Safe custom web journey; secret values come only from
                 TVDOCTOR_JOURNEY_* environment variables.
  --no-screenshots
                 Do not persist PNG screenshot evidence.
  --record-video
                 Record one local WebM browser-session sidecar. Web only; off by default.
  --target-redaction origin
                 Store only the target origin as the public web target identity.

Android APK options:
  --apk PATH      Local APK to install and test without prompts.
  --device SERIAL Authorized emulator/device serial. Optional when exactly one
                  online device is available; required to disambiguate multiples.
  --adb PATH      Optional explicit adb executable path.
  --mode MODE     quick or deep. Defaults to quick.
  --output PATH   Report bundle directory.
  --no-screenshots
                 Do not persist before/after PNG evidence.`;

export const SCAN_HELP_TEXT = `Usage:
  uiproof scan URL [--input remote|keyboard] [--keyboard-interactions] [--mode quick|standard|deep] [--output PATH] [--journey PATH] [--baseline PATH] [--record-video]

Run the navigation-first web audit. Defaults to standard mode with uncompressed
navigation so all discovered controls can be explored within the safety limits.
Use --input keyboard to traverse browser focus with Tab and Shift+Tab; the
default --input remote uses TV remote/D-pad navigation. Keyboard scans only
check keyboard navigation and do not claim D-pad coverage.
--keyboard-interactions opts into policy-checked Enter and Escape on keyboard
scans. By default, keyboard scans use Tab and Shift+Tab only.
Use --mode quick for a 30-second navigation sample, or --mode deep for larger
coverage. The default navigation ceilings are 30 seconds (Quick), 120 seconds
(Standard), and 30 minutes (Deep). Browser setup, evidence capture and report
writing occur outside those navigation ceilings and extend total run time.
Override the limits with --max-actions N, --max-states N, --max-depth N and
--max-duration-ms N. --baseline compares against a reviewed semantic baseline.
Use uiproof test for diagnostic packs. --record-video is opt-in and may capture
sensitive visual content. --fixture-profile-select works only with the local
Northstar fixture. Even Deep scans can end partial when limits are hit.`;

export const DEMO_HELP_TEXT = `Usage:
  uiproof demo [--output PATH]

Run UIProof against its packaged Northstar demo fixture, verify the known D-pad
navigation failure, write a normal sanitized report, and reproduce the stored
deterministic replay. No application URL or authored navigation script is needed.`;

export const CI_HELP_TEXT = `Usage:
  uiproof ci URL --fail-on LEVEL [test options] [--baseline PATH]

Run the same bounded web audit as uiproof test and write exports/ci-summary.md
plus exports/junit.xml. LEVEL is any, critical, high, medium, low, info, or never.
A partial or failed audit remains non-successful regardless of the finding policy.
Remote navigation is the default; pass --pack all for the legacy full pack set.`;

export const BASELINE_HELP_TEXT = `Usage:
  uiproof baseline create --report PATH [--inventory PATH] [--output PATH]
  uiproof baseline compare --baseline PATH --report PATH [--inventory PATH] [--output PATH]

Create a reviewed semantic baseline from a complete report, or compare a current
complete report with it. Inventory defaults to inventory.json beside the report.
Compare writes JSON plus a sibling Markdown file for human review.`;

export const DOCTOR_HELP_TEXT = `Usage: uiproof doctor

Check the local Node.js runtime and both product surfaces. Web readiness includes
Playwright/Chromium launch and audit orchestration. Android TV readiness includes
ADB, Android SDK build-tools (aapt2/aapt), connected/authorized TV device state,
the packaged TVDoctor Observer, and Observer accessibility access. Android TV is
optional: an unconfigured Android surface does not make a ready web install fail.`;

export const SETUP_HELP_TEXT = `Usage: uiproof setup

Install the Chromium browser build matched to this UIProof version, then verify
that UIProof can launch it. The browser is stored in Playwright's user cache.
Requires network access and disk space for the download.`;

export const START_HELP_TEXT = `Usage: uiproof start

Open the guided interactive flow for first-run web or Android TV testing.
For scripted or non-interactive runs, use uiproof test instead.`;

export const REPLAY_HELP_TEXT = `Usage:
  uiproof replay ISSUE_ID [--report PATH] [--target URL] [--journey PATH]
  uiproof replay ISSUE_ID --report PATH --target URL --journey PATH
    --auth-ready-role heading|region|button --auth-ready-name "Original protected landmark"
  uiproof replay ISSUE_ID --report PATH --apk PATH --device SERIAL [--adb PATH]

Replay one deterministic issue stored in a tvdoctor.report/v1 report. PATH
defaults to tvdoctor-report/report.json. --target overrides the recorded web URL.
For Android reports, pass --apk PATH --device SERIAL and optionally --adb PATH.
For a journey-prepared web report, pass the same --journey PATH and the
original SHA-bound protected content role/name; these must match the saved
report and be proven after login and each replay restoration.

Standalone replay exit codes: FIXED exits 0; REPRODUCED exits 1;
INCONCLUSIVE exits 3; execution error exits 4.`;

export const EXPORT_TEST_HELP_TEXT = `Usage:
  uiproof export-test ISSUE_ID --report PATH --output PATH

Export a deterministic keyboard modal focus regression from a completed V1 web
report to a new .spec.js or .test.js Playwright file. Existing files are never
overwritten. Set TVDOCTOR_AUTHORIZED_TARGET_URL to the exact audited URL before
running the generated test. Partial, redacted, journey-based and unsupported
replays are rejected.`;

export const PRIVACY_HELP_TEXT = `Usage: uiproof privacy

Print UIProof's local-first capture, redaction, retention, and sharing policy.`;

export const ACCESSIBILITY_HELP_TEXT = `Usage:
  uiproof accessibility URL [--mode quick|deep] [--output PATH]
  uiproof accessibility URL [--journey PATH]

Run the bounded web accessibility profile. It selects the streaming and
accessibility packs to inspect remote focus, semantic labels, hidden focusable
controls, visible focus indication, and reachable caption controls.

Browser evidence does not prove TalkBack, text scaling, audio-description
preferences, autoplay behavior, or rendering on physical TV hardware.`;

export const SITE_HELP_TEXT = `Usage:
  uiproof site URL --input keyboard [--mode quick|standard|deep] [--max-pages N] [--output PATH] [--keyboard-interactions] [--spa] [--no-spa-screenshots] [--spa-verify-issues] [--spa-allow-dynamic-resources]

Scan a bounded set of static same-origin HTML anchor routes with keyboard navigation.
Only safe-looking HTTP(S) GET links without query strings are discovered. HTML
discovery does not run JavaScript or click controls. Unsafe redirects, links
outside the origin, mutation-looking routes and excessive links are skipped. Existing
single-page keyboard scans write their own reports under pages/NNN/; site-index.json
and site-index.md record incomplete coverage and routes left unexplored.
--max-pages defaults to 5 (maximum 20). --mode defaults to quick.
--keyboard-interactions additionally enables policy-checked Enter/Escape.
--spa opts into experimental, separately bounded same-origin client-side UI
state discovery and checkpoint replay. Results are recorded under spa/ and
linked in the site index. It never authorizes arbitrary form submissions.
--no-spa-screenshots disables private post-Back screenshot evidence without
disabling state or heading detection (requires --spa).
--spa-verify-issues explicitly opts into fresh, bounded browser action replay
of selected heuristic SPA findings (requires --spa). Repeating apparently
safe interactions can still modify page storage or server state; use only on
sites you own or are authorised to test. Re-observation is not proof of a bug.
--spa-allow-dynamic-resources permits action-time same-origin fetch() of .html
fragments and imported .js/.mjs scripts. These GETs and scripts can have side effects; use only on
disposable sites you are authorised to test. Default network safety is unchanged.
If spa.route-content-missing appears, it is REVIEW only. On an owned disposable
app with independently authored healthy content, see uiproof spa-route-health
--help to capture a SHA-pinned blank original, verify repair and run fresh QA.`;

export const RESPONSIVE_HELP_TEXT = `Usage:
  uiproof responsive URL [--mode quick|standard|deep] [--max-pages N] [--capture-comparison-evidence] [--output PATH]
  uiproof responsive compare BEFORE_REPORT_DIR AFTER_REPORT_DIR --output NEW_OUTPUT_DIR

Audit up to 12 same-origin routes at mobile (390px), tablet (768px), and desktop
(1280px) browser widths. Quick, standard, and deep select increasing bounded
DOM and time limits. Defaults: standard mode, 3 pages. Generates a local
responsive-result.json and report.html; review findings and PNG screenshot
evidence under responsive/ before treating a layout defect as verified.
Partial and cancelled scans never claim complete coverage.

--capture-comparison-evidence includes screenshots of the first route at all
three viewports even when no layout warning is found; use on both baseline and
repaired scans before comparing. This can retain private rendered page content.

The compare subcommand creates a self-contained local before/after screenshot
review from two saved responsive scan bundles on the same origin. It never
labels a changed layout heuristic as a verified fix. The output must be new.`;

/** Exact `uiproof handoff --help` output (shorter than the `help handoff` topic text). */
export const HANDOFF_COMMAND_HELP_TEXT = `Usage: uiproof handoff (--report REPORT_JSON_OR_DIR | --project SUMMARY_JSON_OR_DIR) [--json]
Offline, bounded, no browser or credentials. A handoff is never an independently verified FIXED result.
`;

export const PUBLIC_ROUTE_HEALTH_HELP = `Usage:
  uiproof route-health capture --config ROUTE.json --authorized --output NEW_DIR [--json]
  uiproof route-health verify --config ROUTE.json --original ORIGINAL.json --sha256 ORIGINAL_SHA256 --authorized --output NEW_DIR [--json]
  uiproof route-health accept --config ROUTE.json --original ORIGINAL.json --sha256 ORIGINAL_SHA256 --authorized --output NEW_DIR [--json]

ROUTE.json is a small user-owned tvdoctor.public-route-health-config/v1 object:
  {"schemaVersion":"tvdoctor.public-route-health-config/v1",
   "baseUrl":"http://127.0.0.1:3000/", "path":"/invoices",
   "heading":"Invoices", "expectedMainTextSha256":"64_lowercase_hex_digits"}

Capture requires an actual Chromium main-document GET with HTTP 404/410, no
redirect, exact public route and explicit authorization. Only then is the
original witness written to the new directory. Keep that original.json and
the returned SHA-256 unchanged; verification requires both, independently
opens a fresh Chromium context, and fails closed on changed route or content.
The expected MAIN text fingerprint must be computed from the expected healthy
page source, never guessed from a missing page or observed after a repair:
SHA256(NFKC(text).replace(/\\s+/g, " ").trim()).

Standalone FIXED verifies just the authored document-route assertion: it does
NOT run fresh regression QA and cannot be described as project acceptance.
Acceptance separately invokes public non-interactive QA in a new, source-checked
directory with the same exact target, and can report ROUTE_RESTORED only when
the original is independently FIXED and the fresh QA completes with zero
VERIFIED findings. REVIEW leads do not become FIXED and are reported as counts.
Only authorized disposable development/test targets; even GET may have side effects.
Exit: capture 1 original captured; verify 0 FIXED, 1 REPRODUCED;
      accept 0 ROUTE_RESTORED, 1 REPRODUCED/NEW_VERIFIED;
      2 usage, 3 inconclusive, 4 unexpected execution failure.`;

export const SPA_ROUTE_HEALTH_HELP = `Usage:
  uiproof spa-route-health capture --config SPA.json --authorized --output NEW_DIR [--json]
  uiproof spa-route-health verify --config SPA.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIR [--json]
  uiproof spa-route-health accept --config SPA.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIR [--json]

SPA.json is a private, independently authored configuration:
  {"schemaVersion":"tvdoctor.spa-route-health-config/v1",
   "baseUrl":"http://127.0.0.1:3000/","sourcePath":"/workspace",
   "destinationPath":"/library","linkName":"Open library",
   "heading":"Library","expectedMainTextSha256":"64_lowercase_hex_digits"}

Source must be an explicitly authorised unauthenticated HTML document GET.
Capture requires an actual stable, visible, substantive source MAIN and exactly
one same-document History link transition to a persistently blank destination.
The source's correct healthy content must be authored independently of capture.
Keep the saved original.json and returned SHA-256 unchanged. The server may be
localhost or a private development instance; it need not be on the public internet.
Standalone verify does NOT prove regression safety. Accept separately runs public
read-only QA against the same source, validates its saved artifacts and repeats
positive SPA verification AFTER QA. Only then can ROUTE_CONTENT_RESTORED be claimed.
HTTP 200 alone, no longer seeing a REVIEW lead, or a newly visible heading
cannot certify FIXED or a complete regression PASS.
Do not use on production stateful flows: apparently safe GET/link clicks may mutate.
Exit: capture 1 negative original found; verify 0 positive route restored;
      accept 0 independently restored+regression complete; 1 failure observed;
      2 invalid options, 3 inconclusive, 4 execution error.`;

export const BOOT_HEALTH_HELP = `Usage:
  uiproof boot-health capture --config BOOT.json --authorized --output NEW_DIR [--json]
  uiproof boot-health verify --config BOOT.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIR [--json]
  uiproof boot-health accept --config BOOT.json --original ORIGINAL.json --sha256 HEX --authorized --output NEW_DIR [--json]

BOOT.json must be a small, private, independently authored JSON object:
  {"schemaVersion":"tvdoctor.boot-health-config/v1",
   "baseUrl":"http://127.0.0.1:3000/","path":"/dashboard",
   "heading":"Dashboard","expectedMainTextSha256":"64_lowercase_hex_digits"}

Capture requires one exact, unredirected HTTP 200 HTML GET and independently
observed persistently blank visible MAIN after bounded hydration checks.
The original witness SHA-256 and original.json must be kept unchanged.
An uncaught startup exception alone is not proof that the UI crashed.
Verify separately checks a unique visible heading and the SHA-256 of complete,
independently authored healthy MAIN text in a fresh browser. Its standalone
positive PAGE_CONTENT_RESTORED result does not check for new regressions.
Accept independently verifies repaired content, performs a fresh non-interactive
public QA scan, then rechecks the repaired content AFTER QA. Only complete
evidence permits PAGE_CONTENT_RESTORED. Never infer repair from HTTP 200,
the absence of a console exception, or a missing REVIEW finding.
Do not submit credentials, sensitive content or production mutation routes.
Exit: 0 standalone healthy verification or complete independent acceptance;
      1 negative original captured or original failure reproduced/new VERIFIED;
      2 invalid usage/config; 3 inconclusive; 4 unexpected execution error.`;
