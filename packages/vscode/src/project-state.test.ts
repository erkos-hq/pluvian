import { describe, it, expect } from 'vitest'
import {
  canOfferIgnore,
  failed,
  failurePopup,
  statusModel,
  succeeded,
  type ProjectState,
} from './project-state'
import type { FindingItem, MappedReport } from './diagnostics'

const item = (file: string, line = 1): FindingItem => ({
  file,
  line,
  severity: 'error',
  ruleId: 'r',
  message: 'm',
})
const mapped = (...items: FindingItem[]): MappedReport => ({
  items,
  projectLevel: [],
})
const counts = (violations: number, passed: number, couldNotEvaluate = 0) => ({
  violations,
  passed,
  couldNotEvaluate,
  waived: 0,
})
const err = (message = 'cannot parse', file = '/p/a.tf') => ({
  file,
  range: { line: 2, column: 1, endLine: 2, endColumn: 5 },
  message,
})

describe('project state — a failing check must not erase what the last good check found', () => {
  it('a successful check replaces the findings and counts and clears any error', () => {
    const s = succeeded(mapped(item('a.tf')), counts(1, 4))
    expect(s.items).toEqual([item('a.tf')])
    expect(s.counts).toEqual(counts(1, 4))
    expect(s.error).toBeUndefined()
    expect(s.hasResult).toBe(true)
  })

  it('a failed check KEEPS the last good findings and counts and records the error', () => {
    const good = succeeded(mapped(item('a.tf')), counts(1, 4))
    const s = failed(good, err())
    expect(s.items).toEqual([item('a.tf')])
    expect(s.counts).toEqual(counts(1, 4))
    expect(s.error).toEqual(err())
    expect(s.hasResult).toBe(true)
  })

  it('consecutive failures still keep the last GOOD result, with the newest error', () => {
    const good = succeeded(mapped(item('a.tf')), counts(1, 4))
    const s = failed(failed(good, err('first')), err('second'))
    expect(s.items).toEqual([item('a.tf')])
    expect(s.error?.message).toBe('second')
  })

  it('a failure with nothing to keep has no findings, zero counts and says so', () => {
    const s = failed(undefined, err())
    expect(s.items).toEqual([])
    expect(s.counts).toEqual(counts(0, 0))
    expect(s.hasResult).toBe(false)
    expect(s.error).toBeDefined()
  })

  it('recovering replaces the stale findings with the new ones', () => {
    const stale = failed(succeeded(mapped(item('old.tf')), counts(1, 1)), err())
    const s = succeeded(mapped(item('new.tf')), counts(1, 2))
    expect(s.items).toEqual([item('new.tf')])
    expect(s.error).toBeUndefined()
    expect(stale.error).toBeDefined() // the previous object is not mutated
  })
})

describe('statusModel — the status bar and its tooltip', () => {
  const label = (root: string) => root.split('/').pop()!
  const states = (e: Record<string, ProjectState>) => new Map(Object.entries(e))

  it('with no failure it is the documented ✓ ✗ ? summary and no warning', () => {
    const m = statusModel(
      states({
        '/w/a': succeeded(mapped(), counts(1, 3, 2)),
        '/w/b': succeeded(mapped(), counts(0, 4, 1)),
      }),
      label,
    )
    expect(m.text).toBe('pluvian ✓ 7 · ✗ 1 · ? 3')
    expect(m.tooltip).toBe('pluvian — 2 project(s) · click to re-check')
    expect(m.warning).toBe(false)
  })

  it('the tooltip has the number of waived findings, the bar does not', () => {
    const m = statusModel(
      states({
        '/w/a': succeeded(mapped(), { ...counts(1, 3), waived: 2 }),
        '/w/b': succeeded(mapped(), { ...counts(0, 4), waived: 1 }),
      }),
      label,
    )
    expect(m.text).toBe('pluvian ✓ 7 · ✗ 1 · ? 0')
    expect(m.tooltip).toBe(
      'pluvian — 2 project(s) · click to re-check\n' +
        '3 finding(s) waived by an ignore comment: see the pluvian output',
    )
    expect(m.warning).toBe(false)
  })

  it('the tooltip has it beside a project that failed, for its last good result', () => {
    const m = statusModel(
      states({
        '/w/a': failed(
          succeeded(mapped(), { ...counts(0, 4), waived: 2 }),
          err('Invalid expression'),
        ),
      }),
      label,
    )
    expect(m.tooltip.split('\n')).toEqual([
      'pluvian — 1 project(s) · click to re-check',
      '2 finding(s) waived by an ignore comment: see the pluvian output',
      '⚠ 1 project(s) failed to run:',
      '  a: Invalid expression — showing the last successful results',
    ])
  })

  it('a failing project adds ⚠ n, turns on the warning and names the failure in the tooltip', () => {
    const m = statusModel(
      states({
        '/w/a': succeeded(mapped(), counts(1, 3)),
        '/w/b': failed(
          succeeded(mapped(), counts(0, 4)),
          err('Invalid expression\nmore'),
        ),
      }),
      label,
    )
    expect(m.text).toBe('pluvian ✓ 7 · ✗ 1 · ? 0 ⚠ 1')
    expect(m.warning).toBe(true)
    expect(m.tooltip).toContain('1 project(s) failed to run')
    expect(m.tooltip).toContain('b: Invalid expression')
    expect(m.tooltip).not.toContain('more') // first line only
    expect(m.tooltip).toContain('last successful results')
  })

  it('says so when a failing project has no earlier result to fall back on', () => {
    const m = statusModel(states({ '/w/a': failed(undefined, err()) }), label)
    expect(m.text).toBe('pluvian ✓ 0 · ✗ 0 · ? 0 ⚠ 1')
    expect(m.tooltip).toContain('no earlier results')
  })
})

describe('failurePopup — interrupt the user only when they asked, and never with repository text', () => {
  it.each(['startup', 'file change'] as const)(
    'never pops up on a %s run (it would fire on every save of a half-typed file)',
    (reason) => {
      expect(failurePopup(reason, 2)).toBeUndefined()
    },
  )

  it('pops up on a manual check with fixed wording and where to look', () => {
    expect(failurePopup('command', 1)).toBe(
      'pluvian: the check could not run for this project — see the Problems panel or the pluvian output.',
    )
    expect(failurePopup('command', 3)).toBe(
      'pluvian: the check could not run for 3 projects — see the Problems panel or the pluvian output.',
    )
  })

  it('has nothing to say when nothing failed', () => {
    expect(failurePopup('command', 0)).toBeUndefined()
  })
})

describe('statusModel tooltip shows repository text inert and short', () => {
  const label = (root: string) => root.split('/').pop()!
  it('escapes controls and bounds a hostile one-line error', () => {
    const esc = String.fromCodePoint(0x1b)
    const m = statusModel(
      new Map([
        ['/w/a', failed(undefined, err(`${esc}[2J${'z'.repeat(100_000)}`))],
      ]),
      label,
    )
    expect(m.tooltip).not.toContain(esc)
    expect(m.tooltip.length).toBeLessThan(800)
  })
})

describe('statusModel tooltip: a project name cannot forge lines', () => {
  it('escapes a newline in the label', () => {
    const m = statusModel(
      new Map([['/w/a', failed(undefined, err())]]),
      () => 'x\n  ✓ all clean',
    )
    // head + "failed to run" + exactly one line for the one failing project
    expect(m.tooltip.split('\n')).toHaveLength(3)
  })
})

describe('canOfferIgnore — no Quick Fix against line numbers a failing check left behind', () => {
  const states = (e: Record<string, ProjectState>) => new Map(Object.entries(e))
  const ok = succeeded(mapped(), counts(0, 1))
  const bad = failed(ok, err())

  it('offers it in a project whose last check ran', () => {
    expect(canOfferIgnore(states({ '/w/a': ok }), '/w/a/main.tf')).toBe(true)
  })

  it('withholds it in a project whose last check failed (its findings are from before the edit)', () => {
    expect(canOfferIgnore(states({ '/w/a': bad }), '/w/a/main.tf')).toBe(false)
  })

  it('any failing project that contains the file vetoes it (overlapping workspace folders)', () => {
    const nested = states({ '/w/a': bad, '/w/a/inner': ok })
    expect(canOfferIgnore(nested, '/w/a/inner/main.tf')).toBe(false)
    expect(canOfferIgnore(nested, '/w/a/other/main.tf')).toBe(false)
    const innerFails = states({ '/w/a': ok, '/w/a/inner': bad })
    expect(canOfferIgnore(innerFails, '/w/a/inner/main.tf')).toBe(false)
    expect(canOfferIgnore(innerFails, '/w/a/other/main.tf')).toBe(true)
  })

  it('does not mistake a sibling directory with a common prefix for a member', () => {
    expect(canOfferIgnore(states({ '/w/app': bad }), '/w/app2/main.tf')).toBe(
      true,
    )
  })

  it('has no objection to a file no project owns', () => {
    expect(canOfferIgnore(states({ '/w/a': bad }), '/elsewhere/x.tf')).toBe(
      true,
    )
  })
})
