import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    // Benchmark corpus fixtures are indexed as test data, not project source —
    // they are deliberately minimal and not part of any lint tsconfig project.
    ignores: [
      "**/dist/",
      "**/node_modules/",
      "**/*.config.ts",
      "**/*.config.js",
      // Test-harness setup, same category as the configs above: referenced by
      // vitest.config.ts rather than by any package's tsconfig project.
      "**/vitest.global-setup.ts",
      "packages/bench/corpus/",
      // Indexer test fixtures, same category as the bench corpus: sample user
      // code the tests read as input. They keep realistic patterns such as the
      // classic `import React from "react"`, which typescript-eslint 8.77 (not
      // 8.58) flags as unused under jsx: react-jsx. "Fixing" them would change what
      // the indexer is tested against.
      "packages/*/src/__tests__/fixtures/",
    ],
  },
);
