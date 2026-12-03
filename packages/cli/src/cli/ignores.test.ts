import { describe, it, expect } from 'vitest'
import { buildIgnoreMatcher } from './ignores'

const d = (file: string, line: number, ruleId?: string) => ({
  file,
  line,
  ruleId,
})

describe('buildIgnoreMatcher — exact (file, line[, ruleId]) matching', () => {
  it('an unscoped directive suppresses every rule on its block', () => {
    const isIgnored = buildIgnoreMatcher([d('tf/main.tf', 3)])
    expect(isIgnored('tf/main.tf', 3, 'rule-1')).toBe(true)
    expect(isIgnored('tf/main.tf', 3, 'rule-2')).toBe(true)
  })

  it('a rule-scoped directive suppresses only that rule', () => {
    const isIgnored = buildIgnoreMatcher([d('tf/main.tf', 3, 'no-ssh')])
    expect(isIgnored('tf/main.tf', 3, 'no-ssh')).toBe(true)
    expect(isIgnored('tf/main.tf', 3, 'other')).toBe(false)
  })

  it('does not match another line or another file', () => {
    const isIgnored = buildIgnoreMatcher([d('tf/main.tf', 3)])
    expect(isIgnored('tf/main.tf', 4, 'r')).toBe(false)
    expect(isIgnored('tf/other.tf', 3, 'r')).toBe(false)
  })

  it('a file name containing the key separators cannot collide', () => {
    const isIgnored = buildIgnoreMatcher([d('a::3', 4, 'x')])
    expect(isIgnored('a', 3, '4::x')).toBe(false)
    expect(isIgnored('a::3', 4, 'x')).toBe(true)
  })

  it('a module-instance trace matches only that exact trace', () => {
    const a = 'env/prd › modules/sg/main.tf (a)'
    const b = 'env/prd › modules/sg/main.tf (b)'
    const isIgnored = buildIgnoreMatcher([d(a, 2)])
    expect(isIgnored(a, 2, 'r')).toBe(true)
    expect(isIgnored(b, 2, 'r')).toBe(false)
  })

  it('a finding trace is never PARSED back into another file (label forgery)', () => {
    // The directive belongs to modules/victim/main.tf; a finding in another
    // module whose label imitates that path must not borrow it.
    const isIgnored = buildIgnoreMatcher([
      d('modules/victim/main.tf', 2, 'no-ssh'),
      d('env/prd › modules/victim/main.tf (victim)', 2, 'no-ssh'),
    ])
    expect(
      isIgnored(
        'env/prd › modules/sg/main.tf (a › modules/victim/main.tf (z)',
        2,
        'no-ssh',
      ),
    ).toBe(false)
    // …and a directory name that looks like `<x>.tf (` does not collide either.
    expect(isIgnored('modules/victim.tf (x)/main.tf (a)', 2, 'no-ssh')).toBe(
      false,
    )
  })
})
