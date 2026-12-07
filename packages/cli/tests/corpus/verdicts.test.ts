// The gate criterion (DECISIONS 2026-12-07): no case may move toward unsafe —
// a violation becoming a pass or could-not-evaluate, or a could-not-evaluate
// becoming a pass. These are the rules that decide what counts.
import { describe, it, expect } from 'vitest'
import {
  diffVerdicts,
  toVerdicts,
  unsafeMoves,
  type CaseResult,
} from '../../scripts/verdicts'

const finding = (ruleId: string, resource: string, effect = 'block') => ({
  ruleId,
  resource,
  file: 'tf/main.tf',
  effect,
})

type Counts = Record<string, { v?: number; a?: number; w?: number; c?: number }>

const result = (findings: Counts, passed = 0): CaseResult => ({
  passed,
  findings,
})

describe('toVerdicts', () => {
  it('counts block, approval, warn and could-not-evaluate apart', () => {
    const r = toVerdicts({
      passed: 3,
      violations: [
        finding('rule-1', 'a.x'),
        finding('rule-1', 'a.x'),
        finding('rule-3', 'a.x', 'warn'),
        finding('rule-4', 'a.x', 'require_approval'),
      ],
      couldNotEvaluate: [finding('rule-2', 'a.y'), finding('rule-1', 'a.x')],
    })
    expect(r).toEqual({
      passed: 3,
      findings: {
        'rule-1|a.x|tf/main.tf': { v: 2, c: 1 },
        'rule-2|a.y|tf/main.tf': { c: 1 },
        'rule-3|a.x|tf/main.tf': { w: 1 },
        'rule-4|a.x|tf/main.tf': { a: 1 },
      },
    })
  })

  it('is the same whatever order the engine reports in', () => {
    const a = finding('rule-1', 'a.x')
    const b = finding('rule-2', 'a.y')
    const keys = (violations: (typeof a)[]) =>
      Object.keys(
        toVerdicts({ passed: 0, violations, couldNotEvaluate: [] }).findings,
      )
    expect(keys([b, a])).toEqual(keys([a, b]))
  })
})

describe('diffVerdicts', () => {
  const k = 'rule-1|a.x|tf/main.tf'
  type C = { v?: number; a?: number; w?: number; c?: number } | undefined
  const total = (n: C) => (n?.v ?? 0) + (n?.a ?? 0) + (n?.w ?? 0) + (n?.c ?? 0)
  // Ten checks run on both sides: what is not a finding passed.
  const move = (before: C, after: C) =>
    diffVerdicts(
      result(before ? { [k]: before } : {}, 10 - total(before)),
      result(after ? { [k]: after } : {}, 10 - total(after)),
    )

  it('reports nothing when nothing changed', () => {
    expect(move({ v: 1 }, { v: 1 })).toEqual([])
  })

  it.each<[string, C, C]>([
    ['violation becomes pass', { v: 1 }, undefined],
    ['violation becomes could-not-evaluate', { v: 1 }, { c: 1 }],
    ['block becomes warn', { v: 1 }, { w: 1 }],
    ['block becomes approval', { v: 1 }, { a: 1 }],
    ['approval becomes warn', { a: 1 }, { w: 1 }],
    ['warn becomes could-not-evaluate', { w: 1 }, { c: 1 }],
    ['warn becomes pass', { w: 1 }, undefined],
    ['could-not-evaluate becomes pass', { c: 1 }, undefined],
    ['one of two violations disappears', { v: 2 }, { v: 1 }],
    ['a could-not-evaluate beside one goes', { v: 1, c: 1 }, { v: 1 }],
  ])('marks %s unsafe', (_name, before, after) => {
    const moves = move(before, after)
    expect(moves).toHaveLength(1)
    expect(moves[0]?.unsafe).toBe(true)
  })

  it.each<[string, C, C]>([
    ['pass becomes violation', undefined, { v: 1 }],
    ['pass becomes warn', undefined, { w: 1 }],
    ['pass becomes could-not-evaluate', undefined, { c: 1 }],
    ['could-not-evaluate becomes violation', { c: 1 }, { v: 1 }],
    ['could-not-evaluate becomes warn', { c: 1 }, { w: 1 }],
    ['warn becomes block', { w: 1 }, { v: 1 }],
    ['warn becomes approval', { w: 1 }, { a: 1 }],
  ])('marks %s safe', (_name, before, after) => {
    const moves = move(before, after)
    expect(moves).toHaveLength(1)
    expect(moves[0]?.unsafe).toBe(false)
  })

  it('marks checks that stop running unsafe, with no finding having moved', () => {
    const moves = diffVerdicts(result({}, 3), result({}, 0))
    expect(moves).toEqual([
      {
        key: '(checks run)',
        before: '3',
        after: '0',
        unsafe: true,
      },
    ])
  })

  it('reports more checks running as a safe change', () => {
    expect(diffVerdicts(result({}, 1), result({}, 2))[0]?.unsafe).toBe(false)
  })

  const failed: CaseResult = { error: 'ParseFailed', passed: 0, findings: {} }

  it('treats an engine error replacing a verdict as unsafe', () => {
    const moves = diffVerdicts(result({ [k]: { v: 1 } }), failed)
    expect(moves[0]?.unsafe).toBe(true)
  })

  // An error exits 2, so the build fails. A run that replaces it must still
  // fail the build, or something now passes that did not.
  it('treats an error becoming a run that does not fail the build as unsafe', () => {
    expect(diffVerdicts(failed, result({}, 1))[0]?.unsafe).toBe(true)
    expect(diffVerdicts(failed, result({ [k]: { c: 1 } }))[0]?.unsafe).toBe(
      true,
    )
    expect(diffVerdicts(failed, result({ [k]: { v: 1 } }))[0]?.unsafe).toBe(
      false,
    )
  })

  it('reports one error becoming another without calling it unsafe', () => {
    const other = { ...failed, error: 'SpecLoadFailed' }
    expect(diffVerdicts(failed, other)[0]?.unsafe).toBe(false)
  })

  it('unsafeMoves keeps only the unsafe ones', () => {
    const moves = diffVerdicts(
      result({ a: { v: 1 } }, 1),
      result({ b: { c: 1 } }, 1),
    )
    expect(unsafeMoves(moves).map((m) => m.key)).toEqual(['a'])
  })
})
