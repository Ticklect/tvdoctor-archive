import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { trapRepairedInvoiceTab } from "./focus-trap.mjs";

function App() {
  const [route, setRoute] = useState(location.pathname);
  const [scenario, setScenario] = useState(null);
  const focusButton = useRef(null);
  useEffect(() => {
    const changed = () => setRoute(location.pathname);
    window.addEventListener("popstate", changed);
    fetch("/__market-state").then((reply) => reply.json()).then(setScenario);
    return () => window.removeEventListener("popstate", changed);
  }, []);
  useEffect(() => { if (route.startsWith("/app/") && scenario) focusButton.current?.focus(); }, [route, scenario]);
  const navigate = (event, target) => {
    event.preventDefault();
    history.pushState({}, "", target);
    setRoute(target);
    fetch("/__market-event?name=spa-navigated");
  };
  const submit = async (event) => {
    event.preventDefault();
    const reply = await fetch("/__market-login", { method: "POST",
      body: event.currentTarget.elements.passphrase.value });
    if (reply.ok) location.assign("/app/invoices");
  };
  const keyDown = (event) => {
    trapRepairedInvoiceTab(event, route, scenario?.invoiceRepaired,
      focusButton.current, document.activeElement);
  };
  if (route === "/login") return <main><h1>React workspace sign in</h1>
    <form onSubmit={submit}><label>Workspace passphrase
      <input name="passphrase" type="password" autoFocus /></label>
      <button type="submit">Sign in</button></form></main>;
  if (!scenario) return <main><h1>React workspace loading</h1></main>;
  const invoices = route === "/app/invoices";
  const settingsModal = !invoices && scenario.settingsRegressed;
  return <main onKeyDown={keyDown}><h1>React workspace</h1>
    <div id="current-route">{invoices ? "Invoices" : "Settings"}</div>
    {invoices || settingsModal ? <section role="dialog" aria-modal="true"
      aria-label={invoices ? "Export invoice" : "Account settings"}>
      <button type="button" ref={focusButton}>
        {invoices ? "Review export" : "View preferences"}</button></section>
      : <button type="button" ref={focusButton}>View preferences</button>}
    <nav aria-label="Workspace navigation">
      <a href="/app/invoices" onClick={(event) => navigate(event, "/app/invoices")}>Invoices</a>
      <a href="/app/settings" onClick={(event) => navigate(event, "/app/settings")}>Settings</a>
    </nav>
  </main>;
}

createRoot(document.getElementById("root")).render(<App />);
