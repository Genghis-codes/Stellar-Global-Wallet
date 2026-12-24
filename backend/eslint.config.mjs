// ESLint 10 flat config for the backend (`npm run lint`). Rules focus on real
// defects rather than style; TypeScript itself covers undefined identifiers.
import tsPlugin from "@typescript-eslint/eslint-plugin";

export default [
  { ignores: ["dist/**", "node_modules/**", "coverage/**"] },
  ...tsPlugin.configs["flat/recommended"],
  {
    files: ["**/*.ts"],
    rules: {
      "no-constant-condition": ["error", { checkLoops: false }],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
];
