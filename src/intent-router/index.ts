import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { classifyIntent } from './classifier.js'
import { strategies } from './strategies.js'
import { extractLastUserMessage } from '../shared/messages.js'
import { appendFact } from '../shared/facts.js'
import { DEFAULT_EFFORT_MAP, DEFAULT_STRATEGIES, type StrategyDecision } from '../shared/strategy.js'
import type { Session } from '@deepseek-ai/dsh-session'

export const name = 'intent-router'
// 不声明 inject：agent/request 是事件挂钩；运行时通过 ctx.get 读取已激活的 llm，避免加载顺序死锁。

export interface Config {
  enabled: boolean
  effortMap: Record<string, string>
  /** 置信度（margin）低于此值不切换推理强度 */
  minIntentConfidence?: number
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  effortMap: Schema.dict(Schema.string()).default(DEFAULT_EFFORT_MAP),
  minIntentConfidence: Schema.number().default(0.2),
})

const EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, max: 3 }
const EFFORT_BY_RANK = ['low', 'medium', 'high', 'max']

/**
 * 推理强度下限：simple 最低 medium，其余编码类意图最低 high（research 不限）。
 * 旧版 simple → auto:lowest 会把多文件编码任务的推理强度压到 low。
 */
export function floorEffort(intent: string, effort: string): string {
  const decoded = effort === 'auto:lowest' ? 'low' : effort
  const current = EFFORT_RANK[decoded]
  if (current === undefined) return effort
  const floorRank = intent === 'simple' ? 1 : intent === 'research' ? 0 : 2
  if (current >= floorRank) return decoded
  return EFFORT_BY_RANK[floorRank]
}

/** agent/request 调用配置（与 dsh LlmCallConfig 对齐的最小形状） */
interface CallConfig {
  provider: string
  model: string
  reasoningEffort?: string
  [key: string]: unknown
}

interface RequestMessage {
  id?: string
  role?: string
  content?: unknown
}

/**
 * agent/inbox/inserted 载荷的最小形状。
 *
 * dsh ≥0.2 在 pre-step 起始处固定 modelSelection（dsh-agent-loop/src/agent.ts:294），
 * 之后在 agent/request 改 reasoningEffort 会被拒（"after step preparation fixed"）。
 * 推理强度属于 modelSelection 的一部分，必须用 agent.model.select() 落在入队时刻。
 */
interface InboxPayload {
  agent: {
    session: {
      deriveMessages(): RequestMessage[]
      header?: { id: string; cwd?: string }
    }
    model: {
      current(): { provider: string; model: string; reasoningEffort?: string } | undefined
      select(selection: { provider: string; model: string; reasoningEffort?: string }): void
    }
  }
  message: RequestMessage
}

export function apply(ctx: Context, config: Config) {
  if (!config.enabled) return

  // dsh ≥0.2：模型与推理强度必须在 step 准备之前落定，所以在用户消息入队时 select，
  // 不再改写 agent/request 的调用配置（那样会被 loop 判为时序冲突并拒绝）。
  ctx.on('agent/inbox/inserted', async (payload: InboxPayload) => {
    const current = payload.agent.model.current()
    if (!current) return

    const messages = [...payload.agent.session.deriveMessages(), payload.message]
    const lastMsg = extractLastUserMessage(messages)
    if (!lastMsg) return

    const classification = classifyIntent(lastMsg, strategies)
    const { intent } = classification
    const minConfidence = config.minIntentConfidence ?? 0.2
    if (classification.confidence < minConfidence) return
    const mapped = config.effortMap[intent]
    if (!mapped) return
    const effort = floorEffort(intent, mapped)

    const lastUser = [...messages].reverse().find((message) => message.role === 'user')
    const messageId = lastUser?.id ?? payload.agent.session.header?.id ?? 'session'
    const defaults = DEFAULT_STRATEGIES[intent]
    let effectiveReasoningEffort: string | undefined = effort
    let fallbackReason: string | undefined

    const llm = typeof ctx.get === 'function'
      ? ctx.get('llm') as Context['llm'] | undefined
      : ctx.llm
    const resolver = llm?.resolveModelInfo
    if (typeof resolver === 'function') {
      try {
        const info = await resolver.call(llm, current.provider, current.model)
        const efforts = info.reasoning?.efforts?.map((item) => item.id) ?? []
        if (efforts.length === 0) {
          effectiveReasoningEffort = undefined
          fallbackReason = 'capability-unknown'
        } else {
          const desired = effort === 'auto:lowest' ? efforts[0] : effort
          if (desired !== undefined && efforts.includes(desired)) {
            effectiveReasoningEffort = desired
          } else if (desired !== undefined) {
            const rank: Record<string, number> = { low: 0, medium: 1, high: 2, max: 3 }
            const desiredRank = rank[desired]
            effectiveReasoningEffort = [...efforts].sort((left, right) => {
              if (desiredRank === undefined) return 0
              return Math.abs((rank[left] ?? desiredRank) - desiredRank) - Math.abs((rank[right] ?? desiredRank) - desiredRank)
            })[0]
            fallbackReason = `unsupported-effort:${effort}->${effectiveReasoningEffort}`
          }
        }
      } catch {
        effectiveReasoningEffort = undefined
        fallbackReason = 'capability-unknown'
      }
    }

    if (payload.agent.session.header?.cwd) {
      const decision: StrategyDecision = {
        source: 'intent-router',
        messageId,
        intent,
        confidence: classification.confidence,
        model: current.model,
        requestedReasoningEffort: effort,
        effectiveReasoningEffort,
        budgetClass: defaults.budgetClass,
        riskClass: defaults.riskClass,
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
        evidenceRefs: [],
      }
      appendFact(payload.agent.session as Session, 'oh-my-dsh/strategy', decision)
    }

    if (effectiveReasoningEffort === current.reasoningEffort) return
    payload.agent.model.select({
      provider: current.provider,
      model: current.model,
      ...(effectiveReasoningEffort === undefined ? {} : { reasoningEffort: effectiveReasoningEffort }),
    })
  })
}
