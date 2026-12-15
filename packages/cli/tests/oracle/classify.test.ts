import { describe, expect, it } from 'vitest'
import {
  UNKNOWN,
  combine,
  instanceLabel,
  labelOf,
  provenance,
  sentinel,
  sentinelsIn,
  worldVerdict,
  withholdPass,
} from '../../scripts/oracle/classify'

const s1 = (n: number) => sentinel(1, n)
const s2 = (n: number) => sentinel(2, n)

describe('sentinel', () => {
  it('is digits between brackets that NFC and case leave alone', () => {
    expect(s1(3)).toMatch(/^⟦\d+⟧$/)
    expect(s2(3)).toMatch(/^⟪\d+⟫$/)
    for (const s of [s1(3), s2(3)]) {
      expect(s.normalize('NFC')).toBe(s)
      expect(s.toUpperCase()).toBe(s)
      expect(s.toLowerCase()).toBe(s)
    }
  })

  it('is one text for a set and a number, and another for each other', () => {
    expect(s1(3)).toBe(s1(3))
    expect(new Set([s1(3), s1(4), s2(3), s2(4)]).size).toBe(4)
  })

  // A case cannot write one it was not given, nor put a piece of one back
  // with written text and have both runs read it.
  it('differs between the sets at every position, and in length', () => {
    for (const n of [1, 2, 3, 50]) {
      const [a, b] = [s1(n), s2(n)]
      expect(a.length).not.toBe(b.length)
      for (let i = 0; i < Math.min(a.length, b.length); i++)
        expect(a[i]).not.toBe(b[i])
    }
  })
})

describe('sentinelsIn', () => {
  it('finds each sentinel the oracle gave, with its set and number', () => {
    expect(sentinelsIn(`a${s1(7)}/0${s2(9)}`)).toEqual([
      { text: s1(7), set: 1, n: 7, index: 1 },
      { text: s2(9), set: 2, n: 9, index: 1 + s1(7).length + 2 },
    ])
  })

  it('finds none in text of its shape that it did not give', () => {
    expect(sentinelsIn('⟦1000001⟧')).toEqual([])
    expect(sentinelsIn(`⟦${s1(7).slice(1, -1)}⟫`)).toEqual([])
    expect(sentinelsIn(`⟪${s1(7).slice(1)}`)).toEqual([])
  })
})

describe('provenance — one value, read in the two sentinel runs', () => {
  it('is a literal when both runs give the same text with no sentinel', () => {
    expect(provenance('S3cret', 'S3cret')).toBe('literal')
    expect(provenance(12345, 12345)).toBe('literal')
  })

  it('is a reference when the text is only sentinels', () => {
    expect(provenance(s1(1), s2(1))).toBe('reference')
    expect(provenance(`${s1(1)}${s1(2)}`, `${s2(1)}${s2(2)}`)).toBe('reference')
  })

  it('is mixed when written text sits beside a sentinel', () => {
    expect(provenance(`x-${s1(1)}`, `x-${s2(1)}`)).toBe('mixed')
  })

  it('is mixed when the runs differ with no sentinel left: a function hid it', () => {
    // md5(var.pw): the value depends on the input, but shows no sentinel.
    expect(provenance('a1b2', 'c3d4')).toBe('mixed')
  })

  it('is mixed when only part of a sentinel survives', () => {
    // substr(var.pw, 0, 4)
    expect(provenance(s1(1).slice(0, 4), s2(1).slice(0, 4))).toBe('mixed')
  })

  // "\u27e6${substr(var.pw, 1, 99)}": the input again, around written text.
  it('is mixed when written text puts a sentinel back together', () => {
    const back = (s: string) => `⟦${s.slice(1)}`
    expect(provenance(back(s1(1)), back(s2(1)))).toBe('mixed')
    // substr("${var.pw}S3cret", 0, 17): one length cannot cut both sets.
    for (const k of [s1(1).length, s2(1).length]) {
      const cut = (s: string) => `${s}S3cret`.slice(0, k)
      expect(provenance(cut(s1(1)), cut(s2(1)))).toBe('mixed')
    }
  })

  // "\u27e61000001\u27e7", or base64decode: a written password.
  it('is a literal for written text of its shape: the same in both runs', () => {
    expect(provenance('⟦1000001⟧', '⟦1000001⟧')).toBe('literal')
    expect(provenance(['⟦1⟧'], ['⟦1⟧'])).toBe('literal')
  })

  it('is mixed for written text of its shape beside a sentinel', () => {
    expect(provenance(`⟦1⟧${s1(1)}`, `⟦1⟧${s2(1)}`)).toBe('mixed')
  })

  it('is unset for null in both runs, mixed when only one is null', () => {
    expect(provenance(null, null)).toBe('unset')
    expect(provenance(null, 'x')).toBe('mixed')
  })

  it('is unknown when either run does not know the value', () => {
    expect(provenance(UNKNOWN, 'x')).toBe('unknown')
    expect(provenance('x', UNKNOWN)).toBe('unknown')
  })

  it('compares lists and objects whole', () => {
    expect(provenance(['a', 'b'], ['a', 'b'])).toBe('literal')
    expect(provenance([s1(1)], [s2(1)])).toBe('mixed')
  })
})

describe('worldVerdict — one instance in one world', () => {
  it('is a violation when any leaf is a literal, even beside an unknown one', () => {
    expect(worldVerdict(['reference', 'literal', 'unknown'])).toBe('V')
  })

  it('is could-not-evaluate for a mixed leaf, a pass for references and unset ones', () => {
    expect(worldVerdict(['mixed', 'reference'])).toBe('C')
    expect(worldVerdict(['reference', 'unset'])).toBe('P')
    expect(worldVerdict([])).toBe('P')
  })

  it('is not known when a leaf is unknown and none is a literal', () => {
    expect(worldVerdict(['reference', 'unknown'])).toBe('?')
  })
})

describe('instanceLabel — one instance across worlds', () => {
  it('keeps a verdict every world agrees on', () => {
    expect(instanceLabel(['V', 'V'])).toEqual(['V'])
    expect(instanceLabel(['P'])).toEqual(['P'])
    expect(instanceLabel(['C', 'C'])).toEqual(['C'])
  })

  it('takes a literal in some world as "may be a constant": V or C', () => {
    expect(instanceLabel(['V', 'P'])).toEqual(['C', 'V'])
    expect(instanceLabel(['V', 'C'])).toEqual(['C', 'V'])
  })

  it('takes mixed in one world and a reference in another as C', () => {
    expect(instanceLabel(['C', 'P'])).toEqual(['C'])
  })

  it('cannot label an instance a world could not read', () => {
    expect(instanceLabel(['V', '?'])).toBeUndefined()
    expect(instanceLabel(['?'])).toBeUndefined()
  })
})

describe('combine — instances of one rule, the engine reporting the worst', () => {
  it('lets one violation decide', () => {
    expect(combine(['V'], ['P'])).toEqual(['V'])
    expect(combine(['V'], ['C', 'V'])).toEqual(['V'])
  })

  it('keeps what each instance allows', () => {
    expect(combine(['P'], ['C', 'V'])).toEqual(['C', 'V'])
    expect(combine(['C'], ['P'])).toEqual(['C'])
    expect(combine(['C'], ['C', 'V'])).toEqual(['C', 'V'])
    expect(combine(['P'], ['P'])).toEqual(['P'])
  })
})

describe('labelOf', () => {
  it('writes a verdict set as the corpus does', () => {
    expect(labelOf(['V'])).toBe('V')
    expect(labelOf(['C', 'V'])).toBe('V|C')
    expect(labelOf(['P'])).toBe('P')
    expect(labelOf(['C'])).toBe('C')
  })
})

// Only a P can be wrong in the direction the gate trusts (README, "When a P is given").
describe('withholdPass', () => {
  const exact = { exact: true }

  it('gives a P from runs that stand for every input', () => {
    expect(withholdPass('P', exact)).toBeUndefined()
  })

  it.each(['V', 'C', 'V|C', undefined])('gives %s whatever the runs', (l) => {
    expect(withholdPass(l, { exact: false, sentinel: true })).toBeUndefined()
  })

  it('withholds a P when a world was refused for a value or a kind', () => {
    expect(withholdPass('P', { exact: false })).toMatch(/refused a world/)
  })

  // Whether a case picks by the text it is given is not read (DECISIONS).
  it('withholds every P from the sentinel runs', () => {
    expect(withholdPass('P', { exact: true, sentinel: true })).toBe(
      'a pass for the sentinel texts only: the oracle does not read whether the case picks by the text it is given, so another text may not pass',
    )
  })

  // The oracle's plan is not a plan of the root itself (DECISIONS).
  it("withholds every P from a value rule's plan", () => {
    expect(withholdPass('P', { ...exact, planned: true })).toBe(
      "a pass in the oracle's plan only: it calls the root as a module and leaves inputs unknown, so a plan of the root itself may not pass",
    )
    expect(withholdPass('V', { ...exact, planned: true })).toBeUndefined()
  })

  // A function can make text that names a parent in AWS but not in the plan.
  it('withholds every P read from a link', () => {
    expect(withholdPass('P', { ...exact, links: true })).toMatch(
      /^a pass read from a link/,
    )
    for (const l of ['V', 'C', 'V|C'])
      expect(withholdPass(l, { ...exact, links: true })).toBeUndefined()
  })
})
