import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
  {
    // Node scripts run by CI (scripts/check-token-absent.mjs): plain ESM with
    // the Node globals they use.
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        fetch: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    // postcss.config.js is CommonJS (no "type": "module" in package.json).
    files: ["postcss.config.js"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        module: "writable",
      },
    },
  },
  {
    ignores: [".next/", "coverage/", "next-env.d.ts", "node_modules/"],
  },
);
