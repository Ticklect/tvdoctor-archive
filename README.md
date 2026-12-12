![UIProof — UI debugging for coding agents. Scan with MCP, fix in code, verify the repair.](docs/assets/uiproof-hero.svg)

# UIProof

<p align="center">
  <a href="https://github.com/Ticklect/UIProof/actions/workflows/ci.yml"><img alt="UIProof CI" src="https://github.com/Ticklect/UIProof/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="AGPL-3.0-only Licence" src="https://img.shields.io/badge/licence-AGPL--3.0--only-36A3FF"></a>
  <a href="package.json"><img alt="Development checkout Node 22.13+ or 24" src="https://img.shields.io/badge/dev%20Node-22.13%2B%20%7C%2024-42E8E0"></a>
</p>

**Local MCP tools for finding UI bugs and verifying your coding agent’s fixes.**

UIProof gives Codex, Claude Code, and other MCP-capable agents an independent
view of a running web app. It explores keyboard navigation, returns
evidence-backed findings, and retests supported failures after your agent
changes the source. UIProof runs the scanner and stores its evidence on your
machine.

This project was previously called TVDoctor. The CLI now includes `uiproof` and
`uiproof-mcp`. Existing `tvdoctor` and `tvdoctor-mcp` commands, MCP server ID,
and `tvdoctor_*` tool names remain compatible. For the original Windows ZIP,
follow the [v0.1.0 instructions](packaging/windows/INSTALL.md#legacy-windows-download).

[See a real dashboard scan and the false positive it exposed](docs/dashboard-demo.md)

## Connect your coding agent

From the UIProof source checkout, use Node 22.13+ or 24. Install dependencies,
build the packages, and install the matching Chromium runtime.

```sh
npm ci
npm run build:packages
npm run uiproof -- setup
```

From the same directory, register the server with the agent you use.

**Codex**

```sh
codex mcp add uiproof -- node "$PWD/packages/cli/dist/mcp-bin.js"
```

**Claude Code**

```sh
claude mcp add --scope user --transport stdio uiproof -- node "$PWD/packages/cli/dist/mcp-bin.js"
```

Open a new agent session in the project you want to test, start its local
development server, and give the agent its URL. Replace the example address
with your own.

> I authorize testing my local app at `http://127.0.0.1:5173/`. Use UIProof
> to scan its keyboard navigation and inspect the evidence. Fix a confirmed
> issue in the source, then verify the original finding if its rule is
> supported. Report what was verified and what coverage remains untested.

If your client exposes MCP prompts, select `tvdoctor_repair_workflow` for the
same guided workflow.

1. **Scan.** The agent calls `tvdoctor_scan` with the authorized URL. Use
   `input: "remote"` for TV D-pad navigation or keep the keyboard default.
   Call `tvdoctor_findings` with the returned `scan_id` and `wait_ms: 15000`
   to wait for evidence. Repeat the read while pending. For status alone,
   use `tvdoctor_status`.
2. **Read the evidence.** `tvdoctor_triage` prioritizes findings on a completed
   single-page scan. `tvdoctor_findings` gives observed issues and coverage,
   and `tvdoctor_issue_details` gives available reproduction steps.
3. **Fix the code.** The agent uses the observations to locate the cause in
   your project, edits the source, and reloads or restarts the app.
4. **Verify the original.** The agent calls `tvdoctor_verify_fix` with the
   original scan and issue IDs. A supported replay returns `FIXED`,
   `REPRODUCED`, or `INCONCLUSIVE`. A fresh matching scan and `tvdoctor_compare`
   provide a separate regression check.

Keep the original MCP session open through verification. Scan IDs and their
evidence belong to that session. See the [MCP setup and tool guide](docs/mcp-server.md)
for Cursor, VS Code, other MCP clients, and additional scan modes.

## Test your app from the command line

After setup, run the command that matches your target. Replace the example URL
or APK path with an app you have permission to test.

```sh
npm run uiproof -- doctor
npm run uiproof -- scan http://127.0.0.1:5173/ --input keyboard --mode quick
npm run uiproof -- test http://127.0.0.1:5173/ --mode quick
npm run uiproof -- test --apk ./app.apk --mode quick
```

The keyboard scan checks Tab and Shift+Tab. Both `test` commands exercise
TV remote navigation. The APK command installs the app on the only online
authorized Android device. Use `--device SERIAL` to pick a specific test device.
On first use, enable TVDoctor Observer in Android Accessibility settings when
prompted, then repeat the command. See [Android setup](docs/drivers/android.md).

Open the HTML report printed by the CLI. A partial run leaves work untested.
For Android, check the coverage ledger for actions reserved for manual review
even when automated navigation completes.

## Current scope

UIProof's local MCP server supports browser keyboard and D-pad scans, bounded site
discovery, responsive review, and evidence-backed findings.
Web and MCP support are Experimental. Independent fix verification covers eligible
original modal-focus failures, including focus escape, Tab focus loss, and
failure to move focus into a newly opened modal.

- **VERIFIED** means the original scan captured deterministic failure evidence.
  A supported original finding must replay as **FIXED** to verify a repair.
- **REVIEW** means a result needs further investigation, such as a layout
  heuristic or an observed JavaScript exception.
- **UNTESTED** means the required coverage or evidence was unavailable.
  Report the termination reason and remaining work for partial scans.

Compare only compatible completed scans. A missing finding in a follow-up scan
does not prove the repair. [MCP tool guide](docs/mcp-server.md) ·
[Known limitations](docs/limitations.md)

## Run the same checks outside an agent

### Source checkout

Use the CLI for scripts and CI, or open the local dashboard to inspect
findings and evidence. Start an authorised local app first.

```sh
npm run uiproof -- scan http://127.0.0.1:5173/ --input keyboard
npm run uiproof -- ui
```

[CLI and CI workflow](docs/cli-workflow.md) · [CLI command reference](packages/cli/README.md)

### Windows release bundle

UIProof is not published to npm yet. The
[v0.1.0 Windows ZIP](https://github.com/Ticklect/UIProof/releases/tag/v0.1.0)
is an earlier TV-navigation preview. The MCP server requires the current source
checkout.

## Try the packaged demo

From the source checkout, run `npm run build` and
`npm run uiproof -- setup`, then `npm run uiproof -- demo`. The bundled
Northstar fixture reproduces its seeded Home `More info` focus failure
(`remote.reachability`). The earlier packaged run recorded **6 actions, 1 state, 1 issue**.
The current checkout used 7 actions in a local run. The replay returns
`REPRODUCED`. This is controlled seeded evidence, not a measure of production accuracy.
[Sample report](docs/sample-report.md) · [Demo details](docs/demo.md)

## Experimental boundaries

TV remote and D-pad navigation remain available through the shared engine.
Android TV is Experimental. Check the driver guides for setup and the current
physical-device evidence. [TV navigation examples](docs/examples.md) ·
[Android TV driver](docs/drivers/android.md)

UIProof keeps evidence on the local machine. Treat screenshots and visible
app content as sensitive. Review report artifacts before sharing. The CLI
provides `uiproof privacy`, `--no-screenshots`, and
`--target-redaction origin`. Session video is opt-in with `--record-video`.
[Privacy guide](docs/privacy.md)

## CLI exit codes

| Code | Meaning |
| ---: | --- |
| `0` | Completed under the requested failure policy. The seeded demo also uses `0` when its original issue reproduces. |
| `1` | Findings failed policy, a standalone replay reproduced the issue, a baseline regressed, or a required environment is unavailable. |
| `2` | Command usage is invalid. |
| `3` | Result is partial or inconclusive. |
| `4` | Execution failed before a trustworthy result was produced. |

A standalone replay that returns `REPRODUCED` exits `1`.

## Contributing

[Contribution guide](CONTRIBUTING.md) · [Security policy](SECURITY.md) ·
[AGPL-3.0-only licence](LICENSE)
