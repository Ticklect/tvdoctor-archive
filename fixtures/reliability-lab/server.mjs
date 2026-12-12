/* global URL, process */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const staticFiles = new Map([
  ["/lab.css", ["lab.css", "text/css; charset=utf-8"]],
  ["/lab.js", ["lab.js", "text/javascript; charset=utf-8"]],
]);
const appRoute = /^\/(?:dashboard|catalog|board)(?:-fixed)?(?:\/(?:fixed\/)?(?:insights|team|dialog|activity|projects|archived|product-[1-6]|fixed))?\/?$/u;

/** Fresh local port by default; optional integer port for manual scans. */
export async function startLabServer({ port = 0 } = {}) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    let resource;
    if (pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end('{"ready":true,"environment":"authorized-local-fixture"}');
      return;
    }
    if (pathname === "/") {
      res.writeHead(302, { location: "/dashboard" });
      res.end();
      return;
    }
    if (pathname === "/index.html" || appRoute.test(pathname)) {
      resource = ["index.html", "text/html; charset=utf-8"];
    } else {
      resource = staticFiles.get(pathname);
    }
    if (resource === undefined) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    try {
      const content = await readFile(join(root, resource[0]));
      res.writeHead(200, {
        "content-type": resource[1],
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Fixture unavailable");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  return {
    origin: "http://127.0.0.1:" + address.port,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  const rawPort = process.env.TVDOCTOR_LAB_PORT ?? "4187";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid TVDOCTOR_LAB_PORT");
  const lab = await startLabServer({ port });
  process.stdout.write("UIProof reliability lab: " + lab.origin + "/dashboard\n");
  const shutdown = () => { void lab.close().then(() => { process.exitCode = 0; }); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
