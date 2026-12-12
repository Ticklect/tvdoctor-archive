# Actual framework market fixtures (source checkout only)

These deliberately separate apps exercise a local TVDoctor **public** CLI:

| Fixture | Real runtime / source |
| --- | --- |
| `react` | React 19 + ReactDOM 19, client JSX rendered by Vite |
| `next` | Next.js 15 App Router pages, React client components and Next navigation |
| `vue` | Vue 3 reactive component, Vue virtual-DOM rendering |
| `svelte` | Svelte 5 `.svelte` component compiled with the real Svelte compiler |

An isolated Node reverse proxy in `shared/gateway.mjs` provides **real HTTP 302 login redirects, HttpOnly session cookies and protected route enforcement**. It serves no app HTML. The four frameworks render their own login, invoice modal and settings interfaces. Test-controlled state switches from a broken invoice modal to a repaired focus trap, then to a new settings-modal focus regression or a denied protected route. The browser must authenticate through `type-from-env` journeys; secrets are not written in the app source or browser request parameters.

The fixture dependency lockfile and `node_modules` live under this directory. They are intentionally independent of the monorepo root lock. To install missing dependencies without workspaces or npm lifecycle scripts:

```bash
npm install --prefix fixtures/framework-market --workspaces=false --ignore-scripts --no-audit --no-fund
```

For a **static** test of dependency readiness, without Chromium:

```bash
npx vitest run packages/cli/test/framework-market-live.integration.test.ts --maxWorkers=1 --no-file-parallelism
```

Four real browser cases, including the public `project` and `project-accept` CLI, plus the public `qa` unauthenticated redirect guard, require `TVDOCTOR_FRAMEWORK_MARKET_LIVE=1`. Only run those with an exclusive Chromium slot, serially. On PowerShell:

```powershell
$env:TVDOCTOR_FRAMEWORK_MARKET_LIVE = '1'
try { npx vitest run packages/cli/test/framework-market-live.integration.test.ts --maxWorkers=1 --no-file-parallelism --reporter=dot }
finally { Remove-Item Env:TVDOCTOR_FRAMEWORK_MARKET_LIVE -ErrorAction SilentlyContinue }
```

These are evidence-oriented acceptance **tests**, not a promise that the current product detects or fixes every framework defect. A missing login, incomplete journey, inaccessible protected route, reproduced original or new VERIFIED regression must never be converted to a passing `project-accept`. No framework result may be represented as green until its corresponding public CLI commands, reports and independent verification have passed.

## First Chromium run (1 November 2026)

The first one-slot serial run was **red** (4/4 framework cases failed): React and Svelte originals returned `INCONCLUSIVE` (native 3); Next.js and Vue originals reached `FINDINGS` (native 1), but post-repair `project-accept` returned `INCONCLUSIVE` (native 3). No positive repair acceptance or new-regression verification was established. This initial run cleaned up its temporary directories, so exact route-level reasons cannot be recovered. After the run, the test was improved to emit bounded stage diagnostics and preserve failing original, verification, regression and acceptance files in **ignored local** `artifacts/` subdirectories. This improvement has not yet been exercised live. The unauthenticated public `qa` redirect guard was also added afterward and has not been run live. Investigate report reasons, journey setup and independent replay classification before changing product behavior; never loosen the test gate merely to turn the matrix green.

## Second targeted evidence pass (React and Next.js only)

With prime-authorised exclusive Chromium access, a second serial run tested **only React and Next**, 27.93 seconds total. Both produced `INCONCLUSIVE` (native 3), and their failed-run artifacts are preserved in local ignored `artifacts/react-*` and `artifacts/next-*` folders:

- React: both routes `INCONCLUSIVE`, per-route `check-inconclusive`; invoices `report.json` is a failed browser-session report with zero actions and skipped navigation. The local framework server and auth gateway separately passed HTTP readiness, so the **browser-session failure remains unclassified**; do not assume a React detector defect.
- Next.js: invoices `INCONCLUSIVE` and settings `PASS`. The invoices report shows completed navigation exploration, 19 actions and a genuinely observed deterministic `keyboard.modal-focus-escape` transition (TAB from `Review export` to outside `Invoices`). But the *independent fresh evidence capture failed*: replays unavailable, screenshots/transition proof failed and the report run is `partial`. The CLI correctly withheld VERIFIED/PASS rather than silently promoting the original observation. See `invoices/report.json`, `invoices/stage-ledger.json` and the report's evidence descriptors for exact proof status.

The later run did not exercise Vue, Svelte, `qa` redirect checks, repaired verification or newly introduced regression. Existing findings should not be described as independent post-repair acceptance until those gates pass. No product source was changed to disguise this shortfall.
