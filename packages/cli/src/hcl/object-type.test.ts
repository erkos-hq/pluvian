import { describe, expect, it } from 'vitest'
import {
  addLeavingOut,
  beforeLoss,
  copyLoss,
  hasLost,
  canHave,
  shapeOf,
  withoutUnnamed,
} from './object-type'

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
    // One name, written in two ways.
    ['${object({ café = optional(string) })}', { 'cafe\u0301': '' }, []],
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

describe('an object has what its type names, and no more', () => {
  const held = (type: unknown, value: unknown): unknown =>
    withoutUnnamed(value, shapeOf(type))

  it.each<[string, unknown, unknown]>([
    ['${object({ a = string })}', { a: '1', b: '2' }, { a: '1' }],
    ['${object({ a = optional(string) })}', { b: '2' }, {}],
    ['${object({})}', { b: '2' }, {}],
    ['object({ a = string })', { a: '1', b: '2' }, { a: '1' }],
    [
      '${map(object({ a = string }))}',
      { x: { a: '1', b: '2' }, y: { a: '3' } },
      { x: { a: '1' }, y: { a: '3' } },
    ],
    [
      '${list(object({ a = string }))}',
      [{ a: '1', b: '2' }, null, '${var.x}'],
      [{ a: '1' }, null, '${var.x}'],
    ],
    [
      '${object({ o = optional(object({ a = string }), {}), b = any })}',
      { o: { a: '1', b: '2' }, b: { c: '3' } },
      { o: { a: '1' }, b: { c: '3' } },
    ],
    // One name, written in two ways.
    [
      '${object({ caf\u00e9 = string })}',
      { 'cafe\u0301': '1' },
      { 'cafe\u0301': '1' },
    ],
    [
      '${object({ cafe\u0301 = string })}',
      { 'caf\u00e9': '1' },
      { 'caf\u00e9': '1' },
    ],
    [
      '${object({ café = object({ a = string }) })}',
      { 'cafe\u0301': { a: '1', b: '2' } },
      { 'cafe\u0301': { a: '1' } },
    ],
    // Which name such a key gives is not known.
    [
      '${object({ a = string })}',
      { '${var.k}': '1', b: '2' },
      { '${var.k}': '1' },
    ],
  ])('of %s: %j', (type, value, expected) => {
    expect(held(type, value)).toEqual(expected)
  })

  it.each<[unknown, unknown]>([
    [undefined, { b: '2' }],
    ['${any}', { b: '2' }],
    ['${map(string)}', { b: '2' }],
    ['${object({ a = string })}', { a: '1' }],
    ['${map(object({ a = string }))}', { x: { a: '1' } }],
    ['${object({ a = string })}', '${merge(var.x, { b = "2" })}'],
    // Terraform refuses these.
    ['${object({ a = string })}', ['b']],
    ['${object(["a"])}', { b: '2' }],
    ['${object({ "\\u0061" = string })}', { a: '1' }],
    ['${object({ (a) = string })}', { a: '1' }],
  ])('and is left as it is where there is none: %s, %j', (type, value) => {
    expect(held(type, value)).toBe(value)
  })

  it('can have any key where the type cannot be read, or is of no object', () => {
    for (const type of ['${object(["a"])}', '${map(string)}', undefined])
      expect(canHave(shapeOf(type), 'b')).toBe(true)
    expect(canHave(shapeOf('${object({ a = string })}'), 'b')).toBe(false)
  })

  it('leaves what is written as it is, and knows it', () => {
    const inner = { a: '1', b: '2' }
    const value = { x: inner, y: { a: '3' } }
    const once = withoutUnnamed(
      value,
      shapeOf('${map(object({ a = string }))}'),
    ) as Record<string, object>
    expect(value.x).toEqual({ a: '1', b: '2' })
    expect(once.y).toBe(value.y)
    expect(beforeLoss(once)).toBe(value)
    expect(beforeLoss(once.x!)).toBe(inner)
    expect(beforeLoss(value)).toBe(value)
    // Also where another type drops more of it.
    const twice = withoutUnnamed(once, shapeOf('${object({ y = any })}'))
    expect(twice).toEqual({ y: { a: '3' } })
    expect(beforeLoss(twice as object)).toBe(value)
  })

  it('remembers that something is lost, also of a copy', () => {
    const type = shapeOf('${map(object({ a = string }))}')
    const lost = withoutUnnamed({ x: { a: '1', b: '2' }, y: { a: '3' } }, type)
    const { x, y } = lost as { x: object; y: object }
    expect([lost as object, x, y].map(hasLost)).toEqual([true, true, false])
    const [copyOfX, copyOfY] = [{ ...x }, { ...y }]
    copyLoss(x, copyOfX)
    copyLoss(y, copyOfY)
    expect([copyOfX, copyOfY].map(hasLost)).toEqual([true, false])
    expect(beforeLoss(copyOfX)).toBe(copyOfX)
  })

  it('goes through a value once for a type, however many ask', () => {
    const type = shapeOf('${map(object({ a = string }))}')
    let reads = 0
    const counted = (value: object): object =>
      new Proxy(value, { ownKeys: (v) => (reads++, Reflect.ownKeys(v)) })
    for (const item of [{ a: '1', b: '2' }, { a: '1' }]) {
      const inner = counted({ x: item })
      const first = withoutUnnamed(inner, type)
      reads = 0
      expect(withoutUnnamed(inner, type)).toBe(first)
      // Nor what is in a value that is another one each time.
      withoutUnnamed({ big: inner }, shapeOf('${map(any)}'))
      const outer = shapeOf('${object({ big = map(object({ a = string })) })}')
      withoutUnnamed({ big: inner }, outer)
      reads = 0
      withoutUnnamed({ big: inner }, outer)
      expect(reads).toBe(0)
      // Another type can drop something else.
      expect(withoutUnnamed(inner, shapeOf('${map(object({}))}'))).toEqual({
        x: {},
      })
    }
  })

  it('does not go through a map or a list in which no type has an object', () => {
    const value = Object.defineProperty({}, 'a', {
      enumerable: true,
      get: () => expect.fail('it was read'),
    })
    for (const type of ['${map(string)}', '${list(any)}']) {
      expect(held(type, value)).toBe(value)
      addLeavingOut(new WeakSet(), value, shapeOf(type))
    }
  })
})
