import { defineConfig } from "vite";
import { compile } from "svelte/compiler";

// Actual Svelte 5 compiler transforms .svelte into browser JavaScript. No
// Svelte-shaped static HTML substitution, codegen or browser mocks.
export default defineConfig({
  plugins: [{
    name: "market-real-svelte-compiler",
    enforce: "pre",
    transform(source, id) {
      if (!id.endsWith(".svelte")) return null;
      const compiled = compile(source, { filename: id, generate: "client", dev: false,
        css: "injected" });
      return { code: compiled.js.code, map: compiled.js.map };
    },
  }],
  server: { hmr: false },
});
