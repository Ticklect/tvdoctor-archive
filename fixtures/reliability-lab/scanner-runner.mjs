/* global URL, process, setTimeout, clearTimeout */
/** Run actual source UIProof scanners against controlled local broken/fixed fixtures. */
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startLabServer } from "./server.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "../..");
const cli = join(root, "packages", "cli", "dist", "bin.js");
const known = { scenario: ["dashboard", "catalog", "board"], variant: ["broken", "fixed", "both"],
  scanners: ["spa", "responsive", "keyboard"] };
const expected = {
  dashboard: { broken: { spa: ["spa.expanded-panel-mismatch"], responsive: [], keyboard: ["keyboard.modal-focus-escape"] },
    fixed: { spa: [], responsive: [], keyboard: [] } },
  catalog: { broken: { spa: [], responsive: ["responsive.document-overflow"], keyboard: ["keyboard.modal-focus-escape"] },
    fixed: { spa: [], responsive: [], keyboard: [] } },
  board: { broken: { spa: [], responsive: ["responsive.control-overlap"], keyboard: [] },
    fixed: { spa: [], responsive: [], keyboard: [] } },
};

function selection(args) {
  const options = { scenario: "dashboard,catalog,board", variant: "both", scanners: "spa,responsive,keyboard" };
  for (let i = 0; i < args.length; i += 2) {
    const key = { "--scenario": "scenario", "--variant": "variant", "--scanners": "scanners" }[args[i]];
    if (!key || !args[i + 1]) throw new Error("Options: --scenario dashboard,catalog,board --variant broken|fixed|both --scanners spa,responsive,keyboard");
    options[key] = args[i + 1];
  }
  const result = {};
  for (const key of ["scenario", "variant", "scanners"]) {
    const values = options[key] === "both" ? ["broken", "fixed"] : options[key].split(",");
    if (!values.length || values.some((value) => !known[key].includes(value))) throw new Error("Invalid " + key);
    result[key] = [...new Set(values)];
  }
  return result;
}

function call(args, timeoutMs = 95_000) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    let stdout = "";
    let stderr = "";
    let timeout = false;
    const append = (previous, bytes) => (previous + bytes.toString("utf8")).slice(-2500);
    child.stdout.on("data", (bytes) => { stdout = append(stdout, bytes); });
    child.stderr.on("data", (bytes) => { stderr = append(stderr, bytes); });
    const timer = setTimeout(() => { timeout = true; child.kill(); }, timeoutMs);
    let settled = false;
    const finish = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ...data, timeout, stdout, stderr });
    };
    child.once("error", (error) => finish({ exitCode: null, error: String(error) }));
    child.once("close", (code) => finish({ exitCode: code }));
  });
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function run() {
  const chosen = selection(process.argv.slice(2));
  if (!(await stat(cli).catch(() => null))?.isFile()) {
    throw new Error("Built CLI missing: run npm run build:packages first.");
  }
  const output = join(here, ".results", "scanner-" + new Date().toISOString().replace(/[:.]/gu, "-"));
  await mkdir(output, { recursive: true });
  const server = await startLabServer({ port: 0 });
  const summary = { schemaVersion: "tvdoctor.reliability-lab-run/v1", scope: "authorized-local-synthetic",
    origin: server.origin, output, scans: [] };
  try {
    for (const scenario of chosen.scenario) for (const variant of chosen.variant) for (const scanner of chosen.scanners) {
      const base = "/" + scenario + (variant === "fixed" ? "-fixed" : "");
      const route = scanner === "keyboard" && scenario === "dashboard" ? base + "/dialog"
        : scanner === "keyboard" && scenario === "catalog" ? base + "/product-1" : base;
      const target = server.origin + route;
      const directory = join(output, scenario + "-" + variant + "-" + scanner);
      const args = scanner === "spa"
        ? ["site", target, "--input", "keyboard", "--mode", "quick", "--max-pages", "1", "--spa", "--output", directory]
        : scanner === "responsive"
          ? ["responsive", target, "--mode", "quick", "--max-pages", "1", "--output", directory]
          : ["scan", target, "--input", "keyboard", "--mode", "quick", "--max-actions", "40",
            "--max-states", "25", "--max-duration-ms", "12000", "--output", directory];
      const evidencePath = join(directory, scanner === "spa" ? "spa/spa-journey.json"
        : scanner === "responsive" ? "responsive-result.json" : "report.json");
      process.stdout.write("RUN " + scenario + " " + variant + " " + scanner + " " + route + "\n");
      const execution = await call(args);
      const result = await readJson(evidencePath);
      const index = scanner === "spa" ? await readJson(join(directory, "site-index.json")) : null;
      const issues = result?.findings ?? result?.issues ?? [];
      const findings = issues.map((issue) => ({
        rule: issue.rule ?? issue.ruleId ?? issue.type ?? null,
        confidence: issue.confidence ?? null,
        ...(issue.viewport ? { viewport: issue.viewport } : {}),
      }));
      const expectations = expected[scenario][variant][scanner];
      const status = result?.status ?? result?.run?.status ?? "report-unavailable";
      const completed = status === "completed" || status === "complete";
      const detectedRules = expectations.filter((rule) => findings.some((finding) => String(finding.rule) === rule));
      const record = {
        scenario, variant, scanner, route, exitCode: execution.exitCode, timedOut: execution.timeout,
        status, ...(index ? { siteStatus: index.status } : {}), findings, expectedRules: expectations,
        detectedRules,
        deferredCount: scanner === "spa" ? result?.deferred?.length ?? null
          : scanner === "responsive" ? result?.pagesDeferred ?? null : null,
        terminationReasons: result?.terminationReasons ?? result?.termination ??
          result?.coverage?.budget?.exhausted ?? [],
        reportPath: result ? evidencePath : null,
        note: !completed ? "Incomplete scan: missing rules are not confirmed misses"
          : expectations.length && detectedRules.length < expectations.length ? "Potential miss; inspect actual coverage"
            : !expectations.length && findings.length ? "Unexpected review leads; inspect for false positives"
              : "Observed result matches this limited rule oracle",
        logs: [execution.stdout, execution.stderr].filter(Boolean).map((entry) => entry.slice(-500)),
      };
      summary.scans.push(record);
      await writeFile(join(output, "audit-summary.json"), JSON.stringify(summary, null, 2) + "\n");
      process.stdout.write("RESULT " + status + " " + findings.map((entry) => entry.rule).join(",") +
        " exit=" + String(execution.exitCode) + "\n");
    }
  } finally {
    await server.close();
  }
  process.stdout.write("SUMMARY " + join(output, "audit-summary.json") + "\n");
}
run().catch((error) => {
  process.stderr.write("Reliability lab scanner failure: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
