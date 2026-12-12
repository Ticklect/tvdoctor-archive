/* global URL */
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const htmlPath = new URL("./public-recovery.html", import.meta.url);
const goodStates = new Set(["fixed", "soft404", "login-shell", "wrong-heading",
  "counterfeit-heading", "duplicate-heading"]);

/** A loopback-only HTTP status controller in front of a real Vite + React SSR document. */
export async function startReactPublicRecovery(stateFile) {
  if (typeof stateFile !== "string" || stateFile.length === 0) {
    throw new TypeError("An isolated test-state file is required.");
  }
  const [{ createServer: createViteServer }, { default: React }, { renderToString }] =
    await Promise.all([import("vite"), import("react"), import("react-dom/server")]);
  const vite = await createViteServer({ root, configFile: false, appType: "custom",
    logLevel: "error", server: { middlewareMode: true, hmr: false } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "GET" || url.pathname !== "/public-recovery"
        || url.search !== "") {
        vite.middlewares(request, response, () => {
          response.writeHead(404, { "cache-control": "no-store" }).end();
        });
        return;
      }
      const state = await readFile(stateFile, "utf8").then((value) => value.trim(), () => "missing404");
      if (state === "login-redirect") {
        response.writeHead(302, { location: "/login", "cache-control": "no-store" }).end();
        return;
      }
      if (!goodStates.has(state)) {
        const status = state === "missing410" ? 410 : 404;
        response.writeHead(status, { "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store" });
        response.end(`<!doctype html><title>${String(status)} public document unavailable</title>`);
        return;
      }
      const { PublicRecoveryDocument } = await vite.ssrLoadModule("/src/public-recovery.jsx");
      const rendered = renderToString(React.createElement(PublicRecoveryDocument, { variant: state }));
      const template = await readFile(htmlPath, "utf8");
      const html = await vite.transformIndexHtml("/public-recovery.html", template);
      if (!html.includes("<!-- PUBLIC_RECOVERY_SSR -->")
        || !html.includes("__PUBLIC_RECOVERY_VARIANT__")) throw new Error("Invalid React HTML template.");
      const page = html.replace("<!-- PUBLIC_RECOVERY_SSR -->", rendered)
        .replace("__PUBLIC_RECOVERY_VARIANT__", state);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(page);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500, { "cache-control": "no-store" });
      response.end();
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Fixture did not bind a local port.");
    return { origin: `http://127.0.0.1:${String(address.port)}`,
      close: async () => {
        const stopped = new Promise((resolve, reject) =>
          server.close((error) => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        await vite.close();
      } };
  } catch (error) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await vite.close();
    throw error;
  }
}
