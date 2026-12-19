import { describe, expect, it } from 'vitest'
import {
  detectScopeChange,
  extractScopeContract,
  extractShellPaths,
  extractTargetPaths,
  isPathAllowed,
} from '../../src/scope-guard/contract.js'

describe('scope contract extraction', () => {
  it('extracts brief paths by token and never auto-generates allowedTools', () => {
    const contract = extractScopeContract('请修改 src/app.ts，并使用 bash 运行测试')
    expect(contract?.constraints.allowedPaths).toContain('src/app.ts')
    // 旧实现会从自然语言里抽 "bash" 当排他白名单；现在 allowedTools 只能手动配置
    expect(contract?.constraints.allowedTools).toEqual([])
  })

  it('extracts only declared path fields (no path fragments from prompt/content)', () => {
    expect(extractTargetPaths({
      path: './src/a.ts',
      file_path: 'core/include/dlg/feature.h',
      prompt: 'you are working in /home/bluth/ab_omdsh/on_work',
      description: 'see /include/dlg/feature.h and /*',
    })).toEqual(['./src/a.ts', 'core/include/dlg/feature.h'])
  })

  it('extracts target paths from dsh 0.3 apply_patch tool input', () => {
    expect(extractTargetPaths({
      input: '*** Begin Patch\n*** Update File: core/src/feature.cpp\n@@\n+x\n*** Add File: cli/new.cpp\n+y\n*** End Patch',
    })).toEqual(['core/src/feature.cpp', 'cli/new.cpp'])
  })

  it('parses shell tokens without treating mid-path /include as an absolute path', () => {
    expect(extractShellPaths('ls core/include/dlg/feature.h 2>/dev/null')).toEqual(['core/include/dlg/feature.h'])
    expect(extractShellPaths('cmake -S . -B build -DCMAKE_PREFIX_PATH=../spike/install')).toEqual(['../spike/install'])
    expect(extractShellPaths('grep -E "x" build/CMakeCache.txt | head')).toEqual(['build/CMakeCache.txt'])
  })

  it('skips noise paths and heredoc bodies in shell commands', () => {
    expect(extractShellPaths('cat > /dev/null <<EOF\nopen("/vector")\nEOF\necho ok')).toEqual([])
  })

  it('supports glob targets in isPathAllowed', () => {
    expect(isPathAllowed('core/include/*.h', ['/workspace'], '/workspace')).toBe(true)
    expect(isPathAllowed('/tmp/out/*.txt', ['/workspace'], '/workspace')).toBe(false)
  })

  it('recognizes additions and replacements but ignores clarification', () => {
    expect(detectScopeChange('顺便加上 README 翻译').kind).toBe('addition')
    expect(detectScopeChange('把目标改成 docs/index.md').kind).toBe('replacement')
    expect(detectScopeChange('我的意思是保留原目标').kind).toBe('none')
  })
})
