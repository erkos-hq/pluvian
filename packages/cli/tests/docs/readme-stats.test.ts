// The README's headline numbers are GENERATED (`npm run gen-docs`) and guarded
// (`npm run check-docs`, CI). The hand-written block had stopped matching the
// code: the package was at 2.4.4 while the README still said v2.0.0, "~3,200
// resource types" (the vocabulary has about a third of that) and 801 tests.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { PRESETS } from '../../scripts/presets'
import {
  STATS_END,
  STATS_START,
  computeStats,
  countUnionMembers,
  formatStats,
  replaceStats,
} from '../../scripts/readme-stats'

const repoRoot = join(__dirname, '..', '..', '..', '..')

describe('countUnionMembers — the Condition union is the authoritative catalog', () => {
  it('counts the members of a union type alias', () => {
    const src = `type A = | { kind: 'a' } | { kind: 'b'; x: { y: 1 } } | { kind: 'c' }`
    expect(countUnionMembers(src, 'A')).toBe(3)
  })

  it('counts a single-member alias as one, and ignores other aliases', () => {
    const src = `type A = { k: 1 }\ntype B = { k: 2 } | { k: 3 }`
    expect(countUnionMembers(src, 'A')).toBe(1)
    expect(countUnionMembers(src, 'B')).toBe(2)
  })

  // The count is the number of top-level members. A member that is not an
  // object type (a parenthesised group, a reference to another union, a plain
  // literal) would be counted as ONE whatever it hides, so it must fail loudly
  // instead of understating the catalog.
  it.each([
    ['a parenthesised group', `type A = { k: 1 } | ({ k: 2 } | { k: 3 })`],
    ['a reference to another union', `type A = B | { k: 3 }`],
    ['a parenthesised whole alias', `type A = ({ k: 1 } | { k: 2 })`],
    ['a non-object alias', `type A = 1 | 2`],
    ['an intersection', `type A = { k: 1 } & { j: 2 }`],
  ])('refuses %s rather than undercount it', (_name, src) => {
    expect(() => countUnionMembers(src, 'A')).toThrow(/A/)
  })

  it('fails loudly when the type is not there (a rename must not read as zero)', () => {
    expect(() => countUnionMembers('type A = 1 | 2', 'Condition')).toThrow(
      /Condition/,
    )
  })
})

describe('formatStats', () => {
  const stats = { rules: 144, presets: 8, conditions: 44, resourceTypes: 3260 }

  it('states the generated counts, with resource types rounded down to the hundred', () => {
    const text = formatStats(stats)
    expect(text).toContain('144 rules')
    expect(text).toContain('8 presets')
    expect(text).toContain('44 rule conditions')
    expect(text).toContain('3,200+ resource types')
  })

  it('carries no version and no test count — they were the first things to rot', () => {
    const text = formatStats(stats)
    expect(text).not.toMatch(/v\d+\.\d+/)
    expect(text).not.toMatch(/tests?\b/i)
  })

  it('is one line, so it can sit inside a blockquote', () => {
    expect(formatStats(stats)).not.toContain('\n')
  })
})

describe('replaceStats', () => {
  const stats = { rules: 1, presets: 2, conditions: 3, resourceTypes: 400 }
  const doc = (inner: string) =>
    `before\n> ${STATS_START}${inner}${STATS_END} · after\nend\n`

  it('replaces only what sits between the markers', () => {
    const out = replaceStats(doc('OLD'), stats)
    expect(out).toBe(doc(formatStats(stats)))
  })

  it('is idempotent', () => {
    const once = replaceStats(doc('OLD'), stats)
    expect(replaceStats(once, stats)).toBe(once)
  })

  it.each([
    ['no start marker', `x ${STATS_END}`],
    ['no end marker', `${STATS_START} x`],
    ['two blocks', `${STATS_START}a${STATS_END} ${STATS_START}b${STATS_END}`],
    ['end before start', `${STATS_END}a${STATS_START}`],
  ])(
    'refuses a README with %s (a missing block must fail, not pass silently)',
    (_name, text) => {
      expect(() => replaceStats(text, stats)).toThrow(/stats/i)
    },
  )
})

describe('the committed READMEs carry the generated numbers', () => {
  const expected = formatStats(computeStats())

  // A line that BEGINS with `<!--` and also holds `-->` is a raw HTML block to
  // the end of the line: GitHub and npm then show the `**` literally and Prettier
  // rewrites the blockquote. The markers must sit inside running text.
  it.each(['README.md', 'packages/cli/README.md'])(
    '%s: the stats line starts with text, not with the HTML comment',
    (file) => {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      const line = text.split('\n').find((l) => l.includes(STATS_START))
      expect(line).toBeDefined()
      expect(line?.replace(/^>\s*/, '').startsWith('<!--')).toBe(false)
    },
  )

  it.each(['README.md', 'packages/cli/README.md'])(
    '%s: the stats block equals what gen-docs would write',
    (file) => {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      const from = text.indexOf(STATS_START) + STATS_START.length
      const to = text.indexOf(STATS_END)
      expect(from).toBeGreaterThan(STATS_START.length - 1)
      expect(text.slice(from, to)).toBe(expected)
    },
  )

  it('computeStats reads real code: every preset, 40+ conditions, 1000+ resource types', () => {
    const s = computeStats()
    expect(s.presets).toBe(PRESETS.length)
    expect(s.presets).toBeGreaterThanOrEqual(8)
    expect(s.rules).toBeGreaterThan(100)
    expect(s.conditions).toBeGreaterThan(40)
    expect(s.resourceTypes).toBeGreaterThan(1000)
  })
})
