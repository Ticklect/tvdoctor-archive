"use client";

import React, { useEffect, useState } from "react";

const SOURCE_TEXT = "PRIVATE_SPA_SOURCE_MARKER_53c9 A workspace with extensive public product notes, project activity, and detailed records for the current developer workflow.";
const HEALTHY_TEXT = "The destination library contains current documentation, review history, and substantial user-facing material for every project in the workspace.";

/** Shared real React component: used by Vite client and Next server/client hydration. */
export function SpaContentProbe({ scenario }) {
  const destination = `/${scenario}/library`;
  const [navigated, setNavigated] = useState(false);
  useEffect(() => {
    const onBack = () => setNavigated(location.pathname === destination);
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [destination]);
  useEffect(() => {
    if (!navigated || scenario !== "delayed") return undefined;
    const id = setTimeout(() => setHydrated(true), 1450);
    return () => clearTimeout(id);
  }, [navigated, scenario]);
  const [hydrated, setHydrated] = useState(false);
  const follow = (event) => {
    event.preventDefault();
    window.history.pushState({}, "", destination);
    setNavigated(true);
    if (scenario === "redirected") window.location.assign("/login");
    if (scenario === "unsafe-get") {
      void fetch("/api/delete?token=PRIVATE_MUTATION_TOKEN_46e7").catch(() => undefined);
    }
  };
  const content = !navigated ? SOURCE_TEXT
    : scenario === "healthy" ? HEALTHY_TEXT
      : scenario === "delayed" && hydrated ? HEALTHY_TEXT
        : scenario === "intentional-empty" ? "No results found." : "";
  return <main>
    <h1>{navigated && scenario === "access-wall" ? "Sign in" : "Project workspace"}</h1>
    {navigated && scenario === "access-wall"
      ? <form><label>Account password <input type="password" autoComplete="off" /></label>
        <button type="submit">Sign in</button></form>
      : <p>{content}</p>}
    {!navigated && <a href={destination} onClick={follow}>Open library</a>}
  </main>;
}
