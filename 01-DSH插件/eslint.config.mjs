/**
 * ESLint 9+ 唯一真源配置：只开 no-undef，查「用了没导入的符号」
 * 位置：01-DSH插件/eslint.config.mjs（与 _shared/package.json 的 check:names 对齐）
 */
const NODE_ESM = {
  console: 'readonly', process: 'readonly', Buffer: 'readonly', global: 'readonly', globalThis: 'readonly',
  setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  setImmediate: 'readonly', clearImmediate: 'readonly', queueMicrotask: 'readonly', structuredClone: 'readonly', performance: 'readonly',
  URL: 'readonly', URLSearchParams: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly',
  fetch: 'readonly', Headers: 'readonly', Request: 'readonly', Response: 'readonly',
  AbortController: 'readonly', AbortSignal: 'readonly', WebSocket: 'readonly', crypto: 'readonly',
  EventTarget: 'readonly', Event: 'readonly', CustomEvent: 'readonly', DOMException: 'readonly',
  MessageChannel: 'readonly', MessagePort: 'readonly', Blob: 'readonly', File: 'readonly', FormData: 'readonly',
  ReadableStream: 'readonly', WritableStream: 'readonly', TransformStream: 'readonly',
};

export default [
  { ignores: ['**/node_modules/**', '**/*.json', '**/docs/**', '**/skills/**'] },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_ESM },
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['**/client.js', '**/*-client.js'],
    languageOptions: {
      globals: {
        ...NODE_ESM,
        window: 'readonly', document: 'readonly', location: 'readonly',
        sessionStorage: 'readonly', localStorage: 'readonly', navigator: 'readonly',
      },
    },
  },
];