# Boot Health: blank on the initial document load

**Status (2026-11-03): implementation in progress, source checkout only,
unreleased, end-to-end validation pending.** The public `v0.1.0` Windows
ZIP and npm do **not** ship this command or dashboard workflow. Do not use
an unverified Boot Health implementation as a release gate yet.

Use Boot Health when **one exact public document URL returns HTTP 200 but
its visible `MAIN` stays blank on direct navigation**. A page that turns
blank only after clicking an SPA link belongs to
[SPA route repair](spa-route-repair.md); an actual 404/410 belongs to
[public route health](product-direction-2026-11-01.md#2026-11-02-mainstream-developer-onboarding-and-nonmodal-discovery-milestone).
For modal focus, browser exceptions and general discovery use `qa`.

## Start from the localhost UI

In a built source checkout, start the authorised disposable test application,
then run `npm run uiproof -- ui`. Open the printed loopback address and,
under **What is going wrong with your website?**, select **Page loads
blank**. Enter the canonical HTTP(S) **base origin** (for example,
`http://127.0.0.1:3000`) in the website field and an **exact public path**
(for example, `/dashboard`) in the Boot Health form. These are separate
fields; omit credentials, query strings, fragments, encoded paths, login
and mutating endpoints.

Enter a **unique expected visible heading in `MAIN`** and a lowercase
SHA-256 of the **entire expected healthy visible `MAIN` text**.
Independently author both from a trusted app requirement, fixture or known
healthy version **before** interpreting the broken or repaired page. The
**Compute SHA-256 locally** helper can hash your authored text inside the
browser and clears the text input afterward. It normalises Unicode as
**NFKC**, replaces consecutive Unicode whitespace with one ASCII space,
and trims leading/trailing whitespace. A title hash, partial excerpt,
broken-page copy or guessed repaired-page text is not sufficient.

Check the explicit authorization for the **exact public GET**, then capture.
The form shows the original SHA and, after a valid capture, a separate
**After repair: independently verify page and scan fresh** action. It
reports the initial and post-QA content checks separately from fresh
VERIFIED / REVIEW / UNTESTED findings. For inconclusive acceptance use
**Retry verification using original blank-page witness**, keeping the same
original SHA instead of recapturing a new baseline. The download of the
private config includes the page URL and must remain local. Controls may
be unavailable while source integration is still in progress.

## CLI: exact private configuration

Build this checkout (`npm ci`, `npm run build`). Create a small private
`boot.json`, replacing the example SHA with the actual 64-character
lowercase digest of the expected full `MAIN` text:

```json
{
  "schemaVersion": "tvdoctor.boot-health-config/v1",
  "baseUrl": "http://127.0.0.1:3000/",
  "path": "/dashboard",
  "heading": "Dashboard",
  "expectedMainTextSha256": "REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS"
}
```

For example, if `healthy-main.txt` contains the complete independently
authored visible `MAIN` text in UTF-8, compute its fingerprint with Node
before capture:

```powershell
node -e "const fs=require('node:fs');const crypto=require('node:crypto');const text=fs.readFileSync('healthy-main.txt','utf8').normalize('NFKC').replace(/\s+/gu,' ').trim();console.log(crypto.createHash('sha256').update(text,'utf8').digest('hex'))"
```

This full content must be substantial (currently at least 64 normalised
characters and longer than the authored heading by at least 24); record
it from independent specifications or a known healthy state. In the config,
`baseUrl` is strictly the canonical origin with optional trailing slash.
The `path` is one canonical public path without a query, fragment,
encoding, traversal or mutating route segment.

```powershell
# Capture the intentionally broken original. This returns exit 1 on a valid blank witness.
npm run uiproof -- boot-health capture --config boot.json --authorized --output ./boot-original --json

# Preserve the returned originalSha256 and original.json unchanged.
# After fixing the running app, supply the 64-hex originalSha256 in place of HEX.
npm run uiproof -- boot-health verify --config boot.json --original ./boot-original/original.json --sha256 HEX --authorized --output ./boot-verify --json

# Full gate: independent positive check, fresh noninteractive QA, positive recheck.
npm run uiproof -- boot-health accept --config boot.json --original ./boot-original/original.json --sha256 HEX --authorized --output ./boot-accept --json
```

Each `--output` must name a **new, distinct directory**. Retain the original
`original.json` bytes, printed SHA-256 and exact private `boot.json`.
Verification or acceptance with changed evidence/configuration, another
page, missing authorization or a reused output directory fails closed.
Do not add URL, heading, secret or local path to public CI output.

## What the statuses prove

| Stage | Possible outcome | Meaning |
| --- | --- | --- |
| `capture` | `VERIFIED_ORIGINAL` (exit 1) | One exact unredirected public HTTP 200 HTML document with a single `MAIN` stably blank across three observations including a 1.8-second hydration grace. **Negative witness, not proof of a defect.** |
| `verify` | `PAGE_CONTENT_RESTORED` (exit 0), `REPRODUCED` (1), `INCONCLUSIVE` (3) | A new isolated browser observes the exact authored non-shell visible `MAIN` content and heading twice, or the original blank condition still holds, or no reliable decision is available. **No regression QA is included.** |
| `accept` | `PAGE_CONTENT_RESTORED` (exit 0), `REPRODUCED` / `NEW_VERIFIED` (1), `INCONCLUSIVE` (3), `ERROR` (4) | Success requires **two independent positive content observations with completed fresh noninteractive QA between them**, zero VERIFIED fresh findings and unchanged source evidence. |

Invalid command/config usage exits `2`; unexpected execution errors exit
`4`. The `--json` output is bounded to machine-safe status, original
hash, counts and reasons; the sensitive private files remain local.
`REVIEW` findings and `UNTESTED` coverage remain visible. Even successful
acceptance certifies only this exact authored public page and the bounded QA
run. It cannot certify all app behavior, user journeys or WCAG compliance.

## When to withhold a repair claim

Intentional empty states, delayed hydration after the bounded grace, a
missing or duplicate `MAIN`/heading, a login/error shell, non-200 response,
redirect, mismatched full-content hash or drift in the original/config
must never yield an accepted repair. A page returning 200, a stopped
exception, a disappeared REVIEW issue or a newly visible heading alone
is insufficient. If the expected healthy text cannot be authored
independently, select a diagnostic REVIEW workflow instead.

Test only routes you own or are explicitly authorized to GET on disposable
development/test infrastructure. Even an HTTP GET can produce side effects
on a broken server; never use a purchase, logout, approval or destructive
endpoint. Credentials, customer SSO, redirects, authenticated pages,
production websites and arbitrary external routes are outside this
public, single-document oracle. The first validation milestone is a genuine
Chromium negative original → unchanged SHA → actual repair → independent
QA → post-QA positive outcome, plus counterfeit/late-hydration counterexamples
and clean installed-consumer smoke. **These Boot Health test results have
not been reported as passing.**
