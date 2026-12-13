import ts from "@typescript-eslint/eslint-plugin"
import next from "@next/eslint-plugin-next"
import parser from "@typescript-eslint/parser"
import hooks from "eslint-plugin-react-hooks"

export default [
  {
    plugins: { "@next/next": next },
    rules: { "@next/next/no-html-link-for-pages": "error", "@next/next/no-async-client-component": "error" },
  },
  {
    files: ["{app,server,shared,features,components,hooks,providers,lib,tests}/**/*.{ts,tsx}"],
    languageOptions: { parser, parserOptions: { projectService: true } },
    plugins: { "react-hooks": hooks, "@typescript-eslint": ts },
    rules: {
      ...ts.configs.recommended.rules,
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          allowForKnownSafeCalls: [
            { from: "package", package: "node:test", name: ["test", "it", "describe"] },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/rules-of-hooks": "error",
      "no-unreachable": "error",
      "no-constant-binary-expression": "error",
      "no-duplicate-case": "error",
      "no-dupe-else-if": "error",
      "no-async-promise-executor": "error",
      "no-fallthrough": "error",
      "no-self-assign": "error",
    },
  },
  {
    files: ["shared/**/*.ts", "features/chat/streaming/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
    },
  },
]
