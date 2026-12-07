import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // `.claude/worktrees/` holds the app's per-session checkouts of this repo.
    // Git already excludes them; without this the TS parser sees two candidate
    // tsconfig roots and refuses to lint anything at all.
    ignores: [
      "dist/",
      "node_modules/",
      "src-tauri/target/",
      "src-tauri/gen/",
      ".claude/worktrees/",
      ".scratch/",
      ".zcode/tmp/",
      "releases/",
      // `design/` holds archived prototypes, not project sources. They are kept
      // as-is for their history, so linting them would mean editing the very
      // artifact the archive exists to preserve.
      "design/",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: { tsconfigRootDir: import.meta.dirname },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  {
    // Standalone Node scripts (icon generator, UI-state capture) need
    // Node/browser-standard globals that no-undef otherwise flags. `document`
    // is here rather than under `src/` for a narrower reason: the capture
    // script uses it inside `page.evaluate` callbacks, which run in the
    // captured browser and not in the script.
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
        URL: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        document: "readonly",
      },
    },
  },
);
