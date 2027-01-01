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

const SERVER_IMPORT_PATTERN =
  /(?:^|\/)(?:src\/)?server(?:\/|$)|^\.\.?(?:\/\.\.)*\/server(?:\/|$)/;
const AI_PROVIDER_IMPORT_PATTERN =
  /(?:^|\/)packages\/ai-provider(?:\/|$)/;
const NODE_BUILTIN_IMPORT_PATTERN = /^node:/;
const ISOMORPHIC_SERVER_ALLOWLIST = new Set([
  '../server/production/proof-review.ts',
]);

function getLiteralSourceValue(node) {
  if (!node.source || node.source.type !== 'Literal') return null;
  return typeof node.source.value === 'string' ? node.source.value : null;
}

function isTypeOnlyImport(node) {
  if (node.importKind === 'type') return true;
  if (node.exportKind === 'type') return true;
  if (Array.isArray(node.specifiers) && node.specifiers.length > 0) {
    return node.specifiers.every((specifier) => specifier.importKind === 'type');
  }
  return false;
}

function getRestrictedImportMessage(source) {
  if (ISOMORPHIC_SERVER_ALLOWLIST.has(source)) return null;
  if (NODE_BUILTIN_IMPORT_PATTERN.test(source)) {
    return 'Browser client modules under src/ must not import Node.js built-in modules (node:*).';
  }
  if (AI_PROVIDER_IMPORT_PATTERN.test(source)) {
    return 'Browser client modules under src/ must not import server-only modules from packages/ai-provider/.';
  }
  if (SERVER_IMPORT_PATTERN.test(source)) {
    return 'Browser client modules under src/ must not import server-only modules from src/server/.';
  }
  return null;
}

const boundaryPlugin = {
  rules: {
    'no-restricted-imports': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow runtime imports of server-only, AI provider, and node:* built-in modules in browser client code.',
        },
        schema: [],
      },
      create(context) {
        function checkSource(node) {
          const source = getLiteralSourceValue(node);
          if (source === null) return;
          if (node.type !== 'ImportExpression' && isTypeOnlyImport(node)) return;
          const message = getRestrictedImportMessage(source);
          if (message) {
            context.report({ node, message });
          }
        }
        return {
          ImportDeclaration: checkSource,
          ExportNamedDeclaration: checkSource,
          ExportAllDeclaration: checkSource,
          ImportExpression: checkSource,
        };
      },
    },
  },
};

const CLIENT_IMPORT_BOUNDARY_RULES = {
  'folioweave-boundary/no-restricted-imports': 'error',
};

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      '.local/**',
      '**/*.js',
      '**/*.mjs',
      '!tools/**/*.mjs',
      '**/*.cjs',
      '**/*.jsx',
    ],
  },
  {
    files: [
      'packages/**/*.ts',
      'r01/**/*.ts',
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
    files: ['tools/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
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
    plugins: { 'folioweave-boundary': boundaryPlugin },
    languageOptions: tsLanguageOptions,
    rules: CLIENT_IMPORT_BOUNDARY_RULES,
  },
  {
    files: ['src/**/*.tsx'],
    ignores: ['src/server/**'],
    plugins: { 'folioweave-boundary': boundaryPlugin },
    languageOptions: tsxLanguageOptions,
    rules: CLIENT_IMPORT_BOUNDARY_RULES,
  },
];
