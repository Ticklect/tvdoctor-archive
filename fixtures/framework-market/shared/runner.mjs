/* global URL, process, setTimeout, fetch, AbortSignal */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startMarketGateway } from "./gateway.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixtureRequire = createRequire(join(root, "package.json"));
export const FRAMEWORKS = ["react", "next", "vue", "svelte"];
const requireByFramework = { react: ["react", "react-dom", "vite"],
  next: ["next", "react", "react-dom"], vue: ["vue", "vite"],
  svelte: ["svelte", "vite"] };

export function installedFramework(name) {
  if (!(name in requireByFramework)) return false;
  return requireByFramework[name].every((dependency) => {
    try { fixtureRequire.resolve(`${dependency}/package.json`); return true; }
    catch { return false; }
  });
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const value = server.address();
  if (value === null || typeof value === "string") throw new Error("No local testing port available.");
  await new Promise((resolve) => server.close(resolve));
  return value.port;
}

/** Real running framework upstream plus local session-protecting reverse proxy. */
export async function startFramework(name, secret, options = {}) {
  if (!FRAMEWORKS.includes(name)) throw new TypeError("Unknown framework fixture.");
  if (!installedFramework(name)) throw new TypeError(`Framework ${name} is not installed.`);
  const port = await freePort();
  const frameworkRoot = join(root, name);
  const script = name === "next"
    ? join(dirname(fixtureRequire.resolve("next/package.json")), "dist", "bin", "next")
    : join(dirname(fixtureRequire.resolve("vite/package.json")), "bin", "vite.js");
  const args = name === "next" ? [script, "dev", "-H", "127.0.0.1", "-p", String(port)]
    : [script, "--host", "127.0.0.1", "--port", String(port), "--strictPort"];
  const child = spawn(process.execPath, args, { cwd: frameworkRoot, shell: false,
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "true", FORCE_COLOR: "0" } });
  let closed = false;
  let log = "";
  const onOutput = (chunk) => { log = (log + String(chunk)).slice(-4096); };
  child.stdout.on("data", onOutput);
  child.stderr.on("data", onOutput);
  child.once("exit", () => { closed = true; });
  const stopChild = async () => {
    if (closed || child.exitCode !== null) return;
    child.kill();
    await Promise.race([once(child, "exit").catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 5000))]);
  };
  let gateway;
  try {
    const deadline = Date.now() + (name === "next" ? 120_000 : 45_000);
    let ready = false;
    while (Date.now() < deadline && !closed) {
      try {
        const response = await fetch(`http://127.0.0.1:${String(port)}/login`,
          { signal: AbortSignal.timeout(3_000), redirect: "manual" });
        if (response.status === 200) { ready = true; break; }
      } catch { /* Framework compiler may still be starting. */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!ready) throw new Error(`Framework ${name} server could not serve /login; inspect isolated fixture build.`);
    gateway = await startMarketGateway({ upstreamPort: port, secret,
      markerDelayMs: options.markerDelayMs ?? 0 });
    const unauthenticated = await fetch(`${gateway.origin}/app/invoices`, { redirect: "manual" });
    if (unauthenticated.status !== 302 || unauthenticated.headers.get("location") !== "/login") {
      throw new Error("Framework test gateway failed closed-route authorization preflight.");
    }
    return { ...gateway, name, upstreamPort: port, rawFrameworkLog: () => log,
      close: async () => { await gateway.close(); await stopChild(); } };
  } catch (error) {
    await gateway?.close();
    await stopChild();
    throw error;
  }
}
