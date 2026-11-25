import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", ".test-build/", "node_modules/", "data/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // Destructuring-to-omit (`{ payload: _payload, ...rest }`) and unused handler args.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" },
      ],
      "no-console": "off",
      eqeqeq: ["error", "always"],
      "prefer-const": "error",
    },
  },
  {
    // The embeddable widgets are plain browser scripts (ES5-style, no modules).
    files: ["src/widget/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: {
        window: "readonly",
        document: "readonly",
        globalThis: "readonly",
        fetch: "readonly",
        FormData: "readonly",
        URL: "readonly",
        Promise: "readonly",
      },
    },
  }
);
