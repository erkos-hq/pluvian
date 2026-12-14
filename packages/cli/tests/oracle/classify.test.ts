import { describe, expect, it } from 'vitest'
import {
  UNKNOWN,
  combine,
  instanceLabel,
  labelOf,
  provenance,
  sentinel,
  worldVerdict,
  withholdPass,
} from '../../scripts/oracle/classify'

const s1 = (n: number) => sentinel(1, n)
const s2 = (n: number) => sentinel(2, n)

describe('sentinel', () => {
  it('is a set digit and six digits between brackets that NFC and case leave alone', () => {
    expect(s1(3)).toBe('⟦1000003⟧')
    expect(s2(42)).toBe('⟦2000042⟧')
    expect(s1(3).normalize('NFC')).toBe(s1(3))
    expect(s1(3).toUpperCase()).toBe(s1(3))
    expect(s1(3).toLowerCase()).toBe(s1(3))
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
    expect(provenance('⟦100', '⟦200')).toBe('mixed')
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
  const exact = { exact: true, branches: false }

  it('gives a P from runs that stand for every input', () => {
    expect(withholdPass('P', exact)).toBeUndefined()
  })

  it.each(['V', 'C', 'V|C', undefined])('gives %s whatever the runs', (l) => {
    expect(withholdPass(l, { exact: false, branches: true })).toBeUndefined()
  })

  it('withholds a P when a world was refused for a value or a kind', () => {
    expect(withholdPass('P', { exact: false, branches: false })).toMatch(
      /refused a world/,
    )
  })

  it('withholds a P when the case looks at the value it is given', () => {
    expect(withholdPass('P', { exact: true, branches: true })).toMatch(
      /looks at the value/,
    )
  })
})
