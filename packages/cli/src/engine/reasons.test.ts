import { describe, expect, it } from 'vitest'
import { addTo, firstOf, inWords, reasonOf } from './reasons'

const many = Array.from({ length: 1_000 }, (_, i) => `r${i}`)

describe('reasons: the first few of many', () => {
  it('names five, and says that there are more', () => {
    expect(inWords(many)).toBe('r0; r1; r2; r3; r4; and more')
    expect(inWords(many.slice(0, 5))).toBe('r0; r1; r2; r3; r4')
    expect(inWords(['a', 'a', 'b'])).toBe('a; b')
    expect(inWords([])).toBe('')
  })

  it('are the same if they are added one by one, to a set that stays small', () => {
    const set = new Set<string>()
    for (const reason of many) addTo(set, reason)
    expect([...set]).toEqual(firstOf(many))
    expect(set.size).toBe(6)
  })
})

describe('reasons: of one value', () => {
  const value = { kind: 'unresolved', expr: '${var.x}' } as const

  it('names the attribute, and why it is not known', () => {
    expect(reasonOf('aws_x.a', 'role', { ...value, because: 'so' })).toBe(
      'role of aws_x.a: so',
    )
    expect(reasonOf('aws_x.a', 'route.gateway_id', value)).toBe(
      'route.gateway_id of aws_x.a is not known',
    )
  })

  it.each([['a secret "key".role'], ['env.a secret.role']])(
    'does not show a key that is free text: %s',
    (via) => {
      expect(reasonOf('aws_x.a', via, value)).toBe(
        'role of aws_x.a is not known',
      )
    },
  )

  it('shows an attribute with a dash', () => {
    expect(reasonOf('aws_x.a', 'my-map.role', value)).toBe(
      'my-map.role of aws_x.a is not known',
    )
  })
})
