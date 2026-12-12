/* global document, window, location, URLSearchParams, history, AbortController, URL, setTimeout */
(() => {
  "use strict";
  const locationParts = location.pathname.split("/").filter(Boolean);
  const rootPart = locationParts[0] ?? "dashboard";
  const app = rootPart.replace(/-fixed$/u, "");
  const fixed = rootPart.endsWith("-fixed") || locationParts[1] === "fixed"
    || new URLSearchParams(location.search).get("fixed") === "1";
  const prefix = "/" + app + (fixed ? "-fixed" : "");
  const page = locationParts.find((part) => !["dashboard", "catalog", "board", "fixed", "dashboard-fixed", "catalog-fixed", "board-fixed"].includes(part)) ?? "";
  const mount = document.getElementById("app");
  const appTitles = { dashboard: "Pulse Analytics", catalog: "Atelier Goods", board: "Workspace Board" };
  const appTaglines = { dashboard: "A team operations analytics workspace", catalog: "A fictional product catalogue", board: "A collaborative project task board" };
  const categories = ["All", "Desk", "Audio", "Lighting"];
  const products = [
    { id: 1, name: "Studio Desk Lamp", category: "Lighting", price: "£78", art: "◉", description: "Warm task lighting for focused work." },
    { id: 2, name: "Wave Headphones", category: "Audio", price: "£145", art: "♫", description: "Studio listening in a compact silhouette." },
    { id: 3, name: "Arc Monitor Stand", category: "Desk", price: "£64", art: "▣", description: "A simple way to create desk space." },
    { id: 4, name: "Column Speaker", category: "Audio", price: "£132", art: "◌", description: "Soft acoustics for everyday music." },
    { id: 5, name: "Notebook Tray", category: "Desk", price: "£32", art: "▤", description: "Keep notes close and clutter away." },
    { id: 6, name: "Halo Light", category: "Lighting", price: "£92", art: "☼", description: "Ambient glow, made for smaller rooms." },
  ];
  const tasks = [
    { id: 1, name: "Review product landing page", state: "To do", tag: "urgent", owner: "mine" },
    { id: 2, name: "Draft onboarding checklist", state: "To do", tag: "normal", owner: "team" },
    { id: 3, name: "Audit tablet breakpoints", state: "In progress", tag: "urgent", owner: "mine" },
    { id: 4, name: "Prepare release notes", state: "In progress", tag: "normal", owner: "team" },
    { id: 5, name: "Approve icon set review", state: "Done", tag: "normal", owner: "mine" },
    { id: 6, name: "Check release dashboard", state: "Done", tag: "normal", owner: "team" },
  ];
  let dashboardMenuOpen = false;
  let dashboardDialogOpen = false;
  let catalogDialogOpen = false;
  let currentCategory = "All";
  let currentFilter = "All";
  let boardUpdateCounter = 0;
  let currentBoardRoute = page;
  let catalogEvents = new AbortController();

  document.body.dataset.app = app;
  document.body.dataset.fixed = String(fixed);
  document.title = appTitles[app] + " | UIProof local reliability lab";

  const html = (parts) => parts.join("");
  const modeLink = "/" + app + (fixed ? "" : "-fixed");
  const appLink = (other) => "/" + other + (fixed ? "-fixed" : "");
  const navLink = (other, label) =>
    '<a href="' + appLink(other) + '"' + (app === other ? ' aria-current="page"' : "") + ">" + label + "</a>";

  mount.innerHTML = html([
    '<div class="layout"><aside class="sidebar"><div class="logo">TV<span>LAB</span> / ', appTitles[app],
    '</div><p>CONTROLLED LOCAL BROWSER SCENARIO</p><nav class="side-links" aria-label="Scenarios">',
    navLink("dashboard", "Analytics dashboard"),
    navLink("catalog", "Product catalogue"),
    navLink("board", "Project board"),
    '</nav><div class="sidebar-note">Fixture pages only. All content is synthetic. No accounts, payments, or external services.</div></aside>',
    '<main class="workspace" id="workspace"><header class="topline"><span class="context-label">RELIABILITY LAB / ',
    appTaglines[app],
    '</span><div class="right-actions"><span class="tag">LOCAL DEMO</span><span class="tag ',
    fixed ? "" : "danger", '">', fixed ? "REPAIRED" : "SEEDED DEFECTS",
    '</span></div></header><div class="mode-bar" data-repaired="', fixed,
    '"><strong>', fixed ? "REPAIRED VARIANT" : "INTENTIONALLY BROKEN",
    '</strong><span>', fixed ? "The tested defects are repaired in this controlled variant." :
      "This test fixture deliberately contains reproducible UI faults.",
    '</span><a id="switch-mode" href="', modeLink, '">', fixed ? "See broken version ↗" : "See repaired version ↗",
    '</a></div><div id="view"></div></main></div>',
  ]);

  const view = document.getElementById("view");
  const escapeText = (text) => String(text).replace(/[&<>"']/gu, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

  function dashboardBody(route) {
    let description = "A single-page analytics dashboard with nested navigation and a review dialog.";
    let body = html([
      '<div class="cards">',
      '<article class="panel stat"><span>Active workspaces</span><strong>1,284</strong><em>↑ 12.8% this month</em></article>',
      '<article class="panel stat"><span>Recent sessions</span><strong>24.6k</strong><em>↑ 8.4% this month</em></article>',
      '<article class="panel stat"><span>Tasks completed</span><strong>92.1%</strong><em>↑ 3.9% this month</em></article>',
      '</div><div class="dashboard-columns"><section class="panel panel-padding"><div class="panel-top"><h2>Workspace activity</h2><span class="small">Last 8 weeks</span></div>',
      '<div class="bar-chart" role="img" aria-label="Weekly activity grew over eight weeks"><i style="height:39%"></i><i style="height:46%"></i><i style="height:41%"></i><i style="height:68%"></i><i style="height:56%"></i><i style="height:79%"></i><i style="height:69%"></i><i style="height:94%"></i></div></section>',
      '<section class="panel panel-padding"><div class="panel-top"><h2>Latest activity</h2><span class="small">Today</span></div>',
      '<ul class="activity"><li>Weekly report refreshed<time>09:40 · Reporting</time></li><li>Campaign metrics synced<time>09:28 · Analytics</time></li><li>Design review published<time>08:52 · Team</time></li></ul></section></div>',
    ]);
    if (route === "insights") {
      description = "Campaign insights are a distinct browser-history route rendered without a document reload.";
      body = html([
        '<div class="cards"><article class="panel stat"><span>Unique sessions</span><strong>36,840</strong><em>↑ 9.3% this week</em></article>',
        '<article class="panel stat"><span>Engagement</span><strong>68.4%</strong><em>↑ 2.1% this week</em></article>',
        '<article class="panel stat"><span>Returning viewers</span><strong>41.2%</strong><em>↑ 4.2% this week</em></article></div>',
        '<section class="panel panel-padding"><h2>Acquisition overview</h2><p class="muted">Client-side route: Insights. The navigation preserves the current document and updates browser history.</p>',
        '<div class="bar-chart"><i style="height:56%"></i><i style="height:65%"></i><i style="height:49%"></i><i style="height:87%"></i><i style="height:78%"></i></div></section>',
      ]);
    } else if (route === "team") {
      description = "The nested navigation menu leads to a client-side team route.";
      body = html([
        '<section class="panel panel-padding"><h2>Team progress</h2><p class="muted">The full team dashboard is rendered after navigating through the nested menu.</p>',
        '<ul class="activity"><li>Product · 8 active projects<time>Delivery 87%</time></li><li>Operations · 4 active projects<time>Delivery 92%</time></li><li>Design · 6 active projects<time>Delivery 94%</time></li></ul></section>',
      ]);
    }
    view.innerHTML = html([
      '<p class="eyebrow">Pulse / live team insights</p><h1 id="page-title">', route === "insights" ? "Audience insights" : route === "team" ? "Team overview" : "The big picture",
      '</h1><p class="lead">', description, '</p>',
      '<nav class="nav-row" aria-label="Analytics sections">',
      '<a data-spa-link href="', prefix, '"', !route ? ' aria-current="page"' : "", '>Overview</a>',
      '<a data-spa-link href="', prefix, '/insights"', route === "insights" ? ' aria-current="page"' : "", '>Insights</a>',
      '<div class="menu-wrap"><button type="button" id="menu-button" aria-haspopup="menu" aria-controls="nested-menu" aria-expanded="false">Open menu</button>',
      '<nav class="submenu" role="menu" id="nested-menu" aria-label="More analytics destinations" hidden>',
      '<a data-spa-link role="menuitem" href="', prefix, '/team">Team dashboard</a>',
      '<a data-spa-link role="menuitem" href="', prefix, '/insights">Audience insights</a></nav></div>',
      '<button type="button" id="open-dialog" aria-controls="review-dialog" aria-haspopup="dialog" aria-expanded="false">Open dialog</button>',
      '</nav>', body,
      '<div id="dialog-layer" class="dialog-shade" hidden><section class="dialog" role="dialog" aria-modal="true" id="review-dialog" aria-labelledby="dialog-title">',
      '<p class="eyebrow">Briefing / workspaces</p><h2 id="dialog-title">Review this week</h2>',
      '<p>Explore the team summary, or close this panel to return to the dashboard.</p>',
      '<div class="dialog-actions"><button type="button" class="ghost" id="dialog-secondary">Read summary</button>',
      '<button type="button" class="primary" id="dialog-close">Close dialog</button></div>',
      '</section></div>',
    ]);
    const menu = document.getElementById("nested-menu");
    const menuButton = document.getElementById("menu-button");
    const workspace = document.getElementById("workspace");
    const layer = document.getElementById("dialog-layer");
    const openButton = document.getElementById("open-dialog");
    const closeButton = document.getElementById("dialog-close");
    dashboardMenuOpen = false;
    dashboardDialogOpen = false;
    menuButton.addEventListener("click", () => {
      dashboardMenuOpen = !dashboardMenuOpen;
      menu.hidden = !dashboardMenuOpen;
      if (fixed || dashboardMenuOpen) menuButton.setAttribute("aria-expanded", String(dashboardMenuOpen));
    });
    function showDialog() {
      dashboardDialogOpen = true;
      layer.hidden = false;
      openButton.setAttribute("aria-expanded", "true");
      if (fixed) {
        document.querySelector(".sidebar").inert = true;
        [...workspace.children].forEach((element) => { if (element !== view) element.inert = true; });
        [...view.children].forEach((element) => { if (element !== layer) element.inert = true; });
      }
      closeButton.focus();
    }
    function hideDialog() {
      dashboardDialogOpen = false;
      layer.hidden = true;
      openButton.setAttribute("aria-expanded", "false");
      if (fixed) {
        document.querySelector(".sidebar").inert = false;
        [...workspace.children].forEach((element) => { element.inert = false; });
        [...view.children].forEach((element) => { element.inert = false; });
      }
      openButton.focus();
    }
    openButton.addEventListener("click", showDialog);
    closeButton.addEventListener("click", hideDialog);
    document.getElementById("dialog-secondary").addEventListener("click", () => {
      document.getElementById("dialog-secondary").textContent = "Summary ready";
    });
    function onModalKeydown(event) {
      if (!dashboardDialogOpen) return;
      if (event.key === "Escape") { event.preventDefault(); hideDialog(); }
      if (!fixed || event.key !== "Tab") return;
      const first = document.getElementById("dialog-secondary");
      const last = closeButton;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onModalKeydown, { signal: renderAbort.signal });
    if (route === "dialog") showDialog();
  }

  let renderAbort = new AbortController();
  function renderDashboard(route = "") {
    renderAbort.abort();
    renderAbort = new AbortController();
    dashboardBody(route);
  }
  if (app === "dashboard") {
    renderDashboard(page);
    document.addEventListener("click", (event) => {
      const link = event.target.closest("a[data-spa-link]");
      if (!link || !link.href.startsWith(location.origin + prefix)) return;
      event.preventDefault();
      history.pushState({ spa: true }, "", link.href);
      renderDashboard(new URL(link.href).pathname.split("/").pop() === prefix.slice(1) ? "" : new URL(link.href).pathname.slice(prefix.length + 1));
    });
    window.addEventListener("popstate", () => {
      const route = location.pathname.slice(prefix.length).replace(/^\/+/u, "");
      renderDashboard(route);
    });
  }

  function renderCatalog() {
    catalogEvents.abort();
    catalogEvents = new AbortController();
    const rendered = products.filter((product) => currentCategory === "All" || product.category === currentCategory);
    const chosen = products.find((product) => "product-" + product.id === page);
    view.innerHTML = html([
      '<p class="eyebrow">Atelier / considered essentials</p><h1>Objects that feel like home.</h1>',
      '<p class="lead">A local fictional retail catalogue. The pages show product details only; there is no basket, checkout or purchasing functionality.</p>',
      '<div class="catalog-feature"><p class="eyebrow">The everyday edit / no. 05</p><h2>Better days start with details.</h2>',
      '<p>Thoughtful pieces for the places where you think, make and unwind. All products and prices are fictional.</p></div>',
      '<section class="catalog-toolbar"><h2>Explore the collection</h2><div class="filter-buttons" role="group" aria-label="Product categories">',
      categories.map((category) => '<button type="button" class="ghost" data-category="' + category + '" aria-pressed="' + (category === currentCategory) + '">' + category + "</button>").join(""),
      '</div></section><div class="catalog-grid" id="catalog-grid">',
      rendered.map((product) => html([
        '<article class="panel product" data-product-id="', product.id, '"><div class="product-art" aria-hidden="true">', product.art,
        '</div><div class="product-info"><h3>', product.name, '</h3><p>', product.description,
        '</p><span class="price">', product.price,
        '</span><button type="button" class="ghost" data-detail="', product.id, '">View details</button></div></article>',
      ])).join(""), '</div>',
      '<div id="catalog-dialog-layer" class="dialog-shade" hidden><section class="dialog" role="dialog" aria-modal="true" id="catalog-dialog" aria-labelledby="catalog-dialog-title">',
      '<p class="eyebrow">Catalogue item / viewing only</p><h2 id="catalog-dialog-title">Product details</h2>',
      '<p id="catalog-description">Select a product to see more information.</p><div class="dialog-actions">',
      '<button type="button" class="ghost" id="detail-secondary">Read description</button>',
      '<button type="button" class="primary" id="catalog-close">Close dialog</button></div></section></div>',
    ]);
    const layer = document.getElementById("catalog-dialog-layer");
    const close = document.getElementById("catalog-close");
    const background = [...view.children].filter((child) => child !== layer);
    let previousFocus = null;
    function openProduct(product) {
      previousFocus = document.activeElement;
      catalogDialogOpen = true;
      document.getElementById("catalog-dialog-title").textContent = product.name;
      document.getElementById("catalog-description").textContent = product.description + " Listed at " + product.price + ". This page has no purchase function.";
      layer.hidden = false;
      if (fixed) background.forEach((node) => { node.inert = true; });
      close.focus();
    }
    function closeProduct() {
      catalogDialogOpen = false;
      layer.hidden = true;
      if (fixed) background.forEach((node) => { node.inert = false; });
      if (previousFocus?.isConnected) previousFocus.focus();
    }
    view.querySelectorAll("button[data-detail]").forEach((button) => {
      button.addEventListener("click", () => openProduct(products.find((product) => product.id === Number(button.dataset.detail))));
    });
    view.querySelectorAll("button[data-category]").forEach((button) => button.addEventListener("click", () => {
      currentCategory = button.dataset.category;
      renderCatalog();
    }));
    close.addEventListener("click", closeProduct);
    document.getElementById("detail-secondary").addEventListener("click", () => {
      document.getElementById("detail-secondary").textContent = "Description ready";
    });
    document.addEventListener("keydown", (event) => {
      if (!catalogDialogOpen) return;
      if (event.key === "Escape") { event.preventDefault(); closeProduct(); }
      if (!fixed || event.key !== "Tab") return;
      const first = document.getElementById("detail-secondary");
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); close.focus();
      } else if (!event.shiftKey && document.activeElement === close) {
        event.preventDefault(); first.focus();
      }
    }, { signal: catalogEvents.signal });
    if (chosen) openProduct(chosen);
  }
  if (app === "catalog") renderCatalog();

  function taskMarkup(task) {
    return html([
      '<article class="task" data-task-id="', task.id, '"><h3>', escapeText(task.name),
      '</h3><p>', task.tag === "urgent" ? "High priority" : "Normal priority",
      ' · ', task.owner === "mine" ? "Assigned to me" : "Assigned to team",
      '</p><div class="task-footer"><span>#LAB-', task.id, '</span><span>', task.state, "</span></div></article>",
    ]);
  }
  function boardColumns() {
    const visible = tasks.filter((task) => currentFilter === "All"
      || (currentFilter === "Mine" && task.owner === "mine")
      || (currentFilter === "Urgent" && task.tag === "urgent"));
    return ["To do", "In progress", "Done"].map((column) => html([
      '<section class="board-column" aria-label="', column,
      '"><div class="column-header"><h3>', column, '</h3><span class="small">',
      visible.filter((task) => task.state === column).length,
      '</span></div>', visible.filter((task) => task.state === column).map(taskMarkup).join("")
        || '<div class="empty-state">No matching items</div>', "</section>",
    ])).join("");
  }
  function renderBoard() {
    view.innerHTML = html([
      '<p class="eyebrow">Orbit / product design</p><h1>', currentBoardRoute === "activity" ? "Team activity" : "The launch board",
      '</h1><p class="lead">A dynamic project workspace with live filters and compact responsive controls. Changes affect this local demo only.</p>',
      '<nav class="nav-row" aria-label="Board sections">',
      '<a data-board-link href="', prefix, '">Project board</a>',
      '<a data-board-link href="', prefix, '/activity">Team activity</a></nav>',
      '<div class="board-tools" id="board-tools"><div class="filter-buttons" aria-label="Task filters" role="group">',
      ["All", "Mine", "Urgent"].map((filter) => '<button type="button" class="ghost" data-filter="' + filter + '" aria-pressed="' + (currentFilter === filter) + '">' + filter + "</button>").join(""),
      '</div><button class="primary floating-cta" type="button" id="board-help">View board tips</button></div>',
      '<p class="board-status" id="board-status" role="status">Showing ', currentFilter,
      ' tasks · data ready</p><div class="board-grid" id="board-grid" data-loading="false">', boardColumns(), "</div>",
    ]);
    view.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => changeBoardFilter(button.dataset.filter)));
    document.getElementById("board-help").addEventListener("click", () => {
      document.getElementById("board-status").textContent = "Tips: switch filters to inspect an updated task board.";
    });
    view.querySelectorAll("[data-board-link]").forEach((link) => link.addEventListener("click", (event) => {
      event.preventDefault();
      history.pushState({}, "", link.href);
      currentBoardRoute = location.pathname.endsWith("/activity") ? "activity" : "";
      renderBoard();
    }));
  }
  function changeBoardFilter(filter) {
    const selectedButton = document.querySelector('button[data-filter="' + filter + '"]');
    const selectedBefore = document.activeElement === selectedButton;
    currentFilter = filter;
    const currentUpdate = ++boardUpdateCounter;
    const status = document.getElementById("board-status");
    status.textContent = "Updating " + filter + " tasks…";
    const grid = document.getElementById("board-grid");
    grid.dataset.loading = "true";
    setTimeout(() => {
      if (currentUpdate !== boardUpdateCounter || app !== "board") return;
      if (!fixed) {
        // Seeded defect: rerendering the entire toolbar destroys the focused filter button.
        renderBoard();
        document.getElementById("board-status").textContent = "Showing " + filter + " tasks · data ready";
      } else {
        grid.innerHTML = boardColumns();
        grid.dataset.loading = "false";
        document.querySelectorAll("button[data-filter]").forEach((button) => {
          button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
        });
        status.textContent = "Showing " + filter + " tasks · data ready";
        if (selectedBefore) selectedButton.focus();
      }
    }, 120);
  }
  if (app === "board") {
    renderBoard();
    window.addEventListener("popstate", () => {
      currentBoardRoute = location.pathname.endsWith("/activity") ? "activity" : "";
      renderBoard();
    });
  }
})();
