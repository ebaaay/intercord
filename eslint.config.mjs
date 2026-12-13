import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

export default defineConfig(
    js.configs.recommended,
    {
        files: ["**/*.mjs"],
        languageOptions: { globals: globals.nodeBuiltin },
        rules: { "no-unused-vars": ["error", { ignoreRestSiblings: true }] }
    },
    {
        files: ["**/*.{ts,tsx}"],
        extends: [ts.configs.recommended],
        rules: {
            "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }]
        }
    },
    {
        files: ["apps/vencord/plugin/*.{ts,tsx}"],
        // Vencord expands \i in patch patterns to match a JavaScript identifier.
        rules: { "no-useless-escape": ["error", { allowRegexCharacters: ["i", "["] }] }
    }
);
