/**
 * 做什么:dsh-paths.mjs —— DSH 家目录与临时落盘根的单一真源
 * 入口:DSH_HOME、DSH_SCRATCH、getDshHome、getDshScratch
 * 判据:node --check 本文件;行为判据=DSH_HOME/DSH_SCRATCH 落点稳定,无硬编码桌面路径
 * 变更:2026-12-16(Gemini 4 Neon): 统一 DSH_HOME/DSH_SCRATCH(加载时求值一次,DSH_SCRATCH 跨平台回退 tmpdir()/dsh-scratch)并提供动态读取辅助 getDshHome/getDshScratch 供跨包与测试切换环境变量复用
 * ⚠ 踩过:DSH_HOME 与 DSH_SCRATCH 均为模块加载时求值一次,勿改为函数
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"

/** 动态获取DSH家目录:DSH_HOME优先,否则~/.dsh */
export function getDshHome() {
  const envHome = (process.env.DSH_HOME ?? "").trim()
  return envHome || join(homedir(), ".dsh")
}

/** 动态获取DSH临时落盘根:DSH_SCRATCH_DIR优先,否则存在E:/时用E:/Dev/Cache/dsh-scratch,其余平台回退tmpdir()/dsh-scratch */
export function getDshScratch() {
  const envScratch = (process.env.DSH_SCRATCH_DIR ?? "").trim()
  if (envScratch) return envScratch
  return (process.platform === "win32" && existsSync("E:/"))
    ? "E:/Dev/Cache/dsh-scratch"
    : join(tmpdir(), "dsh-scratch")
}

/** DSH家目录:DSH_HOME优先,否则~/.dsh(加载时求值一次) */
export const DSH_HOME = getDshHome()

/** DSH临时落盘根:DSH_SCRATCH_DIR优先,否则存在E:/时用E:/Dev/Cache/dsh-scratch,其余平台回退tmpdir()/dsh-scratch */
export const DSH_SCRATCH = getDshScratch()
