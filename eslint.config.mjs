import babelParser from '@babel/eslint-parser';

const RESTRICTED_BROWSER_GLOBALS = [
  {
    name: 'window',
    message: 'Browser global "window" is forbidden in Node, package, server, and tool modules.',
  },
  {
    name: 'document',
    message: 'Browser global "document" is forbidden in Node, package, server, and tool modules.',
  },
  {
    name: 'navigator',
    message: 'Browser global "navigator" is forbidden in Node, package, server, and tool modules.',
  },
  {
    name: 'localStorage',
    message: 'Browser global "localStorage" is forbidden in Node, package, server, and tool modules.',
  },
  {
    name: 'HTMLElement',
    message: 'Browser global "HTMLElement" is forbidden in Node, package, server, and tool modules.',
  },
];

const createTsLanguageOptions = (plugins) => ({
  parser: babelParser,
  ecmaVersion: 'latest',
  sourceType: 'module',
  parserOptions: {
    requireConfigFile: false,
    babelOptions: {
      babelrc: false,
      configFile: false,
      parserOpts: {
        plugins,
      },
    },
  },
});

const tsLanguageOptions = createTsLanguageOptions(['typescript']);
const tsxLanguageOptions = createTsLanguageOptions(['typescript', 'jsx']);

const CLIENT_IMPORT_BOUNDARY_RULES = {
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          group: [
            'src/server',
            'src/server/**',
            '**/src/server',
            '**/src/server/**',
            '@/src/server',
            '@/src/server/**',
            './server',
            './server/**',
            '../server',
            '../server/**',
          ],
          message:
            'Browser client modules under src/ must not import server-only modules from src/server/.',
        },
        {
          group: [
            'packages/ai-provider',
            'packages/ai-provider/**',
            '**/packages/ai-provider',
            '**/packages/ai-provider/**',
            '@/packages/ai-provider',
            '@/packages/ai-provider/**',
          ],
          message:
            'Browser client modules under src/ must not import server-only modules from packages/ai-provider/.',
        },
      ],
    },
  ],
};

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      '.local/**',
      '**/*.js',
      '**/*.mjs',
      '**/*.cjs',
      '**/*.jsx',
    ],
  },
  {
    files: [
      'packages/**/*.ts',
      'server.ts',
      'src/server/**/*.ts',
      'tools/**/*.ts',
    ],
    languageOptions: tsLanguageOptions,
    rules: {
      'no-restricted-globals': ['error', ...RESTRICTED_BROWSER_GLOBALS],
    },
  },
  {
    files: [
      'packages/**/*.tsx',
      'src/server/**/*.tsx',
      'tools/**/*.tsx',
    ],
    languageOptions: tsxLanguageOptions,
    rules: {
      'no-restricted-globals': ['error', ...RESTRICTED_BROWSER_GLOBALS],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/server/**'],
    languageOptions: tsLanguageOptions,
    rules: CLIENT_IMPORT_BOUNDARY_RULES,
  },
  {
    files: ['src/**/*.tsx'],
    ignores: ['src/server/**'],
    languageOptions: tsxLanguageOptions,
    rules: CLIENT_IMPORT_BOUNDARY_RULES,
  },
];
