import { readFile } from "node:fs/promises";
import { notFound, redirect } from "next/navigation";

// This is a REAL Next.js server-rendered document route. The separately
// controlled test state emulates a broken then genuinely repaired route,
// without replacing the route with synthetic HTML or mutating user projects.
export const dynamic = "force-dynamic";

async function fixtureState() {
  const path = process.env.TVDOCTOR_PUBLIC_RECOVERY_STATE_FILE;
  if (typeof path !== "string" || path === "") return "missing";
  try { return (await readFile(path, "utf8")).trim(); }
  catch { return "missing"; }
}

export default async function PublicRecovery() {
  const state = await fixtureState();
  if (state === "login-redirect") redirect("/login");
  if (state === "missing" || state === "still-broken") notFound();
  if (state === "soft404") {
    return <main><h1>Page not found</h1>
      <p>The requested invoices document could not be retrieved.</p></main>;
  }
  if (state === "wrong-heading") {
    return <main><h1>Generic account dashboard</h1>
      <p>The requested invoices document is not currently available to visitors.</p></main>;
  }
  if (state === "counterfeit-heading") {
    return <main><h1>Recovered public invoices</h1>
      <p>The content is not the authorized invoice document.</p></main>;
  }
  if (state === "duplicate-heading") {
    return <main><h1>Recovered public invoices</h1>
      <h2>Recovered public invoices</h2>
      <p>The invoice documentation is available for the developer acceptance check.</p></main>;
  }
  if (state !== "fixed") notFound();
  return <main><h1>Recovered public invoices</h1>
    <p>The invoice documentation is available for the developer acceptance check.</p></main>;
}
