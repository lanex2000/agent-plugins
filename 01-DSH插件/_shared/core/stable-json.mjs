/**
 * 做什么:stable-json.mjs —— 键序归一 JSON 与参数哈希的共享原语(单一真源):stableJson(键排序, 循环引用返回 "[Circular]")与 hashStableJson(sha256 前 N 位)
 * 入口:stableJson、hashStableJson、DEFAULT_HASH_LEN
 * 判据:本地零检查(待CI);键序归一后字节一致, 循环引用不死循环(返回 "[Circular]"), hash 只出十六进制不落明文
 * 变更:2027-01-02(女仆1 霓·群青) 新增:自 obs-log.js/repeat-guard.js/stats.js 的 stableJson 副本上浮;read-cache 的 stableJson 同口径(不处理循环引用)也换用
 * ⚠ 踩过:原副本各写一份导致第4份重复;循环引用必须用 WeakSet 防栈溢出, finally 必须 delete 防误判共享引用
 */
import { createHash } from 'node:crypto';

export const DEFAULT_HASH_LEN = 16;

/** 键序归一 JSON:对象键排序, 数组保序;循环引用返回 "[Circular]", undefined 归一为 null */
export function stableJson(v, seen = new WeakSet()) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (seen.has(v)) return '"[Circular]"';
  seen.add(v);
  try {
    if (Array.isArray(v)) return '[' + v.map((x) => stableJson(x, seen)).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k], seen)).join(',') + '}';
  } finally {
    seen.delete(v);
  }
}

/** 键序归一 JSON 的 sha256 十六进制前 len 位(默认16); 只出哈希不落明文 */
export function hashStableJson(v, len = DEFAULT_HASH_LEN) {
  return createHash('sha256').update(stableJson(v)).digest('hex').slice(0, len);
}
