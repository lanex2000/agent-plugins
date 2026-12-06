/**
 * 做什么:ask-card —— 借宿主 actionCards 出一张「多题提问卡」(官方卡片样式、无 120 秒超时)
 * 入口:registerAskCard(ctx, deps)
 * 判据:注册成功后 propose_action(action='maid_ask_panel') 能在 GUI 渲染并回传答案
 * 变更:2026-12-06 新建——maid_ask 是磁盘状态卡、GUI 不渲染, 借宿主卡片机制补真弹窗
 * ⚠ 踩过:zod 原不在插件依赖里(解析不到), 已 pnpm add zod; 卡片 kind 必须带 details ZodType
 */
import { z } from "zod";

// 2026-12-06(大人令): 两个提问入口融合成一个名字——卡片 action 与技能同名 maid_ask
export const ASK_CARD_ACTION = "maid_ask";

const QuestionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum(["approval", "single", "multi", "fill"]).optional(),
  options: z.array(z.object({ value: z.string().min(1), label: z.string().optional() })).optional(),
  maxSelect: z.number().int().positive().optional(),
  placeholder: z.string().optional(),
});

const DetailsSchema = z.object({
  questions: z.array(QuestionSchema).min(1).max(12),
  note: z.string().optional(),
});

export function registerAskCard(ctx, deps = {}) {
  const svc = ctx?.actionCards ?? (typeof ctx?.get === "function" ? ctx.get("actionCards") : null);
  if (!svc || typeof svc.register !== "function") return null;
  try {
    return svc.register({
      action: ASK_CARD_ACTION,
      skill: "maid-ask",
      invitation: "需要大人拍板时用这张卡：一次列出全部问题，无 120 秒超时",
      details: DetailsSchema,
      verbs: { submit: { writes: true }, dismiss: {} },
      async act(_agent, proposal, verb, payload) {
        if (verb === "dismiss") {
          return { status: "settled", decision: { callId: proposal.callId, action: ASK_CARD_ACTION, phase: "dismissed" } };
        }
        const ids = new Set((proposal.details?.questions ?? []).map((q) => q.id));
        const raw = payload && typeof payload.answers === "object" && payload.answers ? payload.answers : {};
        const answers = {};
        for (const [k, v] of Object.entries(raw)) if (ids.has(k)) answers[k] = v;
        return { status: "settled", decision: { callId: proposal.callId, action: ASK_CARD_ACTION, phase: "submitted", data: { answers } } };
      },
    });
  } catch (e) {
    deps.LOGGER?.warn?.("提问卡注册失败：" + String((e && e.message) || e));
    return null;
  }
}
