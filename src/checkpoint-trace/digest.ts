import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export type DigestMethod = 'git' | 'paths-mtime'

export interface WorkspaceDigest {
  digest: string
  digestMethod: DigestMethod
}

export interface WorkspaceState extends WorkspaceDigest {
  changedPaths: string[]
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

const GIT_OPTIONS = { encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] }

/**
 * 一次 git 调用同时拿到 digest 与变更路径（旧版每个 checkpoint 要跑 git diff + git rev-parse + git status 三个子进程）。
 */
export function readWorkspaceState(cwd: string): WorkspaceState {
  try {
    const status = execFileSync('git', ['status', '--porcelain=v1', '--branch'], { cwd, ...GIT_OPTIONS }).trim()
    const changedPaths = status
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('##'))
      .map((line) => line.slice(3).trim().split(' -> ').pop() ?? '')
      .filter(Boolean)
    return { digest: sha256(status || 'clean'), digestMethod: 'git', changedPaths }
  } catch {
    return { digest: sha256(cwd), digestMethod: 'paths-mtime', changedPaths: [] }
  }
}

export function resolveWorkspaceDigest(cwd: string, changedPaths: readonly string[] = []): WorkspaceDigest {
  try {
    const status = execFileSync('git', ['status', '--porcelain=v1', '--branch'], { cwd, ...GIT_OPTIONS }).trim()
    return { digest: sha256(status || 'clean'), digestMethod: 'git' }
  } catch {
    const entries = changedPaths.map((path) => {
      try {
        return `${path}:${statSync(join(cwd, path)).mtimeMs}`
      } catch {
        return path
      }
    })
    return { digest: sha256([cwd, ...entries].join('\n')), digestMethod: 'paths-mtime' }
  }
}
