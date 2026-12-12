/* global URL, process, fetch, AbortSignal, setTimeout */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtureRoot = fileURLToPath(new URL("./", import.meta.url));
const frameworkPackage = new URL("../../../../../fixtures/framework-market/package.json", import.meta.url);
const frameworkRequire = createRequire(frameworkPackage);
const nodeModules = fileURLToPath(new URL("../../../../../fixtures/framework-market/node_modules/", import.meta.url));

export function installedSpaFramework(framework) {
  const packages = framework === "react" ? ["react", "react-dom", "vite"]
    : framework === "next" ? ["react", "react-dom", "next"] : [];
  return packages.length > 0 && packages.every((name) => {
    try { frameworkRequire.resolve(`${name}/package.json`); return true; }
    catch { return false; }
  });
}

async function availablePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw Error("No loopback test port.");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

function runnerPath(packageName) {
  const directory = dirname(frameworkRequire.resolve(`${packageName}/package.json`));
  return packageName === "vite" ? join(directory, "bin", "vite.js")
    : join(directory, "dist", "bin", "next");
}

function command(root, packageName, args, env) {
  const child = spawn(process.execPath, [runnerPath(packageName), ...args], {
    cwd: root, env: { ...process.env, CI: "true", NEXT_TELEMETRY_DISABLED: "1",
      FORCE_COLOR: "0", ...env }, shell: false, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const capture = (bytes) => { log = (log + String(bytes)).slice(-8_192); };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  return { child, recentLog: () => log };
}

async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit").catch(() => undefined);
  child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function runBuild(root, packageName, args) {
  const processInfo = command(root, packageName, args);
  const child = processInfo.child;
  try {
    const [exitCode] = await Promise.race([
      once(child, "exit"),
      once(child, "error").then(([error]) => { throw error; }),
    ]);
    if (exitCode !== 0) throw Error(`${packageName} build failed: ${processInfo.recentLog()}`);
  } finally { await stopProcess(child); }
}

async function createProject(framework, parent) {
  const project = join(parent, framework);
  await mkdir(project, { recursive: true });
  await symlink(nodeModules, join(parent, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  const copy = async (file) => await cp(join(fixtureRoot, framework, file), join(project, file), { recursive: true });
  if (framework === "react") {
    await copy("index.html");
    await copy("src");
    await cp(join(fixtureRoot, "probe.jsx"), join(project, "src", "probe.jsx"));
  } else {
    await copy("app");
    await cp(join(fixtureRoot, "probe.jsx"), join(project, "app", "probe.jsx"));
  }
  await writeFile(join(project, "package.json"), JSON.stringify({
    name: `tvdoctor-spa-route-content-${framework}`, private: true, type: "module",
    dependencies: { react: "19.2.0", "react-dom": "19.2.0",
      ...(framework === "next" ? { next: "15.5.0" } : { vite: "8.2.2" }) },
  }));
  return project;
}

async function startReact(project) {
  await runBuild(project, "vite", ["build"]);
  const index = await readFile(join(project, "dist", "index.html"));
  const requests = [];
  let unsafeHits = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      requests.push(`${request.method ?? "?"} ${url.pathname}`);
      if (request.method !== "GET" || url.search !== "") {
        if (url.pathname === "/api/delete") unsafeHits++;
        response.writeHead(405, { "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/api/delete") {
        unsafeHits++;
        response.writeHead(405, { "cache-control": "no-store" }).end();
      } else if (url.pathname === "/login") {
        response.writeHead(302, { location: "/signin", "cache-control": "no-store" }).end();
      } else if (/^\/assets\/[a-z0-9_.-]+\.(?:js|css)$/iu.test(url.pathname)) {
        const asset = await readFile(join(project, "dist", "assets", basename(url.pathname)));
        response.writeHead(200, { "content-type": url.pathname.endsWith(".css")
          ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(asset);
      } else if (/^\/(?:broken|healthy|delayed|intentional-empty|access-wall|redirected|unsafe-get)(?:\/library)?$/u.test(url.pathname)) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store" }).end(index);
      } else response.writeHead(404, { "cache-control": "no-store" }).end();
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500, { "cache-control": "no-store" });
      response.end();
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw Error("React fixture server not bound.");
    return { origin: `http://127.0.0.1:${String(address.port)}`,
      metrics: async () => ({ unsafeHits, requests: [...requests] }),
      close: async () => {
        const closed = new Promise((resolve, reject) =>
          server.close((error) => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await closed;
      } };
  } catch (error) {
    if (server.listening) {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    throw error;
  }
}

async function startNext(project, parent) {
  const unsafeLog = join(parent, "unsafe-get-log.txt");
  await writeFile(unsafeLog, "", { flag: "wx" });
  // A real production build avoids Next dev's incremental fallback-manifest
  // race on disposable Windows project directories and avoids HMR requests
  // racing the SPA scanner's deliberately restrictive network guard.
  await runBuild(project, "next", ["build"]);
  const port = await availablePort();
  const started = command(project, "next", ["start", "-H", "127.0.0.1", "-p", String(port)],
    { TVDOCTOR_SPA_FRAMEWORK_UNSAFE_LOG: unsafeLog });
  const origin = `http://127.0.0.1:${String(port)}`;
  try {
    const deadline = Date.now() + 120_000;
    let ready = false;
    while (Date.now() < deadline && started.child.exitCode === null) {
      try {
        const response = await fetch(`${origin}/broken`, {
          redirect: "manual", signal: AbortSignal.timeout(4_000),
        });
        if (response.status === 200 && (await response.text()).includes("Project workspace")) {
          ready = true; break;
        }
      } catch { /* Next dev server may still be compiling. */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!ready) throw Error(`Next fixture did not become ready: ${started.recentLog()}`);
    return { origin, metrics: async () => ({
      unsafeHits: (await readFile(unsafeLog, "utf8")).split("UNSAFE_GET_REACHED").length - 1,
      requests: [],
    }), close: async () => await stopProcess(started.child) };
  } catch (error) {
    await stopProcess(started.child);
    throw error;
  }
}

/**
 * A disposable, real framework project. Dependencies are reused from the
 * existing framework-market fixture; all builds/cache files live in parent.
 */
export async function startSpaFramework(framework, parent) {
  if (!installedSpaFramework(framework)) throw Error(`${framework} dependencies are unavailable.`);
  const project = await createProject(framework, parent);
  return framework === "react" ? await startReact(project) : await startNext(project, parent);
}
