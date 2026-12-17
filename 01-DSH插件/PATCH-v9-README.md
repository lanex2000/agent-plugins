# DSH 插件增量补丁包 (20261217-v9)

基线:`01-DSH插件` commit `924a065`(已含 `v8`)

## 改动摘要

1. **P0 — `MAID_PERSONA` / `VOICE_LAYER` 注入优先走事件钩子**
   - `maid-agent-team-dsh/lib/persona/index.js`:优先注册 `ctx.on('system-prompt/assemble', ..., 1000)`,仅在 `typeof ctx.on !== 'function'` 时降级 monkey-patch `systemPrompt.assemble`;补启动与首次命中一次性可观测日志(无逐轮噪音,不破坏 KV cache)
   - `_shared/fold-fallback.mjs`:同步反转优先级,优先走 `ctx.on('system-prompt/assemble', ..., 1000)` 并支持对称 dispose

2. **P0 — 花名漂移与重启重载 `maid-division` 修复**
   - `maid-agent-team-dsh/lib/modules/division.js`:在 `division.json`(按会话桶)持久化 `nameSetIndex`,首次切入 `duo/team` 或调用 `ensureNameSetIndex` 时固化一次;`renderSection(state)` 透传 `{ setIndex: state.nameSetIndex, sessionId: state.sessionId }`
   - `maid-agent-team-dsh/lib/persona/naming.js`、`lib/persona/index.js`、`lib/core/call-gate.js`:透传 `sessionId`/`setIndex`,避免回退 `'pid-' + process.pid`

3. **P0 — `duo` 3 人对齐 + 助理改造为「口径 + 验收官」+ 固定 `maid1~4` 工位**
   - `maid-agent-team-dsh/lib/modules/division.js`:`DEFAULT_SLOTS.duo` 改为 `2`(一次起 `assistant + maid1`);`blocks > 5` 改为 `blocks > 4`;`renderSection()` 更新口径(保留 `硬规则H0` 与 `待命只读锁`,明确不代落最终 `approved`,允许女仆长紧急纠偏直插点名叫停女仆,未写入 `CHAIN_RULES`)
   - `maid-agent-team-dsh/lib/modules/deskassist.js`:`owner` 兼容 `t.owner || t.ownerName`;新增进门 3 行口径校验 `scopeHeaderCheck` 与出门悬空子卡统计 `danglingCount`/`danglingIds`
   - `maid-agent-team-dsh/lib/index.js`:同步 `maid_mode` 描述与默认票数说明,保持恰好 2 处 `systemPrompt.section`
   - `maid-agent-team-dsh/lib/persona/naming.js`:更新 `ROLE_VOICE_CARDS.assistant`(23 字,`<= 25`)

4. **P1 — 轻护栏**
   - `dsh-toolbox/lib/components/guard-state.js`:新增有界表 `pollHistory`
   - `dsh-toolbox/lib/components/ptc-monitor.js`:修正 `0-inner` 纯 Node 计算不计入违规也不清零单发 `pwsh` 计数;改为每 30 步冷却窗口重置配额;新增软提示 `[wait-hint]` 与 `[poll-hint]`
   - `dsh-toolbox/lib/components/repeat-guard.js`:Track B 扩展 `team_task_list` / `maid_team(board)` / `maid_session(read)` 无变化 2-warn / 3-block(保留 `repeat_ok: true` 逃生阀)
   - `maid-agent-team-dsh/lib/core/call-gate.js`:`assistant` 轻分层——硬拦源码写入,白名单放行只读 `git` / `node --check` / `py_compile`,其余命令仅附一次性 `warn`

5. **P1 — 真源文档与回归单测**
   - `maid-agent-team-dsh/docs/persona/sisters-persona.md`:清 `主人`/`姊妹`,同步 `SCENE_ENGINEERING` 与支援线说明(保留反面示例 `禁「主人sama/喵」卖萌`),并已运行 `gen-persona.mjs --write` 同步 `persona.js` 与 `bmpt-rules.js`
   - `_shared/core/rules/dev-sop.rules.md`:清理旧称呼口径并同步 CI 唯一校验口径
   - `maid-agent-team-dsh/skills/maid-brief/SKILL.md`:统一 `duo` 3 人、助理 3 行口径/初验不代落 `approved`、固定 `maid1~4` 工位
   - `dsh-toolbox/README.md`:更新 `team-gate` 为硬拦口径
   - 回归单测补入 `maid-agent-team-dsh/scripts/mode-gate-selftest.mjs`、`dsh-toolbox/test/guards.cases.mjs`、`dsh-toolbox/test/irreversible-repeat.cases.mjs`

## 校验结果

- `node --check`:15/15 改动 JS/MJS 全部通过
- `dsh-toolbox/test/*.cases.mjs`:11/11 全绿
- `maid-agent-team-dsh/scripts/` 门禁与自检脚本:8/8 全绿
- 文本卫生:本次新增/修改的 `.md` 文件 U+3002 全角句号计数均为 `0`
- 硬约束:`lib/index.js` `systemPrompt.section` 严格为 `2` 处;`bmpt-preset` `thresholdRatio: 0.7`、`03-第三方-dsh-ops/`、`docs/归档/` 未动

## 应用方式

1. 在 `01-DSH插件` 根目录解压覆盖本补丁包内全部文件(除 `PATCH-v9-README.md` 可留作说明或按需清理)
2. 核对 `git status` 与 `git diff`
3. 推送远端后由 GitHub Actions CI 复核并重启 DSH 桌面客户端生效
