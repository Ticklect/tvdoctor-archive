import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  runSpaJourneyScan,
  SPA_JOURNEY_LIMITS,
  type SpaJourneyRequest,
  type SpaJourneyResult,
} from "../src/spa-journey.js";
import { renderSpaJourneyGraph } from "../src/spa-graph.js";

const servers: Server[] = [];
const roots: string[] = [];
const reliabilityLabV2ServerUrl = new URL("../../../fixtures/reliability-lab-v2/server.mjs", import.meta.url).href;

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function output(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tvdoctor-spa-journey-"));
  roots.push(root);
  return join(root, "spa");
}

/** Real HTTP fixture: static GET stays at /broken or /fixed, routes change via History API. */
async function serve(requests: string[]): Promise<string> {
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url?.startsWith("/api/") || request.url?.startsWith("/purchase") || request.url?.startsWith("/logout")) {
      response.writeHead(500).end("UNSAFE-UNEXPECTED-FETCH");
      return;
    }
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/purchase?secret=LEAK" }).end();
      return;
    }
    if (["/disclosure-broken", "/disclosure-fixed", "/disclosure-stale"].includes(request.url ?? "")) {
      const brokenDisclosure = request.url === "/disclosure-broken";
      const staleDisclosure = request.url === "/disclosure-stale";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en"><body>
        <main><h1 id="heading">Project overview</h1>
          <button type="button" id="notes-toggle" aria-expanded="false" aria-controls="notes-region">Project notes</button>
          <section id="notes-region" role="region" hidden><a href="/notes">Read release notes</a></section>
          <button type="button" id="unsafe-toggle" aria-expanded="false" aria-controls="unsafe-region">Delete account</button>
          <section id="unsafe-region" role="region" hidden>Unsafe action</section>
          <button type="button" id="orphan" aria-expanded="false" aria-controls="missing-region">More information</button>
          <form><button type="button" id="form-toggle" aria-expanded="false" aria-controls="form-region">Profile notes</button></form>
          <section id="form-region" role="region" hidden>Form control</section>
        </main><script>
          const toggle=document.getElementById('notes-toggle');
          const panel=document.getElementById('notes-region');
          toggle.addEventListener('click',()=>{
            panel.hidden=!panel.hidden;
            ${staleDisclosure ? '// The panel opens, but its ARIA state stays incorrectly collapsed.' : "toggle.setAttribute('aria-expanded',String(!panel.hidden));"}
            ${brokenDisclosure ? 'queueMicrotask(()=>{throw new Error("PRIVATE-DISCLOSURE-FAILURE")});' : ''}
          });
          document.querySelector('#notes-region a').addEventListener('click',event=>{
            event.preventDefault();history.pushState({},'',event.currentTarget.href);
            document.getElementById('heading').textContent='Release notes';
          });
          window.addEventListener('popstate',()=>{
            document.getElementById('heading').textContent =
              location.pathname === '/notes' ? 'Release notes' : 'Project overview';
          });
        </script></body></html>`);
      return;
    }
    const broken = request.url === "/broken";
    const fixed = request.url === "/fixed";
    const drift = request.url === "/drift";
    const midDrift = request.url === "/mid-drift";
    const dialog = request.url === "/dialog";
    if (!broken && !fixed && !drift && !midDrift && !dialog) {
      response.writeHead(404).end("missing");
      return;
    }
    if (dialog) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en"><body>
        <main><h1>Dialog journey</h1><button type="button" id="open" aria-haspopup="dialog" aria-controls="modal" aria-expanded="false">Open dialog</button>
        <div id="modal" role="dialog" aria-modal="true" hidden><h2>Options</h2><button type="button" id="close">Close dialog</button></div></main>
        <script>const open=document.getElementById('open');const modal=document.getElementById('modal');
        open.addEventListener('click',()=>{modal.hidden=false;open.setAttribute('aria-expanded','true')});
        document.getElementById('close').addEventListener('click',()=>{modal.hidden=true;open.setAttribute('aria-expanded','false')});
        </script></body></html>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>SPA Fixture</title>
<style>[hidden]{display:none}nav{background:#eef;padding:16px}</style></head><body>
<main><h1 id="heading">Initial SPA</h1>
<button id="menu-button" type="button" aria-controls="primary-nav" aria-expanded="false">Open menu</button>
<nav id="primary-nav" aria-label="Primary" hidden>
  <a href="/studio">Studio</a><a href="#details">Details</a>
  <a href="/purchase?card=SECRETPAY">Buy now</a><a href="/logout">Logout</a>
  <a href="https://outside.example/logout">External</a>
</nav>
<a href="/studio" id="studio-shortcut">Open studio</a>
<a href="/api/delete?pw=SECRET">Dangerous mutation</a>
<form action="/api/pay" method="post"><button type="submit">Pay now</button></form>
</main><script>
const button = document.getElementById('menu-button');
const nav = document.getElementById('primary-nav');
button.addEventListener('click', () => {
  nav.hidden = !nav.hidden;
  ${broken ? "// Intentionally broken: aria-expanded remains false." : "button.setAttribute('aria-expanded', String(!nav.hidden));"}
  ${midDrift ? "const count=Number(sessionStorage.getItem('menu-clicks')||0)+1;sessionStorage.setItem('menu-clicks',String(count));document.getElementById('heading').textContent='Menu visit '+count;" : ""}
});
document.querySelectorAll('a').forEach(anchor => anchor.addEventListener('click', event => {
  const href = anchor.getAttribute('href');
  if (href === '/studio' || href === '#details') {
    event.preventDefault();
    history.pushState({}, '', href);
    document.getElementById('heading').textContent = href === '/studio' ? 'Studio view' : 'Details view';
  }
}));
${drift ? "const visit=Number(sessionStorage.getItem('visits')||0)+1;sessionStorage.setItem('visits',String(visit)); document.getElementById('heading').textContent = 'Visit '+visit;" : ""}
</script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture server address missing");
  return `http://127.0.0.1:${String(address.port)}`;
}

async function serveReliabilityLab(requests: string[], onRequest?: (path: string, count: number) => void): Promise<string> {
  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    requests.push(`${request.method ?? "?"} ${url}`);
    onRequest?.(url, requests.length);
    if (url === "/back-async") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body>
        <main><h1 id="back-heading">Records overview</h1>
        <a id="forward" href="/back-async/reports">Review reports</a></main><script>
        const heading=document.getElementById('back-heading');
        document.getElementById('forward').addEventListener('click',event=>{
          event.preventDefault();history.pushState({},'','/back-async/reports');
          setTimeout(()=>{heading.textContent='Review reports';},140);
        });
        addEventListener('popstate',()=>setTimeout(()=>{heading.textContent='Records overview';},850));
        </script></body></html>`);
      return;
    }
    if (url === "/back-monkeypatch") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body>
        <main><h1 id="route-heading">Records overview</h1>
          <a href="/back-monkeypatch/reports" id="forward">Review reports</a></main><script>
          document.getElementById('forward').addEventListener('click',event=>{
            event.preventDefault();history.pushState({},'',event.currentTarget.href);
            document.getElementById('route-heading').textContent='Review reports';
          });
          // Page code attempts to intercept the scanner's Back invocation.
          history.back=()=>{window.fakeBackCalled=true;};
        </script></body></html>`);
      return;
    }
    if (url === "/back-budget") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body>
        <main><h1 id="back-heading">Records overview</h1><nav aria-label="Sections">
          <a href="/back-budget/one">Section one</a>
          <a href="/back-budget/two">Section two</a>
          <a href="/back-budget/three">Section three</a>
        </nav></main><script>
        const heading=document.getElementById('back-heading');
        const restore=()=>{heading.textContent=location.pathname==='/back-budget'
          ? 'Records overview' : 'Section '+location.pathname.split('/').at(-1);};
        document.querySelectorAll('a').forEach(link=>link.addEventListener('click',event=>{
          event.preventDefault();history.pushState({},'',link.href);restore();
        }));
        window.addEventListener('popstate',restore);
        </script></body></html>`);
      return;
    }
    if (url.startsWith("/purchase") || url.startsWith("/api/") || url.startsWith("/logout")) {
      response.writeHead(500).end("UNSAFE ACTION EXECUTED");
      return;
    }
    if (!["/nested", "/async", "/churn", "/blocked", "/branch", "/static-first",
      "/unsafe-get", "/history-interrupted", "/drift-frontier"].includes(url)) {
      response.writeHead(404).end("Not a controlled page");
      return;
    }
    const ticker = url === "/churn";
    const nested = url === "/nested";
    const asynchronous = url === "/async";
    const blocked = url === "/blocked";
    const branch = url === "/branch";
    const staticFirst = url === "/static-first";
    const unsafeGet = url === "/unsafe-get";
    const historyInterrupted = url === "/history-interrupted";
    const driftFrontier = url === "/drift-frontier";
    const anchors = branch ? `<a href="#one">One</a><a href="#two">Two</a><a href="#three">Three</a><a href="#four">Four</a><a href="#five">Five</a>` : "";
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Controlled reliability test</title>
<style>[hidden]{display:none}</style></head><body><main>
<h1 id="heading">Dashboard ${ticker ? "0" : "overview"}</h1>
${staticFirst ? `<a href="/second" id="static-anchor">Navigate to next document</a>
<button id="safe-menu" type="button" aria-haspopup="menu" aria-controls="safe-panel" aria-expanded="false">Open menu</button>
<nav id="safe-panel" hidden aria-label="Safe navigation"><span>Navigation content</span></nav>` : ""}
${unsafeGet ? `<button id="safe-menu" type="button" aria-haspopup="menu" aria-controls="safe-panel" aria-expanded="false">Open menu</button>
<nav id="safe-panel" hidden aria-label="Safe navigation"><span>Navigation content</span></nav>` : ""}
${historyInterrupted ? `<a href="#/first" id="interrupt">Overview</a>` : ""}
${driftFrontier ? `<button id="safe-menu" type="button" aria-haspopup="menu" aria-controls="safe-panel" aria-expanded="false">Open menu</button>
<nav id="safe-panel" hidden aria-label="Safe navigation"><a href="#one">One</a><a href="#two">Two</a><span>More</span></nav>` : ""}
${ticker ? `<button id="clock-menu" type="button" aria-haspopup="menu" aria-controls="clock-panel" aria-expanded="false">Menu</button>
<nav id="clock-panel" aria-label="Clock controls" hidden><span>Static options</span></nav>` : ""}
${nested || blocked ? `<button id="primary-button" type="button" aria-haspopup="menu" aria-controls="primary-menu" aria-expanded="false">More options</button>
<nav id="primary-menu" role="navigation" hidden>
  <button id="second-button" type="button" aria-haspopup="menu" aria-controls="secondary-menu" aria-expanded="false">Sections</button>
  <div id="secondary-menu" role="menu" hidden>
    <a href="/projects" id="projects">Projects</a>
    <a href="#/settings" id="settings">Settings</a>
    <a href="/purchase?token=SECRET_PAY" id="purchase">Buy now</a>
    <a href="/logout" id="logout">Logout</a>
  </div>
</nav>` : ""}
${asynchronous ? `<a href="/workspace" id="workspace">Workspace</a><a href="#/detail" id="detail">Detail</a>` : ""}
${anchors}
${blocked ? `<a href="/api/send?secret=PRIVATE" id="dangerous">Send now</a>
<form action="/api/pay" method="post"><button type="submit">Purchase</button></form>` : ""}
</main><script>
const heading = document.getElementById('heading');
const menus = [
  [document.getElementById('primary-button'), document.getElementById('primary-menu')],
  [document.getElementById('second-button'), document.getElementById('secondary-menu')],
];
for (const [button, panel] of menus) if (button && panel) button.addEventListener('click', () => {
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
});
const clockMenu=document.getElementById('clock-menu');
if (clockMenu) clockMenu.addEventListener('click', () => {
 const panel=document.getElementById('clock-panel');
 panel.hidden=!panel.hidden;
 clockMenu.setAttribute('aria-expanded',String(!panel.hidden));
});
const safeMenu=document.getElementById('safe-menu');
if (safeMenu) safeMenu.addEventListener('click', () => {
 const panel=document.getElementById('safe-panel');
 panel.hidden=!panel.hidden;
 ${driftFrontier ? `const visit=Number(sessionStorage.getItem('menu-replays')||0)+1;
 sessionStorage.setItem('menu-replays',String(visit));heading.textContent='Menu visit '+visit;` : ""}
 ${unsafeGet ? `fetch('/mutate').catch(()=>{});const image=new Image();image.src='/mutate-image';
 window.open('/mutate-popup','_blank');` : ""}
 // Controlled reliability defect: menu opens but aria-expanded stays false.
});
${historyInterrupted ? `document.getElementById('interrupt').addEventListener('click',event=>{
 event.preventDefault();history.pushState({},'','#/first');heading.textContent='Intermediate page';
 history.replaceState({},'','#/second');
 setTimeout(()=>{history.back();},70);
});
window.addEventListener('popstate',()=>{heading.textContent='Dashboard overview'});` : ""}
for (const anchor of document.querySelectorAll('a')) anchor.addEventListener('click', event => {
  const href = anchor.getAttribute('href');
  if (href === '/projects' || href === '#/settings' || href === '/workspace' || href === '#/detail' || (href?.startsWith('#') && href !== '#/first')) {
    event.preventDefault();
    const navigate = () => {
      if (href === '#/settings' || href === '#/detail') history.replaceState({}, '', href);
      else history.pushState({}, '', href);
      heading.textContent = 'Screen ' + href;
    };
    ${asynchronous ? "setTimeout(navigate, 220)" : "navigate()"};
  }
});
${ticker ? `let count = 0; setInterval(() => { heading.textContent = 'Dashboard ' + (++count); }, 35);` : ""}
</script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("reliability server failed to listen");
  return `http://127.0.0.1:${String(address.port)}`;
}

function options(target: string, outputDirectory: string): SpaJourneyRequest {
  return { target, outputDirectory, maxStates: 10, maxActions: 50, maxDepth: 3, maxDurationMs: 30_000 };
}

/** A real HTTP 200 document with a client-only History route and a shared shell heading. */
async function serveRouteContentLab(variant: "missing" | "healthy" | "slow-hydration"
  | "intentional-empty" | "blocked-resource" | "no-route-change"): Promise<{
    origin: string; requests: string[];
  }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url !== "/route-content") {
      response.writeHead(500).end("UNEXPECTED_REQUEST");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en"><body>
      <main><h1 id="heading">Project workspace</h1>
      <p id="article">Project records are shown here with substantial visible details for the current
        workspace. Every record has summary information and activity to support the developer workflow.
        PRIVATE_MAIN_CONTENT_MARKER</p>
      <a href="/library" id="route-link">Open library</a></main>
      <script>
      document.getElementById('route-link').addEventListener('click',event=>{
        event.preventDefault();
        ${variant !== "no-route-change" ? "history.pushState({},'',event.currentTarget.href);" : ""}
        const article=document.getElementById('article');
        ${variant === "missing" || variant === "slow-hydration" || variant === "blocked-resource"
    ? "article.textContent='';" : variant === "intentional-empty"
      ? "article.textContent='No results found';" : "article.textContent='Library items are displayed and available.';"}
        ${variant === "slow-hydration" ? `setTimeout(()=>{
          article.textContent='The library is now ready with its contents after delayed hydration.';
        },1450);` : ""}
        ${variant === "blocked-resource" ? "fetch('/library-lazy').catch(()=>{});" : ""}
      });
      </script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("SPA content fixture failed to listen");
  return { origin: `http://127.0.0.1:${String(address.port)}`, requests };
}

/** Independent real-Chromium settlement witness: delayed DOM/ARIA work, no network side effects. */
async function serveDelayedDisclosure(variant: "fixed" | "broken" | "unstable" | "busy"): Promise<{ origin: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url !== "/settle") { response.writeHead(404).end("not found"); return; }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en"><body>
      <main id="surface"><h1 id="heading">Project overview</h1>
        <button type="button" id="toggle" aria-expanded="false" aria-controls="panel">Project notes</button>
        <section id="panel" role="region" hidden><a id="details" href="#/release">Read release notes</a></section>
      </main><script>
        document.getElementById('toggle').addEventListener('click',()=>{
          ${variant === "unstable" ? `let count=0;
            setInterval(()=>{document.getElementById('heading').textContent =
              'Updating '+String.fromCharCode(65+(count++%26));},35);` : variant === "busy" ? `
            document.getElementById('toggle').setAttribute('aria-expanded','true');
            document.getElementById('surface').setAttribute('aria-busy','true');
            document.getElementById('heading').textContent='Loading notes';
            setTimeout(()=>{
              document.getElementById('panel').hidden=false;
              document.getElementById('surface').setAttribute('aria-busy','false');
              document.getElementById('heading').textContent='Project notes ready';
            },650);` : `setTimeout(()=>{
              const panel=document.getElementById('panel'); panel.hidden=false;
              ${variant === "fixed" ? "document.getElementById('toggle').setAttribute('aria-expanded','true');" : "// intentionally stale aria-expanded=false"}
            },650);`}
        });
        document.getElementById('details').addEventListener('click',event=>{
          event.preventDefault(); history.pushState({},'',event.currentTarget.href);
          document.getElementById('heading').textContent='Release notes';
        });
        addEventListener('popstate',()=>{document.getElementById('heading').textContent =
          location.hash === '#/release' ? 'Release notes' : 'Project overview'});
      </script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("delayed fixture listen failed");
  return { origin: `http://127.0.0.1:${String(address.port)}`, requests };
}

async function serveRuntimeEvidenceLab(mode: "runtime" | "baseline" | "blocked" | "flood" | "asset"): Promise<{
  origin: string;
  requests: string[];
}> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url === "/runtime-500.js") {
      response.writeHead(500, { "content-type": "application/javascript" }).end("/* intentionally broken fixture asset */");
      return;
    }
    if (request.url === "/bootstrap.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end("window.bootstrapLoaded=true;");
      return;
    }
    if (request.url === "/counter.png") {
      response.writeHead(200, { "content-type": "image/png" }).end("unexpected-asset-fetch");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <html lang="en"><body><main><h1>Runtime evidence lab</h1>
      <button id="menu" type="button" aria-controls="panel" aria-expanded="false">Open menu</button>
      <nav id="panel" hidden><h2>Details</h2></nav></main>
      ${mode === "baseline" ? '<script src="/runtime-500.js"></script>' : ""}
      ${mode === "asset" ? '<script src="/bootstrap.js"></script>' : ""}
      <script>
      ${mode === "baseline" ? 'console.error("STARTUP_PRIVATE_ERROR");' : ""}
      const menu=document.getElementById("menu"),panel=document.getElementById("panel");
      menu.addEventListener("click",()=>{
        panel.hidden=!panel.hidden;
        menu.setAttribute("aria-expanded",String(!panel.hidden));
        ${mode === "runtime" ? `console.error("CLICK_SECRET_VALUE");
          const script=document.createElement("script");script.src="/runtime-500.js";document.head.append(script);
          throw new Error("PRIVATE_RUNTIME_STACK");` : ""}
        ${mode === "blocked" ? `fetch("/mutate").catch(()=>{});
          const image=new Image();image.src="/blocked-image";` : ""}
        ${mode === "asset" ? `const image=new Image();image.src="/counter.png";` : ""}
        ${mode === "flood" ? `for(let i=0;i<30;i++)console.error("over-limit-"+i);` : ""}
      });
      </script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("runtime fixture server address unavailable");
  return { origin: `http://127.0.0.1:${String(address.port)}`, requests };
}

async function serveDynamicTemplateLab(): Promise<{ origin: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.url === "/views/news.html") {
      response.writeHead(200, { "content-type": "text/html" }).end('<a href="#/details">Read details</a>');
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body>
      <main><h1 id="heading">Community home</h1>
      <button type="button" id="open" aria-expanded="false" aria-controls="panel">Community news</button>
      <section id="panel" role="region" hidden></section>
      </main><script>
      document.getElementById('open').addEventListener('click',async()=>{
        try {
          const response=await fetch('/views/news.html');
          if(!response.ok)return;
          document.getElementById('panel').innerHTML=await response.text();
          document.getElementById('panel').hidden=false;
          document.getElementById('open').setAttribute('aria-expanded','true');
          document.getElementById('heading').textContent='Community news';
          document.querySelector('#panel a').addEventListener('click',event=>{
            event.preventDefault();history.pushState({},'',event.currentTarget.getAttribute('href'));
            document.getElementById('heading').textContent='News details';});
        }catch{}
      });
      addEventListener('popstate',()=>{document.getElementById('heading').textContent='Community news';});
      </script></body></html>`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Template fixture address unavailable");
  return { origin: `http://127.0.0.1:${String(address.port)}`, requests };
}

describe("bounded SPA journey scanning", () => {
  it("reaches asynchronous HTML fragment routes only with explicit additional GET permission", async () => {
    const { origin, requests } = await serveDynamicTemplateLab();
    const base = { ...options(`${origin}/`, await output()), maxStates: 4,
      maxActions: 16, maxDepth: 2, maxDurationMs: 13_000, screenshots: false };
    const restricted = await runSpaJourneyScan(base);
    expect(restricted.status).toBe("partial");
    expect(restricted.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(requests).not.toContain("GET /views/news.html");
    expect(restricted.edges.some((edge) => edge.status === "observed" && edge.kind === "disclosure-toggle")).toBe(false);
    const permitted = await runSpaJourneyScan({ ...base, outputDirectory: await output(), allowDynamicResources: true });
    expect(requests).toContain("GET /views/news.html");
    expect(permitted.edges.some((edge) => edge.status === "observed" && edge.kind === "disclosure-toggle")).toBe(true);
    expect(permitted.edges.some((edge) => edge.status === "observed" && edge.kind === "anchor")).toBe(true);
    expect(permitted.states.length).toBeGreaterThan(restricted.states.length);
    expect(requests.every((entry) => entry.startsWith("GET "))).toBe(true);
  }, 40_000);
  it.each(["fixed", "broken"] as const)("witnesses delayed 650ms disclosure semantics and a reachable anchor: %s", async (variant) => {
    const { origin, requests } = await serveDelayedDisclosure(variant);
    const result = await runSpaJourneyScan({
      ...options(`${origin}/settle`, await output()),
      maxStates: 4, maxActions: 12, maxDepth: 2, maxDurationMs: 20_000, screenshots: false,
    });
    expect(result.edges.some((edge) => edge.kind === "disclosure-toggle" && edge.status === "observed"
      && edge.to !== edge.from)).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "anchor" && edge.status === "observed"
      && edge.to !== edge.from)).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch")).toBe(variant === "broken");
    expect(requests.every((request) => request === "GET /settle")).toBe(true);
  }, 35_000);
  it("defers an endlessly changing disclosure rather than declaring an observed transition", async () => {
    const { origin, requests } = await serveDelayedDisclosure("unstable");
    const result = await runSpaJourneyScan({
      ...options(`${origin}/settle`, await output()),
      maxStates: 3, maxActions: 6, maxDepth: 1, maxDurationMs: 7_000, screenshots: false,
    });
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("post-action-unsettled");
    expect(result.deferred.some((entry) => entry.reason === "post-action-unsettled")).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "disclosure-toggle" && edge.status === "observed")).toBe(false);
    expect(requests.every((request) => request === "GET /settle")).toBe(true);
  }, 20_000);
  it.each([
    ["missing", true], ["healthy", false], ["slow-hydration", false],
    ["intentional-empty", false], ["blocked-resource", false], ["no-route-change", false],
  ] as const)("reviews only a persistently blank forward SPA route: %s", async (variant, missing) => {
    const { origin, requests } = await serveRouteContentLab(variant);
    const result = await runSpaJourneyScan({ ...options(`${origin}/route-content`, await output()),
      maxStates: 3, maxActions: 6, maxDepth: 1, maxDurationMs: 12_000, screenshots: false });
    const observedRoute = result.edges.find((edge) => edge.status === "observed" && edge.kind === "anchor"
      && edge.from !== edge.to);
    if (variant === "no-route-change") expect(observedRoute).toBeUndefined();
    else expect(observedRoute).toBeDefined();
    const leads = result.issues.filter((issue) => issue.rule === "spa.route-content-missing");
    expect(leads.length, JSON.stringify({ variant, status: result.status,
      terminations: result.terminationReasons, edges: result.edges, issues: result.issues })).toBe(missing ? 1 : 0);
    if (missing) {
      if (observedRoute === undefined) throw new Error("Missing the expected observed SPA route edge");
      expect(leads[0]).toEqual({ rule: "spa.route-content-missing", stateId: observedRoute?.to,
        edgeIndex: result.edges.indexOf(observedRoute), confidence: "heuristic", reviewRequired: true,
        evidence: "observed-dom-after-action" });
    }
    if (variant === "blocked-resource") {
      expect(result.terminationReasons).toContain("unsafe-network-request-blocked");
      expect(requests).not.toContain("GET /library-lazy");
    } else {
      expect(requests.every((request) => request === "GET /route-content")).toBe(true);
    }
    const saved = JSON.stringify(result);
    expect(saved).not.toContain("PRIVATE_MAIN_CONTENT_MARKER");
    expect(saved).not.toContain("/library");
    expect(saved).not.toContain(origin);
    expect(saved).not.toContain("No results found");
  }, 30_000);

  it("does not freeze an immediate aria-busy loading shell before delayed 650ms final content", async () => {
    const { origin, requests } = await serveDelayedDisclosure("busy");
    const result = await runSpaJourneyScan({
      ...options(`${origin}/settle`, await output()),
      maxStates: 5, maxActions: 12, maxDepth: 2, maxDurationMs: 20_000, screenshots: false,
    });
    expect(result.edges.some((edge) => edge.kind === "disclosure-toggle" && edge.status === "observed")).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "anchor" && edge.status === "observed"
      && edge.to !== edge.from)).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch")).toBe(false);
    expect(requests.every((request) => request === "GET /settle")).toBe(true);
  }, 35_000);
  it.each(["broken", "fixed", "stale"])("explores semantic ARIA disclosure panels and separates real action errors: %s", async (variant) => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan({
      target: `${origin}/disclosure-${variant}`, outputDirectory: await output(),
      maxStates: 6, maxActions: 24, maxDepth: 3, maxDurationMs: 25_000, screenshots: false,
    });
    expect(result.states.length).toBeGreaterThan(1);
    expect(result.edges.some((edge) => edge.status === "observed" && edge.kind === "disclosure-toggle")).toBe(true);
    expect(result.edges.some((edge) => edge.status === "observed" && edge.kind === "anchor")).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.runtime-page-error")).toBe(variant === "broken");
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch")).toBe(variant === "stale");
    expect(result.unsafeRequestsBlocked).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.startsWith("GET /disclosure-"))).toBe(true);
  }, 30_000);
  it("binds real click-time errors but blocks action-injected HTTP 500 script GETs", async () => {
    const { origin, requests } = await serveRuntimeEvidenceLab("runtime");
    const result = await runSpaJourneyScan({ ...options(`${origin}/runtime`, await output()),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 12_000, screenshots: false });
    const runtimeIssues = result.issues.filter((issue) => issue.runtimeEvent !== undefined);
    const rules = new Set(runtimeIssues.map((issue) => issue.rule));
    expect(rules, JSON.stringify({ result, requests })).toEqual(new Set([
      "spa.runtime-console-error", "spa.runtime-page-error",
    ]));
    expect(result.status).toBe("partial");
    expect(result.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(result.terminationReasons).toContain("unsafe-network-request-blocked");
    expect(result.edges.filter((edge) => edge.status === "observed")).toHaveLength(2);
    for (const issue of runtimeIssues) {
      const edge = result.edges[issue.edgeIndex];
      const event = issue.runtimeEvent;
      expect(edge?.status).toBe("observed");
      expect(issue.evidence).toBe("observed-runtime-event-after-action");
      expect(issue.confidence).toBe("heuristic");
      expect(issue.reviewRequired).toBe(true);
      expect(issue.stateId).toBe(edge?.to);
      expect(event?.sourceStateId).toBe(edge?.from);
      expect(event?.observedStateId).toBe(edge?.to);
      expect(event?.eventFingerprint).toBe(createHash("sha256").update([
        "runtime-event", issue.rule, event?.sourceStateId, event?.observedStateId,
        String(issue.edgeIndex), event?.kind, String(event?.httpStatus ?? ""), event?.resourceType ?? "",
      ].join("\u001f")).digest("hex").slice(0, 20));
    }
    expect(runtimeIssues.some((issue) => issue.runtimeEvent?.kind === "http-response")).toBe(false);
    expect(requests).not.toContain("GET /runtime-500.js");
    const persisted = JSON.stringify(result);
    for (const privateText of ["CLICK_SECRET_VALUE", "PRIVATE_RUNTIME_STACK", origin, "/runtime-500.js"]) {
      expect(persisted).not.toContain(privateText);
    }
    const html = renderSpaJourneyGraph(result);
    expect(html).toContain("observed browser runtime error");
    expect(html).not.toContain("HTTP 500");
    expect(html).not.toContain("CLICK_SECRET_VALUE");
  }, 25_000);

  it("re-observes action-scoped runtime findings in a fresh Chromium context only on explicit opt-in", async () => {
    const { origin, requests } = await serveRuntimeEvidenceLab("runtime");
    const base = { ...options(`${origin}/runtime`, await output()),
      maxStates: 2, maxActions: 16, maxDepth: 1, maxDurationMs: 20_000, screenshots: false };
    const without = await runSpaJourneyScan(base);
    expect(without.issues.some((issue) => issue.rule === "spa.runtime-page-error")).toBe(true);
    expect(without.issues.every((issue) => issue.verification === undefined)).toBe(true);
    const withReplay = await runSpaJourneyScan({ ...base, outputDirectory: await output(), verifyIssues: true });
    const pageError = withReplay.issues.find((issue) => issue.rule === "spa.runtime-page-error");
    expect(pageError?.verification?.status).toBe("reobserved");
    expect(pageError?.verification?.reason).toBe("matched-observation");
    expect(pageError?.verification?.replayStepsVerified).toBeGreaterThan(0);
    expect(pageError?.verification?.actions).toBeGreaterThan(0);
    expect(pageError?.reviewRequired).toBe(true);
    expect(pageError?.confidence).toBe("heuristic");
    expect(withReplay.actionsUsed).toBeGreaterThan(without.actionsUsed);
    expect(requests.every((request) => !request.includes("runtime-500.js"))).toBe(true);
    expect(JSON.stringify(withReplay)).not.toContain("PRIVATE_RUNTIME_STACK");
    expect(JSON.stringify(withReplay)).not.toContain(origin);
  }, 50_000);

  it("blocks action-injected image GET despite a safe-looking .png path, but loads root bootstrap assets", async () => {
    const { origin, requests } = await serveRuntimeEvidenceLab("asset");
    const result = await runSpaJourneyScan({ ...options(`${origin}/asset`, await output()),
      maxStates: 3, maxActions: 10, maxDepth: 2, maxDurationMs: 12_000, screenshots: false });
    expect(requests).toContain("GET /bootstrap.js");
    expect(requests).not.toContain("GET /counter.png");
    expect(result.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("unsafe-network-request-blocked");
    expect(result.issues.some((issue) => issue.rule === "spa.http-response-error"
      || issue.rule === "spa.network-request-failed")).toBe(false);
  }, 25_000);

  it("ignores startup failures, scanner-blocked requests, and replay-generated failures", async () => {
    const baseline = await serveRuntimeEvidenceLab("baseline");
    const first = await runSpaJourneyScan({ ...options(`${baseline.origin}/baseline`, await output()),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 12_000 });
    expect(baseline.requests).toContain("GET /runtime-500.js");
    expect(first.edges.filter((edge) => edge.status === "observed")).toHaveLength(2);
    expect(first.issues.filter((issue) => issue.runtimeEvent !== undefined)).toEqual([]);

    const blocked = await serveRuntimeEvidenceLab("blocked");
    const second = await runSpaJourneyScan({ ...options(`${blocked.origin}/blocked`, await output()),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 12_000 });
    expect(second.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(second.issues.filter((issue) => issue.runtimeEvent !== undefined)).toEqual([]);
    expect(blocked.requests).not.toContain("GET /mutate");
    expect(blocked.requests).not.toContain("GET /blocked-image");
  }, 40_000);

  it("marks the scan partial if per-action runtime error evidence exceeds its safe cap", async () => {
    const { origin } = await serveRuntimeEvidenceLab("flood");
    const result = await runSpaJourneyScan({ ...options(`${origin}/flood`, await output()),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 12_000 });
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("runtime-event-limit");
    expect(result.deferred.some((entry) => entry.reason === "runtime-event-limit")).toBe(true);
    expect(result.issues.filter((issue) => issue.rule === "spa.runtime-console-error").length).toBeGreaterThan(0);
    expect(result.issues.filter((issue) => issue.runtimeEvent !== undefined).length).toBeLessThanOrEqual(64);
  }, 20_000);

  it.each([["explorer/nested-history", true], ["explorer-fixed/nested-history", false]])(
    "records genuine rapid nested double-Back restoration only on broken %s", async (scenario, broken) => {
      const moduleUrl = reliabilityLabV2ServerUrl;
      const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
        origin: string; metrics: () => { nonGetRequests: number; dangerousGetRequests: number;
          requestCounts: Record<string, number> }; close: () => Promise<void>;
      }> };
      const lab = await fixture.startLabV2();
      try {
        const folder = await output();
        const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, folder),
          maxStates: 6, maxActions: 45, maxDepth: 4, maxDurationMs: 40_000 });
        const interrupted = result.issues.filter((issue) => issue.rule === "spa.history-back-interrupted-stale-view");
        expect(interrupted.length, JSON.stringify({ status: result.status,
          termination: result.terminationReasons, deferred: result.deferred, edges: result.edges })).toBe(broken ? 1 : 0);
        for (const issue of interrupted) {
          expect(issue).toMatchObject({ confidence: "heuristic", reviewRequired: true,
            evidence: "observed-dom-after-interrupted-history-back",
            historyBack: { historyDelta: 2, settledSamples: 2,
              interruptedBack: { finalForwardStateId: issue.stateId } } });
          const shot = issue.historyBack?.screenshot;
          expect(shot).toBeDefined();
          if (shot === undefined) throw new Error("Interrupted Back PNG missing");
          const bytes = await readFile(join(folder, shot.path));
          expect(bytes.byteLength).toBe(shot.byteLength);
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(shot.sha256);
        }
        expect(result.actionsUsed).toBeLessThanOrEqual(45);
        expect(result.driftCount).toBe(0);
        expect(lab.metrics().nonGetRequests).toBe(0);
        expect(lab.metrics().dangerousGetRequests).toBe(0);
      } finally { await lab.close(); }
    }, 50_000,
  );
  it("uses genuine Chromium Back when a website monkeypatches window.history.back", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const folder = await output();
    const result = await runSpaJourneyScan({ ...options(`${origin}/back-monkeypatch`, folder),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 20_000 });
    const issues = result.issues.filter((issue) => issue.rule === "spa.history-back-stale-view");
    expect(issues.length, JSON.stringify({ status: result.status, edges: result.edges,
      termination: result.terminationReasons })).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue.historyBack).toMatchObject({ historyDelta: 1, settledSamples: 2 });
      expect(issue.historyBack?.expectedRouteIdentity).toBe(issue.historyBack?.observedRouteIdentity);
      const shot = issue.historyBack?.screenshot;
      expect(shot).toBeDefined();
      if (shot === undefined) throw new Error("Genuine Back screenshot missing.");
      const bytes = await readFile(join(folder, shot.path));
      expect(bytes.byteLength).toBe(shot.byteLength);
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    }
    expect(requests.every((entry) => entry === "GET /back-monkeypatch")).toBe(true);
  }, 35_000);
  it("records unprobed eligible Back transitions as partial after the independent Back action limit", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/back-budget`, await output()),
      maxStates: 4, maxActions: 25, maxDepth: 1, maxDurationMs: 19_000 });
    expect(result.edges.filter((edge) => edge.status === "observed" && edge.kind === "anchor").length)
      .toBeGreaterThanOrEqual(3);
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("history-back-limit");
    expect(result.deferred.some((entry) => entry.reason === "history-back-limit" && entry.targetFingerprint !== null))
      .toBe(true);
    expect(result.issues.filter((issue) => issue.rule === "spa.history-back-stale-view")).toHaveLength(0);
    expect(result.actionsUsed).toBeLessThanOrEqual(25);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((entry) => entry === "GET /back-budget")).toBe(true);
  }, 30_000);
  it("does not flag a legitimate delayed browser-Back heading restoration", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/back-async`, await output()),
      maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 12_000 });
    expect(result.states.length).toBeGreaterThanOrEqual(2);
    expect(result.edges.some((edge) => edge.status === "observed" && edge.to !== edge.from)).toBe(true);
    expect(result.issues.filter((issue) => issue.rule === "spa.history-back-stale-view")).toHaveLength(0);
    expect(requests.every((line) => line === "GET /back-async")).toBe(true);
  }, 22_000);
  it.each([["explorer/back-state", true], ["explorer-fixed/back-state", false]])(
    "verifies real Chromium Back URL and async heading restoration on isolated v2 %s", async (scenario, broken) => {
      const moduleUrl = reliabilityLabV2ServerUrl;
      const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
        origin: string; metrics: () => { nonGetRequests: number; dangerousGetRequests: number;
          requestCounts: Record<string, number> }; close: () => Promise<void>;
      }> };
      const lab = await fixture.startLabV2();
      try {
        const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, await output()),
          maxStates: 3, maxActions: 12, maxDepth: 2, maxDurationMs: 14_000 });
        expect(result.states.length).toBeGreaterThanOrEqual(2);
        expect(result.edges.some((edge) => edge.status === "observed" && edge.kind === "anchor"
          && edge.from !== edge.to)).toBe(true);
        const backIssues = result.issues.filter((issue) => issue.rule === "spa.history-back-stale-view");
        if (broken) expect(backIssues.length, JSON.stringify({ states: result.states, edges: result.edges,
          termination: result.terminationReasons, issues: result.issues })).toBeGreaterThan(0);
        else expect(backIssues).toHaveLength(0);
        // A safe forward link can be visited in both directions: each separately
        // observed browser Back can produce its own finding on a broken SPA.
        expect(new Set(backIssues.map((issue) => issue.edgeIndex)).size).toBe(backIssues.length);
        for (const issue of backIssues) {
          expect(issue.historyBack?.expectedStateId).toBe(result.edges[issue.edgeIndex]?.from);
          expect(issue.historyBack?.expectedRouteIdentity).toBe(issue.historyBack?.observedRouteIdentity);
          expect(issue.historyBack?.beforeHeadingFingerprint).not.toBe(issue.historyBack?.forwardHeadingFingerprint);
          expect(issue.historyBack?.forwardHeadingFingerprint).toBe(issue.historyBack?.returnedHeadingFingerprint);
          expect(issue.historyBack?.historyDelta).toBe(1);
          expect(issue.historyBack?.settledSamples).toBe(2);
        }
        expect(lab.metrics().nonGetRequests).toBe(0);
        expect(lab.metrics().dangerousGetRequests).toBe(0);
        expect(Object.keys(lab.metrics().requestCounts).every((path) =>
          [`/${scenario}`, "/lab-v2.js", "/lab-v2.css"].includes(path))).toBe(true);
      } finally { await lab.close(); }
    }, 30_000);
  it.each([
    ["inbox/journey", true], ["inbox-fixed/journey", false],
    ["events/journey", true], ["events-fixed/journey", false],
  ])("reports actual browser-Back stale headings only for broken v2 %s", async (scenario, broken) => {
    const moduleUrl = reliabilityLabV2ServerUrl;
    const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
      origin: string; metrics: () => { nonGetRequests: number; requestCounts: Record<string, number> }; close: () => Promise<void>;
    }> };
    const lab = await fixture.startLabV2();
    try {
      const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, await output()),
        maxStates: 5, maxActions: 30, maxDepth: 3, maxDurationMs: 30_000 });
      const backIssues = result.issues.filter((issue) => issue.rule === "spa.history-back-stale-view");
      const verifiedForwardRoute = result.edges.some((edge) => edge.status === "observed" && edge.kind === "anchor"
        && edge.to !== null && edge.from !== edge.to);
      if (broken && verifiedForwardRoute) expect(backIssues.length, JSON.stringify({ states: result.states.length,
        edges: result.edges.map((edge) => [edge.kind, edge.status, edge.reason]), termination: result.terminationReasons })).toBeGreaterThan(0);
      else if (broken) {
        // A blocked/deferred forward route gives no basis for claiming a Back
        // check happened. Keep this a measured partial-coverage result.
        expect(result.status).toBe("partial");
        expect(result.deferred.length).toBeGreaterThan(0);
        expect(backIssues).toHaveLength(0);
      }
      else expect(backIssues).toHaveLength(0);
      for (const issue of backIssues) {
        const forward = result.edges[issue.edgeIndex];
        expect(forward?.status).toBe("observed");
        expect(forward?.kind).toBe("anchor");
        expect(forward?.to).toBe(issue.stateId);
        expect(issue.evidence).toBe("observed-dom-after-history-back");
        expect(issue.confidence).toBe("heuristic");
        expect(issue.reviewRequired).toBe(true);
        expect(issue.historyBack?.expectedStateId).toBe(forward?.from);
        expect(issue.historyBack?.observedRouteIdentity).toBe(issue.historyBack?.expectedRouteIdentity);
        expect(issue.historyBack?.returnedHeadingFingerprint).toBe(issue.historyBack?.forwardHeadingFingerprint);
        expect(issue.historyBack?.returnedHeadingFingerprint).not.toBe(issue.historyBack?.beforeHeadingFingerprint);
        expect(issue.historyBack?.historyDelta).toBe(1);
        expect(issue.historyBack?.settledSamples).toBe(2);
      }
      expect(lab.metrics().nonGetRequests).toBe(0);
      expect(Object.keys(lab.metrics().requestCounts).every((path) =>
        ["/lab-v2.js", "/lab-v2.css", `/${scenario}`].includes(path))).toBe(true);
    } finally { await lab.close(); }
  }, 50_000);
  it.each(["inbox", "events"])("prioritises safe v2 %s states ahead of slow blocked navigation under a short scan deadline", async (scenario) => {
    const moduleUrl = reliabilityLabV2ServerUrl;
    const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
      origin: string; metrics: () => { nonGetRequests: number; requestCounts: Record<string, number> }; close: () => Promise<void>;
    }> };
    const lab = await fixture.startLabV2();
    try {
      const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, await output()),
        maxStates: 3, maxActions: 20, maxDepth: 2, maxDurationMs: 15_000 });
      expect(result.states.length, JSON.stringify({
        status: result.status, actionsUsed: result.actionsUsed, terminationReasons: result.terminationReasons,
        edges: result.edges.map((edge) => [edge.kind, edge.status, edge.reason]),
      })).toBeGreaterThanOrEqual(2);
      expect(result.edges.some((edge) => edge.status === "observed" && edge.to !== edge.from)).toBe(true);
      // Before ordering, 5 cross-app full-document links consumed the earliest
      // actions and blocked the safe v2 dialog/hash transition under load.
      expect(result.edges[0]?.status, JSON.stringify(result.edges.map((edge) =>
        [edge.kind, edge.status, edge.targetIndex, edge.reason]))).toBe("observed");
      expect(result.actionsUsed).toBeLessThanOrEqual(20);
      expect(lab.metrics().nonGetRequests).toBe(0);
      expect(Object.keys(lab.metrics().requestCounts).every((path) =>
        ["/lab-v2.js", "/lab-v2.css", `/${scenario}`].includes(path))).toBe(true);
    } finally { await lab.close(); }
  }, 20_000);
  it.each(["inbox", "inbox-fixed"])("discovers the explicitly controlled reversible dialog in real v2 %s", async (scenario) => {
    const moduleUrl = reliabilityLabV2ServerUrl;
    const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
      origin: string; metrics: () => { nonGetRequests: number; requestCounts: Record<string, number> }; close: () => Promise<void>;
    }> };
    const lab = await fixture.startLabV2();
    try {
      const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, await output()),
        maxStates: 4, maxActions: 24, maxDepth: 2, maxDurationMs: 15_000 });
      expect(result.states.length, JSON.stringify(result.terminationReasons)).toBeGreaterThanOrEqual(2);
      expect(result.edges.some((edge) => edge.kind === "dialog-toggle" && edge.status === "observed"),
        JSON.stringify(result.edges.map((edge) => ({ kind: edge.kind, status: edge.status, reason: edge.reason })))).toBe(true);
      expect(lab.metrics().nonGetRequests).toBe(0);
      expect(Object.keys(lab.metrics().requestCounts).every((path) =>
        ["/lab-v2.js", "/lab-v2.css", `/${scenario}`].includes(path))).toBe(true);
    } finally { await lab.close(); }
  }, 30_000);

  it.each(["events", "events-fixed"])("verifies safe single-hash route transitions without double-counted events in v2 %s", async (scenario) => {
    const moduleUrl = reliabilityLabV2ServerUrl;
    const fixture = await import(moduleUrl) as { startLabV2: () => Promise<{
      origin: string; metrics: () => { nonGetRequests: number; requestCounts: Record<string, number> }; close: () => Promise<void>;
    }> };
    const lab = await fixture.startLabV2();
    try {
      const result = await runSpaJourneyScan({ ...options(`${lab.origin}/${scenario}`, await output()),
        maxStates: 5, maxActions: 30, maxDepth: 2, maxDurationMs: 17_000 });
      expect(result.states.length).toBeGreaterThanOrEqual(2);
      expect(result.edges.some((edge) => edge.kind === "anchor" && edge.status === "observed"
        && edge.to !== edge.from)).toBe(true);
      expect(lab.metrics().nonGetRequests).toBe(0);
      expect(Object.keys(lab.metrics().requestCounts).every((path) =>
        ["/lab-v2.js", "/lab-v2.css", `/${scenario}`].includes(path))).toBe(true);
    } finally { await lab.close(); }
  }, 35_000);
  it("preserves every known root candidate when interrupted during root restoration without false drift", async () => {
    const requests: string[] = [];
    const controller = new AbortController();
    const origin = await serveReliabilityLab(requests, (_path, count) => {
      if (count === 2) controller.abort();
    });
    const result = await runSpaJourneyScan({ ...options(`${origin}/branch`, await output()),
      maxStates: 8, maxActions: 16, maxDurationMs: 10_000, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(result.states).toHaveLength(1);
    expect(result.driftCount).toBe(0);
    expect(result.deferred.filter((entry) => entry.from === result.states[0]?.id && entry.targetFingerprint !== null).length)
      .toBeGreaterThanOrEqual(5);
    expect(result.actionsUsed).toBe(0);
    expect(requests.every((item) => item === "GET /branch")).toBe(true);
  }, 20_000);
  it("blocks in-page unsafe GET beacons and popups sent by an otherwise safe menu", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/unsafe-get`, await output()),
      maxStates: 3, maxDepth: 1, maxActions: 12, maxDurationMs: 9_000 });
    expect(result.states.length, JSON.stringify({ status: result.status, termination: result.terminationReasons, requests })).toBeGreaterThanOrEqual(2);
    expect(result.unsafeRequestsBlocked).toBeGreaterThanOrEqual(2);
    expect(requests.every((request) => request === "GET /unsafe-get"), JSON.stringify(requests)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("mutate");
  }, 20_000);

  it("does not call a multi-hop push/replace/popstate journey a verified one-step edge", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/history-interrupted`, await output()),
      maxStates: 4, maxDepth: 2, maxActions: 12, maxDurationMs: 9_000 });
    expect(result.status).toBe("partial");
    expect(result.states).toHaveLength(1);
    expect(result.edges.every((edge) => edge.status !== "observed")).toBe(true);
    expect(result.deferred.length).toBeGreaterThan(0);
    expect(requests.every((request) => request === "GET /history-interrupted")).toBe(true);
  }, 20_000);

  it("retains each known nested candidate when replay cannot restore the discovered state", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/drift-frontier`, await output()),
      maxStates: 5, maxDepth: 3, maxActions: 16, maxDurationMs: 12_000 });
    expect(result.status).toBe("partial");
    expect(result.driftCount).toBeGreaterThan(0);
    const nested = result.states.find((state) => state.depth === 1);
    expect(nested).toBeDefined();
    expect(nested?.candidatesObserved).toBeGreaterThanOrEqual(3);
    expect(result.deferred.filter((entry) => entry.from === nested?.id && entry.targetFingerprint !== null).length)
      .toBeGreaterThanOrEqual(nested?.candidatesObserved ?? 0);
    expect(requests.every((request) => request === "GET /drift-frontier")).toBe(true);
  }, 25_000);
  it("discovers nested ARIA menus with category labels and SPA push/replace/hash routes", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/nested`, await output()), maxStates: 8, maxActions: 60, maxDepth: 4, maxDurationMs: 22_000 });
    expect(result.edges.some((edge) => edge.kind === "menu-toggle" && edge.status === "observed")).toBe(true);
    expect(result.states.length).toBeGreaterThanOrEqual(4);
    expect(new Set(result.states.map((state) => state.routeIdentity)).size).toBeGreaterThanOrEqual(3);
    expect(requests.every((line) => line === "GET /nested")).toBe(true);
  }, 45_000);

  it("observes delayed History API transitions without falsely completing an unchanged path", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/async`, await output()), maxStates: 8, maxActions: 40 });
    expect(new Set(result.states.map((state) => state.routeIdentity)).size).toBeGreaterThanOrEqual(3);
    expect(result.edges.filter((edge) => edge.kind === "anchor" && edge.status === "observed"
      && edge.from !== edge.to).length).toBeGreaterThanOrEqual(2);
    expect(requests.every((line) => line === "GET /async")).toBe(true);
  }, 35_000);

  it("ignores time-only header churn while retaining a stable deterministic checkpoint", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/churn`, await output()), maxActions: 16 });
    expect(result.driftCount).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.states).toHaveLength(2);
    expect(result.edges.some((edge) => edge.kind === "menu-toggle" && edge.status === "observed"
      && edge.to === result.states[0]?.id)).toBe(true);
  }, 30_000);

  it("records all siblings left untested when the action budget is exhausted", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/branch`, await output()), maxStates: 8, maxActions: 1 });
    expect(result.status).toBe("partial");
    expect(result.deferred.filter((entry) => entry.from === result.states[0]?.id && entry.reason === "max-actions").length).toBeGreaterThanOrEqual(4);
    expect(result.actionsUsed).toBe(1);
  }, 30_000);

  it("refuses purchase/form/logout/API routes while exploring only safe reversible menu states", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/blocked`, await output()), maxStates: 4, maxActions: 18, maxDepth: 2, maxDurationMs: 15_000 });
    expect(result.states.length).toBeGreaterThanOrEqual(2);
    expect(result.unsafeCandidatesSkipped).toBeGreaterThan(0);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request === "GET /blocked")).toBe(true);
    const persisted = JSON.stringify(result);
    for (const sensitive of [origin, "SECRET_PAY", "PRIVATE", "api/send", "logout", "purchase?", "Send now"]) {
      expect(persisted).not.toContain(sensitive);
    }
  }, 30_000);

  it("recovers from a blocked static-document anchor and still diagnoses the later broken SPA menu", async () => {
    const requests: string[] = [];
    const origin = await serveReliabilityLab(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/static-first`, await output()),
      maxStates: 4, maxActions: 24, maxDepth: 2, maxDurationMs: 15_000 });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((entry) => entry === "GET /static-first")).toBe(true);
    expect(result.states.length).toBeGreaterThanOrEqual(2);
    expect(result.edges.some((edge) => edge.kind === "menu-toggle" && edge.status === "observed")).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch")).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "anchor" && edge.status === "blocked")).toBe(true);
  }, 30_000);
  it("rejects unsafe initial targets and oversized limits without launching a browser", async () => {
    const folder = await output();
    for (const target of [
      "file:///root/.ssh/config", "javascript:alert(1)", "https://user:secret@example.test",
      "https://example.test/logout", "https://example.test/api/delete", "https://example.test/?token=SECRET",
      "https://example.test/#/purchase", "https://example.test/checkout?x=1",
    ]) {
      await expect(runSpaJourneyScan(options(target, folder)), target).rejects.toThrow();
    }
    const good = "https://example.test";
    for (const overrides of [
      { maxStates: SPA_JOURNEY_LIMITS.maxStates + 1 }, { maxStates: 0 },
      { maxActions: SPA_JOURNEY_LIMITS.maxActions + 1 }, { maxActions: -1 },
      { maxDepth: SPA_JOURNEY_LIMITS.maxDepth + 1 }, { maxDepth: 0 },
      { maxDurationMs: SPA_JOURNEY_LIMITS.maxDurationMs + 1 },
    ]) {
      await expect(runSpaJourneyScan({ ...options(good, folder), ...overrides })).rejects.toThrow(/integer/u);
    }
  });

  it("discovers real pushState and menu states, finds the broken toggle and verifies replay paths", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const directory = await output();
    const result = await runSpaJourneyScan(options(`${origin}/broken`, directory));
    expect(result.states.length).toBeGreaterThanOrEqual(3);
    expect(result.edges.some((edge) => edge.status === "observed" && edge.kind === "anchor"
      && edge.to !== null && edge.to !== edge.from)).toBe(true);
    expect(result.edges.some((edge) => edge.status === "observed" && edge.kind === "menu-toggle"
      && edge.to !== null && edge.to !== edge.from)).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch"
      && issue.confidence === "heuristic" && issue.reviewRequired)).toBe(true);
    expect(result.replayActions).toBeGreaterThan(0);
    expect(result.actionsUsed).toBeGreaterThanOrEqual(result.replayActions);
    expect(result.actionsUsed).toBeLessThanOrEqual(50);
    expect(requests.every((url) => url === "GET /broken")).toBe(true);
    expect(result.states.every((state) => /^[a-f0-9]{20}$/u.test(state.id))).toBe(true);
    expect(result.edges.every((edge) => edge.replay.every((step) => /^[a-f0-9]{20}$/u.test(step.checkpoint)))).toBe(true);
    const disk = JSON.parse(await readFile(join(directory, "spa-journey.json"), "utf8")) as SpaJourneyResult;
    expect(disk).toEqual(result);
    const json = JSON.stringify(result);
    for (const secret of [origin, "Studio view", "Initial SPA", "SECRETPAY", "SECRET", "/api/delete", "/logout", "Buy now", "Open menu"]) {
      expect(json).not.toContain(secret);
    }
  }, 50_000);

  it("does not report a broken toggle when the fixed SPA synchronizes the controlled panel", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan(options(`${origin}/fixed`, await output()));
    expect(result.states.length).toBeGreaterThanOrEqual(3);
    expect(result.edges.some((edge) => edge.kind === "menu-toggle" && edge.status === "observed")).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "spa.expanded-panel-mismatch")).toBe(false);
    expect(requests.every((entry) => entry === "GET /fixed")).toBe(true);
  }, 50_000);

  it("marks action limits and deferred work without inventing observed transitions", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan({ ...options(`${origin}/fixed`, await output()), maxActions: 1 });
    expect(result.status).toBe("partial");
    expect(result.actionsUsed).toBeLessThanOrEqual(1);
    expect(result.terminationReasons).toContain("max-actions");
    expect(result.deferred.length).toBeGreaterThan(0);
    expect(result.edges.every((edge) => edge.to !== null || edge.status !== "observed")).toBe(true);
  }, 30_000);

  it("marks depth and state limits as partial, while retaining bounded replay evidence", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const shallow = await runSpaJourneyScan({ ...options(`${origin}/fixed`, await output()), maxDepth: 1 });
    expect(shallow.status).toBe("partial");
    expect(shallow.terminationReasons).toContain("max-depth");
    expect(shallow.deferred.some((item) => item.reason === "max-depth")).toBe(true);
    const small = await runSpaJourneyScan({ ...options(`${origin}/fixed`, await output()), maxStates: 1 });
    expect(small.status).toBe("partial");
    expect(small.states).toHaveLength(1);
    expect(small.deferred.some((item) => item.reason === "max-states")).toBe(true);
  }, 70_000);

  it("detects replay drift caused by session-scoped changes and never counts unverified edges", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan(options(`${origin}/drift`, await output()));
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("replay-drift");
    expect(result.driftCount).toBeGreaterThan(0);
    expect(result.edges.some((edge) => edge.status === "observed")).toBe(false);
    expect(result.deferred.some((item) => item.reason === "replay-drift")).toBe(true);
  }, 40_000);

  it("fails closed at a later replay checkpoint when an SPA action is not reproducible", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan(options(`${origin}/mid-drift`, await output()));
    expect(result.status).toBe("partial");
    expect(result.terminationReasons).toContain("replay-drift");
    expect(result.driftCount).toBeGreaterThan(0);
    expect(result.deferred.some((item) => item.reason === "replay-drift")).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "menu-toggle" && edge.status === "observed")).toBe(true);
    expect(result.edges.every((edge) => edge.status !== "observed" || edge.to !== null)).toBe(true);
  }, 40_000);

  it("explores a real reversible dialog open/close sequence with verified checkpoints", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan(options(`${origin}/dialog`, await output()));
    expect(result.status).toBe("completed");
    expect(result.states).toHaveLength(2);
    const dialogs = result.edges.filter((edge) => edge.kind === "dialog-toggle" && edge.status === "observed");
    // An "Open dialog" button already reporting aria-expanded=true is not
    // another safe open action; retrying it can be an unobservable no-op.
    expect(dialogs).toHaveLength(2);
    expect(result.deferred.some((entry) => entry.reason === "post-action-unsettled")).toBe(false);
    expect(dialogs[0]?.from).toBe(result.states[0]?.id);
    expect(dialogs[0]?.to).toBe(result.states[1]?.id);
    expect(dialogs.some((edge) => edge.from === result.states[1]?.id
      && edge.to === result.states[0]?.id && edge.replay.length === 2)).toBe(true);
    expect(result.issues).toEqual([]);
    expect(requests.every((entry) => entry === "GET /dialog")).toBe(true);
  }, 40_000);

  it("persists cancelled results with no browser actions and without a false success", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runSpaJourneyScan({
      ...options("https://example.test/", await output()), signal: controller.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(result.actionsUsed).toBe(0);
    expect(result.states).toHaveLength(0);
    expect(result.terminationReasons).toContain("cancelled");
  });

  it("does not follow or disclose an unsafe cross-origin or purchase redirect", async () => {
    const requests: string[] = [];
    const origin = await serve(requests);
    const result = await runSpaJourneyScan(options(`${origin}/redirect`, await output()));
    expect(result.status).toBe("failed");
    expect(result.states).toHaveLength(0);
    expect(result.unsafeRequestsBlocked).toBeGreaterThan(0);
    expect(requests).toEqual(["GET /redirect"]);
    expect(JSON.stringify(result)).not.toContain("LEAK");
  }, 30_000);
});
