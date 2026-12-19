import { resolve, sep } from 'node:path'

/**
 * 路径提取与判定（scope-guard / risk / checkpoint-trace 共用）。
 *
 * 设计原则（v0.3.6 起）：
 * 1. 工具参数只认「工具声明的路径字段」，不扫描 prompt / description / content / command 正文；
 * 2. shell 命令按 token 抽取路径，相对路径一律 resolve 到 cwd，绝不把中间的 `/include` 当根路径；
 * 3. 噪声路径（/dev/null、fd 重定向、/proc/self）直接跳过。
 */

/** 工具参数里表示「文件/目录目标」的字段名（含不同工具的命名习惯） */
export const PATH_KEYS = new Set([
  'path', 'file', 'file_path', 'filePath', 'files', 'paths',
  'target', 'dest', 'destination', 'cwd', 'dir', 'directory', 'workdir',
])

/** 这些系统目录的只读访问默认放行（编译器/头文件/动态库）；写入仍然受契约约束 */
export const SYSTEM_READ_PREFIXES = ['/usr', '/opt', '/lib', '/lib64', '/bin', '/sbin']

/** 噪声路径：不是真实文件目标，或者永远可读写 */
const NOISE_PATH_RES = [/^\/dev\/null$/, /^\/dev\/std/, /^\/dev\/fd\//, /^\/proc\/self\//]

const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i
const ABS_OR_REL_PATH_RE = /^(?:\/|\.\/|\.\.\/|~\/)[^\s]+$/
const REL_PATH_RE = /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+*-]+)+\/?$/

export function isNoisePath(path: string): boolean {
  return NOISE_PATH_RES.some((re) => re.test(path))
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

/** 判断一个 token 是否长得像路径（绝对 / ./ / ../ / ~/ 或带斜杠的相对路径） */
export function looksLikePath(token: string): boolean {
  if (token === '..' || token === '/' || token === '~') return true
  if (!token || token.length < 2) return false
  if (URL_RE.test(token)) return false
  if (isNoisePath(token)) return false
  if (!/[A-Za-z0-9_]/.test(token)) return false
  return ABS_OR_REL_PATH_RE.test(token) || REL_PATH_RE.test(token)
}

/** apply_patch（dsh 0.3 新工具）的补丁头行：`*** Update File: <path>` 等 */
export function extractPatchPaths(text: string): string[] {
  const paths: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/)
    if (match) paths.push(match[1])
  }
  return unique(paths)
}

/**
 * 从工具参数里提取目标路径：只认 PATH_KEYS 里声明的字段（含数组元素）。
 * 不再对 prompt / description / message / content / command 等正文做路径正则扫描。
 * 例外：apply_patch（dsh 0.3）把目标路径写在补丁头 `*** Update File:` 里。
 */
export function extractTargetPaths(value: unknown): string[] {
  const paths: string[] = []
  const visit = (current: unknown, key?: string): void => {
    if (typeof current === 'string') {
      if (key !== undefined && PATH_KEYS.has(key)) paths.push(current)
      else if ((key === 'input' || key === 'patch') && current.includes('*** Begin Patch')) paths.push(...extractPatchPaths(current))
      return
    }
    if (Array.isArray(current)) {
      current.forEach((item) => visit(item, key))
      return
    }
    if (typeof current === 'object' && current !== null) {
      Object.entries(current).forEach(([entryKey, item]) => visit(item, entryKey))
    }
  }
  visit(value)
  return unique(paths)
}

/** 把文本切成 token：引号内空格不切；顺带剥掉首尾中文标点 */
function tokenize(text: string, operators = false): string[] {
  // 中文标点当分隔符（「请修改 src/app.ts，并使用 bash」里的逗号不能粘在路径上）
  const normalized = text.replace(/[，。；：、！？（）【】「」《》]/g, ' ')
  const pattern = operators
    ? /(?:[^\s'";|&<>()]|'[^']*'|"[^"]*")+/g
    : /(?:[^\s'"]|'[^']*'|"[^"]*")+/g
  const tokens = normalized.match(pattern) ?? []
  return tokens.map((token) =>
    token
      .replace(/^['"]|['"]$/g, '')
      .replace(/[，。；：、,;:]+$/g, '')
      .replace(/^[（(]+|[）)]+$/g, ''),
  )
}

/** 从 --flag=/path、-I/usr/include、KEY=/path 这类 token 里取出等号/参数后的值 */
function optionValue(token: string): string {
  const eq = token.indexOf('=')
  if (eq > 0) return token.slice(eq + 1)
  const shortFlag = token.match(/^-[IL](.+)$/)
  if (shortFlag) return shortFlag[1]
  return token
}

/**
 * 从自然语言（用户 brief / 需求描述）里提取路径。
 * 只认整 token 像路径的形态，相对路径保留原样（由调用方按 cwd resolve）。
 */
export function extractPathsFromText(text: string): string[] {
  const paths: string[] = []
  for (const token of tokenize(text)) {
    if (!token.includes('/')) continue
    const candidate = optionValue(token)
    if (looksLikePath(candidate)) paths.push(candidate)
  }
  return unique(paths)
}

/** 剥掉 heredoc 正文（<<EOF ... EOF），避免把脚本内容当命令参数扫描 */
export function stripHeredocs(command: string): string {
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  let delimiter: string | null = null
  for (const line of lines) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null
      continue
    }
    kept.push(line)
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    if (match) delimiter = match[1]
  }
  return kept.join('\n')
}

/**
 * 从 shell 命令里按 token 抽取路径：
 * - 只认整 token 是路径（/x、./x、../x、~/x、带 `/` 的相对路径、glob）；
 * - 跳过 /dev/null、/dev/std*、/proc/self/*、fd 重定向；
 * - heredoc 正文不扫。
 */
export function extractShellPaths(command: string): string[] {
  const paths: string[] = []
  for (const token of tokenize(stripHeredocs(command), true)) {
    if (!token) continue
    if (token === '..' || token === '~' || token === '/') { paths.push(token); continue }
    if (!token.includes('/')) continue
    const candidate = optionValue(token)
    if (looksLikePath(candidate)) paths.push(candidate)
  }
  return unique(paths)
}

/** shell 命令是否只读：去掉无害重定向后，没有删除/复制/改文件/写文件动作 */
export function isReadOnlyShellCommand(command: string): boolean {
  const stripped = command
    .replace(/\d?>>?\s*\/dev\/null/g, ' ')
    .replace(/\d?>&\d/g, ' ')
    .replace(/&>/g, ' ')
  if (/(?:^|[;&|(]\s*)(?:rm|mv|cp|tee|chmod|chown|mkdir|touch|ln|dd|truncate|install|patch)\b/.test(stripped)) return false
  if (/\bsed\s+(?:-[A-Za-z]*i|--in-place)/.test(stripped)) return false
  if (/(?:^|\s)>>?\s*\S/.test(stripped)) return false
  return true
}

/** 目标路径是否落在允许列表（支持 glob 目标与 /** 后缀的允许项） */
export function isPathAllowed(path: string, allowedPaths: readonly string[], cwd = process.cwd()): boolean {
  const target = resolve(cwd, path)
  const wildcard = target.search(/[*?[]/)
  const literalPrefix = wildcard === -1 ? target : target.slice(0, wildcard)
  return allowedPaths.some((allowed) => {
    const root = resolve(cwd, allowed.replace(/\/\*\*?$/, '') || sep)
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`
    if (target === root || target.startsWith(rootPrefix)) return true
    if (wildcard !== -1) {
      // glob 目标：按第一个通配符之前的目录前缀判断
      const dirPrefix = literalPrefix.endsWith(sep)
        ? literalPrefix
        : literalPrefix.slice(0, literalPrefix.lastIndexOf(sep) + 1)
      return dirPrefix === rootPrefix || dirPrefix.startsWith(rootPrefix)
    }
    return false
  })
}

/** 临时目录（/tmp）：读写都放行，agent 常把构建日志写在这里 */
const SCRATCH_PREFIXES = ['/tmp']

export function isScratchPath(path: string, cwd = process.cwd()): boolean {
  const target = resolve(cwd, path)
  return SCRATCH_PREFIXES.some((prefix) => target === prefix || target.startsWith(`${prefix}/`))
}

/** 只读系统路径（/usr、/opt、/lib 等）判断 */
export function isSystemReadablePath(path: string, cwd = process.cwd()): boolean {
  const target = resolve(cwd, path)
  return SYSTEM_READ_PREFIXES.some((prefix) => target === prefix || target.startsWith(`${prefix}/`))
}
