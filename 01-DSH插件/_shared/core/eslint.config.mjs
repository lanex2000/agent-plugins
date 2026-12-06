/**
 * 做什么:`_shared/core/eslint.config.mjs` —— 仓内轻量ESLint平铺配置(只查`no-undef`,防拆件漏导入静默回归)
 * 入口:`_shared/package.json`的`check:names`与`_shared/core/fixed-checks.json`的`dsh:namecheck`
 * 判据:`node --check`本文件且`eslint --config _shared/core/eslint.config.mjs`可解析无配置报错
 * 变更:2026-12-02(Gemini 4 Neon):补回缺失的`eslint.config.mjs`供`dsh:namecheck`与`check:names`复用
 * ⚠ 踩过:Node内置全局名须显式声明,否则`process`/`Buffer`/`fetch`会误报`no-undef`
 */
const NODE_GLOBALS = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  Blob: 'readonly',
  Buffer: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  FormData: 'readonly',
  Headers: 'readonly',
  ReadableStream: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  clearImmediate: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  fetch: 'readonly',
  global: 'readonly',
  globalThis: 'readonly',
  performance: 'readonly',
  process: 'readonly',
  queueMicrotask: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
};

export default [
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: NODE_GLOBALS,
    },
    rules: {
      'no-undef': 'error',
    },
  },
];
