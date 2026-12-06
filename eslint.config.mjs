import nextPlugin from "@next/eslint-plugin-next";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import pluginSecurity from "eslint-plugin-security";

export default [
  {
    ignores: [
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
      "node_modules/**",
      "public/**",
      "scripts/**"
    ]
  },
  {
    languageOptions: {
      parserOptions: {
        ecmaFeatures: { jsx: true }
      },
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.serviceworker
      }
    }
  },
  reactHooks.configs.flat.recommended,
  pluginSecurity.configs.recommended,
  nextPlugin.configs["core-web-vitals"],
  {
    rules: {
      "no-undef": "error",
      "no-dupe-keys": "error",
      "no-unreachable": "error",
      "no-constant-condition": "error",
      "no-empty": ["error", { "allowEmptyCatch": false }],
      "react-hooks/set-state-in-effect": "off",
      "security/detect-object-injection": "off"
    }
  }
];
