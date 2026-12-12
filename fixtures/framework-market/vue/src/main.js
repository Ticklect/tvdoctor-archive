/* global location, history, document, fetch, addEventListener, removeEventListener */
import { createApp, h, nextTick, onMounted, onUnmounted, ref, watch } from "vue";

createApp({
  setup() {
    const route = ref(location.pathname);
    const scenario = ref(null);
    const selected = ref(null);
    const onRoute = () => { route.value = location.pathname; };
    const focus = async () => { await nextTick(); selected.value?.focus(); };
    const navigate = (event, path) => {
      event.preventDefault(); history.pushState({}, "", path);
      route.value = path;
      fetch("/__market-event?name=spa-navigated");
    };
    const submit = async (event) => {
      event.preventDefault();
      const field = event.currentTarget.elements.passphrase;
      const reply = await fetch("/__market-login", { method: "POST", body: field.value });
      if (reply.ok) location.assign("/app/invoices");
    };
    const onKey = (event) => {
      if (event.key === "Tab" && route.value === "/app/invoices"
        && scenario.value?.invoiceRepaired && selected.value?.contains(document.activeElement)) {
        event.preventDefault(); selected.value.focus();
      }
    };
    onMounted(() => {
      addEventListener("popstate", onRoute);
      fetch("/__market-state").then((reply) => reply.json()).then((value) => { scenario.value = value; });
    });
    onUnmounted(() => removeEventListener("popstate", onRoute));
    watch([route, scenario], () => { if (scenario.value && route.value !== "/login") void focus(); });
    return () => {
      if (route.value === "/login") {
        return h("main", [h("h1", "Vue workspace sign in"),
          h("form", { onSubmit: submit }, [
            h("label", ["Workspace passphrase", h("input", { name: "passphrase",
              type: "password", autofocus: true })]),
            h("button", { type: "submit" }, "Sign in"),
          ])]);
      }
      if (!scenario.value) return h("main", [h("h1", "Vue workspace loading")]);
      const invoice = route.value === "/app/invoices";
      const modal = invoice || scenario.value.settingsRegressed;
      const button = h("button", { type: "button", ref: selected },
        invoice ? "Review export" : "View preferences");
      return h("main", { onKeydown: onKey }, [
        h("h1", "Vue workspace"), h("div", { id: "current-route" }, invoice ? "Invoices" : "Settings"),
        modal ? h("section", { role: "dialog", "aria-modal": "true",
          "aria-label": invoice ? "Export invoice" : "Account settings" }, [button]) : button,
        h("nav", { "aria-label": "Workspace navigation" }, [
          h("a", { href: "/app/invoices", onClick: (e) => navigate(e, "/app/invoices") }, "Invoices"),
          h("a", { href: "/app/settings", onClick: (e) => navigate(e, "/app/settings") }, "Settings"),
        ]),
      ]);
    };
  },
}).mount("#app");
