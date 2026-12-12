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
    languageOptions: { parser },
    plugins: { "react-hooks": hooks },
    rules: {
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
]
