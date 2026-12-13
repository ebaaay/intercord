import style from "@stylistic/eslint-plugin";
import ts from "typescript-eslint";

export default [
    {
        files: ["**/*.{ts,tsx,mjs}"],
        languageOptions: { parser: ts.parser },
        // Only the lint pass can tell whether a rule suppression is unused.
        linterOptions: { reportUnusedDisableDirectives: "off" },
        plugins: { "@stylistic": style },
        rules: {
            "@stylistic/arrow-spacing": "error",
            "@stylistic/block-spacing": "error",
            "@stylistic/comma-spacing": "error",
            "@stylistic/eol-last": "error",
            "@stylistic/key-spacing": "error",
            "@stylistic/keyword-spacing": "error",
            "@stylistic/linebreak-style": ["error", "unix"],
            "@stylistic/no-multiple-empty-lines": ["error", { max: 1 }],
            "@stylistic/no-tabs": "error",
            "@stylistic/no-trailing-spaces": "error",
            "@stylistic/semi": "error",
            "@stylistic/space-infix-ops": "error",
            "@stylistic/type-annotation-spacing": "error"
        }
    },
    {
        files: ["{apps,packages,services}/**/*.{ts,mjs}"],
        rules: { "@stylistic/indent": ["error", 4, { SwitchCase: 1 }] }
    }
];
