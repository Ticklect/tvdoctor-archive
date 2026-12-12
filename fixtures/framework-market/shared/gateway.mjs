/* global URL */
import { randomBytes } from "node:crypto";
import { createServer, request as upstreamRequest } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { readFile } from "node:fs/promises";

/**
 * Small, real reverse-proxy authentication boundary in front of a framework
 * server. Pages are NEVER emitted by this gateway: React, Next, Vue or Svelte
 * genuinely renders them. Only login, route authorization and test-state API
 * live here. State changes are controlled from the test process, not HTTP.
 */
export async function startMarketGateway({ upstreamPort, secret, markerDelayMs = 0 }) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535
    || typeof secret !== "string" || secret.length < 12
    || !Number.isInteger(markerDelayMs) || markerDelayMs < 0 || markerDelayMs > 6_000) {
    throw new TypeError("A running local framework server and test secret are required.");
  }
  const session = randomBytes(24).toString("hex");
  const state = { invoiceRepaired: false, settingsRegressed: false, settingsDenied: false };
  const events = [];
  const authorized = (req) => (req.headers.cookie ?? "").split(";")
    .some((cookie) => cookie.trim() === `market-session=${session}`);
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/__market-style") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
        res.end(await readFile(new URL("./style.css", import.meta.url)));
        return;
      }
      if (url.pathname === "/__market-state") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ invoiceRepaired: state.invoiceRepaired,
          settingsRegressed: state.settingsRegressed, markerDelayMs }));
        return;
      }
      if (url.pathname === "/__market-event") {
        const name = url.searchParams.get("name");
        if (name !== null && /^[a-z-]{1,48}$/u.test(name)) events.push(name);
        res.writeHead(204, { "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/__market-login" && req.method === "POST") {
        let submitted = "";
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > 512) break;
          submitted += part.toString("utf8");
        }
        if (size > 512 || submitted !== secret) {
          events.push("login-rejected");
          res.writeHead(403, { "cache-control": "no-store" }).end();
          return;
        }
        events.push("login-approved");
        res.writeHead(204, { "set-cookie": `market-session=${session}; HttpOnly; SameSite=Lax; Path=/`,
          "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname.startsWith("/app/") && !authorized(req)) {
        events.push("protected-route-redirected");
        res.writeHead(302, { location: "/login", "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/login" && authorized(req)) {
        res.writeHead(302, { location: "/app/invoices", "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/app/settings" && state.settingsDenied) {
        events.push("protected-route-denied");
        res.writeHead(403, { "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/app/invoices") events.push("invoices-served");
      if (url.pathname === "/app/settings") events.push("settings-served");
      const upstream = upstreamRequest({ host: "127.0.0.1", port: upstreamPort,
        path: req.url, method: req.method, headers: { ...req.headers,
          host: `127.0.0.1:${upstreamPort}`, "accept-encoding": "identity" } }, (remote) => {
        res.writeHead(remote.statusCode ?? 502, remote.headers);
        remote.pipe(res);
      });
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "cache-control": "no-store" });
        res.end();
      });
      req.pipe(upstream);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500, { "cache-control": "no-store" });
      res.end();
    });
  });
  // Keep Next/Vite hot reload functional without opening a separate public port.
  server.on("upgrade", (req, socket, head) => {
    const remote = connect(upstreamPort, "127.0.0.1");
    remote.on("connect", () => {
      const lines = [`GET ${req.url ?? "/"} HTTP/1.1`,
        ...Object.entries(req.headers).map(([key, val]) => `${key}: ${String(val)}`), "", ""];
      remote.write(lines.join("\r\n"));
      if (head.length > 0) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    });
    remote.on("error", () => socket.destroy());
    socket.on("error", () => remote.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Gateway was not bound.");
  const origin = `http://127.0.0.1:${String(address.port)}`;
  return {
    origin, events,
    repairInvoice: () => { state.invoiceRepaired = true; },
    introduceSettingsRegression: () => { state.settingsRegressed = true; },
    denySettings: () => { state.settingsDenied = true; },
    reset: () => { state.invoiceRepaired = false;
      state.settingsRegressed = false; state.settingsDenied = false; },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) =>
        error ? reject(error) : resolve()));
    },
  };
}
