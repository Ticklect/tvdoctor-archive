import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/.worktrees/**",
      "**/artifacts/**",
      "**/coverage/**",
      "**/dist/**",
      "**/.next/**",
      "**/.tmp-perf/**",
      ".tmp/vitest-tmp/**",
      ".tmp/playwright-tmp/**",
      "fixtures/reliability-keyboard-v2/.generated-*/**",
      "**/node_modules/**",
      "**/test-results/**",
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strict,
  tseslint.configs.stylistic,
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/consistent-type-definitions": ["error", "interface"],
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  {
    files: ["examples/**/*.mjs", "scripts/**/*.mjs", "*.mjs"],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  {
    // The frozen held-out benchmark file is hashed before baseline evaluation.
    // Retain its exact bytes for reproducibility instead of rewriting it merely
    // to satisfy lint. Validate other unused names and all other strict rules.
    files: ["fixtures/heldout-web-benchmark/*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { varsIgnorePattern: "^mkdir$" }],
      "no-redeclare": "off", // Freeze-only scripts already declare process/console as globals.
    },
  },
);
