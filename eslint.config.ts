import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores([
    "dist/**",
    "packages/*/dist/**",
    "apps/*/dist/**",
    "experiments/helix-wasm/dist/**",
    "experiments/helix-wasm/target/**",
  ]),
  {
    files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
    plugins: { js },
    rules: {
      "prefer-const": "error",
      curly: "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          varsIgnorePattern: "^_",
          argsIgnorePattern: "^_",
        },
      ],
    },
    languageOptions: { globals: globals.browser },
  },
  tseslint.configs.base,
]);
