import { describe, expect, it } from 'vitest'
import { keptIn, typeTree, treeAt } from './type-tree'

// 7c gates round 24: a variable's `type`, as hcl2json gives its text, read
// whole — objects and tuples too — so pluvian knows which parts Terraform
// holds as numbers and which as text.
describe('typeTree', () => {
  it.each([
    ['number', { kind: 'number' }],
    ['string', { kind: 'string' }],
    ['bool', { kind: 'bool' }],
    ['any', { kind: 'any' }],
    ['list(number)', { kind: 'list', of: { kind: 'number' } }],
    [' set( string ) ', { kind: 'set', of: { kind: 'string' } }],
    [
      'map(list(bool))',
      { kind: 'map', of: { kind: 'list', of: { kind: 'bool' } } },
    ],
    [
      'tuple([number, string])',
      { kind: 'tuple', items: [{ kind: 'number' }, { kind: 'string' }] },
    ],
  ])('reads %j', (text, want) => {
    expect(typeTree(text)).toEqual(want)
  })

  it('reads an object, its fields split by commas or by lines', () => {
    const one = typeTree('map(object({ version = string, port = number }))')
    const lines = typeTree(
      'object({\n    name = string\n    port = optional(number, 5)\n    tags = optional(map(string))\n  })',
    )
    expect(treeAt(one, [{ item: true }, { field: 'port' }])).toEqual({
      kind: 'number',
    })
    expect(treeAt(one, [{ item: true }, { field: 'version' }])).toEqual({
      kind: 'string',
    })
    expect(treeAt(lines, [{ field: 'port' }])).toEqual({ kind: 'number' })
    expect(treeAt(lines, [{ field: 'tags' }, { item: true }])).toEqual({
      kind: 'string',
    })
  })

  it('skips a default with brackets, commas and text in it', () => {
    const t = typeTree(
      'object({ a = optional(list(number), [1, (2)]), b = optional(string, "x),(y"), c = bool })',
    )
    expect(treeAt(t, [{ field: 'c' }])).toEqual({ kind: 'bool' })
    expect(treeAt(t, [{ field: 'b' }])).toEqual({ kind: 'string' })
  })

  it('skips comments', () => {
    const t = typeTree(
      'object({\n  # the port\n  port = number // tcp\n  /* x */ n = string\n})',
    )
    expect(treeAt(t, [{ field: 'n' }])).toEqual({ kind: 'string' })
  })

  it.each([
    'object',
    'list(number',
    'map()',
    'number number',
    'tuple(number)',
    'object({ a })',
    'thing(number)',
    'object({ a = optional(number, "x) })',
  ])('reads %j as nothing it knows', (text) => {
    expect(typeTree(text)).toBeUndefined()
  })

  it('reads a deep type without running out of stack, and refuses one too deep', () => {
    const deep = 'list('.repeat(30) + 'number' + ')'.repeat(30)
    expect(typeTree(deep)).toBeDefined()
    expect(typeTree('list('.repeat(5000) + 'number' + ')'.repeat(5000))).toBe(
      undefined,
    )
  })
})

describe('treeAt', () => {
  const t = typeTree(
    'object({ ports = list(number), t = tuple([string, number]) })',
  )

  it('follows fields, items and tuple positions', () => {
    expect(treeAt(t, [{ field: 'ports' }, { item: true }])).toEqual({
      kind: 'number',
    })
    expect(treeAt(t, [{ field: 't' }, { index: 1 }])).toEqual({
      kind: 'number',
    })
    expect(treeAt(t, [{ field: 't' }, { index: 0 }])).toEqual({
      kind: 'string',
    })
  })

  it('a map is read by key as well as by attribute', () => {
    const m = typeTree('map(number)')
    expect(treeAt(m, [{ field: 'k' }])).toEqual({ kind: 'number' })
    expect(treeAt(m, [{ key: 'k' }])).toEqual({ kind: 'number' })
    // An index is a key to a map: `m[0]` is `m["0"]` (HCL converts it).
    expect(treeAt(m, [{ index: 0 }])).toEqual({ kind: 'number' })
  })

  it('a list or a set has no attributes or keys', () => {
    for (const l of [typeTree('list(number)'), typeTree('set(number)')]) {
      expect(treeAt(l, [{ field: 'k' }])).toBeUndefined()
      expect(treeAt(l, [{ key: 'k' }])).toBeUndefined()
    }
  })

  it('any is any all the way down; a missing part is nothing', () => {
    expect(treeAt(typeTree('any'), [{ field: 'x' }, { index: 0 }])).toEqual({
      kind: 'any',
    })
    expect(treeAt(t, [{ field: 'nope' }])).toBeUndefined()
    expect(treeAt(t, [{ field: 't' }, { index: 2 }])).toBeUndefined()
    expect(treeAt(undefined, [])).toBeUndefined()
  })
})

// Text Terraform converts but pluvian holds as written: a string where the
// type has a number, a number pluvian cannot write where it has text.
describe('keptIn', () => {
  const n = typeTree('number')
  const obj = typeTree('map(object({ phone = string, port = number }))')

  it.each([
    [n, '+5', true],
    [n, 5, false],
    [typeTree('string'), 1e21, true],
    [typeTree('string'), 5, false],
    [typeTree('string'), '+5', false],
    [typeTree('list(number)'), [5, '1e1000'], true],
    [typeTree('set(string)'), ['+15551234567'], false],
    [obj, { a: { phone: '+15551234567', port: 22 } }, false],
    [obj, { a: { phone: 'x', port: '08' } }, true],
    [typeTree('tuple([string, number])'), ['+1', 2], false],
    [typeTree('tuple([string, number])'), ['+1', '2'], true],
    [typeTree('any'), { a: '+5', b: 1e21 }, false],
    [typeTree('map(bool)'), { a: true }, false],
    [typeTree('number'), null, false],
  ])('%j holding %j: %j', (tree, value, want) => {
    expect(keptIn(value, tree)).toBe(want)
  })

  it('with a type it cannot read, any number text or number it cannot write counts', () => {
    expect(keptIn({ a: ['+5'] }, undefined)).toBe(true)
    expect(keptIn({ a: [1e21] }, undefined)).toBe(true)
    expect(keptIn({ a: ['web', 5] }, undefined)).toBe(false)
  })
})
