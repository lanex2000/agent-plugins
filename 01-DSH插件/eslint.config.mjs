/**
 * 做什么：ESLint 9 配置，只开 no-undef——查「用了没导入的符号」（语法检查看不见的那类）。
 * 入口：npx eslint（或 fixed-checks 的 dsh:namecheck）；配置在仓根。
 * 判据：常态 exit 0；删掉任一 import 后必须报 no-undef。
 * 变更：2026-10-30 补五段头（行为未改）。
 * ⚠ 踩过：放 _shared/core 会让 ../sister-mode-dsh 落在 basePath 外被拒（实测 rc=2）⇒ 必须放仓根。
 *   liang-mode 的 CJS lib 要单独给 sourceType: script。
 */

// eslint 配置 —— 只查「未定义名」(2026-10-28 立)
// 为什么只查它：今晚两次静默回归都是「用了没导入的符号」，node --check 与语法检查都看不见。
// 位置：**仓根** DSH-Plugins/eslint.config.mjs —— ESLint 9+ 以配置所在目录为 basePath，
//   放 _shared/core 会让 ../sister-mode-dsh 落在 basePath 外被拒不扫(实测 rc=2)。
//   工具本体在 _shared/node_modules(仓内 devDependency，不随插件发布)。
// 判据：本件只配规则不写判据；能否红见 fixed-checks 的 dsh:namecheck(把某个 import 删掉，必须报 no-undef)。
const NODE_ESM = {
  console: 'readonly', process: 'readonly', Buffer: 'readonly', global: 'readonly', globalThis: 'readonly',
  setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  setImmediate: 'readonly', queueMicrotask: 'readonly', structuredClone: 'readonly', performance: 'readonly',
  URL: 'readonly', URLSearchParams: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly',
  fetch: 'readonly', AbortController: 'readonly', WebSocket: 'readonly',
};

export default [
  { ignores: ['**/node_modules/**', '**/*.json', '**/docs/**', '**/skills/**'] },

  // 默认：ESM 插件(有 "type": "module" 的那批)
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: NODE_ESM },
    rules: { 'no-undef': 'error' },
  },

  // liang-mode-dsh 的 package.json 没有 "type" ⇒ 其 lib 是 CommonJS(require/module/__dirname 合法)
  {
    files: ['liang-mode-dsh/lib/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...NODE_ESM, require: 'readonly', module: 'writable', exports: 'writable', __dirname: 'readonly', __filename: 'readonly' } },
  },

  // 浏览器侧脚本(client.js 之类)：window/sessionStorage/location 等
  {
    files: ['**/client.js', '**/*-client.js'],
    languageOptions: { globals: { ...NODE_ESM, window: 'readonly', document: 'readonly', location: 'readonly', sessionStorage: 'readonly', localStorage: 'readonly', navigator: 'readonly' } },
  },
];