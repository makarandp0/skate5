// Flat ESLint config.
//
// The "shared" section is kept identical across skate5 and birwadi so it can later be
// extracted into a shared package. Put repo-specific tweaks in the section at the bottom.
//
// NOTE: type-aware linting runs on the *classic* TypeScript line (typescript 6),
// NOT the native TS7 port. typescript-eslint calls `require('typescript')` and needs
// the JS compiler API, which the native port does not expose.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// ---- shared ---------------------------------------------------------------
const shared = [
  {
    ignores: ['**/dist/**', '**/dist-types/**', '**/node_modules/**', '**/*.d.ts', '**/*.map'],
  },
  js.configs.recommended,
  // Type-aware linting, scoped to package source only.
  {
    files: ['packages/**/*.{ts,tsx}'],
    extends: [...tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        // Auto-discovers the nearest tsconfig for each linted file.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/no-explicit-any': 'error',
      // Exhaustive switches on unions/enums.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-use-before-define': [
        'error',
        {
          classes: true,
          enums: true,
          functions: true,
          ignoreTypeReferences: true,
          typedefs: false,
          variables: true,
        },
      ],
      // Arrow functions: `const foo = () => {}`, not `function foo() {}`.
      'func-style': ['error', 'expression', { allowArrowFunctions: true }],
      'prefer-arrow-callback': 'error',
      // Allow intentional `||` fallbacks on strings/booleans (e.g. `x || "default"`).
      '@typescript-eslint/prefer-nullish-coalescing': [
        'error',
        { ignorePrimitives: { string: true, boolean: true } },
      ],
      // Numbers in log/display templates are fine; still catch objects/arrays.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Pure-style rules from strictTypeChecked — off to keep signal high.
      '@typescript-eslint/return-await': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unnecessary-type-arguments': 'off',
    },
  },
  // Plain JS/config files (this config, etc.): Node globals, no type-aware rules.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      globals: globals.node,
    },
  },
];

// ---- repo-specific --------------------------------------------------------
export default tseslint.config(...shared);
