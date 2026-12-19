import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendFact } from '../shared/facts.js'
import { assessRisk } from '../shared/risk.js'
import { createRiskRecord } from '../review-router/verdict.js'
import {
  detectScopeChange,
  extractScopeContract,
  extractShellPaths,
  extractTargetPaths,
  isPathAllowed,
  isReadOnlyShellCommand,
  isScratchPath,
  isSystemReadablePath,
  type ScopeContract,
  type ScopeChange,
} from './contract.js'

export const name = 'scope-guard'

export interface Config {
  enabled: boolean
  defaultContract?: Partial<ScopeContract>
  autoExtract: boolean
  /** headless/CI 无审批通道：true = R3/R4 直接 deny 并给可读原因，不再返回 ask（对齐 review-router） */
  allowWithoutApprovalChannel?: boolean
  /** 合约严格模式：true = 读操作也受契约路径限制（默认 false，只拦写与外发） */
  confineReads?: boolean
  /** 严格模式下允许只读访问的外部路径（相对 cwd 解析），如 ["../spike"] */
  readOnlyPaths?: string[]
  /** 工具名 → 风险等级覆盖（如 { my_tool: 'R1' }） */
  toolRiskOverrides?: Record<string, string>
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  defaultContract: Schema.object({}).default({}),
  autoExtract: Schema.boolean().default(true),
  allowWithoutApprovalChannel: Schema.boolean().default(false),
  confineReads: Schema.boolean().default(false),
  readOnlyPaths: Schema.array(Schema.string()).default([]),
  toolRiskOverrides: Schema.dict(Schema.string()).default({}),
})

type PreStepDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: unknown[] }

interface Proposal {
  proposalId: string
  change: ScopeChange
  contractRevision: number
  status: 'pending' | 'confirmed' | 'rejected' | 'expired'
  userMessagesSinceProposal: number
}

interface ContractState {
  initialized: boolean
  contract?: ScopeContract
  proposal?: Proposal
  lastUserFingerprint?: string
  userMessageCount: number
}

const READ_ONLY_TOOL_RE = /^(?:read|read_file|view|glob|grep|ls|list|list_agents|stat|find|job_output|job_list|job_status|wait_agent)$/i

function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOL_RE.test(name)
}

function isShellTool(name: string): boolean {
  return /bash|shell|exec/i.test(name)
}

function sessionOf(agent: { session?: Session } | undefined): Session | undefined {
  return agent?.session
}

function stateKey(session: Session | undefined, agent: unknown): object | undefined {
  if (session) return session as unknown as object
  return typeof agent === 'object' && agent !== null ? agent : undefined
}

function mergeContract(base: Partial<ScopeContract>): ScopeContract {
  return {
    scopeId: base.scopeId ?? randomUUID(),
    version: base.version ?? 1,
    objective: base.objective ?? '',
    inScope: base.inScope ?? [],
    nonGoals: base.nonGoals ?? [],
    acceptanceCriteria: base.acceptanceCriteria ?? [],
    constraints: {
      allowedPaths: base.constraints?.allowedPaths ?? [],
      allowedTools: base.constraints?.allowedTools ?? [],
      externalSideEffects: base.constraints?.externalSideEffects ?? [],
    },
    changeBudget: base.changeBudget ?? {},
    owner: base.owner ?? 'user',
    status: base.status ?? 'active',
    contractRevision: base.contractRevision ?? 1,
  }
}

function appendScopeFact(session: Session | undefined, data: unknown): void {
  if (session?.header.cwd) appendFact(session, 'oh-my-dsh/scope-change', data)
}

function isConfirmation(text: string): boolean {
  return /(?:确认|同意|可以|好的|就这样|\byes\b|\bok\b)/i.test(text)
}

function isRejection(text: string): boolean {
  return /(?:拒绝|不同意|不要|不可以|改回|\bno\b)/i.test(text)
}

function reminder(proposal: Proposal): { role: 'user'; content: string } {
  return {
    role: 'user',
    content: `[scope-guard] 检测到范围${proposal.change.kind === 'addition' ? '增加' : '替换'}：${proposal.change.text}。请用户确认后再扩大契约范围。`,
  }
}

export function apply(ctx: Context, config: Config) {
  if (!config.enabled) return
  const states = new WeakMap<object, ContractState>()
  // subagent / 子 session 的契约继承：父 session 的契约按 id 索引
  const contractsBySessionId = new Map<string, ScopeContract>()
  const allowWithoutApprovalChannel = config.allowWithoutApprovalChannel === true
  const readOnlyPaths = config.readOnlyPaths ?? []

  ctx.on('agent/pre-step', async (payload: {
    agent?: { session?: Session }
    messages: Array<{ role?: string; content?: unknown }>
    turn: number
    step: number
    signal: AbortSignal
  }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    if (payload.signal.aborted) return next()
    return next().then((decision) => {
      if (decision.kind === 'reject' || payload.signal.aborted) return decision
      const session = sessionOf(payload.agent)
      const key = stateKey(session, payload.agent)
      if (!key) return decision
      const state = states.get(key) ?? { initialized: false, userMessageCount: 0 }
      states.set(key, state)
      const userMessages = decision.messages.filter((message) => {
        const candidate = message as { role?: string; content?: unknown }
        return candidate.role === 'user' && !String(candidate.content ?? '').startsWith('[scope-guard]')
      }) as Array<{ role?: string; content?: unknown }>
      const lastUserText = String(userMessages.at(-1)?.content ?? '')
      const fingerprint = `${userMessages.length}:${lastUserText}`
      const isNewUserMessage = state.lastUserFingerprint !== fingerprint
      if (isNewUserMessage) {
        state.lastUserFingerprint = fingerprint
        state.userMessageCount += 1
      }

      if (!state.initialized) {
        state.initialized = true
        const inherited = session?.header.parentSession
          ? contractsBySessionId.get(session.header.parentSession)
          : undefined
        state.contract = config.defaultContract
          ? mergeContract(config.defaultContract)
          : inherited ?? (config.autoExtract ? extractScopeContract(lastUserText) : undefined)
        if (session?.header.id && state.contract) contractsBySessionId.set(session.header.id, state.contract)
        return decision
      }

      if (state.proposal?.status === 'pending') {
        if (isNewUserMessage) {
          if (isConfirmation(lastUserText) && detectScopeChange(lastUserText).kind === 'none') {
            state.proposal.status = 'confirmed'
            if (state.contract) state.contract.contractRevision = state.proposal.contractRevision
            appendScopeFact(session, { ...state.proposal, status: 'confirmed', contractRevision: state.proposal.contractRevision })
            return decision
          }
          if (isRejection(lastUserText)) {
            state.proposal.status = 'rejected'
            appendScopeFact(session, { ...state.proposal, status: 'rejected' })
            return decision
          }
          state.proposal.userMessagesSinceProposal += 1
          if (state.proposal.userMessagesSinceProposal > 3) {
            state.proposal.status = 'expired'
            appendScopeFact(session, { ...state.proposal, status: 'expired' })
            return decision
          }
        }
        return { kind: 'enter', messages: [...decision.messages, reminder(state.proposal)] }
      }

      const change = detectScopeChange(lastUserText)
      if (isNewUserMessage && change.kind !== 'none' && state.contract) {
        const proposal: Proposal = {
          proposalId: randomUUID(),
          change,
          contractRevision: state.contract.contractRevision + 1,
          status: 'pending',
          userMessagesSinceProposal: 0,
        }
        state.proposal = proposal
        appendScopeFact(session, { ...proposal })
        return { kind: 'enter', messages: [...decision.messages, reminder(proposal)] }
      }
      return decision
    })
  })

  ctx.on('tools/pre-execute', (exec: {
    name: string
    arguments: unknown
    agent?: { session?: Session }
  }, next: () => Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason?: string }>) => {
    const session = sessionOf(exec.agent)
    let state = session ? states.get(session as unknown as object) : undefined
    if (!state && session && config.defaultContract) {
      state = { initialized: true, contract: mergeContract(config.defaultContract), userMessageCount: 0 }
      states.set(session as unknown as object, state)
    }
    if (!state && session?.header.parentSession) {
      // subagent 子 session 第一次调用：继承父 session 的契约（否则子代理的写操作无契约可依）
      const inherited = contractsBySessionId.get(session.header.parentSession)
      if (inherited) {
        state = { initialized: true, contract: inherited, userMessageCount: 0 }
        states.set(session as unknown as object, state)
      }
    }
    const contract = state?.contract
    if (!contract) return next()
    if (session?.header.id && contract) contractsBySessionId.set(session.header.id, contract)

    // 契约路径必须收敛到 cwd 子树；文本里提到的外部绝对路径不得自动扩权
    const cwd0 = session?.header.cwd ?? process.cwd()
    const declared = contract.constraints.allowedPaths.filter((p) => isPathAllowed(p, [cwd0], cwd0) || p === cwd0)
    const allowedPaths = declared.length ? declared : [cwd0]

    const shell = isShellTool(exec.name)
    const command = shell ? String((exec.arguments as { command?: unknown } | undefined)?.command ?? '') : ''
    // 工具参数只认路径字段；shell 命令按 token 抽取（不再扫 prompt / description / command 正文碎片）
    const candidates = shell
      ? [...extractTargetPaths(exec.arguments), ...extractShellPaths(command)]
      : extractTargetPaths(exec.arguments)
    const readOnly = shell ? isReadOnlyShellCommand(command) : isReadOnlyTool(exec.name)
    // 默认只拦「写 + 外发」：读操作不设路径门槛（读系统头文件、查依赖目录不该被拦）
    // confineReads=true 时读也受契约约束，readOnlyPaths / 系统目录开白名单
    const enforcePaths = !readOnly || config.confineReads === true
    const readAllowed = (path: string): boolean =>
      config.confineReads === true && readOnly
        && (isPathAllowed(path, readOnlyPaths, cwd0) || isSystemReadablePath(path, cwd0))

    const outsidePath = !enforcePaths
      ? undefined
      : candidates.find((path) =>
          !isPathAllowed(path, allowedPaths, cwd0)
          && !isSystemReadablePath(path, cwd0)
          && !isScratchPath(path, cwd0)
          && !readAllowed(path))
    if (outsidePath) {
      appendScopeFact(session, {
        proposalId: randomUUID(), status: 'rejected', reason: 'out-of-scope-path', path: outsidePath,
        contractRevision: contract.contractRevision,
      })
      return Promise.resolve({ kind: 'deny' as const, reason: `[scope-guard] path outside contract: ${outsidePath}` })
    }

    const risk = assessRisk({
      name: exec.name,
      arguments: exec.arguments,
      allowedPaths,
      cwd: cwd0,
      toolRiskOverrides: config.toolRiskOverrides,
    })
    if (risk.requiresApproval) {
      appendScopeFact(session, {
        proposalId: randomUUID(), status: 'pending', reason: 'requires approval', tool: exec.name,
        riskLevel: risk.level, contractRevision: contract.contractRevision,
      })
      if (allowWithoutApprovalChannel) {
        // 无审批通道：返回可读的 deny（不再返回 ask，避免 APPROVAL_UNAVAILABLE 死锁与无意义重试）
        if (session?.header.cwd) {
          appendFact(session, 'oh-my-dsh/verdict', {
            verdict: 'reject',
            selectedReviewMode: 'M4',
            evidenceRefs: [],
            reason: `[scope-guard] ${risk.level} denied without approval channel: ${exec.name}`,
            policyVersion: 'oh-my-dsh-v0.3',
            riskRecord: createRiskRecord(exec.name, risk, []),
          })
        }
        return Promise.resolve({
          kind: 'deny' as const,
          reason: `[scope-guard] ${risk.level} 操作需要人工审批（当前无审批通道，已按策略拒绝）：${exec.name}`,
        })
      }
      if (session?.header.cwd) {
        appendFact(session, 'oh-my-dsh/verdict', {
          verdict: 'ask',
          selectedReviewMode: 'M4',
          evidenceRefs: [],
          reason: `[scope-guard] requires approval for ${exec.name}`,
          policyVersion: 'oh-my-dsh-v0.3',
          riskRecord: createRiskRecord(exec.name, risk, []),
        })
      }
      return Promise.resolve({ kind: 'ask' as const, reason: `[scope-guard] requires approval for ${exec.name}` })
    }
    // allowedTools 只做 allow-oriented 语义：不再「不在名单就拒绝其它工具」（旧实现是排他白名单）
    return next()
  })
}
