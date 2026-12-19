import { describe, it, expect } from 'vitest'
import { objectKeys, templateKeyPrefix } from './object-keys'

/** The keys `objectKeys` reads, as HCL names them. */
const names = (text: string) => {
  const r = objectKeys(text)
  return r && { keys: r.keys.map((k) => k.key), unknown: r.unknown }
}

describe('objectKeys', () => {
  it('reads the keys of an object, each with its text as written', () => {
    expect(objectKeys('{ a = 1, "b\\tc" = 2 }')).toEqual({
      keys: [
        { key: 'a', raw: 'a', value: '1' },
        { key: 'b\tc', raw: 'b\\tc', value: '2' },
      ],
      unknown: [],
    })
  })

  it('gives the text of each value, without its comments', () => {
    const values = (text: string) =>
      objectKeys(text)?.keys.map((k) => [k.key, k.value])
    expect(
      values(`{
        a = var.x # not this
        b = "c, d" /* nor this */
        "e" : merge(local.f, { g = 1 }),
        h = <<-EOT
          i = 2
        EOT
        j = "\${var.k == "l" ? "m" : "n"}"
        o = [1,
          2]
      }`),
    ).toEqual([
      ['a', 'var.x'],
      ['b', '"c, d"'],
      ['e', 'merge(local.f, { g = 1 })'],
      ['h', '<<-EOT\n          i = 2\n        EOT'],
      ['j', '"\${var.k == "l" ? "m" : "n"}"'],
      ['o', '[1,\n          2]'],
    ])
    expect(values('{ a = 1 }')).toEqual([['a', '1']])
    expect(values('{ a = }')).toEqual([['a', '']])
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

// The keys here are as hcl2json gives them for an object that is a value by
// itself: escapes decoded, templates as written.
describe('templateKeyPrefix', () => {
  it.each(['team', 'Cost Center', 'a{b}', 'a$${b}', '%%{if x}', ''])(
    'is null for a key that is all there: %s',
    (key) => {
      expect(templateKeyPrefix(key)).toBeNull()
    },
  )

  it.each([
    ['${(var.k)}', ''],
    ['${var.k}', ''],
    ['%{if var.k}e%{endif}', ''],
    ['k8s/${var.k}', 'k8s'],
    ['Env${var.k}', 'En'],
    ['a$${b}-${var.k}', 'a${b}'],
    ['cost_  ${~ var.k}', 'cost'],
  ])('is the text that a template key starts with: %s', (key, prefix) => {
    expect(templateKeyPrefix(key)).toBe(prefix)
  })

  it('takes a backslash for one of the key', () => {
    expect(templateKeyPrefix('a\\n${var.k}')).toBe('a\\')
    expect(templateKeyPrefix('a\\q${var.k}')).toBe('a\\')
  })
})
