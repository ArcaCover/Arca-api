import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// A basic gate for pull requests (.github/workflows/ci.yml): the recommended sets of ESLint and typescript-eslint, without
// type-aware rules, on Node globals. TypeScript already checks types through `npm run typecheck`; this catches the
// mistakes it lets through.
export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/cdk.out/**', 'coverage/**', 'tmp/**', 'output/**', 'private/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // A leading underscore is how the codebase names a value it must accept or destructure but does not use: stub
      // parameters, and properties dropped from an object with a rest spread.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      // Services that call each other are declared with `let` and assigned once everything is built
      // (apps/api/src/webapp/services.ts); a closure reads them before that assignment, so they cannot be `const`.
      'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
    },
  },
);
