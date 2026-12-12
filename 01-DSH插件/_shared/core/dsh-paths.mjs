/**
 * 做什么:dsh-paths.mjs —— DSH家目录与临时落盘根的单一真源(2026-10-29 task-31抽件)
 * 入口:DSH_HOME、DSH_SCRATCH
 * 判据:node --check本文件;行为判据=DSH_HOME/DSH_SCRATCH落点稳定,无硬编码桌面路径
 * 变更:2026-10-29新建(task-31);2026-12-02(Gemini 4 Neon)vNext第4剪新增DSH_SCRATCH供output-guard落盘复用
 * 2026-12-12: DSH_SCRATCH 默认回退改为跨平台(检测到 E:/ 存在才用原路径,否则回退 tmpdir()/dsh-scratch)
 * ⚠ 踩过:DSH_HOME与DSH_SCRATCH均为模块加载时求值一次,勿改为函数
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"

/** DSH家目录:DSH_HOME优先,否则~/.dsh(加载时求值一次) */
export const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh")

/** DSH临时落盘根:DSH_SCRATCH_DIR优先,否则存在E:/时用E:/Dev/Cache/dsh-scratch,其余平台回退tmpdir()/dsh-scratch */
export const DSH_SCRATCH = process.env.DSH_SCRATCH_DIR
  || (existsSync("E:/") ? "E:/Dev/Cache/dsh-scratch" : join(tmpdir(), "dsh-scratch"))
