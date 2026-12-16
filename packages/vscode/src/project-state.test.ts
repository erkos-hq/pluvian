import { describe, it, expect } from 'vitest'
import {
  canOfferIgnore,
  failed,
  failurePopup,
  pinOfFinding,
  pinPopup,
  statusModel,
  succeeded,
  type ProjectState,
} from './project-state'
import type { FindingItem, MappedReport } from './diagnostics'
import { pinNote } from './pin'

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

describe('a pin of another version', () => {
  const label = (root: string) => root.split('/').pop()!
  const states = (e: Record<string, ProjectState>) => new Map(Object.entries(e))
  const older = { pinned: '2.5.8', running: '2.7.0' }
  const newer = { pinned: '2.8.0', running: '2.7.0' }
  const pinned = (pin: typeof older | undefined, ...items: FindingItem[]) =>
    succeeded(mapped(...items), counts(items.length, 1), pin)
  const many = (n: number) =>
    new Map(Array.from({ length: n }, (_, i) => [`/w/p${i}`, pinned(older)]))

  it('is in the tooltip for as long as it is so, and not in the bar', () => {
    const m = statusModel(states({ '/w/a': pinned(older) }), label)
    expect(m.text).toBe('pluvian ✓ 1 · ✗ 0 · ? 0')
    expect(m.warning).toBe(false)
    expect(m.tooltip.split('\n')).toEqual([
      'pluvian — 1 project(s) · click to re-check',
      pinNote(older),
    ])
  })

  it('names the projects if there are several', () => {
    const m = statusModel(
      states({
        '/w/a': pinned(older),
        '/w/b': pinned(undefined),
        '/w/c': failed(undefined, err(), newer),
      }),
      label,
    )
    expect(m.tooltip.split('\n').slice(1, 4)).toEqual([
      '2 project(s) pin another version:',
      `  a: ${pinNote(older)}`,
      `  c: ${pinNote(newer)}`,
    ])
  })

  it('names the project if it is one of several', () => {
    const all = states({ '/w/a': pinned(older), '/w/b': pinned(undefined) })
    expect(statusModel(all, label).tooltip).toContain(`  a: ${pinNote(older)}`)
  })

  it('names the first ones of many', () => {
    expect(statusModel(many(5), label).tooltip).not.toContain('more')
    const { tooltip } = statusModel(many(40), label)
    expect(tooltip.split('\n')).toHaveLength(8)
    expect(tooltip).toContain('40 project(s) pin')
    expect(tooltip).toContain('and 35 more')
  })

  it('shows the name of a project inert, short and on one line', () => {
    const all = states({ '/w/a': pinned(older), '/w/b': pinned(older) })
    const forged = statusModel(all, () => 'x\n  ✓ all clean')
    expect(forged.tooltip.split('\n')).toHaveLength(4)
    const long = statusModel(all, () => 'x'.repeat(5000))
    expect(long.tooltip.length).toBeLessThan(1000)
  })

  it('goes with the findings of that project', () => {
    const all = states({
      '/w/a/env': pinned(undefined, item('main.tf', 9)),
      '/w/a': pinned(older, item('env/main.tf', 3)),
      '/w/b': pinned(newer, item('main.tf', 3)),
    })
    const at = (line: number, ruleId = 'r') => ({ line, ruleId })
    expect(pinOfFinding(all, '/w/a/env/main.tf', at(3))).toEqual(older)
    expect(pinOfFinding(all, '/w/b/main.tf', at(3))).toEqual(newer)
    // The finding is of the project in the folder, and its pin is right.
    expect(pinOfFinding(all, '/w/a/env/main.tf', at(9))).toBeUndefined()
    expect(pinOfFinding(all, '/w/a/env/main.tf', at(3, 'x'))).toBeUndefined()
    expect(pinOfFinding(all, '/w/a/other.tf', at(3))).toBeUndefined()
    // Both projects have this one.
    const both = states({
      '/w/a/env': pinned(undefined, item('main.tf', 3)),
      '/w/a': pinned(older, item('env/main.tf', 3)),
    })
    expect(pinOfFinding(both, '/w/a/env/main.tf', at(3))).toEqual(older)
  })

  describe('pinPopup', () => {
    it('comes once for a project and a pair of versions, in any order', () => {
      let shown = {}
      // As when somebody goes from one branch to another and back.
      const said = [older, newer, older, newer].map((pin) => {
        const popup = pinPopup(states({ '/w/a': pinned(pin) }), shown)
        shown = popup?.shown ?? shown
        return popup?.message
      })
      expect(said).toEqual([
        `pluvian: ${pinNote(older)}`,
        `pluvian: ${pinNote(newer)}`,
        undefined,
        undefined,
      ])
    })

    it('comes for each project, and keeps what it was shown for', () => {
      const first = pinPopup(states({ '/w/a': pinned(older) }), {})
      const second = pinPopup(states({ '/w/b': pinned(older) }), first!.shown)
      expect(second).toBeDefined()
      expect(Object.keys(second!.shown)).toEqual(['/w/a', '/w/b'])
    })

    it('says where to see which project it is, if there are several', () => {
      const one = states({ '/w/a': pinned(older), '/w/b': pinned(undefined) })
      expect(pinPopup(one, {})?.message).toMatch(/pins 2\.5\.8.*status bar/)
      const two = states({ '/w/a': pinned(older), '/w/b': pinned(newer) })
      const popup = pinPopup(two, {})
      expect(popup?.message).toMatch(/2 projects .*status bar/)
      expect(pinPopup(two, popup!.shown)).toBeUndefined()
    })

    it('says nothing if each pin is right', () => {
      const all = states({ '/w/a': pinned(undefined) })
      expect(pinPopup(all, {})).toBeUndefined()
    })

    it('keeps no text of the repository, and not without end', () => {
      const odd = { pinned: '[x](command:y)'.repeat(1000), running: '2.7.0' }
      const popup = pinPopup(states({ '/w/a': pinned(odd) }), {})
      expect(JSON.stringify(popup)).not.toContain('command:')
      let shown = {}
      const at = (i: number) =>
        states({ '/w/a': pinned({ pinned: `1.0.${i}`, running: '2.7.0' }) })
      for (let i = 0; i < 100; i++) shown = pinPopup(at(i), shown)!.shown
      expect(JSON.stringify(shown).length).toBeLessThan(2000)
      // The last ones stay.
      expect(pinPopup(at(99), shown)).toBeUndefined()
    })
  })
})
