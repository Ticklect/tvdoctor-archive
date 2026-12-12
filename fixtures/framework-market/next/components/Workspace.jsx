"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

export default function Workspace({ section }) {
  const [scenario, setScenario] = useState(null);
  const [markerReady, setMarkerReady] = useState(false);
  const selected = useRef(null);
  useEffect(() => {
    fetch("/__market-state").then((reply) => reply.json()).then(setScenario);
  }, [section]);
  useEffect(() => { if (scenario) selected.current?.focus(); }, [scenario]);
  useEffect(() => {
    if (!scenario) return undefined;
    if (!scenario.markerDelayMs) { setMarkerReady(true); return undefined; }
    const timer = setTimeout(() => setMarkerReady(true), scenario.markerDelayMs);
    return () => clearTimeout(timer);
  }, [scenario]);
  const onKey = (event) => {
    if (event.key === "Tab" && section === "invoices" && scenario?.invoiceRepaired
      && selected.current?.contains(document.activeElement)) {
      event.preventDefault(); selected.current.focus();
    }
  };
  if (!scenario) return <main><h1>Next.js workspace loading</h1></main>;
  const invoices = section === "invoices";
  const modal = invoices || scenario.settingsRegressed;
  return <main onKeyDown={onKey}><h1>{markerReady ? "Next.js workspace" : "Next.js workspace loading"}</h1>
    <div id="current-route">{invoices ? "Invoices" : "Settings"}</div>
    {modal ? <section role="dialog" aria-modal="true"
      aria-label={invoices ? "Export invoice" : "Account settings"}>
      <button type="button" ref={selected}>{invoices ? "Review export" : "View preferences"}</button>
    </section> : <button type="button" ref={selected}>View preferences</button>}
    <nav aria-label="Workspace navigation">
      <Link href="/app/invoices" onClick={() => { fetch("/__market-event?name=spa-navigated"); }}>
        Invoices</Link>
      <Link href="/app/settings" onClick={() => { fetch("/__market-event?name=spa-navigated"); }}>
        Settings</Link>
    </nav>
  </main>;
}
