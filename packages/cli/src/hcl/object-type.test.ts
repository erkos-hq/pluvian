import { describe, expect, it } from 'vitest'
import { addLeavingOut, shapeOf } from './object-type'

const isObject = (v: unknown): v is object =>
  typeof v === 'object' && v !== null

/** The paths of the objects in a value that leave out an attribute of a type. */
function judged(type: unknown, value: unknown): string[] {
  const leavingOut = new WeakSet<object>()
  addLeavingOut(leavingOut, value, shapeOf(type))
  const pathsIn = (v: unknown, path = ''): string[] => {
    if (!isObject(v)) return []
    const inside = Object.entries(v).flatMap(([k, x]) =>
      pathsIn(x, `${path}.${k}`),
    )
    return leavingOut.has(v) ? [path || '.', ...inside] : inside
  }
  return pathsIn(value)
}

describe('an object leaves out an attribute of its type', () => {
  it.each([
    ['${object({ a = optional(string), b = string })}', { b: '' }, ['.']],
    ['${object({ a = optional(string), b = string })}', { a: '', b: '' }, []],
    // A `null` is there. `mayHaveDefaults` sees to it.
    ['${object({ a = optional(string) })}', { a: null }, []],
    ['${object({ a = string })}', {}, []],
    // Terraform takes what the type does not have, and leaves it out.
    ['${object({ a = optional(string) })}', { a: '', z: { a: '' } }, []],
    ['${object({ a = optional(string) })}', { z: '' }, ['.']],
    ['${object({ "a-b" = optional (string, "x,}") })}', { 'a-b': '' }, []],
    ['${object({ "a-b" = optional (string, "x,}") })}', {}, ['.']],
    // As it is in a `.tf.json` file.
    ['object({ a = optional(string) })', {}, ['.']],
    ['${ object ( { a = optional(string) } ) }', {}, ['.']],
    [
      '${object({\n  # a = optional(string)\n  b = string // optional(string)\n  /* c = optional(string)\n */ d = optional(string)\n})}',
      { b: '', d: '' },
      [],
    ],
    ['${object({ __proto__ = optional(string) })}', {}, ['.']],
    ['${object({ constructor = optional(string) })}', {}, ['.']],
  ])('of %s: %j', (type, value, paths) => {
    expect(judged(type, value)).toEqual(paths)
  })

  it.each([
    [
      '${map(object({ a = optional(string) }))}',
      { x: {}, y: { a: '' } },
      ['.x'],
    ],
    ['${list(object({ a = optional(string) }))}', [{ a: '' }, {}], ['.1']],
    ['${set(object({ a = optional(string) }))}', [{}], ['.0']],
    ['${map(list(object({ a = optional(string) })))}', { x: [{}] }, ['.x.0']],
    [
      '${object({ m = optional(map(object({ a = optional(string) })), {}), o = object({ a = optional(string) }) })}',
      { m: { x: {} }, o: {} },
      ['.m.x', '.o'],
    ],
    [
      '${object({ m = optional(object({ a = optional(string) })) })}',
      {},
      ['.'],
    ],
    [
      '${object({ m = optional(object({ a = optional(string) }), {}) })}',
      { m: { a: '' } },
      [],
    ],
  ])('in another one, of %s: %j', (type, value, paths) => {
    expect(judged(type, value)).toEqual(paths)
  })

  it.each([
    [undefined, {}],
    ['${any}', {}],
    ['${string}', 'a'],
    ['${map(string)}', {}],
    ['${map(object({ a = optional(string) }))}', {}],
    ['${map(object({ a = optional(string) }))}', { x: null, y: '${var.y}' }],
  ])('not where the type has none: %s, %j', (type, value) => {
    expect(judged(type, value)).toEqual([])
  })

  it.each([
    '${object({ a = optional\n(string) })}',
    '${object({ a = optional(string) }, b)}',
    '${object(a)}',
    '${object(["a"])}',
  ])('may do so where the type cannot be read: %j', (type) => {
    expect(judged(type, { a: '' })).toEqual(['.'])
  })

  it('reads a type no deeper than the value goes', () => {
    // The parser reads a type only in a `.tf` file: in a `.tf.json` one it is a text.
    const levels = 10_000
    const type = `${'object({ a = optional('.repeat(levels)}string${') })'.repeat(levels)}`
    const started = performance.now()
    expect(judged(type, { a: { a: {} } })).toEqual(['.a.a'])
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('reads the type of the items of a map once, and what each has', () => {
    const attributes = Array.from(
      { length: 20_000 },
      (_, n) => `a${n} = optional(string)`,
    )
    const type = `\${map(object({ ${attributes.join(', ')} }))}`
    const items = Array.from({ length: 20_000 }, (_, n) => [`k${n}`, {}])
    const started = performance.now()
    expect(judged(type, Object.fromEntries(items))).toHaveLength(20_000)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
