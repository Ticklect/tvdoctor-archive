import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import {
  hasOnlyEmptyDirectories,
  removeTemporaryTree,
  WINDOWS_NATIVE_CLEANUP_TIMEOUT_MS,
  windowsNativeCleanupScript,
} from "./package-smoke-cleanup.mjs";

import { windowsShimCommand } from "./windows-shim-command.mjs";

const repositoryRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const temporaryPrefix = path.join(tmpdir(), "tvdoctor-package-smoke-");
const packageDefinitions = [
  ["@tvdoctor/baseline", "baseline"],
  ["tvdoctor", "cli"],
  ["@tvdoctor/core", "core"],
  ["@tvdoctor/driver-android", "driver-android"],
  ["@tvdoctor/driver-roku", "driver-roku"],
  ["@tvdoctor/driver-web", "driver-web"],
  ["@tvdoctor/pack-streaming", "pack-streaming"],
  ["@tvdoctor/pack-web", "pack-web"],
  ["@tvdoctor/protocol", "protocol"],
  ["@tvdoctor/reporters", "reporters"],
];

const npmCliPath = process.env.npm_execpath;
if (npmCliPath === undefined || !path.isAbsolute(npmCliPath)) {
  throw new Error("Run the package smoke through npm so its cross-platform CLI entry point is available.");
}
const npxCliPath = path.join(path.dirname(npmCliPath), "npx-cli.js");

function runNpm(arguments_, options) {
  return run(process.execPath, [npmCliPath, ...arguments_], options);
}

function runNpx(arguments_, options) {
  return run(process.execPath, [npxCliPath, ...arguments_], options);
}

function runInstalledShim(shimPath, arguments_, options) {
  return runInstalledShimWithStatuses(shimPath, arguments_, [0], options);
}

function runInstalledShimWithStatuses(shimPath, arguments_, statuses, options) {
  if (process.platform !== "win32") return runWithStatuses(shimPath, arguments_, statuses, options);
  return runWithStatuses(
    process.env.ComSpec ?? "cmd.exe",
    ["/d", "/s", "/c", windowsShimCommand(shimPath, arguments_)],
    statuses,
    { ...options, windowsVerbatimArguments: true },
  );
}

function run(command, arguments_, options = {}) {
  return runWithStatuses(command, arguments_, [0], options);
}

function runWithStatuses(command, arguments_, statuses, options = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    ...(options.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    ...(options.input === undefined ? {} : { input: options.input }),
    env: {
      ...process.env,
      NO_COLOR: "1",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      ...options.env,
    },
    maxBuffer: 20 * 1024 * 1024,
    timeout: options.timeout ?? 5 * 60 * 1000,
  });

  if (result.error !== undefined) {
    throw result.error;
  }
  if (!statuses.includes(result.status)) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${arguments_.join(" ")} exited ${result.status}${detail === "" ? "" : `:\n${detail}`}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

/** An isolated child serves the harmless QA fixture while spawnSync runs the installed CLI. */
async function startInstalledQaFixture() {
  const process_ = spawn(process.execPath, [path.join(repositoryRoot, "scripts", "qa-smoke-server.mjs")], {
    cwd: repositoryRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const target = await new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      process_.stdout.off("data", onData);
      process_.off("error", onError);
      process_.off("exit", onExit);
      if (error !== null) reject(error);
      else resolve(url);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 512) return finish(new Error("QA smoke server sent excessive startup output"), null);
      const match = /^QA_SMOKE_URL=(http:\/\/127\.0\.0\.1:\d+\/workspace)\s*$/u.exec(buffer);
      if (match) finish(null, match[1]);
    };
    const onError = () => finish(new Error("Unable to launch isolated QA smoke fixture"), null);
    const onExit = () => finish(new Error("QA smoke fixture exited before serving"), null);
    const timeout = setTimeout(() => finish(new Error("QA smoke fixture did not become ready"), null), 10_000);
    process_.stdout.on("data", onData);
    process_.once("error", onError);
    process_.once("exit", onExit);
  }).catch((error) => {
    process_.kill();
    throw error;
  });
  return { target, close: async () => {
    process_.kill();
    if (process_.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => process_.once("close", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
  } };
}

/** The installed consumer must prove a browser History route, not just source imports. */
async function startInstalledSpaRouteFixture() {
  const child = spawn(process.execPath, [path.join(repositoryRoot, "scripts", "spa-route-smoke-server.mjs")], {
    cwd: repositoryRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const target = await new Promise((resolveStart, rejectStart) => {
    let buffer = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error !== null) rejectStart(error);
      else resolveStart(value);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 512) return finish(new Error("SPA fixture printed excessive startup text"), null);
      const found = /^SPA_SMOKE_URL=(http:\/\/127\.0\.0\.1:\d+\/workspace)\s*$/u.exec(buffer);
      if (found) finish(null, found[1]);
    };
    const onError = () => finish(new Error("Unable to start isolated SPA fixture"), null);
    const onExit = () => finish(new Error("SPA fixture exited before readiness"), null);
    const timeout = setTimeout(() => finish(new Error("SPA fixture startup timeout"), null), 10_000);
    child.stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  }).catch((error) => { child.kill(); throw error; });
  return { target, close: async () => {
    child.kill();
    if (child.exitCode === null) {
      await Promise.race([new Promise((done) => child.once("close", done)),
        new Promise((done) => setTimeout(done, 2_000))]);
    }
  } };
}

/** Exercise the installed consumer's REAL localhost UI, not monorepo source imports. */
async function startInstalledProjectUi(consumerDirectory) {
  const entry = path.join(consumerDirectory, "node_modules", "tvdoctor", "dist", "bin.js");
  await statReport(entry, "installed dashboard entrypoint");
  const child = spawn(process.execPath, [entry, "ui"], {
    cwd: consumerDirectory, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const origin = await new Promise((resolveStart, rejectStart) => {
    let buffer = "";
    let finished = false;
    const done = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error !== null) rejectStart(error);
      else resolveStart(value);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 1024) return done(new Error("Installed UI printed excessive startup output."), null);
      const found = /UIProof local dashboard: (http:\/\/127\.0\.0\.1:\d+)\//u.exec(buffer);
      if (found) done(null, found[1]);
    };
    const onError = () => done(new Error("Installed UI could not launch."), null);
    const onExit = () => done(new Error("Installed UI exited before local readiness."), null);
    const timeout = setTimeout(() => done(new Error("Installed UI readiness timed out."), null), 20_000);
    child.stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    // Browser/app diagnostics are never streamed to the package-smoke logs.
    child.stderr.on("data", (data) => { void data; });
  }).catch((error) => {
    child.kill();
    throw error;
  });
  return { origin, close: async () => {
    child.kill();
    if (child.exitCode === null) {
      await Promise.race([
        new Promise((done) => child.once("close", done)),
        new Promise((done) => setTimeout(done, 2_000)),
      ]);
    }
  } };
}

function normalisePackagePath(value) {
  return value.replace(/^\.\//u, "").replaceAll("\\", "/");
}

function declaredExportSpecifiers(packageName, exportsField) {
  if (exportsField === undefined) return [packageName];
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return [packageName];
  if (exportsField === null || typeof exportsField !== "object") {
    throw new TypeError(`${packageName} has an invalid exports field.`);
  }

  const keys = Object.keys(exportsField);
  if (keys.length === 0 || keys.every((key) => !key.startsWith("."))) {
    return [packageName];
  }
  return keys
    .filter((key) => !key.includes("*"))
    .map((key) => key === "." ? packageName : `${packageName}${key.slice(1)}`);
}

function verifyPackResult(definition, manifest, packResult) {
  const [packageName] = definition;
  if (packResult.name !== packageName || packResult.version !== manifest.version) {
    throw new Error(`${packageName} tarball identity does not match its manifest.`);
  }

  const entries = new Map(packResult.files.map((entry) => [normalisePackagePath(entry.path), entry]));
  const required = new Set([
    "package.json",
    "README.md",
    "LICENSE",
    normalisePackagePath(manifest.main),
    normalisePackagePath(manifest.types),
  ]);
  if (manifest.bin !== undefined) {
    for (const binPath of Object.values(manifest.bin)) required.add(normalisePackagePath(binPath));
  }
  if (packageName === "@tvdoctor/driver-android") {
    required.add("observer/tvdoctor-observer.apk");
    required.add("observer/observer-manifest.json");
  }
  if (packageName === "tvdoctor") {
    required.add("dist/demo-fixture/index.html");
  }

  const missing = [...required].filter((entry) => !entries.has(entry));
  if (missing.length > 0) {
    throw new Error(`${packageName} tarball is missing: ${missing.join(", ")}`);
  }

  for (const [entryPath, entry] of entries) {
    const allowed = entryPath === "package.json"
      || entryPath === "README.md"
      || entryPath === "LICENSE"
      || entryPath.startsWith("dist/")
      || (packageName === "@tvdoctor/driver-android"
        && (entryPath === "observer/tvdoctor-observer.apk"
          || entryPath === "observer/observer-manifest.json"));
    if (!allowed) {
      throw new Error(`${packageName} unexpectedly packs ${entryPath}.`);
    }
    if (/(^|\/)(?:\.env(?:\.|$)|\.npmrc$|id_rsa$|id_ed25519$|credentials?|secrets?)(?:\/|$)/iu.test(entryPath)) {
      throw new Error(`${packageName} packs a secret-like path: ${entryPath}.`);
    }
    if (/\.(?:ts|tsx)$/u.test(entryPath) && !/\.d\.ts$/u.test(entryPath)) {
      throw new Error(`${packageName} packs TypeScript source: ${entryPath}.`);
    }
    if (required.has(entryPath) && entry.size === 0) {
      throw new Error(`${packageName} packs an empty required file: ${entryPath}.`);
    }
  }

  if (![...entries.keys()].some((entry) => /^dist\/.*\.js$/u.test(entry))) {
    throw new Error(`${packageName} tarball contains no runtime JavaScript.`);
  }
  if (![...entries.keys()].some((entry) => /^dist\/.*\.d\.ts$/u.test(entry))) {
    throw new Error(`${packageName} tarball contains no TypeScript declarations.`);
  }
}

async function verifyPublicationClosure() {
  const manifests = new Map();
  const directoryByName = new Map();
  for (const [name, directory] of packageDefinitions) {
    const manifest = JSON.parse(await readFile(path.join(repositoryRoot, "packages", directory, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.private === true) {
      throw new Error(`${name} is missing or is no longer a publishable workspace.`);
    }
    if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(manifest.version)) {
      throw new Error(`${name} has no valid publishable version.`);
    }
    manifests.set(name, manifest);
    directoryByName.set(name, directory);
  }

  // New public workspaces must be part of the release proof.
  for (const entry of await readdir(path.join(repositoryRoot, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    let manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(repositoryRoot, "packages", entry.name, "package.json"), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (manifest.private !== true && !directoryByName.has(manifest.name)) {
      throw new Error(`Public workspace ${manifest.name} is missing from package smoke coverage.`);
    }
  }

  const lock = JSON.parse(await readFile(path.join(repositoryRoot, "package-lock.json"), "utf8"));
  for (const [name, manifest] of manifests) {
    const directory = directoryByName.get(name);
    const locked = lock.packages?.[`packages/${directory}`];
    if (locked?.version !== manifest.version) {
      throw new Error(`${name} manifest version ${manifest.version} does not match the lockfile.`);
    }
    for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@tvdoctor/") && !manifests.has(dependency)) {
        throw new Error(`${name} depends on unaccounted public workspace ${dependency}.`);
      }
      if (manifests.has(dependency) && version !== manifests.get(dependency).version) {
        throw new Error(`${name} depends on ${dependency}@${version}, expected ${manifests.get(dependency).version}.`);
      }
      if (locked.dependencies?.[dependency] !== version) {
        throw new Error(`${name} dependency ${dependency}@${version} is out of sync with the lockfile.`);
      }
    }

    // Check emitted runtime JS and public declarations for undeclared imports.
    const distRoot = path.join(repositoryRoot, "packages", directory, "dist");
    const pending = [distRoot];
    while (pending.length > 0) {
      const folder = pending.pop();
      for (const file of await readdir(folder, { withFileTypes: true })) {
        const fullPath = path.join(folder, file.name);
        if (file.isDirectory()) {
          pending.push(fullPath);
        } else if (/\.(?:js|d\.ts)$/u.test(file.name)) {
          const contents = await readFile(fullPath, "utf8");
          const regex = /(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\(|\bimport\s*)["'](@tvdoctor\/[a-z0-9-]+|playwright(?:-core)?)(?:\/[^"']*)?["']/gu;
          for (const match of contents.matchAll(regex)) {
            const dependency = match[1];
            if (dependency !== name && !Object.hasOwn(manifest.dependencies ?? {}, dependency)) {
              throw new Error(`${name} publishes ${path.relative(distRoot, fullPath)} importing undeclared dependency ${dependency}.`);
            }
          }
        }
      }
    }
  }
  return manifests;
}

async function runPublishPreflight(manifests) {
  for (const definition of packageDefinitions) {
    const [name] = definition;
    const publication = runNpm(["publish", "--dry-run", "--ignore-scripts", "--json", "--workspace", name], {
      timeout: 5 * 60 * 1000,
    });
    const json = JSON.parse(publication.stdout);
    const packResult = json[name];
    if (packResult === undefined) throw new Error(`${name} did not return a package from npm publish --dry-run.`);
    verifyPackResult(definition, manifests.get(name), packResult);
    process.stdout.write(`publish --dry-run ${name}@${packResult.version}: PASS (${packResult.entryCount} files)\n`);
  }
  process.stdout.write("release package preflight: GO (packaging only; registry and hosted CI remain separate gates)\n");
}

async function main() {
  if (!process.argv.includes("--preflight")) {
    // A clean checkout may have no dist files yet. The normal smoke builds
    // them before checking the artifacts that consumers will actually import.
    runNpm(["run", "build:packages"], { timeout: 10 * 60 * 1000 });
  }
  const manifests = await verifyPublicationClosure();
  if (process.argv.includes("--preflight")) {
    await runPublishPreflight(manifests);
    return;
  }
  const temporaryRoot = await mkdtemp(temporaryPrefix);
  const resolvedTemporaryRoot = path.resolve(temporaryRoot);
  if (path.dirname(resolvedTemporaryRoot) !== path.resolve(tmpdir())
    || !path.basename(resolvedTemporaryRoot).startsWith("tvdoctor-package-smoke-")) {
    throw new Error(`Refusing to use unsafe temporary path: ${resolvedTemporaryRoot}`);
  }

  try {
    const tarballDirectory = path.join(resolvedTemporaryRoot, "tarballs");
    const consumerDirectory = path.join(resolvedTemporaryRoot, "consumer");
    const globalPrefixDirectory = path.join(resolvedTemporaryRoot, "global-prefix");
    await mkdir(tarballDirectory);
    await mkdir(consumerDirectory);
    await mkdir(globalPrefixDirectory);

    const tarballs = [];
    const exportSpecifiers = [];
    let cliVersion;
    for (const definition of packageDefinitions) {
      const [packageName, packageDirectory] = definition;
      const manifestPath = path.join(repositoryRoot, "packages", packageDirectory, "package.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      if (packageName === "tvdoctor") cliVersion = manifest.version;
      runNpm(["run", "prepack", "--workspace", packageName], {
        timeout: 10 * 60 * 1000,
      });
      const packed = runNpm([
        "pack",
        "--ignore-scripts",
        "--json",
        "--silent",
        "--pack-destination",
        tarballDirectory,
        "--workspace",
        packageName,
      ], { timeout: 10 * 60 * 1000 });
      const packResults = JSON.parse(packed.stdout);
      if (!Array.isArray(packResults) || packResults.length !== 1) {
        throw new Error(`${packageName} returned an unexpected npm pack result.`);
      }
      verifyPackResult(definition, manifest, packResults[0]);

      const tarballPath = path.resolve(tarballDirectory, packResults[0].filename);
      if (path.dirname(tarballPath) !== path.resolve(tarballDirectory)) {
        throw new Error(`${packageName} returned an unsafe tarball path.`);
      }
      tarballs.push(tarballPath);
      exportSpecifiers.push(...declaredExportSpecifiers(packageName, manifest.exports));
      process.stdout.write(`packed ${packageName}: ${packResults[0].entryCount} files, ${packResults[0].unpackedSize} unpacked bytes\n`);
    }
    if (typeof cliVersion !== "string" || cliVersion.length === 0) {
      throw new Error("The tvdoctor package manifest does not declare a version.");
    }

    await writeFile(path.join(consumerDirectory, "package.json"), `${JSON.stringify({
      name: "tvdoctor-package-consumer-smoke",
      version: "1.0.0",
      private: true,
      type: "module",
    }, null, 2)}\n`);
    runNpm(["install", "--install-strategy=nested", "--no-audit", "--no-fund", ...tarballs], {
      cwd: consumerDirectory,
      timeout: 10 * 60 * 1000,
    });
    const consumerCliPath = process.platform === "win32"
      ? path.join(consumerDirectory, "node_modules", ".bin", "tvdoctor.cmd")
      : path.join(consumerDirectory, "node_modules", ".bin", "tvdoctor");
    const consumerCli = await stat(consumerCliPath);
    if (!consumerCli.isFile() || consumerCli.size === 0) {
      throw new Error(`Consumer install did not create a usable CLI shim at ${consumerCliPath}.`);
    }
    const consumerMcpPath = process.platform === "win32"
      ? path.join(consumerDirectory, "node_modules", ".bin", "tvdoctor-mcp.cmd")
      : path.join(consumerDirectory, "node_modules", ".bin", "tvdoctor-mcp");
    const consumerMcp = await stat(consumerMcpPath);
    if (!consumerMcp.isFile() || consumerMcp.size === 0) {
      throw new Error("Consumer install did not create a usable UIProof MCP shim.");
    }

    const importProgram = `
      const specifiers = ${JSON.stringify(exportSpecifiers)};
      for (const specifier of specifiers) {
        const namespace = await import(specifier);
        if (Object.keys(namespace).length === 0) {
          throw new Error(specifier + " exported an empty module namespace");
        }
        process.stdout.write("imported " + specifier + "\\n");
      }
    `;
    const imports = run(process.execPath, ["--input-type=module", "--eval", importProgram], {
      cwd: consumerDirectory,
    });
    process.stdout.write(imports.stdout);

    const observerVerification = run(process.execPath, ["--input-type=module", "--eval", `
      const { resolveAndroidObserverAsset } = await import("@tvdoctor/driver-android");
      const asset = await resolveAndroidObserverAsset();
      if (asset.protocolVersion !== 2
        || !/^[0-9a-f]{64}$/u.test(asset.sha256)
        || !/^[0-9a-f]{64}$/u.test(asset.certificateSha256)) {
        throw new Error("Installed observer asset verification failed");
      }
      process.stdout.write("installed observer asset checksum: PASS\\n");
    `], { cwd: consumerDirectory });
    process.stdout.write(observerVerification.stdout);

    const help = runInstalledShim(consumerCliPath, ["--help"], {
      cwd: consumerDirectory,
    });
    if (!help.stdout.includes("UIProof") || !help.stdout.includes("Commands:")) {
      throw new Error("The installed CLI help output is incomplete.");
    }

    const version = runInstalledShim(consumerCliPath, ["--version"], {
      cwd: consumerDirectory,
    });
    if (version.stdout.trim() !== `uiproof ${cliVersion}`) {
      throw new Error(`Unexpected installed CLI version output: ${version.stdout.trim()}`);
    }

    const npxOptions = {
      cwd: consumerDirectory,
      env: { npm_config_offline: "true" },
    };
    const npxVersion = runNpx(["--no-install", "-c", "uiproof --version"], npxOptions);
    if (npxVersion.stdout.trim() !== `uiproof ${cliVersion}`) {
      throw new Error(`Unexpected offline npx CLI version output: ${npxVersion.stdout.trim()}`);
    }
    const npxHelp = runNpx(["--no-install", "-c", "uiproof --help"], npxOptions);
    if (!npxHelp.stdout.includes("UIProof") || !npxHelp.stdout.includes("Commands:")) {
      throw new Error("Offline npx did not execute the installed UIProof help surface.");
    }
    process.stdout.write("clean-consumer offline npx --version/--help: PASS\n");

    const demoOutput = path.join(resolvedTemporaryRoot, "installed-demo-report");
    const demo = runInstalledShim(consumerCliPath, ["demo", "--output", demoOutput], {
      cwd: consumerDirectory,
      timeout: 5 * 60 * 1000,
    });
    if (!demo.stdout.includes("Demo VERIFIED") || !demo.stdout.includes("Replay: REPRODUCED")) {
      throw new Error(`Installed demo did not verify its seeded finding and replay:\n${demo.stdout}`);
    }
    const demoReportPath = path.join(demoOutput, "report.json");
    await statReport(demoReportPath, "installed deterministic demo");
    const demoReport = JSON.parse(await readFile(demoReportPath, "utf8"));
    const demoIssues = Array.isArray(demoReport.issues) ? demoReport.issues : [];
    const demoReplays = Array.isArray(demoReport.replays) ? demoReport.replays : [];
    const seededIssue = demoIssues.find((issue) => issue?.rule === "remote.reachability"
      && issue?.transition?.fromElement === "hero-watch"
      && issue?.transition?.action === "RIGHT"
      && issue?.transition?.expectedElement === "hero-more-info"
      && issue?.transition?.observedElement === "hero-watch");
    if (seededIssue === undefined || !demoReplays.some((replay) => replay?.issueId === seededIssue.id)) {
      throw new Error("Installed demo report is missing its seeded Home More info issue or correlated replay.");
    }
    process.stdout.write("installed deterministic demo and replay: PASS\n");

    const installedTriage = runInstalledShimWithStatuses(consumerCliPath, [
      "findings", "--report", demoReportPath, "--json",
    ], [0, 3], { cwd: consumerDirectory });
    const inspected = JSON.parse(installedTriage.stdout);
    if (inspected.schemaVersion !== "tvdoctor.triage/v1"
      || inspected.run?.id !== demoReport.run?.id
      || !Array.isArray(inspected.findings)
      || !inspected.findings.some((issue) => issue.id === seededIssue.id)
      || inspected.coverage?.noFindingsMeansFixed !== false
      || inspected.integrity?.report !== "validated") {
      throw new Error("Installed offline findings command failed to surface the actual seeded report evidence.");
    }
    process.stdout.write("installed offline triage of original seeded issue: PASS\n");

    const persistedDemoReplay = runInstalledShimWithStatuses(
      consumerCliPath,
      ["replay", seededIssue.id, "--report", demoReportPath],
      [1],
      { cwd: consumerDirectory, timeout: 5 * 60 * 1000 },
    );
    if (!persistedDemoReplay.stdout.includes("Replay classification REPRODUCED")) {
      throw new Error(`Saved demo replay was not portable after the demo server stopped:\n${persistedDemoReplay.stdout}`);
    }
    process.stdout.write("installed saved demo replay after server shutdown: PASS\n");

    const demoInventoryPath = path.join(demoOutput, "inventory.json");
    await statReport(demoInventoryPath, "installed deterministic demo inventory");
    const baselinePath = path.join(resolvedTemporaryRoot, "installed-demo-baseline.json");
    const baselineCreate = runInstalledShim(consumerCliPath, [
      "baseline", "create",
      "--report", demoReportPath,
      "--inventory", demoInventoryPath,
      "--output", baselinePath,
    ], { cwd: consumerDirectory });
    if (!baselineCreate.stdout.includes("Baseline created from")) {
      throw new Error(`Installed baseline create did not confirm output:\n${baselineCreate.stdout}`);
    }
    await statReport(baselinePath, "installed baseline create");
    const baselineComparisonPath = path.join(resolvedTemporaryRoot, "installed-demo-comparison.json");
    const baselineCompare = runInstalledShimWithStatuses(consumerCliPath, [
      "baseline", "compare",
      "--baseline", baselinePath,
      "--report", demoReportPath,
      "--inventory", demoInventoryPath,
      "--output", baselineComparisonPath,
    ], [1], { cwd: consumerDirectory });
    const comparison = JSON.parse(await readFile(baselineComparisonPath, "utf8"));
    if (!baselineCompare.stdout.includes("Baseline result: FAILED-CLOSED")
      || !comparison.blockers.some(({ code }) => code === "baseline-run-reused")) {
      throw new Error(`Installed baseline compare did not reject a reused run:\n${baselineCompare.stdout}`);
    }
    await statReport(baselineComparisonPath, "installed baseline comparison");
    await statReport(baselineComparisonPath.replace(/\.json$/u, ".md"), "installed baseline comparison Markdown");
    process.stdout.write("installed baseline creation and same-run refusal: PASS\n");

    runNpm(["install", "--global", "--install-strategy=nested", "--no-audit", "--no-fund", "--prefix", globalPrefixDirectory, ...tarballs], {
      timeout: 10 * 60 * 1000,
    });
    const globalCliPath = process.platform === "win32"
      ? path.join(globalPrefixDirectory, "tvdoctor.cmd")
      : path.join(globalPrefixDirectory, "bin", "tvdoctor");
    const globalCli = await stat(globalCliPath);
    if (!globalCli.isFile() || globalCli.size === 0) {
      throw new Error(`Global install did not create a usable CLI shim at ${globalCliPath}.`);
    }
    const globalVersion = runInstalledShim(globalCliPath, ["--version"]);
    if (globalVersion.stdout.trim() !== `uiproof ${cliVersion}`) {
      throw new Error(`Unexpected global CLI version output: ${globalVersion.stdout.trim()}`);
    }
    process.stdout.write("global npm install and tvdoctor shim: PASS\n");

    const doctor = runInstalledShim(consumerCliPath, ["doctor"], {
      cwd: consumerDirectory,
      timeout: 2 * 60 * 1000,
    });
    if (!doctor.stdout.includes("UIProof environment diagnosis")) {
      throw new Error("The installed CLI doctor output is incomplete.");
    }

    const setupHelp = runInstalledShim(consumerCliPath, ["setup", "--help"], {
      cwd: consumerDirectory,
    });
    if (!setupHelp.stdout.includes("matched to this UIProof version")) {
      throw new Error("The installed CLI setup help is incomplete.");
    }

    const ciHelp = runInstalledShim(consumerCliPath, ["ci", "--help"], {
      cwd: consumerDirectory,
    });
    if (!ciHelp.stdout.includes("--fail-on LEVEL") || !ciHelp.stdout.includes("junit.xml")) {
      throw new Error("The installed CLI CI help is incomplete.");
    }

    const baselineHelp = runInstalledShim(consumerCliPath, ["baseline", "--help"], {
      cwd: consumerDirectory,
    });
    if (!baselineHelp.stdout.includes("baseline create") || !baselineHelp.stdout.includes("baseline compare")) {
      throw new Error("The installed CLI baseline help is incomplete.");
    }

    const accessibilityHelp = runInstalledShim(consumerCliPath, ["accessibility", "--help"], {
      cwd: consumerDirectory,
    });
    if (!accessibilityHelp.stdout.includes("streaming and")
      || !accessibilityHelp.stdout.includes("does not prove TalkBack")) {
      throw new Error("The installed CLI accessibility help is incomplete.");
    }

    const testHelp = runInstalledShim(consumerCliPath, ["test", "--help"], { cwd: consumerDirectory });
    if (!testHelp.stdout.includes("--apk PATH") || !testHelp.stdout.includes("--device SERIAL")) {
      throw new Error("The installed CLI Android test help is incomplete.");
    }
    const replayHelp = runInstalledShim(consumerCliPath, ["replay", "--help"], { cwd: consumerDirectory });
    if (!replayHelp.stdout.includes("--apk PATH") || !replayHelp.stdout.includes("--device SERIAL")) {
      throw new Error("The installed CLI Android replay help is incomplete.");
    }
    const verificationHelp = runInstalledShim(consumerCliPath, ["verify-fix", "--help"], { cwd: consumerDirectory });
    if (!verificationHelp.stdout.includes("--authorized")
      || !verificationHelp.stdout.includes("--scan-output")
      || !verificationHelp.stdout.includes("INCONCLUSIVE")) {
      throw new Error("The installed independent verification CLI help is incomplete.");
    }
    const invalidOriginal = runInstalledShimWithStatuses(consumerCliPath, [
      "verify-fix", "TVDOCTOR-INVALID-EVIDENCE", "--report", "unavailable-original.json", "--authorized",
    ], [3], { cwd: consumerDirectory });
    const invalidOriginalResult = JSON.parse(invalidOriginal.stdout);
    if (invalidOriginalResult.schemaVersion !== "tvdoctor.verify-workflow/v1"
      || invalidOriginalResult.classification !== "INCONCLUSIVE"
      || invalidOriginalResult.shouldFail !== true
      || invalidOriginalResult.reason !== "original-report-invalid-or-unavailable") {
      throw new Error("An installed consumer incorrectly certified missing original verification evidence.");
    }
    process.stdout.write("installed verify-fix CLI help and missing-evidence fail-closed JSON: PASS\n");
    // These browser/MCP features must survive packaging as consumer entry
    // points rather than existing only in source checkout documentation.
    const browserHelpChecks = [
      { command: "qa", fragments: ["--safe-links", "AGENT_REPAIR_BRIEF.md", "--config", "--json"] },
      { command: "check", fragments: ["--interactions", "--json", "--source-root", "--baseline"] },
      { command: "findings", fragments: ["--report PATH", "--json", "without a browser"] },
      { command: "handoff", fragments: ["--report", "--project", "Offline", "--json"] },
      { command: "project", fragments: ["--config PATH", "--authorized", "--json"] },
      { command: "project-verify", fragments: ["--config PATH", "--original SUMMARY_PATH", "--authorized", "INCONCLUSIVE"] },
      { command: "project-accept", fragments: ["--config", "--original", "--authorized", "REPRODUCED", "VERIFIED"] },
      { command: "qa-accept", fragments: ["--original", "--authorized", "regression", "FIXED"] },
      { command: "route-health", fragments: ["--config", "capture", "verify", "accept", "Standalone", "--sha256"] },
      { command: "spa-route-health", fragments: ["--config", "sourcePath", "capture", "verify", "accept", "Standalone", "--sha256"] },
      { command: "scan", fragments: ["--input remote|keyboard", "--keyboard-interactions", "--record-video"] },
      { command: "site", fragments: ["--max-pages N", "--spa", "site-index.json"] },
      { command: "responsive", fragments: ["responsive compare", "--capture-comparison-evidence", "responsive-result.json"] },
      { command: "export-test", fragments: ["ISSUE_ID", "TVDOCTOR_AUTHORIZED_TARGET_URL", "Partial, redacted"] },
    ];
    for (const { command, fragments } of browserHelpChecks) {
      const output = runInstalledShim(consumerCliPath, [command, "--help"], { cwd: consumerDirectory });
      if (fragments.some((fragment) => !output.stdout.includes(fragment))) {
        throw new Error(`The installed CLI ${command} help is incomplete.`);
      }
    }
    const offlineHandoff = runInstalledShimWithStatuses(consumerCliPath,
      ["handoff", "--report", "missing-original-report.json", "--json"],
      [3], { cwd: consumerDirectory });
    if (!offlineHandoff.stderr.includes("INCONCLUSIVE") || offlineHandoff.stdout !== "") {
      throw new Error("Installed offline handoff accepted missing original report evidence.");
    }
    const invalidProjectVerification = runInstalledShimWithStatuses(consumerCliPath,
      ["project-verify", "--config", "missing-project.json", "--original",
        "missing-project-bundle/summary.json", "--authorized", "--json"],
      [3], { cwd: consumerDirectory });
    const invalidProjectVerdict = JSON.parse(invalidProjectVerification.stdout);
    if (invalidProjectVerdict.schemaVersion !== "tvdoctor.project-verify/v1"
      || invalidProjectVerdict.status !== "INCONCLUSIVE"
      || invalidProjectVerdict.shouldFail !== true
      || invalidProjectVerdict.exitCode !== 3) {
      throw new Error("Installed project verifier incorrectly accepted missing original evidence.");
    }
    process.stdout.write("installed handoff/project/project-verify help and original-evidence fail-closed gating: PASS\n");
    const invalidProjectAcceptance = runInstalledShimWithStatuses(consumerCliPath,
      ["project-accept", "--config", "missing-project.json", "--original",
        "missing-project-bundle/summary.json", "--authorized", "--output",
        path.join(resolvedTemporaryRoot, "invalid-project-acceptance"), "--json"],
      [3], { cwd: consumerDirectory });
    const invalidAcceptanceVerdict = JSON.parse(invalidProjectAcceptance.stdout);
    if (invalidAcceptanceVerdict.schemaVersion !== "tvdoctor.project-accept/v1"
      || invalidAcceptanceVerdict.status !== "INCONCLUSIVE"
      || invalidAcceptanceVerdict.shouldFail !== true
      || invalidAcceptanceVerdict.exitCode !== 3) {
      throw new Error("Installed project acceptance accepted missing original protected-project evidence.");
    }
    process.stdout.write("installed authenticated-project acceptance public CLI and missing original fail-closed gate: PASS\n");
    // A working installed CLI help command does not prove the actual browser
    // dashboard was bundled. Test its first-run project controls through HTTP.
    const installedUi = await startInstalledProjectUi(consumerDirectory);
    try {
      const page = await fetch(`${installedUi.origin}/`, { signal: AbortSignal.timeout(10_000) });
      if (page.status !== 200 || page.headers.get("content-security-policy")?.includes("frame-ancestors 'none'") !== true) {
        throw new Error("Installed localhost UI did not provide a protected page.");
      }
      const html = await page.text();
      const csrf = /name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
      if (csrf === undefined || !html.includes("Project QA · multiple routes")
        || !html.includes('id="workflow-project"')
        || !html.includes('id="project-route-editor"')
        || !html.includes('id="project-accept"')) {
        throw new Error("The installed UI lacks the full authenticated project QA workflow.");
      }
      const status = await fetch(`${installedUi.origin}/api/status`, { signal: AbortSignal.timeout(10_000) });
      if (status.status !== 200 || (await status.json()).state !== "idle") {
        throw new Error("Installed project dashboard did not start in a safe idle state.");
      }
      const withoutConsent = await fetch(`${installedUi.origin}/api/project`, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { Origin: installedUi.origin, "X-TVDoctor-CSRF": csrf,
          "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000", mode: "quick",
          failOn: "any", interactions: false, authorized: false,
          routes: [{ id: "home", path: "/" }] }),
      });
      if (withoutConsent.status !== 403) {
        throw new Error("Installed project dashboard accepted an unauthorised scan.");
      }
      const badRoute = await fetch(`${installedUi.origin}/api/project`, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { Origin: installedUi.origin, "X-TVDoctor-CSRF": csrf,
          "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000", mode: "quick",
          failOn: "any", interactions: false, authorized: true,
          routes: [{ id: "home", path: "/../unsafe" }] }),
      });
      if (badRoute.status !== 400) throw new Error("Installed project dashboard accepted route traversal.");
      process.stdout.write("installed localhost authenticated project QA dashboard, protected routes and explicit authorization: PASS\n");
    } finally { await installedUi.close(); }
    const invalidQa = runInstalledShimWithStatuses(consumerCliPath,
      ["qa", "http://user:private-password@127.0.0.1:4000/?token=sensitive", "--json"],
      [2], { cwd: consumerDirectory });
    if (!invalidQa.stderr.includes("qa requires an HTTP(S) URL") || invalidQa.stdout !== "") {
      throw new Error("Installed QA accepted a credential-bearing URL before browser startup.");
    }
    const fixture = await startInstalledQaFixture();
    try {
      const qaOutput = path.join(resolvedTemporaryRoot, "installed-qa-first-run");
      const result = runInstalledShimWithStatuses(consumerCliPath,
        ["qa", fixture.target, "--output", qaOutput, "--json"],
        [1], { cwd: consumerDirectory, timeout: 4 * 60 * 1000 });
      const summary = JSON.parse(result.stdout);
      if (summary.schemaVersion !== "tvdoctor.qa/v1" || summary.status !== "ACTION_REQUIRED"
        || summary.shouldFail !== true || summary.exitCode !== 1
        || summary.summary?.verified < 1) {
        throw new Error("Installed QA did not produce the expected original functional defect verdict.");
      }
      const originalPath = path.join(qaOutput, "original", "report.json");
      await statReport(originalPath, "installed QA original report");
      const original = JSON.parse(await readFile(originalPath, "utf8"));
      if (!original.issues?.some((issue) => issue.rule === "keyboard.modal-open-focus-not-transferred"
        && issue.confidence === "deterministic")) {
        throw new Error("Installed QA did not independently discover the genuine seeded modal defect.");
      }
      for (const file of ["handoff.json", "AGENT_REPAIR_BRIEF.md", "qa-summary.json"]) {
        await statReport(path.join(qaOutput, file), `installed QA ${file}`);
      }
      const brief = await readFile(path.join(qaOutput, "AGENT_REPAIR_BRIEF.md"), "utf8");
      if (!brief.includes("# UIProof — coding-agent repair brief")
        || !brief.includes("## Required completion report")
        || brief.includes(fixture.target)) {
        throw new Error("Installed QA produced a missing or unsafe coding-agent handoff.");
      }
      process.stdout.write("installed one-command QA Chromium defect, original evidence, and private agent handoff: PASS\n");
      // End-to-end consumer workflow: preserve the first-run original, check
      // the actual still-broken app (REPRODUCED), apply an external controlled
      // fixture repair, then independently replay the SAME original issues.
      const originalBytes = await readFile(originalPath);
      const unrepairedPath = path.join(resolvedTemporaryRoot, "installed-qa-unrepaired-verification");
      const unrepaired = runInstalledShimWithStatuses(consumerCliPath,
        ["qa-verify", "--original", qaOutput, "--target", fixture.target,
          "--authorized", "--output", unrepairedPath, "--json"],
        [1], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const unrepairedResult = JSON.parse(unrepaired.stdout);
      if (unrepairedResult.schemaVersion !== "tvdoctor.qa-verification/v1"
        || unrepairedResult.status !== "REPRODUCED" || unrepairedResult.exitCode !== 1
        || unrepairedResult.counts?.reproduced < 1 || unrepairedResult.shouldFail !== true) {
        throw new Error("Installed QA verification falsely accepted the still-broken application.");
      }
      await statReport(path.join(unrepairedPath, "qa-verification.json"), "installed unrepaired QA verification");
      const originalAcceptancePath = path.join(resolvedTemporaryRoot, "installed-qa-unrepaired-acceptance");
      const originalAcceptance = runInstalledShimWithStatuses(consumerCliPath,
        ["qa-accept", "--original", qaOutput, "--target", fixture.target,
          "--authorized", "--output", originalAcceptancePath, "--json"],
        [1], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const originalAcceptanceValue = JSON.parse(originalAcceptance.stdout);
      if (originalAcceptanceValue.schemaVersion !== "tvdoctor.qa-accept/v1"
        || originalAcceptanceValue.status !== "REPRODUCED"
        || originalAcceptanceValue.shouldFail !== true
        || originalAcceptanceValue.verification?.reproduced < 1
        || originalAcceptanceValue.regression?.status !== "COMPLETED"
        || originalAcceptanceValue.regression?.verified < 1) {
        throw new Error("Installed acceptance falsely passed the unrepaired UI or skipped regression QA.");
      }
      for (const file of ["qa-accept.json", "verification/qa-verification.json",
        "regression/qa-summary.json", "regression/original/report.json"]) {
        await statReport(path.join(originalAcceptancePath, ...file.split("/")),
          `installed unrepaired acceptance ${file}`);
      }
      const repairResponse = await fetch(fixture.target.replace(/\/workspace$/u, "/__qa_fixture_repair"), {
        method: "POST", headers: { "cache-control": "no-store" },
        signal: AbortSignal.timeout(5_000),
      });
      if (repairResponse.status !== 204) {
        throw new Error("The synthetic test fixture did not accept the controlled repair.");
      }
      const fixedPath = path.join(resolvedTemporaryRoot, "installed-qa-fixed-verification");
      const fixed = runInstalledShimWithStatuses(consumerCliPath,
        ["qa-verify", "--original", qaOutput, "--target", fixture.target,
          "--authorized", "--output", fixedPath, "--json"],
        [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const fixedResult = JSON.parse(fixed.stdout);
      if (fixedResult.schemaVersion !== "tvdoctor.qa-verification/v1"
        || fixedResult.status !== "FIXED" || fixedResult.exitCode !== 0
        || fixedResult.counts?.fixed < 1 || fixedResult.counts?.inconclusive !== 0
        || fixedResult.counts?.reproduced !== 0 || fixedResult.shouldFail !== false) {
        throw new Error("Installed QA failed to independently verify the repaired synthetic modal.");
      }
      await statReport(path.join(fixedPath, "qa-verification.json"), "installed fixed QA verification");
      const fixedAcceptancePath = path.join(resolvedTemporaryRoot, "installed-qa-fixed-acceptance");
      const fixedAcceptance = runInstalledShimWithStatuses(consumerCliPath,
        ["qa-accept", "--original", qaOutput, "--target", fixture.target,
          "--authorized", "--output", fixedAcceptancePath, "--json"],
        [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const accepted = JSON.parse(fixedAcceptance.stdout);
      if (accepted.schemaVersion !== "tvdoctor.qa-accept/v1"
        || accepted.status !== "PASS" || accepted.exitCode !== 0
        || accepted.shouldFail !== false || accepted.verification?.status !== "FIXED"
        || accepted.verification?.fixed < 1 || accepted.regression?.status !== "COMPLETED"
        || accepted.regression?.verified !== 0) {
        throw new Error("Installed acceptance did not independently confirm repair and clean bounded regression QA.");
      }
      for (const file of ["qa-accept.json", "verification/qa-verification.json",
        "regression/qa-summary.json", "regression/original/report.json"]) {
        await statReport(path.join(fixedAcceptancePath, ...file.split("/")),
          `installed repaired acceptance ${file}`);
      }
      if (!(await readFile(originalPath)).equals(originalBytes)) {
        throw new Error("Installed QA repair verification modified the original first-run evidence.");
      }
      process.stdout.write("installed one-command repair loop: REPRODUCED -> FIXED with immutable originals: PASS\n");
      process.stdout.write("installed full QA acceptance: original REPRODUCED and post-repair PASS with independent fresh regression QA: PASS\n");
      // Real installed Windows shim and Chromium. A separate public document
      // begins 404, is repaired by the local test owner, and must pass both
      // independently authored content verification and a fresh public QA.
      const origin = new URL(fixture.target).origin;
      const heading = "Recovered public invoices";
      const mainText = `${heading} The invoice documentation is available for the developer acceptance check.`;
      const fingerprint = createHash("sha256").update(mainText.normalize("NFKC")
        .replace(/\s+/gu, " ").trim()).digest("hex");
      const config = path.join(resolvedTemporaryRoot, "installed-public-route-config.json");
      await writeFile(config, JSON.stringify({ schemaVersion: "tvdoctor.public-route-health-config/v1",
        baseUrl: `${origin}/`, path: "/public-recovery", heading,
        expectedMainTextSha256: fingerprint }));
      const originalRoot = path.join(resolvedTemporaryRoot, "installed-public-route-original");
      const saved = runInstalledShimWithStatuses(consumerCliPath, [
        "route-health", "capture", "--config", config, "--authorized",
        "--output", originalRoot, "--json",
      ], [1], { cwd: consumerDirectory, timeout: 90_000 });
      const source = JSON.parse(saved.stdout);
      if (source.schemaVersion !== "tvdoctor.public-route-health-command/v1"
        || source.status !== "VERIFIED_ORIGINAL" || source.shouldFail !== true
        || !/^[a-f0-9]{64}$/u.test(source.originalSha256 ?? "")) {
        throw new Error("Installed route-health did not capture an exact source-backed original HTTP404.");
      }
      const routeOriginal = path.join(originalRoot, "original.json");
      const oldBytes = await readFile(routeOriginal);
      if (createHash("sha256").update(oldBytes).digest("hex") !== source.originalSha256) {
        throw new Error("Installed route-health original digest did not match the saved source.");
      }
      const priorVerification = runInstalledShimWithStatuses(consumerCliPath, [
        "route-health", "verify", "--config", config, "--original", routeOriginal,
        "--sha256", source.originalSha256, "--authorized", "--output",
        path.join(resolvedTemporaryRoot, "installed-public-route-unrepaired"), "--json",
      ], [1], { cwd: consumerDirectory, timeout: 90_000 });
      if (JSON.parse(priorVerification.stdout).status !== "REPRODUCED") {
        throw new Error("Installed route-health falsely declared the original HTTP404 repaired.");
      }
      const repairedRoute = await fetch(`${origin}/__route_fixture_repair`, {
        method: "POST", signal: AbortSignal.timeout(5_000),
      });
      if (repairedRoute.status !== 204) throw new Error("Public document fixture repair failed.");
      const acceptedRoute = runInstalledShimWithStatuses(consumerCliPath, [
        "route-health", "accept", "--config", config, "--original", routeOriginal,
        "--sha256", source.originalSha256, "--authorized", "--output",
        path.join(resolvedTemporaryRoot, "installed-public-route-acceptance"), "--json",
      ], [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const routeAcceptance = JSON.parse(acceptedRoute.stdout);
      if (routeAcceptance.schemaVersion !== "tvdoctor.public-route-health-accept/v1"
        || routeAcceptance.status !== "ROUTE_RESTORED" || routeAcceptance.shouldFail !== false
        || routeAcceptance.verification?.status !== "FIXED"
        || routeAcceptance.postRegressionVerification?.status !== "FIXED"
        || routeAcceptance.postRegressionVerification?.artifact
          !== "post-regression-verification/verification.json"
        || routeAcceptance.regression?.status !== "COMPLETED"
        || routeAcceptance.regression?.verified !== 0
        || !Number.isSafeInteger(routeAcceptance.regression?.review)
        || !Number.isSafeInteger(routeAcceptance.regression?.untested)) {
        throw new Error("Installed route recovery failed independent source and fresh QA acceptance.");
      }
      await statReport(path.join(resolvedTemporaryRoot, "installed-public-route-acceptance",
        "post-regression-verification", "verification.json"),
      "installed post-regression independent route recheck");
      if (!(await readFile(routeOriginal)).equals(oldBytes)) {
        throw new Error("Installed public route acceptance mutated the original witness.");
      }
      if ([saved, priorVerification, acceptedRoute].some(({ stdout, stderr }) =>
        `${stdout}${stderr}`.includes(heading) || `${stdout}${stderr}`.includes(origin)
        || `${stdout}${stderr}`.includes(config))) {
        throw new Error("Installed public route results exposed private authored route information.");
      }
      process.stdout.write("installed public document route 404 -> REPRODUCED -> ROUTE_RESTORED with independent fresh QA: PASS\n");
    } finally { await fixture.close(); }
    // SPA content repair is not a document-404 workflow: the source GET is 200
    // throughout. One client-side History push loses its main content; require
    // actual installed Chromium original capture, independent authored healthy
    // MAIN SHA and separate final QA before accepting the owner's correction.
    const spaFixture = await startInstalledSpaRouteFixture();
    try {
      const origin = new URL(spaFixture.target).origin;
      const heading = "Library";
      const healthyBody = "Library entries are visible with their complete record descriptions and latest activity. This is the previously authored healthy destination content.";
      const expectedMain = `${heading} ${healthyBody} Open library`;
      const expectedMainTextSha256 = createHash("sha256").update(expectedMain.normalize("NFKC")
        .replace(/\s+/gu, " ").trim()).digest("hex");
      const config = path.join(resolvedTemporaryRoot, "installed-private-spa-route-config.json");
      await writeFile(config, JSON.stringify({ schemaVersion: "tvdoctor.spa-route-health-config/v1",
        baseUrl: `${origin}/`, sourcePath: "/workspace", destinationPath: "/library",
        linkName: "Open library", heading, expectedMainTextSha256 }));
      const originalRoot = path.join(resolvedTemporaryRoot, "installed-spa-original");
      const capture = runInstalledShimWithStatuses(consumerCliPath, [
        "spa-route-health", "capture", "--config", config, "--authorized",
        "--output", originalRoot, "--json",
      ], [1], { cwd: consumerDirectory, timeout: 120_000 });
      const source = JSON.parse(capture.stdout);
      if (source.schemaVersion !== "tvdoctor.spa-route-health-command/v1"
        || source.status !== "VERIFIED_ORIGINAL" || source.shouldFail !== true
        || !/^[0-9a-f]{64}$/u.test(source.originalSha256 ?? "")) {
        throw new Error("Installed SPA oracle failed to preserve an exact blank History-route original.");
      }
      const originalPath = path.join(originalRoot, "original.json");
      const originalBytes = await readFile(originalPath);
      if (createHash("sha256").update(originalBytes).digest("hex") !== source.originalSha256) {
        throw new Error("Installed original SPA witness does not match the source pin.");
      }
      const verify = (label) => runInstalledShimWithStatuses(consumerCliPath, [
        "spa-route-health", "verify", "--config", config,
        "--original", originalPath, "--sha256", source.originalSha256,
        "--authorized", "--output", path.join(resolvedTemporaryRoot, label), "--json",
      ], [0, 1, 3], { cwd: consumerDirectory, timeout: 120_000 });
      const unrepaired = verify("installed-spa-unrepaired");
      if (JSON.parse(unrepaired.stdout).status !== "REPRODUCED") {
        throw new Error("Installed SPA verifier did not independently reproduce the blank route.");
      }
      const counterfeit = await fetch(`${origin}/__spa_fixture_counterfeit`, {
        method: "POST", signal: AbortSignal.timeout(5_000),
      });
      if (counterfeit.status !== 204) throw new Error("SPA counterfeit fixture setup failed.");
      const fake = verify("installed-spa-counterfeit");
      if (JSON.parse(fake.stdout).status !== "INCONCLUSIVE") {
        throw new Error("Installed SPA verifier accepted an HTTP200 heading plus incorrect MAIN text.");
      }
      const repaired = await fetch(`${origin}/__spa_fixture_repair`, {
        method: "POST", signal: AbortSignal.timeout(5_000),
      });
      if (repaired.status !== 204) throw new Error("SPA fixture repair was rejected.");
      const resultRun = runInstalledShimWithStatuses(consumerCliPath, [
        "spa-route-health", "accept", "--config", config,
        "--original", originalPath, "--sha256", source.originalSha256,
        "--authorized", "--output", path.join(resolvedTemporaryRoot, "installed-spa-acceptance"), "--json",
      ], [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const accepted = JSON.parse(resultRun.stdout);
      if (accepted.schemaVersion !== "tvdoctor.spa-route-health-accept/v1"
        || accepted.status !== "ROUTE_CONTENT_RESTORED" || accepted.shouldFail !== false
        || accepted.verification?.status !== "ROUTE_CONTENT_RESTORED"
        || accepted.postRegressionVerification?.status !== "ROUTE_CONTENT_RESTORED"
        || accepted.regression?.status !== "COMPLETED" || accepted.regression?.verified !== 0
        || !(await readFile(originalPath)).equals(originalBytes)
        || [capture, unrepaired, fake, resultRun].some(({ stdout, stderr }) =>
          `${stdout}${stderr}`.includes(origin) || `${stdout}${stderr}`.includes(config)
          || `${stdout}${stderr}`.includes(heading))) {
        throw new Error("Installed SPA original -> counterfeit -> corrected content -> fresh QA gate failed.");
      }
      process.stdout.write("installed SPA client-route blank -> REPRODUCED -> counterfeit INCONCLUSIVE -> ROUTE_CONTENT_RESTORED with fresh QA and final proof: PASS\n");
      // The SPA route must also be usable end-to-end through the actual
      // installed localhost dashboard, not only by constructing CLI commands.
      if ((await fetch(`${origin}/__spa_fixture_blank`, { method: "POST",
        signal: AbortSignal.timeout(5_000) })).status !== 204) throw new Error("SPA fixture reset failed.");
      const spaUi = await startInstalledProjectUi(consumerDirectory);
      try {
        const html = await (await fetch(spaUi.origin, { signal: AbortSignal.timeout(10_000) })).text();
        const csrf = /name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
        if (csrf === undefined || !html.includes('id="workflow-spa-route-health"')
          || !html.includes('id="spa-route-health-accept"')) {
          throw new Error("Installed dashboard has no accessible SPA route repair workflow.");
        }
        const postSpa = async (url, body) => fetch(spaUi.origin + url, {
          method: "POST", headers: { Origin: spaUi.origin,
            "X-TVDoctor-CSRF": csrf,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(10_000),
        });
        const completedSpa = async () => {
          for (let attempt = 0; attempt < 700; attempt++) {
            const job = await (await fetch(`${spaUi.origin}/api/status`, {
              cache: "no-store", signal: AbortSignal.timeout(10_000) })).json();
            if (["completed", "partial", "failed", "cancelled"].includes(job.state)) return job;
            await new Promise((done) => setTimeout(done, 120));
          }
          throw new Error("Installed SPA dashboard scan timed out.");
        };
        const start = await postSpa("/api/spa-route-health", {
          baseUrl: `${origin}/`, sourcePath: "/workspace", destinationPath: "/library",
          linkName: "Open library", heading, expectedMainTextSha256,
          authorized: true,
        });
        if (start.status !== 202) throw new Error("Installed SPA dashboard did not accept authored capture.");
        const original = await completedSpa();
        if (original.state !== "completed" || original.type !== "spa-route-health"
          || original.spaRouteHealth?.status !== "VERIFIED_ORIGINAL"
          || original.spaRouteHealth?.acceptReady !== true
          || !/^[0-9a-f]{64}$/u.test(original.spaRouteHealth?.originalSha256 ?? "")) {
          throw new Error("Installed SPA dashboard failed to source-verify blank History destination.");
        }
        const sourcePath = path.join(consumerDirectory, "Tests", "ui", original.id, "original.json");
        const sourceBytes = await readFile(sourcePath);
        if (createHash("sha256").update(sourceBytes).digest("hex") !== original.spaRouteHealth.originalSha256) {
          throw new Error("Installed SPA dashboard original SHA mismatched saved source.");
        }
        const privateDownload = `${spaUi.origin}/api/spa-route-health/${original.id}/config`;
        if (original.spaRouteHealth.configDownloadUrl !== `/api/spa-route-health/${original.id}/config`) {
          throw new Error("Installed SPA dashboard did not expose an explicit private config export.");
        }
        const response = await fetch(privateDownload, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (response.status !== 200 || !response.headers.get("content-disposition")?.startsWith("attachment;")) {
          throw new Error("Installed SPA private config export unavailable.");
        }
        const exported = await response.json();
        if (exported.schemaVersion !== "tvdoctor.spa-route-health-config/v1"
          || exported.baseUrl !== `${origin}/` || exported.sourcePath !== "/workspace"
          || exported.destinationPath !== "/library"
          || exported.heading !== heading || exported.expectedMainTextSha256 !== expectedMainTextSha256) {
          throw new Error("Installed SPA private export did not preserve independently authored content policy.");
        }
        if ((await fetch(`${origin}/__spa_fixture_counterfeit`, { method: "POST",
          signal: AbortSignal.timeout(5_000) })).status !== 204) throw new Error("SPA counterfeit setup failed.");
        if ((await postSpa(`/api/spa-route-health/${original.id}/accept`)).status !== 202) {
          throw new Error("Installed SPA dashboard refused source-bound counterfeit acceptance test.");
        }
        const inconclusive = await completedSpa();
        if (inconclusive.type !== "spa-route-health-accept" || inconclusive.state !== "partial"
          || inconclusive.spaRouteHealthAcceptance?.status !== "INCONCLUSIVE"
          || inconclusive.spaRouteHealthOriginalId !== original.id) {
          throw new Error("Installed SPA dashboard falsely accepted counterfeit content or lost retry source.");
        }
        if ((await fetch(`${origin}/__spa_fixture_repair`, { method: "POST",
          signal: AbortSignal.timeout(5_000) })).status !== 204) throw new Error("SPA dashboard fixture repair failed.");
        if ((await postSpa(`/api/spa-route-health/${original.id}/accept`)).status !== 202) {
          throw new Error("Installed SPA dashboard lost original accepted authorization.");
        }
        const fixed = await completedSpa();
        if (fixed.type !== "spa-route-health-accept" || fixed.state !== "completed"
          || fixed.spaRouteHealthAcceptance?.status !== "ROUTE_CONTENT_RESTORED"
          || fixed.spaRouteHealthAcceptance?.verification?.status !== "ROUTE_CONTENT_RESTORED"
          || fixed.spaRouteHealthAcceptance?.postRegressionVerification?.status !== "ROUTE_CONTENT_RESTORED"
          || fixed.spaRouteHealthAcceptance?.regression?.status !== "COMPLETED"
          || fixed.spaRouteHealthAcceptance.regression.verified !== 0
          || !(await readFile(sourcePath)).equals(sourceBytes)) {
          throw new Error("Installed SPA dashboard failed exact authored content + fresh QA + post-QA proof.");
        }
        const history = await (await fetch(`${spaUi.origin}/api/history`, {
          cache: "no-store", signal: AbortSignal.timeout(10_000) })).json();
        if (!Array.isArray(history.jobs) || history.jobs.length !== 3
          || history.jobs[0]?.id !== fixed.id || history.jobs[1]?.id !== inconclusive.id
          || history.jobs[2]?.id !== original.id || JSON.stringify(history).includes(origin)
          || JSON.stringify(history).includes(heading)
          || [original, inconclusive, fixed].some((job) => JSON.stringify(job).includes(origin))) {
          throw new Error("Installed SPA dashboard history lost evidence or leaked private route data.");
        }
        process.stdout.write("installed localhost SPA dashboard: pinned blank original -> counterfeit INCONCLUSIVE -> repaired ROUTE_CONTENT_RESTORED with independent fresh QA, history and private export: PASS\n");
      } finally { await spaUi.close(); }
      // HTTP200 is not a usable initial render by itself. Exercise the
      // independent public Boot Health command and actual installed dashboard
      // against an isolated startup route that deliberately renders blank,
      // then counterfeit content, then its PRE-AUTHORED complete MAIN content.
      const bootHeading = "Workspace overview";
      const bootHealthyBody = "The workspace overview now renders project data, recent activity, and the primary actions that users need to continue their work. This is the independently authored complete healthy first render.";
      const bootExpected = `${bootHeading} ${bootHealthyBody}`;
      const bootSha = createHash("sha256").update(bootExpected.normalize("NFKC")
        .replace(/\s+/gu, " ").trim()).digest("hex");
      const bootRoute = { baseUrl: `${origin}/`, path: "/boot", heading: bootHeading,
        expectedMainTextSha256: bootSha };
      const bootReset = async (phase) => {
        const path_ = phase === "blank" ? "/__spa_fixture_blank"
          : phase === "counterfeit" ? "/__spa_fixture_counterfeit" : "/__spa_fixture_repair";
        const changed = await fetch(origin + path_, { method: "POST", signal: AbortSignal.timeout(5_000) });
        if (changed.status !== 204) throw new Error("Isolated startup fixture phase change failed.");
      };
      await bootReset("blank");
      const bootConfig = path.join(resolvedTemporaryRoot, "installed-private-boot-health.json");
      await writeFile(bootConfig, JSON.stringify({ schemaVersion: "tvdoctor.boot-health-config/v1", ...bootRoute }));
      const bootOriginalRoot = path.join(resolvedTemporaryRoot, "installed-boot-original");
      const bootCapture = runInstalledShimWithStatuses(consumerCliPath, [
        "boot-health", "capture", "--config", bootConfig, "--authorized",
        "--output", bootOriginalRoot, "--json",
      ], [1], { cwd: consumerDirectory, timeout: 120_000 });
      const bootOriginal = JSON.parse(bootCapture.stdout);
      if (bootOriginal.schemaVersion !== "tvdoctor.boot-health-command/v1"
        || bootOriginal.status !== "VERIFIED_ORIGINAL"
        || !/^[0-9a-f]{64}$/u.test(bootOriginal.originalSha256 ?? "")) {
        throw new Error("Installed Boot Health did not preserve an exact original blank HTTP200 first render.");
      }
      const bootOriginalPath = path.join(bootOriginalRoot, "original.json");
      const bootOriginalBytes = await readFile(bootOriginalPath);
      if (createHash("sha256").update(bootOriginalBytes).digest("hex") !== bootOriginal.originalSha256) {
        throw new Error("Installed boot original witness failed source SHA check.");
      }
      await bootReset("counterfeit");
      const bootFake = runInstalledShimWithStatuses(consumerCliPath, [
        "boot-health", "verify", "--config", bootConfig,
        "--original", bootOriginalPath, "--sha256", bootOriginal.originalSha256,
        "--authorized", "--output", path.join(resolvedTemporaryRoot, "installed-boot-counterfeit"),
        "--json",
      ], [3], { cwd: consumerDirectory, timeout: 120_000 });
      if (JSON.parse(bootFake.stdout).status !== "INCONCLUSIVE") {
        throw new Error("Boot Health falsely accepted a matching heading with counterfeit MAIN text.");
      }
      await bootReset("healthy");
      const bootAcceptance = runInstalledShimWithStatuses(consumerCliPath, [
        "boot-health", "accept", "--config", bootConfig,
        "--original", bootOriginalPath, "--sha256", bootOriginal.originalSha256,
        "--authorized", "--output", path.join(resolvedTemporaryRoot, "installed-boot-acceptance"),
        "--json",
      ], [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const bootAccepted = JSON.parse(bootAcceptance.stdout);
      if (bootAccepted.schemaVersion !== "tvdoctor.boot-health-accept/v1"
        || bootAccepted.status !== "PAGE_CONTENT_RESTORED"
        || bootAccepted.verification?.status !== "PAGE_CONTENT_RESTORED"
        || bootAccepted.postRegressionVerification?.status !== "PAGE_CONTENT_RESTORED"
        || bootAccepted.regression?.status !== "COMPLETED"
        || bootAccepted.regression?.verified !== 0
        || !(await readFile(bootOriginalPath)).equals(bootOriginalBytes)
        || [bootCapture, bootFake, bootAcceptance].some(({ stdout, stderr }) =>
          `${stdout}${stderr}`.includes(origin) || `${stdout}${stderr}`.includes(bootHeading)
          || `${stdout}${stderr}`.includes(bootConfig))) {
        throw new Error("Installed Boot Health CLI failed source-bound content and fresh QA acceptance.");
      }
      process.stdout.write("installed HTTP200 first-render blank -> counterfeit INCONCLUSIVE -> PAGE_CONTENT_RESTORED with fresh QA/final Chromium and unchanged original: PASS\n");
      await bootReset("blank");
      const bootUi = await startInstalledProjectUi(consumerDirectory);
      try {
        const bootHtml = await (await fetch(bootUi.origin, { signal: AbortSignal.timeout(10_000) })).text();
        const bootCsrf = /name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)"/u.exec(bootHtml)?.[1];
        if (bootCsrf === undefined || !bootHtml.includes('id="workflow-boot-health"')
          || !bootHtml.includes('id="boot-health-accept"')) {
          throw new Error("Installed localhost dashboard has no accessible initial-render repair workflow.");
        }
        const postBoot = async (url, body) => fetch(bootUi.origin + url, {
          method: "POST", headers: { Origin: bootUi.origin, "X-TVDoctor-CSRF": bootCsrf,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(10_000),
        });
        const completedBoot = async () => {
          for (let attempt = 0; attempt < 700; attempt++) {
            const job = await (await fetch(`${bootUi.origin}/api/status`, {
              cache: "no-store", signal: AbortSignal.timeout(10_000) })).json();
            if (["completed", "partial", "failed", "cancelled"].includes(job.state)) return job;
            await new Promise((done) => setTimeout(done, 120));
          }
          throw new Error("Installed initial-render dashboard test did not finish.");
        };
        if ((await postBoot("/api/boot-health", { ...bootRoute, authorized: true })).status !== 202) {
          throw new Error("Installed dashboard rejected an explicit authored initial-render capture.");
        }
        const original = await completedBoot();
        if (original.type !== "boot-health" || original.state !== "completed"
          || original.bootHealth?.status !== "VERIFIED_ORIGINAL"
          || original.bootHealth?.acceptReady !== true
          || !/^[0-9a-f]{64}$/u.test(original.bootHealth?.originalSha256 ?? "")) {
          throw new Error("Installed dashboard failed to source-verify blank HTTP200 MAIN.");
        }
        const savedPath = path.join(consumerDirectory, "Tests", "ui", original.id, "original.json");
        const savedBytes = await readFile(savedPath);
        if (createHash("sha256").update(savedBytes).digest("hex") !== original.bootHealth.originalSha256) {
          throw new Error("Installed initial-render dashboard original SHA is invalid.");
        }
        const privateConfigUrl = `/api/boot-health/${original.id}/config`;
        const savedConfig = await fetch(bootUi.origin + privateConfigUrl, {
          cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (original.bootHealth.configDownloadUrl !== privateConfigUrl
          || savedConfig.status !== 200
          || !savedConfig.headers.get("content-disposition")?.startsWith("attachment;")) {
          throw new Error("Installed dashboard did not explicitly expose pinned PRIVATE startup config.");
        }
        const downloaded = await savedConfig.json();
        if (downloaded.schemaVersion !== "tvdoctor.boot-health-config/v1"
          || downloaded.baseUrl !== bootRoute.baseUrl || downloaded.path !== bootRoute.path
          || downloaded.heading !== bootHeading || downloaded.expectedMainTextSha256 !== bootSha) {
          throw new Error("Installed startup config export lost the separately authored content policy.");
        }
        await bootReset("counterfeit");
        if ((await postBoot(`/api/boot-health/${original.id}/accept`)).status !== 202) {
          throw new Error("Installed dashboard refused counterfeit acceptance check.");
        }
        const rejected = await completedBoot();
        if (rejected.type !== "boot-health-accept" || rejected.state !== "partial"
          || rejected.bootHealthAcceptance?.status !== "INCONCLUSIVE"
          || rejected.bootHealthOriginalId !== original.id) {
          throw new Error("Installed startup dashboard accepted counterfeit content or lost retry original.");
        }
        await bootReset("healthy");
        if ((await postBoot(`/api/boot-health/${original.id}/accept`)).status !== 202) {
          throw new Error("Installed startup dashboard could not retry same pinned original.");
        }
        const restored = await completedBoot();
        if (restored.type !== "boot-health-accept" || restored.state !== "completed"
          || restored.bootHealthAcceptance?.status !== "PAGE_CONTENT_RESTORED"
          || restored.bootHealthAcceptance?.verification?.status !== "PAGE_CONTENT_RESTORED"
          || restored.bootHealthAcceptance?.postRegressionVerification?.status !== "PAGE_CONTENT_RESTORED"
          || restored.bootHealthAcceptance?.regression?.status !== "COMPLETED"
          || restored.bootHealthAcceptance.regression.verified !== 0
          || !(await readFile(savedPath)).equals(savedBytes)) {
          throw new Error("Installed startup dashboard failed authored MAIN + fresh QA + post-QA proof.");
        }
        const bootHistory = await (await fetch(`${bootUi.origin}/api/history`, {
          cache: "no-store", signal: AbortSignal.timeout(10_000) })).json();
        if (!Array.isArray(bootHistory.jobs) || bootHistory.jobs.length !== 3
          || bootHistory.jobs[0]?.id !== restored.id || bootHistory.jobs[1]?.id !== rejected.id
          || bootHistory.jobs[2]?.id !== original.id || JSON.stringify(bootHistory).includes(origin)
          || JSON.stringify(bootHistory).includes(bootHeading)
          || [original, rejected, restored].some((job) => JSON.stringify(job).includes(origin))) {
          throw new Error("Installed startup history lost evidence or leaked authored page information.");
        }
        process.stdout.write("installed localhost Boot Health dashboard: pinned blank HTTP200 original -> counterfeit INCONCLUSIVE -> PAGE_CONTENT_RESTORED with fresh QA, private config and history: PASS\n");
      } finally { await bootUi.close(); }
    } finally { await spaFixture.close(); }
    // Exercise the actual INSTALLED localhost web UI's developer workflow,
    // not merely its CLI or a synthetic host callback. Capture a real original
    // missing public document, repair the owned server, and require full fresh
    // QA and post-regression browser verification through the dashboard API.
    const dashboardFixture = await startInstalledQaFixture();
    let recoveryUi;
    try {
      recoveryUi = await startInstalledProjectUi(consumerDirectory);
      const page = await (await fetch(recoveryUi.origin, {
        signal: AbortSignal.timeout(10_000) })).text();
      const csrf = /name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)"/u.exec(page)?.[1];
      if (csrf === undefined || !page.includes('id="workflow-route-health"')
        || !page.includes('id="route-health-accept"')) {
        throw new Error("Installed localhost dashboard lacks actionable public route repair workflow.");
      }
      const post = async (path_, body) => await fetch(recoveryUi.origin + path_, {
        method: "POST", headers: { Origin: recoveryUi.origin,
          "X-TVDoctor-CSRF": csrf,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const finished = async () => {
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const response = await fetch(`${recoveryUi.origin}/api/status`, {
            signal: AbortSignal.timeout(10_000), cache: "no-store" });
          const job = await response.json();
          if (["completed", "partial", "failed", "cancelled"].includes(job.state)) return job;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        throw new Error("Installed dashboard public route workflow did not finish.");
      };
      const targetOrigin = new URL(dashboardFixture.target).origin;
      const title = "Recovered public invoices";
      const mainText = `${title} The invoice documentation is available for the developer acceptance check.`;
      const expectedMainTextSha256 = createHash("sha256").update(mainText).digest("hex");
      const start = await post("/api/route-health", {
        baseUrl: `${targetOrigin}/`, path: "/public-recovery", heading: title,
        expectedMainTextSha256, authorized: true,
      });
      if (start.status !== 202) throw new Error("Installed UI failed to start authorized route capture.");
      const original = await finished();
      if (original.state !== "completed" || original.type !== "route-health"
        || original.routeHealth?.status !== "VERIFIED_ORIGINAL"
        || original.routeHealth?.acceptReady !== true
        || !/^[0-9a-f]{64}$/u.test(original.routeHealth.originalSha256 ?? "")) {
        throw new Error("Installed UI could not independently source-verify original HTTP404/410.");
      }
      const originalPath = path.join(consumerDirectory, "Tests", "ui", original.id, "original.json");
      const originalBytes = await readFile(originalPath);
      if (createHash("sha256").update(originalBytes).digest("hex")
        !== original.routeHealth.originalSha256) {
        throw new Error("Installed UI original SHA does not match stored source evidence.");
      }
      const configUrl = `/api/route-health/${original.id}/config`;
      if (original.routeHealth.configDownloadUrl !== configUrl) {
        throw new Error("Installed UI did not expose the source-bound private config export link.");
      }
      const configResponse = await fetch(recoveryUi.origin + configUrl, {
        signal: AbortSignal.timeout(10_000), cache: "no-store",
      });
      if (configResponse.status !== 200
        || !configResponse.headers.get("content-disposition")?.startsWith("attachment;")) {
        throw new Error("Installed UI could not explicitly export its pinned private route config.");
      }
      const downloadedConfig = Buffer.from(await configResponse.arrayBuffer());
      const parsedConfig = JSON.parse(downloadedConfig.toString("utf8"));
      if (parsedConfig.schemaVersion !== "tvdoctor.public-route-health-config/v1"
        || parsedConfig.path !== "/public-recovery" || parsedConfig.heading !== title
        || parsedConfig.expectedMainTextSha256 !== expectedMainTextSha256
        || parsedConfig.baseUrl !== `${targetOrigin}/`) {
        throw new Error("Installed private config export changed the independently authored original intent.");
      }
      const exportedConfigPath = path.join(resolvedTemporaryRoot, "installed-ui-exported-route.json");
      await writeFile(exportedConfigPath, downloadedConfig);
      // A counterfeit 200 with the correct heading but WRONG authored MAIN
      // content must remain INCONCLUSIVE. Crucially, after a real repair the
      // original should still be available for retry without recapture.
      const placeholder = await fetch(`${targetOrigin}/__route_fixture_preview`, {
        method: "POST", signal: AbortSignal.timeout(5_000),
      });
      if (placeholder.status !== 204) throw new Error("Counterfeit route fixture setup failed.");
      const rejected = await post(`/api/route-health/${original.id}/accept`);
      if (rejected.status !== 202) throw new Error("Installed UI did not start the source-backed rejection check.");
      const unverified = await finished();
      if (unverified.state !== "partial" || unverified.type !== "route-health-accept"
        || unverified.routeHealthAcceptance?.status !== "INCONCLUSIVE"
        || unverified.routeHealthOriginalId !== original.id) {
        throw new Error("Installed UI accepted counterfeit 200 content or lost the original retry identity.");
      }
      const repair = await fetch(`${targetOrigin}/__route_fixture_repair`, {
        method: "POST", signal: AbortSignal.timeout(5_000),
      });
      if (repair.status !== 204) throw new Error("Installed dashboard route fixture did not repair.");
      const accept = await post(`/api/route-health/${original.id}/accept`);
      if (accept.status !== 202) throw new Error("Installed UI rejected a proven authorized original.");
      const result = await finished();
      if (result.state !== "completed" || result.type !== "route-health-accept"
        || result.routeHealthAcceptance?.status !== "ROUTE_RESTORED"
        || result.routeHealthAcceptance.verification?.status !== "FIXED"
        || result.routeHealthAcceptance.postRegressionVerification?.status !== "FIXED"
        || result.routeHealthAcceptance.regression?.status !== "COMPLETED"
        || result.routeHealthAcceptance.regression?.verified !== 0) {
        throw new Error("Installed dashboard failed original repair and independent fresh-regression acceptance.");
      }
      if ([JSON.stringify(original), JSON.stringify(result)].some((publicJson) =>
        publicJson.includes(targetOrigin) || publicJson.includes(title)
        || publicJson.includes(consumerDirectory))) {
        throw new Error("Installed dashboard leaked private authored route details.");
      }
      if (!(await readFile(originalPath)).equals(originalBytes)) {
        throw new Error("Installed dashboard acceptance altered its immutable original.");
      }
      // Prevention after closing the dashboard: replay the downloaded config,
      // retained original evidence and externally saved pin through the PUBLIC
      // installed CLI. Never interpret zero findings as whole-site safety.
      const durableRecheck = runInstalledShimWithStatuses(consumerCliPath, [
        "route-health", "accept", "--config", exportedConfigPath,
        "--original", originalPath, "--sha256", original.routeHealth.originalSha256,
        "--authorized", "--output",
        path.join(resolvedTemporaryRoot, "installed-ui-exported-route-ci-recheck"), "--json",
      ], [0], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const ciRecheck = JSON.parse(durableRecheck.stdout);
      if (ciRecheck.schemaVersion !== "tvdoctor.public-route-health-accept/v1"
        || ciRecheck.status !== "ROUTE_RESTORED"
        || ciRecheck.verification?.status !== "FIXED"
        || ciRecheck.postRegressionVerification?.status !== "FIXED"
        || ciRecheck.regression?.status !== "COMPLETED"
        || ciRecheck.regression?.verified !== 0
        || `${durableRecheck.stdout}${durableRecheck.stderr}`.includes(title)
        || `${durableRecheck.stdout}${durableRecheck.stderr}`.includes(targetOrigin)
        || !(await readFile(originalPath)).equals(originalBytes)) {
        throw new Error("Downloaded dashboard source could not independently guard the repaired route in the installed CLI.");
      }
      // A developer must be able to inspect the preserved original and failed
      // attempt after a later successful repair, without exposing private URL.
      const historyReply = await fetch(recoveryUi.origin + "/api/history", {
        signal: AbortSignal.timeout(10_000), cache: "no-store",
      });
      if (historyReply.status !== 200) throw new Error("Installed dashboard history API failed.");
      const history = await historyReply.json();
      if (history.schemaVersion !== "tvdoctor.local-history/v1"
        || !Array.isArray(history.jobs) || history.jobs.length !== 3
        || history.jobs[0]?.id !== result.id
        || history.jobs[1]?.id !== unverified.id
        || history.jobs[2]?.id !== original.id) {
        throw new Error("Installed dashboard did not retain the original, failed attempt and corrected acceptance.");
      }
      const oldReply = await fetch(`${recoveryUi.origin}/api/jobs/${original.id}`, {
        signal: AbortSignal.timeout(10_000), cache: "no-store",
      });
      const oldJob = oldReply.status === 200 ? await oldReply.json() : null;
      if (oldJob?.routeHealth?.originalSha256 !== original.routeHealth.originalSha256
        || oldJob?.routeHealth?.acceptReady !== true
        || JSON.stringify(history).includes(targetOrigin)
        || JSON.stringify(history).includes(title)
        || JSON.stringify(oldJob).includes(targetOrigin)) {
        throw new Error("Installed run history lost source evidence or disclosed private route content.");
      }
      process.stdout.write("installed localhost dashboard: 404 original -> counterfeit INCONCLUSIVE -> repaired retry ROUTE_RESTORED, fresh QA and final proof: PASS\n");
      process.stdout.write("installed dashboard private config export -> repeatable independent public CLI regression guard: PASS\n");
    } finally {
      await recoveryUi?.close();
      await dashboardFixture.close();
    }
    const mcpProtocol = "2025-03-26";
    const mcp = runInstalledShim(consumerMcpPath, [], {
      cwd: consumerDirectory, timeout: 20_000,
      input: [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: mcpProtocol } }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        "",
      ].join("\n"),
    });
    const mcpLines = mcp.stdout.trim().split(/\r?\n/u);
    const mcpResponses = mcpLines.map((line) => JSON.parse(line));
    const initialized = mcpResponses.find((line) => line.id === 1);
    const listing = mcpResponses.find((line) => line.id === 2);
    if (initialized?.result?.protocolVersion !== mcpProtocol
      || initialized?.result?.serverInfo?.name !== "tvdoctor"
      || !Array.isArray(listing?.result?.tools)
      || !["tvdoctor_scan", "tvdoctor_site", "tvdoctor_responsive", "tvdoctor_triage", "tvdoctor_issue_details",
        "tvdoctor_evidence", "tvdoctor_replay", "tvdoctor_verify_fix", "tvdoctor_compare",
        "tvdoctor_cancel"].every((name) =>
        listing.result.tools.some((entry) => entry?.name === name))) {
      throw new Error("Installed UIProof MCP stdio initialization or advertised tools are incomplete.");
    }
    process.stdout.write("installed source browser scan/site/responsive/export and MCP shim: PASS\n");
    const guidedStart = runInstalledShimWithStatuses(consumerCliPath, ["start"], [2], { cwd: consumerDirectory });
    if (!guidedStart.stderr.includes("requires an interactive terminal")) {
      throw new Error("The installed guided start surface did not fail safely without a TTY.");
    }

    const webUrl = process.env["TVDOCTOR_PACKAGE_SMOKE_WEB_URL"];
    if (webUrl !== undefined) {
      const webOutput = path.join(resolvedTemporaryRoot, "installed-web-report");
      const web = runInstalledShimWithStatuses(consumerCliPath, [
        "test", webUrl,
        "--pack", "navigation", "--mode", "quick", "--max-duration-ms", "30000",
        "--output", webOutput,
      ], [0, 1, 3], { cwd: consumerDirectory, timeout: 3 * 60 * 1000 });
      await statReport(path.join(webOutput, "report.json"), "installed website audit");
      process.stdout.write(`installed website path: PASS (${web.stdout.match(/Result:\s+([^\r\n]+)/u)?.[1] ?? "report written"})\n`);
    } else {
      process.stdout.write("installed external website path: SKIPPED (TVDOCTOR_PACKAGE_SMOKE_WEB_URL not set)\n");
    }

    const androidApk = process.env["TVDOCTOR_PACKAGE_SMOKE_ANDROID_APK"];
    const androidSerial = process.env["TVDOCTOR_PACKAGE_SMOKE_ANDROID_SERIAL"];
    if ((androidApk === undefined) !== (androidSerial === undefined)) {
      throw new Error("Set both TVDOCTOR_PACKAGE_SMOKE_ANDROID_APK and TVDOCTOR_PACKAGE_SMOKE_ANDROID_SERIAL.");
    }
    if (androidApk !== undefined && androidSerial !== undefined) {
      const androidOutput = path.join(resolvedTemporaryRoot, "installed-android-report");
      const android = runInstalledShimWithStatuses(consumerCliPath, [
        "test", "--apk", path.resolve(repositoryRoot, androidApk),
        "--device", androidSerial, "--mode", "quick", "--output", androidOutput,
      ], [0, 1], { cwd: consumerDirectory, timeout: 5 * 60 * 1000 });
      const reportPath = path.join(androidOutput, "report.json");
      await statReport(reportPath, "installed Android audit");
      const report = JSON.parse(await readFile(reportPath, "utf8"));
      const issueId = report.issues?.[0]?.id;
      if (typeof issueId !== "string") throw new Error("Installed Android audit did not produce its expected fixture issue.");
      const replay = runInstalledShimWithStatuses(consumerCliPath, [
        "replay", issueId, "--report", reportPath,
        "--apk", path.resolve(repositoryRoot, androidApk), "--device", androidSerial,
      ], [1], { cwd: consumerDirectory, timeout: 3 * 60 * 1000 });
      if (!replay.stdout.includes("Replay classification REPRODUCED")) {
        throw new Error("Installed Android replay did not reproduce its finding.");
      }
      process.stdout.write(`installed Android path and replay: PASS (${android.stdout.match(/Result:\s+([^\r\n]+)/u)?.[1] ?? "report written"})\n`);
    } else {
      process.stdout.write("installed external Android path: SKIPPED (TVDOCTOR_PACKAGE_SMOKE_ANDROID_APK/TVDOCTOR_PACKAGE_SMOKE_ANDROID_SERIAL not set)\n");
    }

    process.stdout.write("installed CLI local contracts: --help, --version, doctor, setup/ci/baseline/accessibility/test/replay and browser feature help, MCP shim, start non-TTY behavior: PASS\n");
  } finally {
    await cleanupSmokeDirectory(resolvedTemporaryRoot);
  }
  process.stdout.write("package smoke: PASS\n");
}

async function cleanupSmokeDirectory(directory) {
  try {
    await removeTemporaryTree(directory);
  } catch (error) {
    if (process.platform !== "win32" || !["EBUSY", "ENOTEMPTY", "EPERM"].includes(error.code)) {
      throw error;
    }
    // Use Windows' native long-path deletion if the bounded Node retries
    // were exhausted. Pass the owned temp path as data, never shell text.
    const script = windowsNativeCleanupScript();
    const fallback = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: { ...process.env, TVDOCTOR_SMOKE_OWNED_TEMP: directory },
      timeout: WINDOWS_NATIVE_CLEANUP_TIMEOUT_MS,
    });
    if (fallback.status !== 0 || fallback.error !== undefined) {
      // Windows can retain an empty directory handle after all files are gone.
      // Refuse to ignore a partial cleanup if any package files or links remain.
      if (await hasOnlyEmptyDirectories(directory)) {
        process.stderr.write("package smoke Windows cleanup: empty directories remain temporarily locked.\n");
        return;
      }
      throw new AggregateError([error, fallback.error ?? new Error(fallback.stderr)],
        `Windows smoke cleanup failed for owned temp directory ${directory}`, { cause: error });
    }
    process.stdout.write("package smoke Windows native cleanup fallback: PASS\n");
  }
}

async function statReport(reportPath, label) {
  const metadata = await stat(reportPath);
  if (!metadata.isFile() || metadata.size <= 0) throw new Error(`${label} did not write a report.`);
}

await main();
