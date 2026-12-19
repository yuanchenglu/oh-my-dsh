import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendFact, readFacts } from '../shared/facts.js'
import { assessRisk } from '../shared/risk.js'
import { createRiskRecord, selectReviewMode, type Verdict } from './verdict.js'

export const name = 'review-router'

export interface Config {
  enabled: boolean
  allowedPaths?: string[]
  policyVersion: string
  /** 无审批通道（headless / CI）时：M4(R3/R4) 返回可读 deny；M1 无测试证据降级为放行+审计（defer） */
  allowWithoutApprovalChannel?: boolean
  /** 工具名 → 风险等级覆盖（已从 scope-guard 归并过来，统一在这里裁决） */
  toolRiskOverrides?: Record<string, string>
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  allowedPaths: Schema.array(Schema.string()).default([]),
  policyVersion: Schema.string().default('oh-my-dsh-v0.3'),
  // 无审批通道时（headless / 非交互）：true = 放行并留审计，由 scope-guard 负责越界拦截
  allowWithoutApprovalChannel: Schema.boolean().default(false),
  toolRiskOverrides: Schema.dict(Schema.string()).default({}),
})

function sessionOf(agent: { session?: Session } | undefined): Session | undefined {
  return agent?.session
}

function latestCheckpoint(session: Session): { checkpointId?: string; testResults?: { exitCode?: number }; evidenceRefs?: string[] } | undefined {
  return readFacts(session, 'oh-my-dsh/checkpoint').map((fact) => fact.data as { checkpointId?: string; testResults?: { exitCode?: number }; evidenceRefs?: string[] }).reverse().find((data) => data.checkpointId)
}

function verdictFor(result: { kind: string }, riskRecord: ReturnType<typeof createRiskRecord>, checkpointRef: string | undefined, evidenceRefs: string[], reason: string, policyVersion: string): Verdict {
  return {
    verdict: result.kind === 'allow' ? 'pass' : result.kind === 'ask' ? 'ask' : 'reject',
    selectedReviewMode: riskRecord.selectedReviewMode,
    ...(checkpointRef === undefined ? {} : { checkpointRef }),
    evidenceRefs,
    reason,
    policyVersion,
    riskRecord,
  }
}

export function apply(ctx: Context, config: Config) {
  if (!config.enabled) return

  ctx.on('tools/pre-execute', async (exec: {
    name: string
    arguments: unknown
    agent?: { session?: Session }
  }, next: () => Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason?: string }>) => {
    const session = sessionOf(exec.agent)
    const allowedPaths = config.allowedPaths && config.allowedPaths.length > 0 ? config.allowedPaths : (session?.header.cwd ? [session.header.cwd] : [])
    const assessment = assessRisk({
      name: exec.name, arguments: exec.arguments, allowedPaths,
      cwd: session?.header.cwd, toolRiskOverrides: config.toolRiskOverrides,
    })
    const checkpoint = session ? latestCheckpoint(session) : undefined
    const checkpointRef = checkpoint?.checkpointId
    const evidenceRefs = checkpoint?.evidenceRefs ?? (checkpoint?.testResults ? ['test-result'] : [])
    const riskRecord = createRiskRecord(exec.name, assessment, [])
    const mode = selectReviewMode(assessment)

    if (mode === 'M4') {
      // 风险裁决统一在这里：R3/R4 必须人工审批
      const reason = `[review-router] ${assessment.level} requires approval for ${exec.name}`
      if (config.allowWithoutApprovalChannel) {
        const denied = verdictFor({ kind: 'deny' } as never, riskRecord, checkpointRef, evidenceRefs,
          `no-approval-channel: ${assessment.level} denied`, config.policyVersion)
        if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', denied)
        return Promise.resolve({
          kind: 'deny' as const,
          reason: `[review-router] ${assessment.level} 操作需要人工审批（当前无审批通道，已按策略拒绝）：${exec.name}`,
        })
      }
      if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', { verdict: 'ask', selectedReviewMode: riskRecord.selectedReviewMode, checkpointRef, evidenceRefs, reason, policyVersion: config.policyVersion, riskRecord })
      return Promise.resolve({ kind: 'ask' as const, reason })
    }

    if (mode === 'M1' && !checkpoint?.testResults && !config.allowWithoutApprovalChannel) {
      const reason = '[review-router] checkpoint test evidence is required'
      if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', { verdict: 'ask', selectedReviewMode: riskRecord.selectedReviewMode, checkpointRef, evidenceRefs, reason, policyVersion: config.policyVersion, riskRecord })
      return Promise.resolve({ kind: 'ask' as const, reason })
    }
    if (mode === 'M1' && !checkpoint?.testResults && config.allowWithoutApprovalChannel) {
      // 无审批通道：不阻断执行，但明确记录「证据缺失」，事后可追溯
      if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', { verdict: 'defer', selectedReviewMode: riskRecord.selectedReviewMode, checkpointRef, evidenceRefs, reason: 'checkpoint test evidence missing: allow+audit', policyVersion: config.policyVersion, riskRecord })
    }
    if (mode === 'M1' && checkpoint?.testResults && checkpoint.testResults.exitCode !== 0) {
      const reason = '[review-router] checkpoint test evidence is required'
      if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', { verdict: 'ask', selectedReviewMode: riskRecord.selectedReviewMode, checkpointRef, evidenceRefs, reason, policyVersion: config.policyVersion, riskRecord })
      return Promise.resolve({ kind: 'ask' as const, reason })
    }

    const result = await next()
    const verdict = verdictFor(result, riskRecord, checkpointRef, evidenceRefs, mode === 'M1' ? 'checkpoint test evidence satisfied' : 'low-risk operation', config.policyVersion)
    if (session?.header.cwd) appendFact(session, 'oh-my-dsh/verdict', verdict)
    return result
  }, { global: true })

  ctx.on('tools/post-execute', (
    payload: { name: string; arguments: unknown; agent?: { session?: Session } },
    result: unknown,
    next: () => Promise<unknown>,
  ) => {
    const session = sessionOf(payload.agent)
    if (session?.header.cwd) {
      const resultRecord = typeof result === 'object' && result !== null ? result as Record<string, unknown> : {}
      const allowedPaths = config.allowedPaths && config.allowedPaths.length > 0 ? config.allowedPaths : [session.header.cwd]
      const assessment = assessRisk({ name: payload.name, arguments: payload.arguments, allowedPaths, cwd: session.header.cwd, toolRiskOverrides: config.toolRiskOverrides })
      const riskRecord = createRiskRecord(payload.name, assessment, [])
      appendFact(session, 'oh-my-dsh/verdict', {
        verdict: resultRecord.error || resultRecord.isError || resultRecord.exitCode && resultRecord.exitCode !== 0 ? 'reject' : 'pass',
        selectedReviewMode: riskRecord.selectedReviewMode,
        evidenceRefs: [],
        reason: 'tool result observed',
        policyVersion: config.policyVersion,
        riskRecord,
      })
    }
    return next()
  }, { global: true })

  // defer 必须带事件名与错误码，否则大量 defer 无法归因（见 CHANGELOG 0.3.3）
  const failure = (eventName: string) => (payload: { agent?: { session?: Session }; error?: { code?: string; name?: string }; message?: string }) => {
    const session = sessionOf(payload.agent)
    if (!session?.header.cwd) return
    const code = payload?.error?.code ?? payload?.error?.name ?? 'unknown'
    appendFact(session, 'oh-my-dsh/verdict', {
      verdict: 'defer', evidenceRefs: [], reason: `${eventName}: ${code}`,
      errorCode: code, event: eventName, policyVersion: config.policyVersion,
    })
  }
  ctx.on('agent/request-error', failure('agent/request-error'))
  ctx.on('agent/error', failure('agent/error'))
  ctx.on('agent/turn-stopping', failure('agent/turn-stopping'))
}
