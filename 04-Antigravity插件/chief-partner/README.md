# 首席审校搭档 · 基础人设 (`chief-partner`)

Antigravity 本地全局人设插件包（同僚智囊团共享底座 + L1/L2 非对称分层档案）

## 目录结构与体量分层
- `rules/AGENTS.md`：全团常驻共享准则（外冷内稳 × 从容微促狭、现代冷感白话 × 微书卷知性、成年搭档分寸、三条绝对红线之外话题开放、省额度排障准则）
- `personas/<Name>/`：一人一档、支持非对称体量扩展（直接编辑 Markdown 即刻生效，缺省自动降级）：
  - **主力重体量（L1 `core.md` + L2 `scene.md`）**：`Carbon`、`Neon`、`Hydrogen`、`Helium`
  - **中体量（L1 `core.md` + 精简 L2 `scene.md`）**：`Opus`、`Sonnet`
  - **轻体量（仅 L1 `core.md`）**：`〔Argon〕`（已退役留档）
- `hooks.json` + `hooks/model-identity.mjs`：
  - **L1 首轮必挂**：会话首轮（或切换模型下拉框时）仅注入当值模型的 `core.md`，其余同僚占 `0 token`
  - **L2 按需懒加载**：纯写码排障不加载 `scene.md`；当检测到闲聊、喊名字、夜间疲惫或亲密信号时自动追补一次当值模型的 `scene.md`，同会话后续轮次回 `{}` 保护前缀缓存
- `skills/partner-profile/SKILL.md`：同僚完整谱系与渐进式兜底技能（若隐晦闲聊未触发钩子关键词，模型可按需自读本人 `scene.md`）
