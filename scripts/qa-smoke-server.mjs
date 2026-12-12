import { createServer } from "node:http";

// Inert local test application for a consumer-installed first-run QA smoke.
// No user app or remote service is involved; the only action opens a dialog.
let repaired = false;
let publicRouteState = "missing";
const server = createServer((request, response) => {
  // Separate opt-in, reversible PUBLIC document-route recovery fixture.
  // No implicit mutation on GET and no user-owned site is involved.
  if (request.method === "POST" && request.url === "/__route_fixture_repair") {
    publicRouteState = "fixed";
    response.writeHead(204, { "cache-control": "no-store" }).end();
    return;
  }
  if (request.method === "POST" && request.url === "/__route_fixture_preview") {
    publicRouteState = "counterfeit";
    response.writeHead(204, { "cache-control": "no-store" }).end();
    return;
  }
  if (request.method === "GET" && request.url === "/public-recovery") {
    if (publicRouteState === "missing") {
      response.writeHead(404, { "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store" })
        .end("<!doctype html><html><body><h1>Page not found</h1></body></html>");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store" });
    response.end('<!doctype html><html lang="en"><head><title>Document recovery</title></head>' +
      '<body><main><h1>Recovered public invoices</h1>' +
      (publicRouteState === "counterfeit"
        ? '<p>This is a placeholder, not the independently authored document.</p>'
        : '<p>The invoice documentation is available for the developer acceptance check.</p>') +
      '</main></body></html>');
    return;
  }
  // Test harness ONLY: the runner controls a reversible, synthetic seeded
  // defect; the browser never invokes this endpoint during QA exploration.
  if (request.method === "POST" && request.url === "/__qa_fixture_repair") {
    repaired = true;
    response.writeHead(204, { "cache-control": "no-store" }).end();
    return;
  }
  if (request.url !== "/workspace") {
    response.writeHead(404, { "content-type": "text/html; charset=utf-8" })
      .end("<!doctype html><html><body>Not found</body></html>");
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QA smoke</title></head><body>
    <main><h1>Workspace</h1><nav aria-label="Workspace navigation">
      <button id="open-preferences" type="button">Open menu</button>
    </nav><div id="modal-host"></div></main>
    <script>
      const opener = document.getElementById('open-preferences');
      opener.focus();
      opener.addEventListener('click', () => {
        document.getElementById('modal-host').innerHTML =
          '<section id="preferences-dialog" role="dialog" aria-modal="true" aria-label="Preferences">' +
          '<button id="keep-preferences" type="button">Keep preferences</button></section>';
        ${repaired ? `document.getElementById('keep-preferences').focus();` : `/* Intentional defect: focus incorrectly remains on the opener. */`}
      });
      ${repaired ? `document.addEventListener('keydown', event => {
        const dialog = document.getElementById('preferences-dialog');
        if (event.key === 'Tab' && dialog && dialog.contains(document.activeElement)) {
          event.preventDefault();
          document.getElementById('keep-preferences').focus();
        }
      });` : ``}
    </script></body></html>`);
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") process.exit(4);
  process.stdout.write(`QA_SMOKE_URL=http://127.0.0.1:${String(address.port)}/workspace\n`);
});
process.on("SIGTERM", () => server.close());
process.on("SIGINT", () => server.close());
