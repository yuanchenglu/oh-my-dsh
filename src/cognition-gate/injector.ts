import { contentToText, estimateTokens } from '../shared/messages.js'
import { createZoneSection, tagZoneContent } from '../shared/context-zones.js'

/** 首轮完整注入文本 */
export const FULL_INJECTION = `[oh-my-dsh:policy v0.3 | source=cognition-gate | ttl=session | 由 harness 注入，非用户输入]
[L1 荣辱观] 不确定就说不确定；报错照原文贴，不许把失败说成成功。
[L2 思维方式] 假设先行：动手前先写一行「我认为 X，因为 Y」，再验证。
[I-02 双向原语] 可用 /propose_skill 提议固化 Skill，/trigger_self_review 请求审查。
[L2 任务拆解] 多步任务先列 3-6 步清单，每完成一步标一行进度，不跳步。
[L2 验证闭环] 每改一处立即验证一次（跑测试/运行/读回文件）；报错先读错误码再改，禁止凭猜修。
[I-08 范围控制] 只改用户要求的东西；能不加步骤就完成＝不要加。
[L2 执行纪律] 改文件前先读原文件 → 改 → 立即验证 → 收尾给三行：改了什么 / 怎么验证的 / 还剩什么。`

/** 后续轮精简注入文本（每个层标记独占一行，filterLayers 才能按行过滤——review Y2） */
export const BRIEF_INJECTION = `[oh-my-dsh:policy v0.3 | source=cognition-gate | ttl=session | 由 harness 注入，非用户输入]
[L1] 不确定就说不确定，报错贴原文。
[L2] 先写假设再验证。
[I-02] 可用 /propose_skill 提议固化 Skill。
[L2] 每改一处立即验证一次。
[I-08] 不加步骤能完成就拒绝。`

/** 注入配置 */
export interface InjectionConfig {
  layers: {
    l1: boolean
    l2: boolean
    i02: boolean
    i08: boolean
  }
  excludePatterns: string[]
  pressureThreshold?: number
}

/** 按层配置过滤注入文本 */
function filterLayers(text: string, layers: InjectionConfig['layers']): string {
  const lines = text.split('\n')
  const filtered: string[] = []
  for (const line of lines) {
    if (line.includes('[L1') && !layers.l1) continue
    if (line.includes('[L2') && !layers.l2) continue
    if (line.includes('[I-02') && !layers.i02) continue
    if (line.includes('[I-08') && !layers.i08) continue
    filtered.push(line)
  }
  // 所有层都被关闭时，签名行没有意义，整体不注入（保持「全关 = 静默」语义）
  if (filtered.length <= 1) return ''
  return filtered.join('\n')
}

/** 构建注入文本：首轮完整版，后续轮精简版 */
export function buildInjection(turn: number, config: InjectionConfig): string {
  const base = turn === 0 ? FULL_INJECTION : BRIEF_INJECTION
  return filterLayers(base, config.layers)
}

/** 检查消息是否匹配排除模式 */
function matchesExcludePattern(content: string, patterns: string[]): boolean {
  return patterns.some((pattern) => content.includes(pattern))
}

/** 认知注入：在最后一条用户消息末尾追加注入文本，返回新数组 */
export function injectCognition(
  messages: readonly unknown[],
  turn: number,
  config: InjectionConfig
): unknown[] {
  const injection = buildInjection(turn, config)
  if (!injection) return [...messages]
  const section = createZoneSection('stable', 'cognition-gate', 'session', estimateTokens([{ content: injection }]))
  const taggedInjection = tagZoneContent(injection, section)

  const result = [...messages]
  for (let i = result.length - 1; i >= 0; i--) {
    const msg = result[i] as { role?: string; content?: unknown }
    if (msg.role === 'user') {
      if (matchesExcludePattern(contentToText(msg.content), config.excludePatterns)) {
        return result
      }
      // ContentBlock[] 保持数组结构、追加 text part（review Y4：JSON.stringify 会把图片 part 拍成文本）
      if (Array.isArray(msg.content)) {
        result[i] = { ...msg, content: [...msg.content, { type: 'text', text: '\n\n' + taggedInjection }] }
      } else {
        result[i] = { ...msg, content: contentToText(msg.content) + '\n\n' + taggedInjection }
      }
      return result
    }
  }
  return result
}
