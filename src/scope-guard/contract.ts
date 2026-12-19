import { randomUUID } from 'node:crypto'
import { extractPathsFromText } from '../shared/paths.js'

export {
  extractPatchPaths,
  extractPathsFromText,
  extractShellPaths,
  extractTargetPaths,
  isPathAllowed,
  isSystemReadablePath,
  isReadOnlyShellCommand,
  isScratchPath,
  isNoisePath,
  looksLikePath,
} from '../shared/paths.js'

export type ScopeStatus = 'active' | 'pending' | 'confirmed' | 'rejected' | 'expired'
export type ScopeChangeKind = 'addition' | 'replacement' | 'none'

export interface ScopeConstraints {
  allowedPaths: string[]
  allowedTools: string[]
  externalSideEffects: string[]
}

export interface ScopeContract {
  scopeId: string
  version: number
  objective: string
  inScope: string[]
  nonGoals: string[]
  acceptanceCriteria: string[]
  constraints: ScopeConstraints
  changeBudget: Record<string, unknown>
  owner: string
  status: ScopeStatus
  contractRevision: number
}

export interface ScopeChange {
  kind: ScopeChangeKind
  text: string
  paths: string[]
}

/**
 * 从用户 brief 自动生成初始契约。
 *
 * 注意（v0.3.6）：allowedTools 不再从自然语言自动抽取。
 * 旧实现把文本里出现的 "write"/"send"/"rm" 等英文词当成工具白名单，
 * 一旦命中就会把其他工具全部判成 tool outside contract —— 定时炸弹。
 * 工具白名单只能由 defaultContract.constraints.allowedTools 手动配置。
 */
export function extractScopeContract(text: string): ScopeContract | undefined {
  const paths = extractPathsFromText(text)
  if (paths.length === 0) return undefined
  return {
    scopeId: randomUUID(),
    version: 1,
    objective: text,
    inScope: paths,
    nonGoals: [],
    acceptanceCriteria: [],
    constraints: { allowedPaths: paths, allowedTools: [], externalSideEffects: [] },
    changeBudget: {},
    owner: 'user',
    status: 'active',
    contractRevision: 1,
  }
}

export function detectScopeChange(text: string): ScopeChange {
  if (/我的意思是|也就是说|澄清|换句话说/.test(text)) return { kind: 'none', text, paths: [] }
  if (/顺便|还有|另外|再加上/.test(text)) return { kind: 'addition', text, paths: extractPathsFromText(text) }
  if (/改成|换成|不要做了|改为/.test(text)) return { kind: 'replacement', text, paths: extractPathsFromText(text) }
  return { kind: 'none', text, paths: [] }
}
