<script>
  import { onMount, tick } from "svelte";

  let route = $state(location.pathname);
  let scenario = $state(null);
  let button;

  const navigate = (event, target) => {
    event.preventDefault();
    history.pushState({}, "", target);
    route = target;
    fetch("/__market-event?name=spa-navigated");
  };
  const submit = async (event) => {
    event.preventDefault();
    const reply = await fetch("/__market-login", { method: "POST",
      body: event.currentTarget.elements.passphrase.value });
    if (reply.ok) location.assign("/app/invoices");
  };
  const onKey = (event) => {
    if (event.key === "Tab" && route === "/app/invoices" && scenario?.invoiceRepaired
      && button?.contains(document.activeElement)) {
      event.preventDefault(); button.focus();
    }
  };
  onMount(() => {
    const changed = () => { route = location.pathname; };
    addEventListener("popstate", changed);
    fetch("/__market-state").then((res) => res.json()).then((data) => { scenario = data; });
    return () => removeEventListener("popstate", changed);
  });
  $effect(() => {
    if (route !== "/login" && scenario) {
      void tick().then(() => button?.focus());
    }
  });
</script>

{#if route === "/login"}
  <main><h1>Svelte workspace sign in</h1>
    <form onsubmit={submit}><label>Workspace passphrase
      <input type="password" name="passphrase" autofocus /></label>
      <button type="submit">Sign in</button></form>
  </main>
{:else if !scenario}
  <main><h1>Svelte workspace loading</h1></main>
{:else}
  <main onkeydown={onKey}><h1>Svelte workspace</h1>
    <div id="current-route">{route === "/app/invoices" ? "Invoices" : "Settings"}</div>
    {#if route === "/app/invoices" || scenario.settingsRegressed}
      <section role="dialog" aria-modal="true"
        aria-label={route === "/app/invoices" ? "Export invoice" : "Account settings"}>
        <button type="button" bind:this={button}>
          {route === "/app/invoices" ? "Review export" : "View preferences"}</button>
      </section>
    {:else}
      <button type="button" bind:this={button}>View preferences</button>
    {/if}
    <nav aria-label="Workspace navigation">
      <a href="/app/invoices" onclick={(event) => navigate(event, "/app/invoices")}>Invoices</a>
      <a href="/app/settings" onclick={(event) => navigate(event, "/app/settings")}>Settings</a>
    </nav>
  </main>
{/if}
