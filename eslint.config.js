import { builtinModules } from "node:module";
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// The package's main entry (src/, except src/cli/) runs in Node and in Deno's Edge runtime, so it
// reads no files and touches no Node globals: graphs and definitions come in as strings. These rules
// catch the ordinary ways to reach Node from there, not a determined one (`Reflect.get`, a computed
// name): they keep a slip out, and review keeps the rest.
const nodeModules = [...new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)])];
const mainEntryOnly = "The main entry takes its input as arguments; only src/cli/ may use Node modules.";
const nodeGlobals = ["process", "Buffer", "require", "global", "__dirname", "__filename"];

export default defineConfig(
  { ignores: ["dist/", "coverage/", "node_modules/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // An assertion is a claim the compiler cannot check; narrow with a guard instead.
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/cli/**"],
    rules: {
      "no-restricted-imports": ["error", { paths: nodeModules.map((name) => ({ name, message: mainEntryOnly })) }],
      "no-restricted-globals": ["error", ...nodeGlobals.map((name) => ({ name, message: mainEntryOnly }))],
      "no-restricted-properties": [
        "error",
        ...["globalThis", "self", "window"].flatMap((object) =>
          nodeGlobals.map((property) => ({ object, property, message: mainEntryOnly })),
        ),
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression", message: "Import statically, so the lint rules above see it." },
      ],
      "no-console": "error",
    },
  },
  {
    // Plain JavaScript: test-node/ and test-pack/ run on the built package, before or without a type check.
    files: ["eslint.config.js", "test-node/**/*.mjs", "test-pack/**/*.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
