# SPA route repair: blank content after a client-side navigation

**Available in the unreleased source checkout, not the published v0.1.0 release.** Use a disposable application you own or are authorised to test. This workflow performs a real browser document GET and a link click; delegated handlers and even GET endpoints can have side effects.

## 1. Discover and investigate

Run `uiproof site http://127.0.0.1:3000/workspace --input keyboard --max-pages 1 --spa --output NEW_SCAN_DIR`, or choose **Site** and opt in to SPA exploration in the localhost dashboard. Inspect `NEW_SCAN_DIR/site-index.html`, the private SPA graph, and the exact deferred frontier.

`spa.route-content-missing` is a **REVIEW lead**, not a proven defect. It means a same-document History route change left the visible main region blank after a bounded hydration grace period, despite substantive content before navigation. The destination might intentionally be empty. Check the client router, Suspense/hydration, data state, missing component guards, loading and empty-state UI; verify the intended destination with the product owner. Never infer a fix from HTTP 200 or the disappearance of this heuristic.

## 2. Author a positive expectation independently

The stronger standalone `spa-route-health` workflow is for a **public unauthenticated document GET followed by an exact same-document History route**. "Public" includes authorised localhost/private dev-network targets. Authenticated and login-gated routes are not supported by this oracle.

Create `spa-private.json` in a private directory (do not publish it to CI logs):

```json
{
  "schemaVersion": "tvdoctor.spa-route-health-config/v1",
  "baseUrl": "http://127.0.0.1:3000/",
  "sourcePath": "/workspace",
  "destinationPath": "/library",
  "linkName": "Open library",
  "heading": "Library",
  "expectedMainTextSha256": "<64-lowercase-hex-character-value>"
}
```

Compute the expected digest **from independently authored healthy MAIN text**, never from whatever the repaired app happens to show. Include all visible MAIN text in document order, including the heading and any remaining link labels. Normalisation is `NFKC`, then collapse whitespace to one space, then trim. For example, in PowerShell with Node.js:

```powershell
$env:EXPECTED_MAIN_TEXT = 'Library Independently specified healthy content describing the complete library view. Open library'
node -e "const c=require('node:crypto'); console.log(c.createHash('sha256').update(process.env.EXPECTED_MAIN_TEXT.normalize('NFKC').replace(/\s+/g,' ').trim()).digest('hex'))"
Remove-Item Env:EXPECTED_MAIN_TEXT
```

Replace the placeholder with the returned digest. The source link must be uniquely identified by accessible name and safely eligible. Redirects, multiple History hops, blocked resources, login/error shells, unstable content and incomplete observations fail closed. A valid empty state, such as "No results", is **not** treated as the blank defect.

## 3. Preserve the original, repair, independently accept

The source-checkout localhost dashboard (`npm run ui`) also offers a separate
**SPA route repair** workflow. Choose that workflow, enter the exact source and
destination paths, accessible link name, independently authored heading and
complete MAIN SHA-256; explicitly acknowledge permission to activate the
link on your test application. Capture the original and inspect the recorded
status. Only a source-pinned `VERIFIED_ORIGINAL` enables a subsequent **Verify
repair with fresh QA** action and explicit private config download. Repair
the application yourself, then run acceptance from that same original. A
counterfeit 200 remains `INCONCLUSIVE`; the dashboard preserves the original
for another attempt. Recent runs are local to the current dashboard session.

For CLI and private CI automation, the equivalent commands are:

Run the following from the source checkout, using **new output directories every time**:

```powershell
npm run uiproof -- spa-route-health capture --config spa-private.json --authorized --output .\Tests\spa-original --json

# Copy ORIGINAL_SHA from originalSha256 in the capture JSON (not from a recapture).
npm run uiproof -- spa-route-health verify --config spa-private.json --original .\Tests\spa-original\original.json --sha256 ORIGINAL_SHA --authorized --output .\Tests\spa-unrepaired --json

# Repair your application manually and rebuild/restart it. UIProof never modifies your application.
npm run uiproof -- spa-route-health accept --config spa-private.json --original .\Tests\spa-original\original.json --sha256 ORIGINAL_SHA --authorized --output .\Tests\spa-acceptance --json
```

`capture` returns exit **1** on `VERIFIED_ORIGINAL` (the negative finding is expected). `verify` may report `REPRODUCED`, `INCONCLUSIVE` or `ROUTE_CONTENT_RESTORED`; **standalone verify does not run regression QA**. Only `accept` composes the exact SHA-pinned original, a fresh authored-content browser check, separate source-page noninteractive QA from saved provenance, and a final browser recheck after QA. Acceptance reports `ROUTE_CONTENT_RESTORED` with exit **0** only when both independent positive observations and the fresh QA gate succeed. REVIEW and UNTESTED counts are still unresolved and this does not certify the whole application.

## 4. Reuse in CI

Keep `spa-private.json`, the exact saved `original.json`, and its out-of-band original SHA in private CI storage. After launching the exact authorised application build, run `spa-route-health accept` with the same original and a fresh output directory. Use the exit code to fail CI on reproduced, new VERIFIED, incomplete or changed evidence. Do not rotate the original baseline merely because a candidate build appears healthy; only a new explicitly authorised acceptance baseline should replace it.

This is a narrowly bounded browser oracle, not an OAuth test, arbitrary click crawler, client-router integration test suite, or full website safety assertion. New framework code-split requests or redirected state may be deliberately blocked; investigate `INCONCLUSIVE` rather than weakening the original target or accepting a different route.
