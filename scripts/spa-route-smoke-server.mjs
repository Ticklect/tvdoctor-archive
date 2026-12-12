import { createServer } from "node:http";

let phase = "blank";
const heading = "Library";
const healthyBody = "Library entries are visible with their complete record descriptions and latest activity. This is the previously authored healthy destination content.";
const bootHeading = "Workspace overview";
const bootHealthyBody = "The workspace overview now renders project data, recent activity, and the primary actions that users need to continue their work. This is the independently authored complete healthy first render.";

const server = createServer((request, response) => {
  const url = request.url ?? "";
  if (request.method === "POST" && url === "/__spa_fixture_repair") {
    phase = "healthy";
    response.writeHead(204).end();
    return;
  }
  if (request.method === "POST" && url === "/__spa_fixture_counterfeit") {
    phase = "counterfeit";
    response.writeHead(204).end();
    return;
  }
  if (request.method === "POST" && url === "/__spa_fixture_blank") {
    phase = "blank";
    response.writeHead(204).end();
    return;
  }
  // A separate direct-document startup route tests the common HTTP200 blank
  // render case. It never uses History transitions or link activation.
  if (request.method === "GET" && url === "/boot") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workspace</title></head><body>
      <main>${phase === "blank" ? "" : `<h1>${bootHeading}</h1><p>${phase === "healthy" ? bootHealthyBody : "Placeholder awaiting data. This is not the authored complete workspace."}</p>`}</main>
      </body></html>`);
    return;
  }
  if (request.method !== "GET" || url !== "/workspace") {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found");
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Route content exercise</title></head><body>
    <main><h1 id="main-heading">Workspace</h1>
      <p id="main-body">Workspace records include activity, summaries, account-independent details and other sufficient visible content to establish an original substantive source screen.</p>
      <a id="open-library" href="/library">Open library</a>
    </main>
    <script>
    document.querySelector('#open-library').addEventListener('click', function (event) {
      event.preventDefault();
      history.pushState({}, '', this.href);
      document.querySelector('#main-heading').textContent = ${JSON.stringify(heading)};
      document.querySelector('#main-body').textContent = ${JSON.stringify(phase)} === 'healthy'
        ? ${JSON.stringify(healthyBody)}
        : ${JSON.stringify(phase)} === 'counterfeit' ? 'Placeholder awaiting real data' : '';
    });
    </script></body></html>`);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture port unavailable");
  process.stdout.write(`SPA_SMOKE_URL=http://127.0.0.1:${String(address.port)}/workspace\n`);
});

const stop = () => server.close(() => process.exit(0));
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
