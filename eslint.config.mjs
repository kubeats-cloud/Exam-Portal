import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypeScript from 'eslint-config-next/typescript';

/** @type {import('eslint').Linter.Config[]} */
const config = [
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'dist/**',
      'coverage/**',
      'next-env.d.ts',
      'supabase/.temp/**',
      'supabase/.branches/**',
      /*
        The KU Exam360 reference prototype, extracted verbatim from its source
        package. It is the design SPECIFICATION this portal is ported from, not
        code this repository maintains: it is framework-free ES5-ish script with
        its own conventions, every function is reachable only through inline
        `onclick` attributes (so every one of them reads as unused here), and the
        whole point of keeping it is that the bytes are unmodified. Linting it
        would either fail the build or invite somebody to "fix" the reference.
      */
      'docs/design/prototype/**',
    ],
  },
  ...nextCoreWebVitals,
  ...nextTypeScript,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      // Rule: the service-role client bypasses RLS and must never be reachable from UI code.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/lib/db/service', '**/lib/db/service'],
              message:
                'The service-role client bypasses RLS. Import it only from lib/services/* or worker/*, never from app/ or components.',
            },
          ],
        },
      ],
    },
  },
  {
    // Deliberate, reviewed service-role usage lives here.
    files: ['lib/services/**', 'worker/**', 'lib/db/service.ts', 'tests/**'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // Rule: lib/engine stays pure — no I/O, no framework, no environment access.
    files: ['lib/engine/**'],
    ignores: ['lib/engine/__tests__/**'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'lib/engine must be I/O-free.' },
        { name: 'process', message: 'lib/engine must be environment-free.' },
      ],
    },
  },
  {
    files: ['**/*.mjs', 'scripts/**', 'supabase/seed/**'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
];

export default config;
