import { extractShellPaths, extractTargetPaths, isPathAllowed, isScratchPath, isSystemReadablePath } from './paths.js'

export type RiskLevel = 'R0' | 'R1' | 'R2' | 'R3' | 'R4'

export interface RiskAssessment {
  level: RiskLevel
  requiresCheckpoint: boolean
  requiresApproval: boolean
}

export interface RiskInput {
  toolName?: string
  name?: string
  command?: string
  arguments?: unknown
  allowedPaths?: readonly string[]
  cwd?: string
  /** 工具名 → 风险等级覆盖（config.toolRiskOverrides） */
  toolRiskOverrides?: Record<string, string>
}

const READ_RE = /(?:^|[-_])(read|grep|ls|list|cat|stat|find|inspect)(?:$|[-_])/i
const WRITE_RE = /(?:^|[-_])(write|edit|create|patch|update)(?:$|[-_])/i
/** 真正的写类工具（不是所有带 create 字样的工具，例如 team_task_create 不算） */
const WRITE_TOOL_RE = /^(?:write|edit|create|patch|apply_patch|multi_edit)$/i
const DELETE_RE = /(?:^|[-_\s])(rm|delete|remove|unlink|rmdir|move|mv)(?:$|[-_\s])/i
const EXTERNAL_RE = /(?:^|[-_\s])(send|publish|deploy)(?:$|[-_\s])/i
const TEST_RE = /(?:pnpm|npm|yarn)\s+(?:run\s+)?(?:test|build|typecheck)|(?:vitest|jest|pytest|go\s+test|cargo\s+test|ctest|cmake\s+--build|tsc\b)/i
/** 网络外发 / 远端写：curl POST、wget、git push、scp、rsync 远端、nc */
const NET_SEND_RE = /\b(?:curl|wget)\b[^\n]*(?:\s-d\b|\s--data\b|\s-F\b|\s--form\b|\s-T\b|\s--upload-file\b)|\bgit\s+push\b|\bscp\s|\brsync\s[^\n]*:|(?:^|\s)nc\s/i

/**
 * 工具级风险分级表（v0.3.6 起显式声明）。
 *
 * 旧实现只靠正则猜工具名，未命中的一律落 R3（requiresApproval）→
 * headless 无审批通道时 subagent / team_task_create / glob 等全部死锁。
 * 现在：表里有的一律按表；表里没有的未知工具默认 R2（放行 + 审计）。
 */
const TOOL_RISK: Record<string, RiskLevel> = {
  // 只读 / 查询 → R0
  read: 'R0', read_file: 'R0', view: 'R0', glob: 'R0', grep: 'R0', ls: 'R0', list: 'R0',
  stat: 'R0', find: 'R0', list_agents: 'R0', job_output: 'R0', job_list: 'R0', job_status: 'R0',
  wait_agent: 'R0',
  // 工作区内写入 / 编排 → R1（写类仍要求路径在契约内，见 assessWrite）
  write: 'R1', edit: 'R1', create: 'R1', patch: 'R1', apply_patch: 'R1', multi_edit: 'R1',
  subagent: 'R1', send_message: 'R1',
  // 删除 → R3
  rm: 'R3', delete: 'R3', delete_file: 'R3', rmdir: 'R3', move: 'R3',
  // 外发 → R4
  publish: 'R4', deploy: 'R4', send: 'R4', upload: 'R4',
}

/** 查表得到工具的风险等级；未知工具返回 undefined（调用方按 R2 处理） */
export function toolClass(name: string): RiskLevel | undefined {
  const key = name.trim().toLowerCase()
  const explicit = TOOL_RISK[key]
  if (explicit) return explicit
  if (key.startsWith('team_task_')) return 'R1'
  return undefined
}

function textOf(input: RiskInput): string {
  let args = ''
  try {
    args = typeof input.arguments === 'string' ? input.arguments : JSON.stringify(input.arguments ?? '')
  } catch {
    args = '[unserializable arguments]'
  }
  return [input.toolName, input.name, input.command, args].filter(Boolean).join('\n')
}

function isWithin(path: string, allowed: readonly string[], cwd?: string): boolean {
  return isPathAllowed(path, allowed, cwd)
}

function assessment(level: RiskLevel): RiskAssessment {
  return {
    level,
    requiresCheckpoint: level === 'R1' || level === 'R3' || level === 'R4',
    requiresApproval: level === 'R3' || level === 'R4',
  }
}

/** 写类工具：路径全部在契约内 → R1；否则 R3 */
function assessWrite(input: RiskInput): RiskAssessment {
  const paths = extractTargetPaths(input.arguments)
  const allowedPaths = input.allowedPaths
  if (paths.length > 0 && allowedPaths !== undefined && paths.every((path) => isWithin(path, allowedPaths, input.cwd))) {
    return assessment('R1')
  }
  return assessment('R3')
}

export function assessRisk(input: RiskInput): RiskAssessment {
  const tool = (input.toolName ?? input.name ?? '').trim()
  const argCommand = typeof (input.arguments as { command?: unknown } | undefined)?.command === 'string'
    ? String((input.arguments as { command?: string }).command)
    : ''
  const command = `${tool}\n${input.command ?? argCommand}`
  const text = textOf(input)

  const override = input.toolRiskOverrides?.[tool] ?? input.toolRiskOverrides?.[tool.toLowerCase()]
  if (override !== undefined && /^R[0-4]$/.test(override)) return assessment(override as RiskLevel)

  const explicit = toolClass(tool)
  if (explicit === 'R0' || explicit === 'R3' || explicit === 'R4') return assessment(explicit)
  if (explicit === 'R1') return WRITE_TOOL_RE.test(tool) ? assessWrite(input) : assessment('R1')

  // 未在表内的工具：继续走命令语义启发式
  if (NET_SEND_RE.test(command) || EXTERNAL_RE.test(tool) || /\b(?:send|publish|deploy)\b/i.test(command)) {
    return assessment('R4')
  }
  if (DELETE_RE.test(tool)) return assessment('R3')
  if (DELETE_RE.test(command)) {
    // bash 里删除工作区内的临时产物（rm -rf ./tmp）按工作区内变更处理；删到契约外仍是 R3
    const shellPaths = extractShellPaths(argCommand)
    if (input.allowedPaths !== undefined
      && shellPaths.every((path) =>
        isPathAllowed(path, input.allowedPaths!, input.cwd)
        || isSystemReadablePath(path, input.cwd)
        || isScratchPath(path, input.cwd))) {
      return assessment('R1')
    }
    return assessment('R3')
  }
  if (TEST_RE.test(text)) return assessment('R2')
  if (READ_RE.test(tool)) return assessment('R0')

  if (WRITE_RE.test(tool)) return assessWrite(input)

  // 普通 shell 命令（无删除/外发语义）按工作区内低风险处理
  if (/bash|shell|exec|command/i.test(tool) && !DELETE_RE.test(command) && !EXTERNAL_RE.test(command)) {
    return assessment('R1')
  }
  // 未知工具：默认 R2（放行 + 审计），不再 R3 造成 headless 审批死锁
  return assessment('R2')
}
