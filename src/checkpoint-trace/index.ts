import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendFact, latestFact, readFacts } from '../shared/facts.js'
import { isReadOnlyShellCommand } from '../shared/paths.js'
import { assessRisk, type RiskAssessment } from '../shared/risk.js'
import { createCheckpoint, type Checkpoint } from './checkpoint.js'
import { readWorkspaceState } from './digest.js'

export const name = 'checkpoint-trace'

export interface Config {
  enabled: boolean
  allowedPaths?: string[]
  contractRevision?: number
  /** 追加的测试命令识别正则（在内置 C++/JS/Python/Go/Rust 规则之外） */
  testCommandPatterns?: string[]
  /** 单个 session 最多记录的 checkpoint 数（旧版无上限，21 分钟能记 274 条） */
  maxCheckpointsPerSession?: number
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  allowedPaths: Schema.array(Schema.string()).default([]),
  contractRevision: Schema.number().default(1),
  testCommandPatterns: Schema.array(Schema.string()).default([]),
  maxCheckpointsPerSession: Schema.number().default(50),
})

interface State {
  sequence: number
  lastCheckpointId?: string
  lastDigest?: string
  lastLifecycleSequence?: number
}

function sessionOf(agent: { session?: Session } | undefined): Session | undefined {
  return agent?.session
}

/** 内置测试命令识别：JS / Python / Go / Rust / C++（ctest、cmake --build、make、acceptance 脚本） */
const BUILTIN_TEST_COMMAND_RE = /(?:vitest|jest|pytest|go\s+test|cargo\s+test|ctest|cmake\s+--build|\bmake\b|(?:bash|sh)\s+\S*(?:test|acceptance|check)\S*\.sh|\S*acceptance\S*\.sh|pnpm\s+(?:run\s+)?test|npm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test)/i

function isTestCommand(
  name: string,
  args: unknown,
  patterns: readonly RegExp[],
): { command: string; exitCode?: number; summary?: string } | undefined {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const command = typeof record.command === 'string' ? record.command : typeof args === 'string' ? args : name
  if (!BUILTIN_TEST_COMMAND_RE.test(command) && !patterns.some((re) => re.test(command))) return undefined
  const exitCode = typeof record.exitCode === 'number' ? record.exitCode : undefined
  const summary = typeof record.stderr === 'string' ? record.stderr.slice(0, 500) : undefined
  return { command, exitCode, summary }
}

/** 只有真正会改工作区的调用才值得记 checkpoint（ls/cat/grep 这类只读 bash 不记） */
const MUTATING_TOOL_RE = /^(?:write|edit|create|patch|apply_patch|multi_edit|rm|delete|delete_file|rmdir|move|mv|publish|deploy|send|upload)$/i

function shouldTrace(name: string, args: unknown, assessment: RiskAssessment): boolean {
  if (!assessment.requiresCheckpoint) return false
  if (MUTATING_TOOL_RE.test(name)) return true
  if (/bash|shell|exec/i.test(name)) {
    const command = String((args as { command?: unknown } | undefined)?.command ?? '')
    return !isReadOnlyShellCommand(command)
  }
  return assessment.level === 'R3' || assessment.level === 'R4'
}

/** 会话汇总：把本轮审计结果量化，供「加分/减分」回归对照 */
function writeSummary(session: Session): void {
  const cwd = session.header.cwd
  if (!cwd) return
  try {
    const facts = readFacts(session)
    const verdicts = facts.filter((fact) => fact.type === 'oh-my-dsh/verdict').map((fact) => fact.data as { verdict?: string })
    const scopeChanges = facts.filter((fact) => fact.type === 'oh-my-dsh/scope-change').map((fact) => fact.data as { status?: string; reason?: string })
    const rejects = scopeChanges.filter((data) => data.status === 'rejected')
    const summary = {
      sessionId: String(session.header.id),
      generatedAt: new Date().toISOString(),
      facts: facts.length,
      verdicts: {
        pass: verdicts.filter((data) => data.verdict === 'pass').length,
        ask: verdicts.filter((data) => data.verdict === 'ask').length,
        reject: verdicts.filter((data) => data.verdict === 'reject').length,
        defer: verdicts.filter((data) => data.verdict === 'defer').length,
      },
      checkpoints: facts.filter((fact) => fact.type === 'oh-my-dsh/checkpoint').length,
      scopeRejects: rejects.length,
      outOfScopeRejects: rejects.filter((data) => data.reason === 'out-of-scope-path').length,
    }
    const path = join(cwd, '.dsh', 'oh-my-dsh', 'summary.json')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  } catch {
    // 汇总失败不影响主流程
  }
}

export function apply(ctx: Context, config: Config) {
  if (!config.enabled) return
  const states = new WeakMap<object, State>()
  const maxCheckpoints = config.maxCheckpointsPerSession ?? 50
  const testPatterns = (config.testCommandPatterns ?? []).filter((p) => p.length > 0).map((p) => new RegExp(p, 'i'))

  const recordCheckpoint = (session: Session, payload: { turn?: number; step?: number }, outcome?: string): Checkpoint | undefined => {
    const key = session as unknown as object
    const state = states.get(key) ?? { sequence: 0 }
    states.set(key, state)
    if (state.sequence === 0) {
      const previous = readFacts(session, 'oh-my-dsh/checkpoint').filter((fact) => {
        const data = fact.data as { checkpointId?: unknown; sequence?: unknown; workspaceDigest?: unknown }
        return typeof data.checkpointId === 'string'
      }).at(-1)?.data as { checkpointId?: string; sequence?: number; workspaceDigest?: string } | undefined
      state.lastCheckpointId = previous?.checkpointId
      state.sequence = previous?.sequence ?? 0
      state.lastDigest = previous?.workspaceDigest
    }
    if (state.sequence >= maxCheckpoints) return undefined
    const cwd = session.header.cwd ?? process.cwd()
    const workspace = readWorkspaceState(cwd)
    const checkpoint = createCheckpoint({
      session,
      sequence: state.sequence + 1,
      turn: payload.turn,
      step: payload.step,
      contractRevision: config.contractRevision,
      changedPaths: workspace.changedPaths,
      testResults: latestFact(session, 'oh-my-dsh/test-result')?.data,
      outcome,
      workspaceDigest: workspace.digest,
      digestMethod: workspace.digestMethod,
    }, state.lastCheckpointId)
    if (state.lastDigest && state.lastDigest !== checkpoint.workspaceDigest) {
      appendFact(session, 'oh-my-dsh/checkpoint', {
        kind: 'invalidation',
        invalidatedCheckpointId: state.lastCheckpointId,
        previousDigest: state.lastDigest,
        currentDigest: checkpoint.workspaceDigest,
      })
    }
    appendFact(session, 'oh-my-dsh/checkpoint', checkpoint)
    state.sequence = checkpoint.sequence
    state.lastCheckpointId = checkpoint.checkpointId
    state.lastDigest = checkpoint.workspaceDigest
    return checkpoint
  }

  ctx.on('tools/pre-execute', async (exec: {
    name: string
    arguments: unknown
    agent?: { session?: Session }
    turn?: number
    step?: number
  }, next: () => Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason?: string }>) => {
    const session = sessionOf(exec.agent)
    const cwd = session?.header.cwd
    const allowedPaths = config.allowedPaths && config.allowedPaths.length > 0 ? config.allowedPaths : (cwd ? [cwd] : [])
    const risk = assessRisk({ name: exec.name, arguments: exec.arguments, allowedPaths, cwd })
    if (!session || !shouldTrace(exec.name, exec.arguments, risk)) return next()
    recordCheckpoint(session, exec, 'pre')
    try {
      const decision = await next()
      recordCheckpoint(session, exec, decision.kind === 'allow' ? 'allowed' : decision.kind === 'deny' ? 'denied' : 'asked')
      return decision
    } catch (error) {
      recordCheckpoint(session, exec, 'error')
      throw error
    }
  }, { global: true, prepend: true })

  ctx.on('tools/post-execute', (
    payload: { name: string; arguments: unknown; agent?: { session?: Session } },
    result: unknown,
    next: () => Promise<unknown>,
  ) => {
    const session = sessionOf(payload.agent)
    const test = isTestCommand(payload.name, payload.arguments, testPatterns)
    if (session && test) {
      const resultRecord = typeof result === 'object' && result !== null ? result as Record<string, unknown> : {}
      appendFact(session, 'oh-my-dsh/test-result', {
        command: test.command,
        exitCode: test.exitCode ?? (typeof resultRecord.exitCode === 'number' ? resultRecord.exitCode : typeof resultRecord.code === 'number' ? resultRecord.code : 0),
        summary: test.summary ?? (typeof resultRecord.stderr === 'string' ? resultRecord.stderr.slice(0, 500) : undefined),
      })
    }
    return next()
  })

  const lifecycle = (payload: { agent?: { session?: Session }; turn?: number; step?: number }) => {
    const session = sessionOf(payload.agent)
    if (!session) return
    const state = states.get(session as unknown as object)
    // 上次 checkpoint 之后没有新动作就不重复记流水账
    if (!state || state.sequence === state.lastLifecycleSequence) return
    const checkpoint = recordCheckpoint(session, payload, 'lifecycle')
    if (checkpoint) state.lastLifecycleSequence = checkpoint.sequence
  }
  ctx.on('agent/turn-stopping', lifecycle)
  ctx.on('agent/request-error', lifecycle)
  ctx.on('agent/error', lifecycle)
  ctx.on('agent/pause', lifecycle)
  ctx.on('agent/exit', (payload: { agent?: { session?: Session }; turn?: number; step?: number }) => {
    lifecycle(payload)
    const session = sessionOf(payload.agent)
    if (session) writeSummary(session)
  })
}
