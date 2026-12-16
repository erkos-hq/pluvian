import { describe, it, expect } from 'vitest'
import { applyWaivers, buildWaiverFinder } from './ignores'
import type { CheckReport, Unevaluable, Violation } from '../engine/evaluate'
import { Effect } from '../vocabulary'

const d = (file: string, line: number, ruleId?: string, reason?: string) => ({
  file,
  line,
  ruleId,
  reason,
})

describe('buildWaiverFinder — exact (file, line[, ruleId]) matching', () => {
  it('an unscoped directive suppresses every rule on its block', () => {
    const waiverOf = buildWaiverFinder([d('tf/main.tf', 3)])
    expect(waiverOf('tf/main.tf', 3, 'rule-1')).toBeDefined()
    expect(waiverOf('tf/main.tf', 3, 'rule-2')).toBeDefined()
  })

  it('a rule-scoped directive suppresses only that rule', () => {
    const waiverOf = buildWaiverFinder([d('tf/main.tf', 3, 'no-ssh')])
    expect(waiverOf('tf/main.tf', 3, 'no-ssh')).toBeDefined()
    expect(waiverOf('tf/main.tf', 3, 'other')).toBeUndefined()
  })

  it('does not match another line or another file', () => {
    const waiverOf = buildWaiverFinder([d('tf/main.tf', 3)])
    expect(waiverOf('tf/main.tf', 4, 'r')).toBeUndefined()
    expect(waiverOf('tf/other.tf', 3, 'r')).toBeUndefined()
  })

  it('a file name containing the key separators cannot collide', () => {
    const waiverOf = buildWaiverFinder([d('a::3', 4, 'x')])
    expect(waiverOf('a', 3, '4::x')).toBeUndefined()
    expect(waiverOf('a::3', 4, 'x')).toBeDefined()
  })

  it('a module-instance trace matches only that exact trace', () => {
    const a = 'env/prd › modules/sg/main.tf (a)'
    const b = 'env/prd › modules/sg/main.tf (b)'
    const waiverOf = buildWaiverFinder([d(a, 2)])
    expect(waiverOf(a, 2, 'r')).toBeDefined()
    expect(waiverOf(b, 2, 'r')).toBeUndefined()
  })

  it('a finding trace is never PARSED back into another file (label forgery)', () => {
    // The directive belongs to modules/victim/main.tf; a finding in another
    // module whose label imitates that path must not borrow it.
    const waiverOf = buildWaiverFinder([
      d('modules/victim/main.tf', 2, 'no-ssh'),
      d('env/prd › modules/victim/main.tf (victim)', 2, 'no-ssh'),
    ])
    expect(
      waiverOf(
        'env/prd › modules/sg/main.tf (a › modules/victim/main.tf (z)',
        2,
        'no-ssh',
      ),
    ).toBeUndefined()
    // …and a directory name that looks like `<x>.tf (` does not collide either.
    expect(
      waiverOf('modules/victim.tf (x)/main.tf (a)', 2, 'no-ssh'),
    ).toBeUndefined()
  })
})

describe('buildWaiverFinder — the comment that is shown for a finding', () => {
  const shown = (...comments: [ruleId?: string, reason?: string][]) =>
    buildWaiverFinder(
      comments.map(([ruleId, reason]) => d('main.tf', 3, ruleId, reason)),
    )('main.tf', 3, 'no-ssh')

  it('has the rule it names, if it names one, and its reason', () => {
    expect(shown(['no-ssh', 'bastion'])).toEqual({
      ruleId: 'no-ssh',
      reason: 'bastion',
    })
    expect(shown([undefined, 'legacy'])).toEqual({ reason: 'legacy' })
    expect(shown([undefined, undefined])).toEqual({})
  })

  it('is the one that names the rule, before one for every rule', () => {
    expect(shown([undefined, 'legacy'], ['no-ssh', 'bastion'])).toEqual({
      ruleId: 'no-ssh',
      reason: 'bastion',
    })
  })

  it('is one with a reason, if any of them has one', () => {
    expect(shown(['no-ssh'], ['no-ssh', 'bastion'])).toEqual({
      ruleId: 'no-ssh',
      reason: 'bastion',
    })
    expect(shown(['no-ssh', 'bastion'], ['no-ssh'])).toEqual({
      ruleId: 'no-ssh',
      reason: 'bastion',
    })
    expect(shown(['no-ssh'], [undefined, 'legacy'])).toEqual({
      reason: 'legacy',
    })
  })

  it('names the rule if none of them has a reason', () => {
    expect(shown([undefined], ['no-ssh'])).toEqual({ ruleId: 'no-ssh' })
  })

  it('is never one that names another rule', () => {
    expect(shown(['other', 'why'], [undefined, undefined])).toEqual({})
    expect(shown(['other', 'why'])).toBeUndefined()
  })
})

describe('applyWaivers — what counts, and what is waived', () => {
  const violation = (line: number, over: Partial<Violation> = {}) => ({
    ruleId: 'no-ssh',
    message: 'no open SSH',
    effect: Effect.Block,
    resource: `aws_security_group.s${line}`,
    file: 'main.tf',
    line,
    detail: 'port 22 open to 0.0.0.0/0',
    ...over,
  })
  const unknown = (line: number): Unevaluable => ({
    ruleId: 'no-ssh',
    resource: `aws_security_group.s${line}`,
    file: 'main.tf',
    line,
    reason: 'unresolved var',
  })
  const report: CheckReport = {
    violations: [violation(1), violation(5), violation(9)],
    passed: 4,
    couldNotEvaluate: [unknown(13), unknown(17)],
    ungoverned: [{ type: 'aws_x', name: 'y', file: 'main.tf', line: 1 }],
    waived: [],
  }

  it('takes a waived finding off its list and keeps all it says, with the comment', () => {
    const out = applyWaivers(report, [
      d('main.tf', 5, 'no-ssh', 'bastion'),
      d('main.tf', 17),
    ])
    expect(out).toEqual({
      ...report,
      violations: [violation(1), violation(9)],
      couldNotEvaluate: [unknown(13)],
      waived: [
        {
          kind: 'violation',
          ...violation(5),
          waiver: { ruleId: 'no-ssh', reason: 'bastion' },
        },
        // Why it could not be evaluated is not why it was waived.
        { kind: 'couldNotEvaluate', ...unknown(17), waiver: {} },
      ],
    })
  })

  it('changes nothing without a comment, or with one that waives nothing', () => {
    expect(applyWaivers(report, [])).toEqual(report)
    expect(applyWaivers(report, [d('main.tf', 2), d('b.tf', 1)])).toEqual(
      report,
    )
    expect(applyWaivers(report, [d('main.tf', 1, 'no-shh')])).toEqual(report)
  })

  it('does not take a type that pluvian does not know off its list', () => {
    expect(
      applyWaivers({ ...report, violations: [], couldNotEvaluate: [] }, [
        d('main.tf', 1),
      ]),
    ).toMatchObject({ ungoverned: report.ungoverned, waived: [] })
  })
})
