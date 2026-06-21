// eslint.config.js — pi-experiment-amq0.7
//
// Flat ESLint config with type-aware typescript-eslint rules scoped to src/.
//
// ── RULE TIERS ────────────────────────────────────────────────────────────────
//
// ERROR (deterministic / cheap — 0 existing violations after audit):
//   @typescript-eslint/no-floating-promises
//   @typescript-eslint/no-misused-promises
//   @typescript-eslint/consistent-type-imports
//   @typescript-eslint/switch-exhaustiveness-check
//
// WARN with ratchet (high-noise / existing violations):
//   @typescript-eslint/no-explicit-any        — TIME-BOUNDED WAIVER
//   @typescript-eslint/no-unsafe-assignment   — subset of any sites
//   @typescript-eslint/no-unsafe-member-access — subset of any sites
//
//   Waiver details:
//     Current baseline (2026-06-21): 321 warnings total
//       - no-explicit-any:        102 warnings
//       - no-unsafe-assignment:   114 warnings
//       - no-unsafe-member-access: 105 warnings
//     The --max-warnings 321 flag in the lint script enforces the ratchet:
//     new violations above this count are a CI failure. The count must decrease
//     as the any surface is cleaned up. Deadline: 2026-09-21 (owning bead: amq0.7).
//
// ── NOTE ON strict-boolean-expressions ───────────────────────────────────────
//   Not enabled: fires on every `if (maybeUndefined)` idiom; too noisy
//   without a dedicated pass. Tracked under amq0.7.
//

import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // Apply only to src/ TypeScript files
    files: ['src/**/*.ts'],
    extends: [
      ...tseslint.configs.recommended
    ],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.strict.json',
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      // ── Errors: deterministic, cheap ─────────────────────────────────────
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', disallowTypeAnnotations: false }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',

      // ── Warnings: high-noise rules with ratchet baseline ─────────────────
      // Baseline count enforced by --max-warnings in the lint script (2026-06-21).
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',

      // ── Disabled: too noisy from recommended without cleanup pass ─────────
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-undef': 'off',
      'no-unused-vars': 'off'
    }
  },
  {
    // Exclude non-src files
    ignores: ['dist/**', 'node_modules/**', 'tests/**', 'scripts/**', '**/*.d.ts', '*.js']
  }
);
