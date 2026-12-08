import { describe, it, expect } from 'vitest'
import { objectKeys } from './object-keys'

/** The keys `objectKeys` reads, as HCL names them. */
const names = (text: string) => {
  const r = objectKeys(text)
  return r && { keys: r.keys.map((k) => k.key), unknown: r.unknown }
}

describe('objectKeys', () => {
  it('reads the keys of an object, each with its text as written', () => {
    expect(objectKeys('{ a = 1, "b\\tc" = 2 }')).toEqual({
      keys: [
        { key: 'a', raw: 'a' },
        { key: 'b\tc', raw: 'b\\tc' },
      ],
      unknown: [],
    })
  })

  it('decodes an eight-digit escape', () => {
    expect(names('{ "' + '\\U0001F600" = 1 }')).toEqual({
      keys: [String.fromCodePoint(0x1f600)],
      unknown: [],
    })
  })

  // HCL reads an object whose first token is `for` as a `for` expression,
  // whatever follows it (`{ for = 1 }` is an invalid one).
  it.each([
    ['on its line', '{ for k, v in var.m : k => v }'],
    ['after a line end', '{\n  for k, v in var.m : k => v }'],
    ['before a line end', '{ for\n  k, v in var.m : k => v }'],
    ['before a comment', '{ for # c\n  k, v in var.m : k => v }'],
    ['before =', '{ for = 1 }'],
  ])('reads a first for %s as a for expression', (_, text) => {
    expect(names(text)).toEqual({ keys: [], unknown: [''] })
  })

  // `provider::ns::fn(…)`: a provider function, not the key `provider`.
  it('reads a provider function call as an unknown key', () => {
    expect(
      names('{ provider::corefunc::str_snake("Cost Center") = "c", a = 1 }'),
    ).toEqual({ keys: ['a'], unknown: [''] })
  })

  it('reads a call whose name starts with for as no for expression', () => {
    expect(names('{ format(var.k) = 1, a = 2 }')).toEqual({
      keys: ['a'],
      unknown: [''],
    })
  })

  // `${~` strips the spaces before it from the key.
  it('does not count spaces a strip marker takes off', () => {
    expect(
      names('{ "cost_  ${~ var.cc}" = 1, "a  %{~ if true }b%{ endif }" = 2 }'),
    ).toEqual({
      keys: [],
      unknown: ['cost', ''],
    })
  })

  // HCL takes off what Go calls a space, U+0085 among them; JavaScript's
  // trim does not.
  it.each([
    ['escaped', '{ "cost_  \\u0085${~ var.cc}" = 1 }'],
    ['as written', '{ "cost_  \u0085${~ var.cc}" = 1 }'],
  ])('takes U+0085 off before a strip marker (%s)', (_, text) => {
    expect(names(text)).toEqual({ keys: [], unknown: ['cost'] })
  })

  it('gives one unknown key per entry it cannot read, with its known text', () => {
    expect(
      names('{ "k8s/${var.a}" = 1, (var.k) = 2, "${var.b}" = 3 }'),
    ).toEqual({
      keys: [],
      unknown: ['k8s', '', ''],
    })
    expect(names('{ for k, v in var.m : k => v }')).toEqual({
      keys: [],
      unknown: [''],
    })
  })

  it.each([
    ['text that is not an object', '[1]'],
    ['text that cannot be read whole', '{ a = "x }'],
    ['a bracket the object did not open', '{ a = ) }'],
    ['an object that does not end', '{ a = 1'],
    ['text after the object', '{ a = 1 }[0]'],
  ])('returns null for %s', (_, text) => {
    expect(objectKeys(text)).toBeNull()
  })
})
