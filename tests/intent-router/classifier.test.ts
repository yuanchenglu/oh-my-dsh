import { describe, it, expect } from 'vitest'
import { classifyIntent, keywordMatchScore } from '../../src/intent-router/classifier.js'
import { strategies } from '../../src/intent-router/strategies.js'
import { floorEffort } from '../../src/intent-router/index.js'
import { fixtures } from './fixtures.js'

describe('keywordMatchScore', () => {
  it('exact substring match returns 1.0', () => {
    expect(keywordMatchScore('重构', '帮我重构代码')).toBe(1.0)
  })
  it('non-CJK keyword without match returns 0.0', () => {
    expect(keywordMatchScore('xyz', 'hello world')).toBe(0.0)
  })
  it('short CJK without exact match returns 0.0', () => {
    expect(keywordMatchScore('重构', '重新构造')).toBe(0.0)
  })
})

describe('classifyIntent', () => {
  for (const { input, expectedIntent, minConfidence } of fixtures) {
    it(`"${input.slice(0, 20)}..." → ${expectedIntent}`, () => {
      const result = classifyIntent(input, strategies)
      expect(result.intent).toBe(expectedIntent)
      expect(result.confidence).toBeGreaterThanOrEqual(minConfidence)
    })
  }
  it('empty input returns spec_driven', () => {
    expect(classifyIntent('', strategies).intent).toBe('spec_driven')
  })
  it('confidence is in [0, 1]', () => {
    const r = classifyIntent('帮我重构这个模块', strategies)
    expect(r.confidence).toBeGreaterThanOrEqual(0)
    expect(r.confidence).toBeLessThanOrEqual(1)
  })
})

describe('intent router guards (v0.3.6)', () => {
  it('single-char keyword "改" no longer routes to simple', () => {
    const result = classifyIntent('请改动 core 模块的接口', strategies)
    expect(result.intent).not.toBe('simple')
  })

  it('multi-file / end-to-end coding requests are not classified as simple', () => {
    const result = classifyIntent('修复 bug：实现带洞多边形端到端支持，涉及 core/a.cpp core/b.cpp core/c.cpp', strategies)
    expect(result.intent).toBe('medium')
  })

  it('confidence uses margin so ambiguous inputs score below 0.5', () => {
    expect(classifyIntent('add a new endpoint to the API', strategies).confidence).toBeLessThan(0.5)
  })

  it('floorEffort keeps coding intents at medium/high', () => {
    expect(floorEffort('simple', 'auto:lowest')).toBe('medium')
    expect(floorEffort('refactor', 'low')).toBe('high')
    expect(floorEffort('research', 'low')).toBe('low')
    expect(floorEffort('architecture', 'max')).toBe('max')
  })
})
