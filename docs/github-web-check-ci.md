# GitHub Actions: developer web check from source

This is an incremental, **source-checkout-only** integration for the existing
`uiproof check` command. It does not replace `tvdoctor ci`, its JUnit export,
or the existing root `action.yml` navigation Action.

The adapter is `scripts/tvdoctor-web-check-ci.mjs`. It invokes the actual
compiled source CLI at `packages/cli/dist/bin.js` with `check URL --json`.
It is not a second scanner or severity engine.

## Run locally

Build current UIProof source and install Chromium:

~~~sh
npm ci
npm run build
npx playwright install chromium --with-deps
~~~

Start your web app at a **runner-local** HTTP(S) URL. Then:

~~~sh
node scripts/tvdoctor-web-check-ci.mjs \
  --target http://127.0.0.1:4173/ \
  --output ./tvdoctor-pr-check \
  --mode quick \
  --fail-on high \
  --source-root .
~~~

Copy `examples/github-actions/tvdoctor-web-check.yml` to
`.github/workflows/tvdoctor-web-check.yml` for a full GitHub example.
It is immediately runnable **in this UIProof source monorepo**. The
example uses the intentionally broken streaming fixture and therefore
defaults to manually triggered `workflow_dispatch` instead of adding
a permanently red PR gate. To use with an ordinary web app, replace
the application build/start/readiness steps and local target URL; then
add `pull_request`. The workflow must have the current UIProof source
available, not just a published older package.

The source `check` feature is unreleased; **do not present this example
as compatible with `Ticklect/UIProof@v0.1.0`**. Pin a later verified
immutable tag/commit when an external consumer integration becomes
available rather than following a moving branch.

## What GitHub receives

- A job summary containing the actual native CLI classification,
  threshold and original VERIFIED/REVIEW/UNTESTED counts, plus a
  bounded list of original VERIFIED issue IDs.
- Bounded GitHub Actions warning annotations for VERIFIED issue IDs.
  No source file or line is guessed: source correlation can show exact
  text matches but cannot independently prove a root cause.
- An `always()` artifact upload of the **original UIProof output
  directory**, including `report.json`, `report.html`, screenshots and
  evidence when produced. The adapter never rewrites the report.

This adapter **does not claim SARIF support**. The optional
`--source-root` argument enables bounded exact-text identifier
correlation in original report exports. Such hints are not sufficient
to claim causal code locations in SARIF. The native `tvdoctor ci`
command continues to provide the existing CI JUnit output.

## Exit codes and fail-closed behavior

The wrapper preserves the source CLI's gate and codes: **0** means no
policy-violating VERIFIED failures under completed observed coverage;
**1** means VERIFIED findings/regression; **2** invalid CLI arguments;
**3** inconclusive evidence; **4** execution failure.

The adapter refuses to turn a CLI success into green if the response
is missing, contradictory or points outside the expected report
bundle: it returns **3** in that case. If the source CLI itself exits
nonzero, its original code remains authoritative.

## Security and limitations

- Use ephemeral local test deployments; avoid production or sensitive
  authenticated accounts. Additional interactions require an explicit
  `--interactions` switch.
- The target argument rejects URLs with credentials, query strings or
  fragments. The adapter does not forward raw CLI stdout/stderr,
  original browser URLs, descriptions, source snippets or credentials
  to GitHub annotations/summary.
- The **original report artifacts may contain application content**
  such as screenshots. Repository artifact access must be restricted
  appropriately; use test data and short retention. This wrapper is
  not a substitute for UIProof privacy controls.
- The JSON output is bounded; report path must be the owned regular
  `report.json` in the selected output directory, not a symlink or
  other directory. Use a fresh output directory for every CI run.
- A passing bounded check is not a certification of a bug-free app,
  overall site coverage, or WCAG conformance. REVIEW observations
  still require independent human assessment.

## Tests

~~~sh
npm run build:packages
node --test scripts/tvdoctor-web-check-ci.test.mjs
~~~

The tests exercise the **real compiled source CLI's check JSON
format and exit classification with injected scan operations**, plus
the CI adapter's own parsing, status preservation, sanitized logs,
original report byte preservation, path restrictions and error gates.
They do not claim a live browser scan.
