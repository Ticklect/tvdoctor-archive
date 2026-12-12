import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { RESPONSIVE_VIEWPORTS, compareResponsivePageEvidence, runResponsiveScan } from "../src/responsive-scan.js";

let server: Server;
let origin = "";
let blockedPathRequests = 0;
let nonGetRequests = 0;
let sameRouteFixed = false;
const independentV2Fixture = fileURLToPath(new URL("../../../fixtures/reliability-lab-v2/", import.meta.url));

const rootHtml = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
 body { margin: 0; }
 .wide { width: 100%; height: 90px; }
 .edge { position: absolute; left: 210px; top: 160px; }
 @media (max-width: 600px) {
   .wide { width: 740px; }
   .edge { left: 620px; }
 }
 .scroll { width: 180px; overflow-x: auto; white-space: nowrap; }
 .scroll > div { width: 850px; }
 .scroll button { margin-left: 550px; }
 .hidden { display:none; position:absolute; left: 800px; }
</style></head>
<body>
 <main class="wide"><a href="/second">Second route</a></main>
 <button class="edge">Edge control</button>
 <div class="scroll"><div><button>Intentional scroll control</button></div></div>
 <button class="hidden">Hidden control</button>
</body></html>`;

const secondHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><main><button>Ordinary button</button></main></body></html>`;

function geometryHtml(broken: boolean): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { margin:0; font:16px sans-serif; }
    .clip { position:relative; margin:30px 16px; width:145px; height:64px; overflow:hidden; }
    .clip button { position:absolute; top:8px; left:4px; width:110px; height:46px; }
    .pair { position:relative; margin:36px 16px; width:340px; height:65px; }
    .pair button { position:absolute; top:4px; height:46px; width:150px; }
    .first { left:4px; } .second { left:166px; }
    .carousel { overflow-x:auto; width:150px; margin:22px 16px; height:55px; }
    .carousel > div { width:600px; }
    .carousel button { margin-left:420px; width:130px; height:36px; }
    .sticky { position:sticky; top:0; z-index:4; height:42px; }
    .sticky button { width:140px; height:40px; }
    .under-sticky { position:relative; margin-top:-42px; width:140px; height:40px; }
    .natural { margin:32px 16px; }
    .natural button { height:36px; width:112px; }
    .natural button + button { margin-left:-8px; }
    @media(max-width:600px) {
      .broken .clip button { left:86px; width:175px; }
      .broken .second { left:63px; }
    }
  </style></head><body class="${broken ? "broken" : "fixed"}">
  <div class="clip"><button>Partly clipped</button></div>
  <div class="pair"><button class="first">First</button><button class="second">Second</button></div>
  <div class="carousel"><div><button>Scroll to me</button></div></div>
  <div class="sticky"><button>Sticky toolbar</button></div>
  <button class="under-sticky">Under toolbar</button>
  <div class="natural"><button>A</button><button>B</button></div>
  <button style="position:relative;margin:18px">Decoration<span style="position:absolute;inset:0;pointer-events:none">Overlay</span></button>
  </body></html>`;
}

function denseHtml(): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
  <div style="position:relative;width:200px;height:100px">
  ${Array.from({ length: 120 }, (_unused, index) => `<button style="position:absolute;left:10px;top:20px;width:120px;height:42px">${String(index)}</button>`).join("")}
  </div></body></html>`;
}

function scrollEventsHtml(broken: boolean, unstable = false): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{margin:0;font:16px sans-serif}
    .outer{position:relative;margin:28px;width:290px;height:210px;overflow-y:auto}
    .outer-content{height:500px;padding-top:180px;box-sizing:border-box}
    .inner{position:relative;width:255px;height:135px;overflow-y:auto;background:#fafafa}
    .inner-content{position:relative;height:420px}
    .target{position:absolute;top:185px;left:22px;width:160px;height:48px}
    .cover{position:absolute;z-index:3;top:185px;left:22px;width:160px;height:48px;
      background:#ddd;pointer-events:${broken ? "auto" : "none"}}
    .sticky{position:sticky;top:0;height:22px;background:#eee;z-index:2;pointer-events:none}
  </style></head><body><main class="outer"><div class="outer-content">
    <section class="inner"><div class="inner-content">
      <button class="target">Nested later action</button>
      <div class="cover" aria-hidden="true"></div>
    </div><div class="sticky" aria-hidden="true"></div></section>
  </div></main>${unstable ? '<script>document.querySelector(".inner").addEventListener("scroll",()=>setTimeout(()=>{document.querySelector(".target").style.left="75px"},120),{once:true})</script>' : ""}</body></html>`;
}

/** Controlled examples of real responsive layout patterns, without external scripts/assets. */
function reliabilityHtml(kind: string, fixed: boolean): string {
  const mobile = "@media(max-width:600px)";
  const cases: Record<string, { css: string; body: string; script?: string }> = {
    flex: {
      css: `.actions{display:flex;gap:14px;margin:24px;max-width:calc(100% - 48px)}.actions button{flex:none;width:170px;height:48px}${mobile}{.actions{${fixed ? "flex-wrap:wrap" : "flex-wrap:nowrap"}}}`,
      body: '<div class="actions"><button>Alpha</button><button>Beta</button><button>Gamma</button></div>',
    },
    grid: {
      css: `.grid{display:grid;gap:12px;margin:24px;grid-template-columns:repeat(3,minmax(0,1fr))}.grid button{min-width:0;height:48px}${mobile}{.grid{grid-template-columns:${fixed ? "repeat(2,minmax(0,1fr))" : "repeat(3,260px)"}}}`,
      body: '<main class="grid"><button>One</button><button>Two</button><button>Three</button></main>',
    },
    clipping: {
      css: `.mask{position:relative;width:150px;height:62px;margin:25px;overflow:clip}.mask button{position:absolute;top:8px;left:10px;height:44px;width:130px}${mobile}{.mask button{${fixed ? "left:10px;width:130px" : "left:94px;width:180px"}}}.mask2{overflow:hidden;margin-top:55px}`,
      body: '<div class="mask"><button>Masked one</button></div><div class="mask mask2"><button>Masked two</button></div>',
    },
    scroll: {
      css: `.outer{overflow:hidden;width:260px;margin:30px}.inner{overflow-x:auto;overflow-y:hidden;width:220px}.strip{width:1200px;height:65px}.strip button{position:relative;left:740px;width:120px;height:42px}.stack{height:100px;overflow-y:auto;width:210px;margin:30px}.stack button{display:block;margin-top:160px;height:40px}`,
      body: '<div class="outer"><div class="inner"><div class="strip"><button>Swipe target</button></div></div></div><div class="stack"><button>Scroll down</button></div>',
    },
    sticky: {
      css: `.sticky{position:sticky;top:0;z-index:10;background:#fff;height:56px}.sticky button{height:44px;width:140px}.below{position:relative;margin-top:-30px;width:155px;height:42px}.normal{display:flex;gap:4px;margin:110px 30px}.normal button{height:40px}`,
      body: '<header class="sticky"><button>Menu</button></header><button class="below">Below header</button><div class="normal"><button>One</button><button>Two</button></div>',
    },
    "sticky-radio": {
      css: `.sticky{position:sticky;top:0;z-index:8;height:68px;background:#fff}
        .sticky button{height:55px;width:180px}.outside{position:relative;margin-top:-43px;margin-left:22px}
        .outside input{width:13px;height:13px}`,
      body: '<header class="sticky"><button>Sticky navigation</button></header><section class="outside"><label><input type="radio" name="option">Behind separate header</label></section>',
    },
    disclosure: {
      css: ".box{position:relative}summary{height:40px}button{width:160px;height:48px}.cover{position:absolute;left:0;top:40px;background:white;width:160px;height:48px}",
      body: `<div class="box"><details ${fixed ? "" : "open"}><summary>Prompt</summary><button>Copy prompt</button></details><div class="cover"></div></div>`,
    },
    overlay: {
      css: `.control{position:relative;margin:55px 35px;height:56px;width:180px}.control button{height:48px;width:170px}.overlay{position:absolute;z-index:4;top:0;left:0;width:180px;height:56px;background:#eee;${fixed ? "pointer-events:none" : "pointer-events:auto"}}`,
      body: '<div class="control"><button>Submit locally</button><div class="overlay" aria-hidden="true"></div></div>',
    },
    mobile: {
      css: `.menu{position:relative;width:180px;height:56px;margin:24px}.menu button{width:170px;height:48px}.scrim{display:none}${mobile}{.scrim{display:block;position:absolute;left:0;top:0;width:180px;height:56px;z-index:6;background:#eee;${fixed ? "pointer-events:none" : "pointer-events:auto"}}}`,
      body: '<nav class="menu"><button aria-expanded="false">Open navigation</button><span class="scrim" aria-hidden="true"></span></nav>',
    },
    dynamic: {
      css: `.region{position:relative;overflow:clip;width:155px;height:64px;margin:28px}.region button{position:absolute;top:10px;left:8px;width:125px;height:44px}${mobile}{.region.ready button{${fixed ? "left:8px;width:125px" : "left:94px;width:180px"}}}`,
      body: '<main class="region"><button>Delayed hydration</button></main>',
      script: 'setTimeout(()=>document.querySelector(".region").classList.add("ready"),80)',
    },
    animated: {
      css: `.region{position:relative;overflow:clip;width:155px;height:64px;margin:28px}.region button{position:absolute;top:10px;left:8px;width:125px;height:44px}${mobile}{.region.bad button{left:94px;width:180px}}`,
      body: '<main class="region"><button>Volatile state</button></main>',
      script: 'setInterval(()=>document.querySelector(".region").classList.toggle("bad"),50)',
    },
    "scaled-clip": {
      css: `.scale{position:relative;transform:scale(.7);transform-origin:top left;margin:25px;height:100px}
        .mask{position:relative;overflow:clip;width:210px;height:62px}
        .mask button{position:absolute;top:8px;left:12px;width:175px;height:44px}
        ${mobile}{.mask button{left:${fixed ? "12px" : "145px"}}}`,
      body: '<main class="scale"><div class="mask"><button>Scaled clipped button</button></div></main>',
    },
    "translated-offscreen": {
      css: `.translated{margin:50px 20px;transform:translateX(0);width:170px}
        .translated button{width:160px;height:50px}
        ${mobile}{.translated{transform:translateX(${fixed ? "0" : "520px"})}}`,
      body: '<main class="translated"><button>Translated button</button></main>',
    },
    "fixed-sidebar": {
      css: `.content{margin:80px 30px}.content button{width:160px;height:55px}
        .sidebar{position:fixed;top:0;left:-250px;z-index:10;width:220px;height:300px;background:#bbb;pointer-events:none}
        ${mobile}{.sidebar{left:0;pointer-events:${fixed ? "none" : "auto"}}}`,
      body: '<main class="content"><button>Content button</button></main><aside class="sidebar" aria-hidden="true"></aside>',
    },
    "focusable-clip": {
      css: `.mask{margin:30px;position:relative;overflow:hidden;width:160px;height:65px}
        [tabindex]{position:absolute;left:12px;top:8px;width:135px;height:45px;background:#ddd}
        ${mobile}{[tabindex]{left:${fixed ? "12px" : "109px"}}}`,
      body: '<main class="mask"><div tabindex="0" role="button">Focusable element</div></main>',
    },
    "nested-mask": {
      css: `.scroll{position:relative;margin:30px;width:260px;height:100px;overflow-x:auto;overflow-y:auto}
        .mask{position:relative;width:235px;height:65px;overflow:hidden}
        .mask button{position:absolute;left:14px;top:10px;width:150px;height:46px}
        .fill{height:300px}
        ${mobile}{.mask button{left:${fixed ? "14px" : "159px"}}}`,
      body: '<div class="scroll"><div class="mask"><button>Nested masked</button></div><div class="fill"></div></div>',
    },
    "rotated-safe": {
      css: `.panel{position:relative;margin:80px;width:250px;height:110px;transform:rotate(8deg)}
        .panel button{position:relative;width:120px;height:52px;margin:10px}`,
      body: '<main class="panel"><button>Rotated but clickable</button></main>',
    },
    "css-animation": {
      css: `.region{position:relative;width:180px;height:80px;overflow:clip;margin:30px}
        .region button{position:absolute;left:20px;top:12px;width:150px;height:48px}
        ${mobile}{.region button{animation:slide .85s linear infinite alternate}
        @keyframes slide{from{transform:translateX(0)}to{transform:translateX(110px)}}}`,
      body: '<div class="region"><button>Moving target</button></div>',
    },
  };
  const selected = cases[kind];
  if (selected === undefined) throw new Error("Unknown controlled fixture kind.");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
  body{margin:0;font:16px sans-serif}button{font:inherit} ${selected.css}
  </style></head><body>${selected.body}${selected.script === undefined ? "" : `<script>${selected.script}</script>`}</body></html>`;
}

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/events/scroll-clean" || request.url === "/events-fixed/scroll-clean"
      || request.url === "/lab-v2.css" || request.url === "/lab-v2.js") {
      const asset = request.url === "/lab-v2.css" ? "styles.css"
        : request.url === "/lab-v2.js" ? "app.js" : "index.html";
      const contentType = asset === "styles.css" ? "text/css; charset=utf-8"
        : asset === "app.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
      void readFile(join(independentV2Fixture, asset)).then((data) => {
        response.writeHead(200, { "content-type": contentType });
        response.end(data);
      }, () => { response.writeHead(500); response.end(); });
      return;
    }
    if (request.method !== "GET") nonGetRequests += 1;
    if (request.url?.startsWith("/scroll-events/")) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(scrollEventsHtml(request.url.startsWith("/scroll-events/broken"),
        request.url.startsWith("/scroll-events/unstable")));
      return;
    }
    if (request.url?.startsWith("/redirect")) {
      response.writeHead(302, { location: "/checkout?private=NEVER-FETCH" });
      response.end();
      return;
    }
    if (request.url?.startsWith("/checkout")) blockedPathRequests += 1;
    if (request.url === "/same-route") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(reliabilityHtml("clipping", sameRouteFixed));
      return;
    }
    if (request.url?.startsWith("/reliability/")) {
      const sections = request.url.split("/");
      const kind = sections[2] ?? "";
      const version = sections[3] ?? "";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(reliabilityHtml(kind, version === "fixed"));
      return;
    }
    if (request.url?.startsWith("/geometry-broken") || request.url?.startsWith("/geometry-fixed")
      || request.url?.startsWith("/geometry-dense")) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(request.url.startsWith("/geometry-dense") ? denseHtml() : geometryHtml(request.url.startsWith("/geometry-broken")));
      return;
    }
    if (request.url?.startsWith("/links")) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end('<!doctype html><html><body><a href="/delete?password=NEVER-LOG">Delete</a><button>Safe</button></body></html>');
      return;
    }
    if (request.url?.startsWith("/second")) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(secondHtml);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(rootHtml);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected ephemeral fixture port.");
  origin = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await new Promise<void>((done, reject) => server.close((error) => error === undefined ? done() : reject(error)));
});

describe("responsive scan", () => {
  it("recognizes independently browser-proven obstructed compact radio in worker-6 events scroll-clean", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-v2-scroll-clean-"));
    const previousNonGet = nonGetRequests;
    try {
      const browser = await chromium.launch({ headless: true });
      let physicalEvidence: unknown = null;
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(`${origin}/events/scroll-clean`);
        await page.waitForFunction(() => (document.querySelector("#drawer-scroll")?.scrollTop ?? 0) > 0);
        const physical = await page.evaluate(() => {
          const radio = document.querySelector<HTMLInputElement>('#drawer-scroll label:last-child input');
          const drawer = document.getElementById("drawer-scroll");
          const action = document.getElementById("drawer-action");
          if (radio === null || drawer === null || action === null) return null;
          const bounds = radio.getBoundingClientRect();
          const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
          const ancestry: string[] = [];
          let ancestor = radio.parentElement;
          while (ancestor !== null && ancestry.length < 15) {
            ancestry.push(`${ancestor.tagName}:${getComputedStyle(ancestor).position}:${getComputedStyle(ancestor).overflowY}`);
            ancestor = ancestor.parentElement;
          }
          return { radio: bounds.toJSON(), scroll: drawer.scrollTop, scrollMax: drawer.scrollHeight - drawer.clientHeight,
            documentWidth: document.documentElement.scrollWidth, actionHit: action.contains(hit), hitTag: hit?.tagName,
            action: action.getBoundingClientRect().toJSON(), scroller: drawer.getBoundingClientRect().toJSON(), ancestry };
        });
        physicalEvidence = physical;
        expect(physical?.actionHit, JSON.stringify(physical)).toBe(true);
        expect(physical?.documentWidth).toBe(390);
      } finally { await browser.close(); }
      const broken = await runResponsiveScan({ target: `${origin}/events/scroll-clean`, outputDirectory,
        maxPages: 1 });
      const fixed = await runResponsiveScan({ target: `${origin}/events-fixed/scroll-clean`, outputDirectory,
        maxPages: 1 });
      const mobile = broken.pages.find((page) => page.viewport === "mobile");
      expect(mobile?.documentWidth).toBe(390);
      expect(mobile?.status, JSON.stringify(mobile)).toBe("completed");
      const evidence = mobile?.findings.filter((finding) => finding.rule === "responsive.obscured-control") ?? [];
      expect(evidence.length, JSON.stringify({ physicalEvidence, mobile })).toBe(1);
      expect(evidence.every((finding) => finding.reviewRequired && finding.confidence === "heuristic"
        && finding.controlTag === "input" && (finding.occludedSampleRatio ?? 0) >= 0.6)).toBe(true);
      // The independent v2 route scrolls to the last option on load, so the
      // screenshot of that real scroll state belongs to its initial page-01.
      expect(evidence[0]?.screenshot).toBe("responsive/mobile/page-01.png");
      expect((await stat(resolve(outputDirectory, evidence[0]?.screenshot ?? "missing"))).size).toBeGreaterThan(1000);
      expect(fixed.pages.find((page) => page.viewport === "mobile")?.findings).toEqual([]);
      expect(fixed.findings).toEqual([]);
      expect(nonGetRequests).toBe(previousNonGet);
      expect(JSON.stringify(broken)).not.toContain("/events/scroll-clean");
    } finally { await rm(outputDirectory, { recursive: true, force: true }); }
  }, 40_000);

  it("finds a blocked nested-scroll control only after safe scrolling and preserves evidence", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-nested-scroll-"));
    try {
      const previousNonGet = nonGetRequests;
      const broken = await runResponsiveScan({ target: `${origin}/scroll-events/broken?token=DO-NOT-LEAK`,
        outputDirectory, maxPages: 1 });
      const fixed = await runResponsiveScan({ target: `${origin}/scroll-events/fixed`,
        outputDirectory, maxPages: 1 });
      const mobile = broken.pages.find((page) => page.viewport === "mobile");
      expect(mobile?.status, JSON.stringify(broken.terminationReasons)).toBe("completed");
      const obstruction = mobile?.findings.find((finding) => finding.rule === "responsive.obscured-control");
      expect(obstruction, JSON.stringify(mobile?.findings)).toMatchObject({
        confidence: "heuristic", reviewRequired: true, viewport: "mobile", controlTag: "button",
      });
      expect(obstruction?.occludedSampleRatio).toBeGreaterThanOrEqual(0.6);
      expect(obstruction?.screenshot).toBe("responsive/mobile/page-51.png");
      expect(mobile?.screenshot).toBe(obstruction?.screenshot);
      const image = await readFile(resolve(outputDirectory, obstruction?.screenshot ?? "missing"));
      expect(Array.from(image.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(fixed.status).toBe("completed");
      expect(fixed.findings).toHaveLength(0);
      expect(nonGetRequests).toBe(previousNonGet);
      expect(JSON.stringify(broken)).not.toContain("DO-NOT-LEAK");
      expect(JSON.stringify(broken)).not.toContain("Nested later action");
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 45_000);

  it("marks reactive scroll-state geometry incomplete rather than promoting a transient obstruction", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-nested-scroll-unstable-"));
    try {
      const result = await runResponsiveScan({ target: `${origin}/scroll-events/unstable`,
        outputDirectory, maxPages: 1, captureScreenshots: false });
      expect(result.status).toBe("partial");
      expect(result.terminationReasons).toContain("layout-unstable");
      expect(result.findings).toHaveLength(0);
      expect(result.pages.some((page) => page.status === "partial")).toBe(true);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 25_000);

  it("tests scaled, translated, fixed-sidebar, clipped-focus and nested-mask browser failures against corrected layouts", async () => {
    const cases = ["scaled-clip", "translated-offscreen", "fixed-sidebar", "focusable-clip", "nested-mask"] as const;
    const coverage: Record<string, { broken: readonly string[]; fixed: readonly string[]; status: string | undefined }> = {};
    const evidenceDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-v2-evidence-"));
    try {
    for (const kind of cases) {
      const broken = await runResponsiveScan({ target: `${origin}/reliability/${kind}/broken`,
        outputDirectory: evidenceDirectory, maxPages: 1, captureScreenshots: kind === "fixed-sidebar" });
      if (kind === "fixed-sidebar") {
        const mobile = broken.pages.find((page) => page.viewport === "mobile");
        expect(mobile?.screenshotStatus).toBe("available");
        const localImage = resolve(evidenceDirectory, mobile?.screenshot ?? "missing");
        expect((await readFile(localImage)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        expect(mobile?.findings[0]?.comparisonBounds?.width).toBeGreaterThan(150);
        expect(mobile?.findings[0]?.occludedSampleRatio).toBeGreaterThanOrEqual(0.6);
        expect(mobile?.layoutStable).toBe(true);
        expect(mobile?.measurementSamples).toBeGreaterThanOrEqual(4);
      }
      const fixed = await runResponsiveScan({ target: `${origin}/reliability/${kind}/fixed`,
        outputDirectory: evidenceDirectory, maxPages: 1, captureScreenshots: false });
      const mobileBroken = broken.pages.find((page) => page.viewport === "mobile");
      coverage[kind] = { broken: mobileBroken?.findings.map((finding) => finding.rule) ?? [],
        fixed: fixed.findings.map((finding) => finding.rule), status: mobileBroken?.status };
      expect(broken.findings.every((finding) => finding.reviewRequired && finding.confidence === "heuristic"), kind).toBe(true);
      expect(JSON.stringify(broken)).not.toContain(`/reliability/${kind}`);
    }
    expect(coverage, JSON.stringify(coverage)).toMatchObject({
      "scaled-clip": { broken: ["responsive.clipped-control"], fixed: [], status: "completed" },
      "translated-offscreen": { broken: expect.arrayContaining(["responsive.offscreen-control"]), fixed: [], status: "completed" },
      "fixed-sidebar": { broken: ["responsive.obscured-control"], fixed: [], status: "completed" },
      "focusable-clip": { broken: ["responsive.clipped-control"], fixed: [], status: "completed" },
      "nested-mask": { broken: ["responsive.clipped-control"], fixed: [], status: "completed" },
    });
    } finally {
      await rm(evidenceDirectory, { recursive: true, force: true });
    }
  }, 90_000);

  it("does not flag rotated interactive surfaces and treats continuous CSS animation as incomplete", async () => {
    const rotated = await runResponsiveScan({ target: `${origin}/reliability/rotated-safe/fixed`,
      outputDirectory: join(tmpdir(), "tvdoctor-responsive-rotated"), maxPages: 1, captureScreenshots: false });
    expect(rotated.status).toBe("completed");
    expect(rotated.findings).toHaveLength(0);
    const evidenceDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-animation-"));
    try {
      const animated = await runResponsiveScan({ target: `${origin}/reliability/css-animation/broken`,
        outputDirectory: evidenceDirectory, maxPages: 1, captureComparisonEvidence: true });
      expect(animated.status).toBe("partial");
      expect(animated.terminationReasons).toContain("layout-unstable");
      const mobile = animated.pages.find((page) => page.viewport === "mobile");
      expect(mobile?.findings).toHaveLength(0);
      expect(mobile?.layoutStable).toBe(false);
      expect(mobile?.screenshotStatus).toBe("available");
      expect((await stat(resolve(evidenceDirectory, mobile?.screenshot ?? "missing"))).size).toBeGreaterThan(1_000);
      expect(animated.evidenceContainsRenderedPageContent).toBe(true);
      expect(JSON.stringify(animated)).not.toContain("/reliability/css-animation/broken");
    } finally {
      await rm(evidenceDirectory, { recursive: true, force: true });
    }
  }, 40_000);

  it("compares repeatable before/after evidence for the same route without calling observations proven fixes", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-evidence-diff-"));
    sameRouteFixed = false;
    try {
      const request = { target: `${origin}/same-route`, outputDirectory, maxPages: 1, captureScreenshots: false } as const;
      const before = await runResponsiveScan(request);
      const repeat = await runResponsiveScan(request);
      sameRouteFixed = true;
      const after = await runResponsiveScan(request);
      const mobilePage = (result: Awaited<ReturnType<typeof runResponsiveScan>>) => {
        const page = result.pages.find((item) => item.viewport === "mobile");
        if (page === undefined) throw new Error("Expected mobile observation.");
        return page;
      };
      const previous = mobilePage(before);
      const stableRepeat = compareResponsivePageEvidence(previous, mobilePage(repeat));
      expect(stableRepeat).toMatchObject({ comparable: true, noLongerObserved: [], newlyObserved: [] });
      expect(stableRepeat.stillObserved).toHaveLength(2);
      const changed = compareResponsivePageEvidence(previous, mobilePage(after));
      expect(changed).toMatchObject({ comparable: true, newlyObserved: [], stillObserved: [] });
      expect(changed.noLongerObserved.map((item) => item.rule)).toEqual([
        "responsive.clipped-control", "responsive.clipped-control",
      ]);
      const other = { ...mobilePage(after), routeIdentity: "https://example.test/other" };
      expect(compareResponsivePageEvidence(previous, other)).toMatchObject({ comparable: false, reason: "different-route" });
      expect(compareResponsivePageEvidence(previous, { ...other, routeIdentity: previous.routeIdentity,
        layoutStable: false })).toMatchObject({ comparable: false, reason: "partial-observation" });
    } finally {
      sameRouteFixed = false;
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 45_000);

  it("differentiates broken and fixed flex/grid, hidden/clip, overlays and mobile navigation in real Chromium", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-reliability-"));
    try {
      const expected = {
        flex: ["responsive.document-overflow", "responsive.offscreen-control"],
        grid: ["responsive.document-overflow", "responsive.offscreen-control"],
        clipping: ["responsive.clipped-control", "responsive.clipped-control"],
        overlay: ["responsive.obscured-control"],
        mobile: ["responsive.obscured-control"],
      } as const;
      for (const [kind, rules] of Object.entries(expected)) {
        const broken = await runResponsiveScan({ target: `${origin}/reliability/${kind}/broken`, outputDirectory, maxPages: 1 });
        const fixed = await runResponsiveScan({ target: `${origin}/reliability/${kind}/fixed`, outputDirectory, maxPages: 1 });
        const brokenMobile = broken.pages.find((page) => page.viewport === "mobile");
        expect(brokenMobile?.findings.map((finding) => finding.rule), `${kind} broken`).toEqual(rules);
        expect(broken.status, `${kind} broken scan status`).toBe("completed");
        expect(fixed.status, `${kind} fixed scan status`).toBe("completed");
        expect(fixed.findings, `${kind} fixed should not be flagged`).toEqual([]);
        expect(broken.findings.every((finding) => (kind === "overlay" || finding.viewport === "mobile") && finding.reviewRequired
          && finding.confidence === "heuristic"), `${kind} findings conservative`).toBe(true);
        expect(brokenMobile?.screenshotStatus).toBe("available");
        expect((await stat(resolve(outputDirectory, brokenMobile?.screenshot ?? "missing"))).size).toBeGreaterThan(1_000);
        expect(JSON.stringify(broken)).not.toContain(`/reliability/${kind}/broken`);
        expect(JSON.stringify(fixed)).not.toContain(`/reliability/${kind}/fixed`);
      }
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 60_000);

  it("checks obstructed buttons only while their disclosure is open", async () => {
    for (const state of ["fixed", "broken"]) {
      const result = await runResponsiveScan({ target: `${origin}/reliability/disclosure/${state}`,
        outputDirectory: join(tmpdir(), "tvdoctor-disclosure"), maxPages: 1, captureScreenshots: false });
      expect(result.status).toBe("completed");
      expect(result.findings.map((entry) => entry.rule)).toEqual(state === "fixed" ? []
        : RESPONSIVE_VIEWPORTS.map(() => "responsive.obscured-control"));
    }
  }, 30_000);

  it("excludes intentional nested horizontal/vertical scrolling and sticky overlays", async () => {
    for (const kind of ["scroll", "sticky", "sticky-radio"]) {
      const result = await runResponsiveScan({ target: `${origin}/reliability/${kind}/fixed`,
        outputDirectory: join(tmpdir(), "tvdoctor-reliability-no-evidence"), maxPages: 1, captureScreenshots: false });
      expect(result.status, kind).toBe("completed");
      expect(result.findings, kind).toEqual([]);
    }
  }, 30_000);

  it("captures clean fixed first-route screenshots only when comparison evidence was opted into", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-comparison-clean-"));
    try {
      const target = `${origin}/reliability/overlay/fixed`;
      const normal = await runResponsiveScan({ target, outputDirectory: directory, maxPages: 1 });
      expect(normal.findings).toHaveLength(0);
      expect(normal.pages.every((page) => page.screenshot === null)).toBe(true);
      const comparison = await runResponsiveScan({ target, outputDirectory: directory, maxPages: 1,
        captureComparisonEvidence: true });
      expect(comparison.findings).toHaveLength(0);
      expect(comparison.pages.every((page) => page.screenshotStatus === "available" && page.layoutStable === true)).toBe(true);
      for (const page of comparison.pages) {
        const screenshot = await stat(resolve(directory, page.screenshot ?? "missing"));
        expect(screenshot.size).toBeGreaterThan(1000);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 35_000);

  it("waits for repeatable geometry to catch delayed content, and marks continuously changing layout partial", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-stability-"));
    try {
      const broken = await runResponsiveScan({ target: `${origin}/reliability/dynamic/broken`, outputDirectory: root, maxPages: 1 });
      const fixed = await runResponsiveScan({ target: `${origin}/reliability/dynamic/fixed`, outputDirectory: root, maxPages: 1 });
      expect(broken.status).toBe("completed");
      expect(broken.findings.map((finding) => finding.rule)).toEqual(["responsive.clipped-control"]);
      expect(broken.pages.find((page) => page.viewport === "mobile")?.measurementSamples).toBeGreaterThanOrEqual(2);
      expect(broken.pages.every((page) => page.layoutStable === true)).toBe(true);
      expect(fixed.findings).toHaveLength(0);
      const unstable = await runResponsiveScan({ target: `${origin}/reliability/animated/broken`, outputDirectory: root,
        maxPages: 1, captureScreenshots: false });
      expect(unstable.status).toBe("partial");
      expect(unstable.terminationReasons).toContain("layout-unstable");
      const mobile = unstable.pages.find((page) => page.viewport === "mobile");
      expect(mobile?.layoutStable).toBe(false);
      expect(mobile?.findings).toHaveLength(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 45_000);

  it("observes severe clipping and blocked controls on broken mobile layouts, excluding natural overlaps", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-geometry-"));
    try {
      const broken = await runResponsiveScan({ target: `${origin}/geometry-broken`, outputDirectory, maxPages: 1 });
      const fixed = await runResponsiveScan({ target: `${origin}/geometry-fixed`, outputDirectory, maxPages: 1 });
      expect(broken.status).toBe("completed");
      expect(fixed.status).toBe("completed");
      const mobile = broken.pages.find((page) => page.viewport === "mobile");
      expect(mobile).toBeDefined();
      expect(mobile?.findings.map((finding) => finding.rule)).toEqual([
        "responsive.clipped-control", "responsive.control-overlap",
      ]);
      const clipping = mobile?.findings.find((finding) => finding.rule === "responsive.clipped-control");
      const overlap = mobile?.findings.find((finding) => finding.rule === "responsive.control-overlap");
      expect(clipping).toMatchObject({ confidence: "heuristic", reviewRequired: true, viewport: "mobile" });
      expect(clipping?.visibleAreaRatio).toBeGreaterThan(0.2);
      expect(clipping?.visibleAreaRatio).toBeLessThan(0.5);
      expect(clipping?.comparisonBounds?.width).toBeLessThan(clipping?.bounds?.width ?? 0);
      expect(overlap?.relatedControlIndex).toBeGreaterThan(overlap?.controlIndex ?? 0);
      expect(overlap?.overlapAreaRatio).toBeGreaterThan(0.55);
      expect(overlap?.comparisonBounds?.width).toBe(150);
      expect(mobile?.geometryPairsChecked).toBeGreaterThan(0);
      expect(mobile?.geometryPairsTruncated).toBe(false);
      expect(mobile?.screenshotStatus).toBe("available");
      expect((await stat(resolve(outputDirectory, mobile?.screenshot ?? "missing"))).size).toBeGreaterThan(1_000);
      expect(broken.findings.every((finding) => finding.confidence === "heuristic" && finding.reviewRequired)).toBe(true);
      expect(broken.findings.every((finding) => finding.viewport === "mobile")).toBe(true);
      expect(fixed.findings).toHaveLength(0);
      for (const result of [broken, fixed]) {
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain("Partly clipped");
        expect(serialized).not.toContain("Sticky toolbar");
        expect(serialized).not.toContain("/geometry-broken");
        expect(serialized).not.toContain("/geometry-fixed");
      }
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 45_000);

  it("bounds pairwise overlap work and global findings while preserving partial coverage", async () => {
    const result = await runResponsiveScan({
      target: `${origin}/geometry-dense`, outputDirectory: join(tmpdir(), "tvdoctor-responsive-dense"),
      maxPages: 1, maxElementsPerPage: 1_000, maxFindingsPerPage: 2, captureScreenshots: false,
    });
    expect(result.status).toBe("partial");
    expect(result.pages).toHaveLength(3);
    expect(result.pages.every((page) => page.geometryPairsTruncated === true)).toBe(true);
    expect(result.pages.every((page) => (page.geometryPairsChecked ?? 0) <= 2_048)).toBe(true);
    expect(result.pages.every((page) => page.findingsTruncated && page.findings.length === 2)).toBe(true);
    expect(result.terminationReasons).toContain("geometry-pair-limit");
    expect(result.terminationReasons).toContain("finding-limit");
    expect(result.findings.every((finding) => finding.screenshot === null)).toBe(true);
  }, 45_000);

  it("rejects unsafe targets and unbounded workloads before launching Chromium", async () => {
    const outputDirectory = join(tmpdir(), "tvdoctor-responsive-unused");
    for (const target of ["file:///etc/passwd", "javascript:alert(1)", "https://name:secret@example.test/", "not a URL"]) {
      await expect(runResponsiveScan({ target, outputDirectory })).rejects.toThrow();
    }
    await expect(runResponsiveScan({ target: origin, outputDirectory, maxPages: 13 })).rejects.toThrow(/limit/u);
    await expect(runResponsiveScan({ target: origin, outputDirectory, maxDurationMs: 0 })).rejects.toThrow(/limit/u);
  });

  it("audits the same bounded routes in three isolated viewports and stores heuristic evidence", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "tvdoctor-responsive-"));
    try {
      const result = await runResponsiveScan({
        target: `${origin}/?token=SECRET-QUERY#private`, outputDirectory, maxPages: 2,
      });
      expect(result.viewports).toEqual(RESPONSIVE_VIEWPORTS);
      expect(result.status).toBe("completed");
      expect(result.pagesDiscovered).toBe(2);
      expect(result.pages).toHaveLength(6);
      expect(result.pages.every((page) => page.status === "completed")).toBe(true);
      expect(result.pages.filter((page) => page.viewport === "mobile")).toHaveLength(2);
      const overflow = result.findings.find((finding) => finding.rule === "responsive.document-overflow");
      expect(overflow).toMatchObject({ viewport: "mobile", confidence: "heuristic", reviewRequired: true });
      expect(overflow?.overflowPx).toBeGreaterThan(300);
      const offscreen = result.findings.filter((finding) => finding.rule === "responsive.offscreen-control");
      expect(offscreen).toHaveLength(1);
      expect(offscreen[0]).toMatchObject({ viewport: "mobile", controlTag: "button", confidence: "heuristic" });
      expect(offscreen[0]?.bounds?.x).toBeGreaterThan(600);
      expect(result.findings.some((finding) => finding.viewport === "tablet" || finding.viewport === "desktop")).toBe(false);
      expect(result.evidenceContainsRenderedPageContent).toBe(true);

      for (const finding of result.findings) {
        expect(finding.screenshot).toBe("responsive/mobile/page-01.png");
      }
      const shot = resolve(outputDirectory, "responsive/mobile/page-01.png");
      expect((await stat(shot)).size).toBeGreaterThan(1_000);
      expect(Array.from((await readFile(shot)).subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

      const exposed = JSON.stringify(result);
      expect(exposed).not.toContain("SECRET-QUERY");
      expect(exposed).not.toContain("private");
      expect(exposed).not.toContain("Second route");
      expect(exposed).not.toContain("Edge control");
      expect(exposed).not.toContain("/second");
      expect(exposed).not.toContain(outputDirectory);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }, 45_000);

  it("reports partial coverage when the page bound leaves discovered routes unvisited", async () => {
    const result = await runResponsiveScan({
      target: `${origin}/`, outputDirectory: join(tmpdir(), "tvdoctor-no-screenshots"),
      maxPages: 1, captureScreenshots: false,
    });
    expect(result.status).toBe("partial");
    expect(result.pages).toHaveLength(3);
    expect(result.pagesDeferred).toBe(1);
    expect(result.terminationReasons).toContain("page-limit");
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.findings.every((finding) => finding.screenshot === null)).toBe(true);
    expect(result.evidenceContainsRenderedPageContent).toBe(false);
  }, 45_000);

  it("does not follow risky discovered links or same-origin redirects to protected paths", async () => {
    const targetLinks = await runResponsiveScan({
      target: `${origin}/links`, outputDirectory: join(tmpdir(), "tvdoctor-responsive-safe-links"),
      maxPages: 2, captureScreenshots: false,
    });
    expect(targetLinks.status).toBe("completed");
    expect(targetLinks.pagesDiscovered).toBe(1);
    expect(targetLinks.linksSkippedByPolicy).toBeGreaterThan(0);
    expect(JSON.stringify(targetLinks)).not.toContain("NEVER-LOG");

    const redirected = await runResponsiveScan({
      target: `${origin}/redirect`, outputDirectory: join(tmpdir(), "tvdoctor-responsive-redirect"),
      maxPages: 1, captureScreenshots: false,
    });
    expect(redirected.status).toBe("partial");
    expect(redirected.pages).toHaveLength(3);
    expect(redirected.pages.every((page) => page.status === "failed"),
      JSON.stringify(redirected.pages.map((page) => ({ status: page.status, failure: page.failure, documentWidth: page.documentWidth }))),
    ).toBe(true);
    expect(redirected.terminationReasons).toContain("navigation-failed");
    expect(blockedPathRequests).toBe(0);
    expect(JSON.stringify(redirected)).not.toContain("NEVER-FETCH");
  }, 45_000);

  it("returns cancellation without starting a browser and without leaking the target", async () => {
    const abort = new AbortController();
    abort.abort();
    const result = await runResponsiveScan({
      target: `${origin}/?password=TOPSECRET`,
      outputDirectory: join(tmpdir(), "tvdoctor-responsive-cancelled"),
      signal: abort.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(result.terminationReasons).toContain("cancelled");
    expect(result.pages).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("TOPSECRET");
  });
});
