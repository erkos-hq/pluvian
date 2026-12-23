import { describe, expect, it } from 'vitest'
import { elementWithout, scopingValueOf } from './normalize'
import type { ForEachElement, Scope } from './normalize'
import { argumentGiven, ELEMENT_GIVEN } from './outside'
import { MEMO, NEVER_KNOWN, ROOT_SCOPE } from './unwritten'
import { GIVEN_BY_CALL, nothingSaid, SAID } from './why-unknown'
import {
  agreed,
  CALLER,
  Later,
  now,
  unworked,
  unworkedKey,
  withoutGiven,
} from './without-given'

/**
 * A module as it is without what its call gave and the caller did not work
 * out: such a text has the names of the caller, so here it is the unknown.
 */
const interp = (code: string): string => '$' + `{${code}}`
const el = (key: string, value: unknown): ForEachElement => ({ key, value })

describe('agreed', () => {
  const READS = interp('var.given ? "a" : "b"')
  const agreedOf = (value: unknown, without: unknown): unknown =>
    agreed(value, without, (text) => text === READS)
  const LEFT = interp('upper(var.x)')

  it('is what is the same both ways, and the unknown for each other text', () => {
    expect(agreedOf('a', 'a')).toBe('a')
    expect(agreedOf('a', 'b')).toBe(NEVER_KNOWN)
    expect(agreedOf(22, NEVER_KNOWN)).toBe(NEVER_KNOWN)
    expect(agreedOf(null, null)).toBeNull()
    expect(agreedOf(null, undefined)).toBe(NEVER_KNOWN)
    expect(agreedOf(false, undefined)).toBe(NEVER_KNOWN)
  })

  it('goes by the place in a list', () => {
    expect(agreedOf(['a', 'b', 'c'], ['a', NEVER_KNOWN, 'c'])).toEqual([
      'a',
      NEVER_KNOWN,
      'c',
    ])
    expect(agreedOf([['a'], ['b']], [['a'], ['x']])).toEqual([
      ['a'],
      [NEVER_KNOWN],
    ])
  })

  it('has nothing of a list that is longer, shorter or none', () => {
    for (const other of [['a', 'b'], [], 'a', { 0: 'a', length: 1 }, undefined])
      expect(agreedOf(['a'], other)).toBe(NEVER_KNOWN)
  })

  it('goes by the key in a map, and keeps each', () => {
    expect(agreedOf({ a: 'x', b: 'y' }, { b: 'y', a: NEVER_KNOWN })).toEqual({
      a: NEVER_KNOWN,
      b: 'y',
    })
    expect(agreedOf({ a: { b: 'x', c: 'y' } }, { a: { b: 'x' } })).toEqual({
      a: { b: 'x', c: NEVER_KNOWN },
    })
    for (const none of [undefined, null, 'x', ['x']])
      expect(agreedOf({ a: 'x' }, none)).toEqual({ a: NEVER_KNOWN })
  })

  it('finds a key with an expression, and says it as it is', () => {
    const given = { [LEFT]: 'x', b: LEFT }
    expect(agreedOf(given, unworked(given))).toEqual({
      [LEFT]: 'x',
      b: NEVER_KNOWN,
    })
    // One of the module itself is the same both ways.
    expect(agreedOf({ [LEFT]: 'x', b: 'y' }, { [LEFT]: 'x' })).toEqual({
      [LEFT]: 'x',
      b: NEVER_KNOWN,
    })
  })

  it('takes no key for one that each object has', () => {
    const given = JSON.parse(
      '{ "__proto__": "a", "constructor": "b" }',
    ) as object
    const of = agreedOf(given, {}) as object
    expect(Object.entries(of)).toEqual([
      ['__proto__', NEVER_KNOWN],
      ['constructor', NEVER_KNOWN],
    ])
    const inherited = { a: Object.prototype.toString }
    expect(agreedOf({ toString: inherited.a }, {})).toEqual({
      toString: NEVER_KNOWN,
    })
  })

  it('has no text of the module itself that reads what was given', () => {
    const own = [READS, 'a', LEFT, { b: READS, c: 'c' }]
    expect(agreedOf(own, own)).toEqual([
      NEVER_KNOWN,
      'a',
      LEFT,
      { b: NEVER_KNOWN, c: 'c' },
    ])
    expect(agreedOf(READS, READS)).toBe(NEVER_KNOWN)
  })

  // What is remembered of an object (`leavesOut`) goes by the object.
  it('is the same object where all of it is the same', () => {
    const given = { a: ['x', { b: 'y' }], c: ['z'] }
    const same = structuredClone(given)
    expect(agreedOf(given, same)).toBe(given)
    const some = agreedOf(given, { ...same, c: [NEVER_KNOWN] }) as typeof given
    expect(some.a).toBe(given.a)
    expect(some.c).toEqual([NEVER_KNOWN])
  })
})

describe('Later', () => {
  it('works its value out when it is first read, and once', () => {
    let made = 0
    const later = new Later(() => ({ n: ++made }))
    expect(made).toBe(0)
    expect(later.value).toEqual({ n: 1 })
    expect(later.value).toBe(later.value)
    expect(made).toBe(1)
  })

  it('keeps a value that is undefined, too', () => {
    let made = 0
    const later = new Later(() => void made++)
    expect(later.value).toBeUndefined()
    expect(later.value).toBeUndefined()
    expect(made).toBe(1)
  })

  it('`now` reads one, and gives any other value as it is', () => {
    expect(now(new Later(() => 'a'))).toBe('a')
    expect(now('b')).toBe('b')
    expect(now(undefined)).toBeUndefined()
  })
})

describe('unworked', () => {
  it('is the unknown for a text with an expression', () => {
    expect(unworked(interp('var.pre') + 'uction')).toBe(NEVER_KNOWN)
    expect(unworked(interp('aws_kms_key.k.arn'))).toBe(NEVER_KNOWN)
  })

  it('leaves a plain value as it is', () => {
    for (const plain of ['production', '', 3, true, null, undefined])
      expect(unworked(plain)).toBe(plain)
  })

  it('leaves a list or a map without one as the same object', () => {
    const map = { a: 'x', b: ['y', { c: 1 }] }
    expect(unworked(map)).toBe(map)
    const list = ['a', 'b']
    expect(unworked(list)).toBe(list)
  })

  it('changes only the part that has one, at any depth', () => {
    const kept = { env: 'production' }
    const map = {
      orders: { env: 'production', kms: interp('aws_kms_key.k.arn') },
      list: ['a', interp('var.b')],
      kept,
    }
    const left = unworked(map) as typeof map
    expect(left).toEqual({
      orders: { env: 'production', kms: NEVER_KNOWN },
      list: ['a', NEVER_KNOWN],
      kept: { env: 'production' },
    })
    expect(left.kept).toBe(kept)
    // The value that the scope holds is not changed.
    expect(map.orders.kms).toBe(interp('aws_kms_key.k.arn'))
  })

  it('keeps each item of a list in its place, also where more than one is the unknown', () => {
    expect(
      unworked([interp('var.a'), 'production', interp('var.b'), 'staging']),
    ).toEqual([NEVER_KNOWN, 'production', NEVER_KNOWN, 'staging'])
  })

  it('keeps a key that has one as a key that is never worked out, and reads its value', () => {
    // The names in such a key are the caller's too, but the text before them
    // says whether the key can be a tag, and the value is as it is written.
    const key = `k8s/${interp('var.k')}`
    expect(
      unworked({ [key]: { env: 'production', id: interp('var.id') }, b: 'x' }),
    ).toEqual({
      [key + NEVER_KNOWN]: { env: 'production', id: NEVER_KNOWN },
      b: 'x',
    })
    // Also where no value has an expression.
    expect(unworked({ inner: { [key]: 'x' } })).toEqual({
      inner: { [key + NEVER_KNOWN]: 'x' },
    })
  })

  it('changes a key once: what it made is left as it is, and so is a copy of it', () => {
    const made = unworked({ [interp('var.k')]: 'x' }) as Record<string, unknown>
    expect(unworked(made)).toBe(made)
    expect(unworked({ ...made })).toEqual(made)
    expect(unworkedKey(unworkedKey(interp('var.k')))).toBe(
      interp('var.k') + NEVER_KNOWN,
    )
    expect(unworkedKey('production')).toBe('production')
  })

  it('is the unknown as a whole for a map with two keys that would be one key', () => {
    // A project can write the name of the unknown itself, after a key. Then
    // the key beside it, with the unknown after it, is the same key: the map
    // would have one entry for the two, with the value of the later one.
    const key = `${interp('var.pre')}a`
    const two = {
      [key]: { env: interp('var.e') },
      [key + NEVER_KNOWN]: { env: 'production' },
    }
    expect(unworked(two)).toBe(NEVER_KNOWN)
    // Also beside other keys, wherever the two are: a plain key between
    // them, and a third key with the unknown after it twice.
    expect(unworked({ ...two, plain: { env: 'production' } })).toBe(NEVER_KNOWN)
    expect(
      unworked({ [key]: 1, a: 2, b: interp('var.b'), [key + NEVER_KNOWN]: 3 }),
    ).toBe(NEVER_KNOWN)
    expect(unworked({ ...two, [key + NEVER_KNOWN + NEVER_KNOWN]: 3 })).toBe(
      NEVER_KNOWN,
    )
    // The map that has the two keys, at any depth.
    expect(unworked({ inner: { ...two }, b: 'x' })).toEqual({
      inner: NEVER_KNOWN,
      b: 'x',
    })
    // Such a key alone is a key.
    expect(unworked({ [key + NEVER_KNOWN]: 'x' })).toEqual({
      [key + NEVER_KNOWN]: 'x',
    })
  })

  it('gives the same object for the same value, however often it is asked', () => {
    const map = { a: interp('var.a') }
    expect(unworked(map)).toBe(unworked(map))
  })

  it('keeps a `__proto__` key a key', () => {
    const map = Object.fromEntries([
      ['__proto__', interp('var.a')],
      ['b', 'x'],
    ])
    const left = unworked(map) as Record<string, unknown>
    expect(Object.keys(left)).toEqual(['__proto__', 'b'])
    expect(Object.getPrototypeOf(left)).toBe(Object.prototype)
  })
})

describe('withoutGiven', () => {
  const scopeOf = (entries: [string, unknown][]): Scope => new Map(entries)

  it('is the scope itself for a root: no call gives it a value', () => {
    const root = scopeOf([
      [ROOT_SCOPE, true],
      ['var.env', interp('var.pre')],
    ])
    expect(withoutGiven(root)).toBe(root)
  })

  it('has the unknown for a variable that holds an expression, and the rest as it is', () => {
    const tags = { environment: 'production' }
    const scope = scopeOf([
      ['var.env', interp('var.pre') + 'uction'],
      ['var.own', 'staging'],
      ['var.tags', tags],
      ['var.cfg', { env: 'production', kms: interp('aws_kms_key.k.arn') }],
      ['local.e', interp('var.env')],
    ])
    const without = withoutGiven(scope)
    expect(without).not.toBe(scope)
    expect(without.get('var.env')).toBe(NEVER_KNOWN)
    expect(without.get('var.own')).toBe('staging')
    expect(without.get('var.tags')).toBe(tags)
    expect(without.get('var.cfg')).toEqual({
      env: 'production',
      kms: NEVER_KNOWN,
    })
    // A local is the module's own text: it is worked out when read.
    expect(without.get('local.e')).toBe(interp('var.env'))
    // The scope itself is as it was.
    expect(scope.get('var.env')).toBe(interp('var.pre') + 'uction')
  })

  it('has what a marked variable is marked with, not what it holds', () => {
    const scope = scopeOf([
      ['var.env', 'production'],
      [argumentGiven('env'), new Later(() => NEVER_KNOWN)],
      ['var.tags', { environment: 'development', Name: 'x' }],
      [argumentGiven('tags'), { environment: interp('var.e'), Name: 'x' }],
    ])
    const without = withoutGiven(scope)
    expect(without.get('var.env')).toBe(NEVER_KNOWN)
    expect(without.get('var.tags')).toEqual({
      environment: NEVER_KNOWN,
      Name: 'x',
    })
  })

  it('never gives the unknown a value, also where a mark has its name', () => {
    const name = NEVER_KNOWN.slice('${var.'.length, -1)
    const scope: Scope = new Map<string, unknown>([
      ['var.env', NEVER_KNOWN],
      [argumentGiven(name), 'staging'],
    ])
    expect(withoutGiven(scope).has(`var.${name}`)).toBe(false)
  })

  it('does not work out what a variable is marked with before the scope is asked for', () => {
    let made = 0
    const scope = scopeOf([
      ['var.env', 'production'],
      [argumentGiven('env'), new Later(() => (made++, 'production'))],
    ])
    expect(made).toBe(0)
    expect(withoutGiven(scope).get('var.env')).toBe('production')
    expect(made).toBe(1)
  })

  it('makes the scopes of the callers first: a long row of calls is no deep recursion', () => {
    // Each module passes on what it was given, so its mark needs the scope
    // of its caller without what was given, and that one needs its caller's.
    let scope: Scope = new Map<string, unknown>([['var.x', interp('var.pre')]])
    for (let depth = 0; depth < 20_000; depth++) {
      const caller = scope
      scope = new Map<string, unknown>([
        ['var.x', 'production'],
        [
          argumentGiven('x'),
          new Later(() => withoutGiven(caller).get('var.x')),
        ],
        [CALLER, caller],
      ])
    }
    expect(withoutGiven(scope).get('var.x')).toBe(NEVER_KNOWN)
  })

  it('has the element that the scope is marked with', () => {
    const scope = scopeOf([
      ['each.key', 'production'],
      ['each.value', { env: 'production' }],
      [ELEMENT_GIVEN, new Later(() => el('production', { env: NEVER_KNOWN }))],
    ])
    const without = withoutGiven(scope)
    expect(without.get('each.key')).toBe('production')
    expect(without.get('each.value')).toEqual({ env: NEVER_KNOWN })
  })

  it('has no element where the scope is marked with none', () => {
    const unknown: ForEachElement = {
      key: '?',
      value: undefined,
      unkeyed: true,
    }
    for (const mark of [true, unknown, new Later(() => unknown)]) {
      const without = withoutGiven(
        scopeOf([
          ['each.key', 'production'],
          ['each.value', 'production'],
          [ELEMENT_GIVEN, mark],
        ]),
      )
      expect(without.has('each.key')).toBe(false)
      expect(without.has('each.value')).toBe(false)
    }
  })

  it('keeps the element of a scope that is not marked', () => {
    for (const mark of [false, undefined]) {
      const scope = scopeOf([
        ['each.key', 'a'],
        ['each.value', { env: interp('var.own') }],
        ['var.x', interp('var.y')],
      ])
      if (mark !== undefined) scope.set(ELEMENT_GIVEN, mark)
      const without = withoutGiven(scope)
      expect(without.get('each.key')).toBe('a')
      // The module's own text: worked out when read, with its own names.
      expect(without.get('each.value')).toEqual({ env: interp('var.own') })
    }
  })

  it('is made once for a scope, and is its own, as a copy of it is', () => {
    const scope = scopeOf([['var.env', interp('var.pre')]])
    const without = withoutGiven(scope)
    expect(withoutGiven(scope)).toBe(without)
    expect(withoutGiven(without)).toBe(without)
    // The binder copies a scope for the element of a call.
    const copy = new Map(without).set('each.key', 'a')
    expect(withoutGiven(copy)).toBe(copy)
  })

  it('has nothing of what the scope remembers: that was said of other values', () => {
    const said = nothingSaid()
    said.why.set('x', { names: new Set() } as never)
    const scope = scopeOf([
      ['var.env', interp('var.pre')],
      [SAID, said],
      [MEMO, new Map([['var.a', true]])],
    ])
    const without = withoutGiven(scope)
    expect(without.has(SAID)).toBe(false)
    expect(without.has(MEMO)).toBe(false)
    // The scope keeps its own.
    expect(scope.get(SAID)).toBe(said)
  })
})

describe('elementWithout', () => {
  // The element of a `for_each` in the scope without what was given: the one
  // in the same place, where it has the same key.
  const NONE = expect.objectContaining({ unkeyed: true })
  const scopes = (held: unknown, without: unknown): [Scope, Scope] => [
    new Map<string, unknown>([['var.sets', held]]),
    new Map<string, unknown>([['var.sets', without]]),
  ]
  const FOR_EACH = interp('var.sets')

  it('is the element in the same place, with the value that it has there', () => {
    const [scope, without] = scopes(
      { a: { env: 'dev', id: 'i-1' }, b: { env: 'prod', id: 'i-2' } },
      {
        a: { env: 'dev', id: NEVER_KNOWN },
        b: { env: 'prod', id: NEVER_KNOWN },
      },
    )
    const at = elementWithout(FOR_EACH, scope, without)
    expect(at(el('b', { env: 'prod', id: 'i-2' }))).toEqual(
      el('b', { env: 'prod', id: NEVER_KNOWN }),
    )
  })

  it('is none where the element in that place has another key', () => {
    // The first was worked out with a name of the module in between.
    const [scope, without] = scopes(
      ['production', 'development'],
      [NEVER_KNOWN, 'development'],
    )
    const at = elementWithout(FOR_EACH, scope, without)
    expect(at(el('production', 'production'))).toEqual(NONE)
    expect(at(el('development', 'development'))).toEqual(
      el('development', 'development'),
    )
  })

  it('is none for a key that the scope has twice: which is which is not known', () => {
    const [scope, without] = scopes(
      ['development', 'development', 'staging'],
      [NEVER_KNOWN, 'development', 'staging'],
    )
    const at = elementWithout(FOR_EACH, scope, without)
    expect(at(el('development', 'development'))).toEqual(NONE)
    expect(at(el('staging', 'staging'))).toEqual(el('staging', 'staging'))
  })

  it('is none where the other scope has no element in that place, or does not work the `for_each` out', () => {
    const [scope, shorter] = scopes(['a', 'b'], ['a'])
    expect(elementWithout(FOR_EACH, scope, shorter)(el('b', 'b'))).toEqual(NONE)
    const [, unknown] = scopes(['a', 'b'], NEVER_KNOWN)
    expect(elementWithout(FOR_EACH, scope, unknown)(el('a', 'a'))).toEqual(NONE)
  })

  it('is none where the scope itself does not work the `for_each` out', () => {
    const [scope, without] = scopes(NEVER_KNOWN, ['a'])
    expect(elementWithout(FOR_EACH, scope, without)(el('a', 'a'))).toEqual(NONE)
  })

  it('is none for a block that has no `for_each`', () => {
    // A call without one can still name `each.*` in an argument.
    const [scope, without] = scopes(['a'], ['a'])
    expect(elementWithout(undefined, scope, without)(el('a', 'a'))).toEqual(
      NONE,
    )
  })

  it('is none for two elements that are in the place of each other there', () => {
    // The key is there, and once in the scope: but not in that place.
    const [scope, without] = scopes(['a', 'b'], ['b', 'a'])
    const at = elementWithout(FOR_EACH, scope, without)
    expect(at(el('a', 'a'))).toEqual(NONE)
    expect(at(el('b', 'b'))).toEqual(NONE)
  })

  it('is none for an element that has no key', () => {
    const [scope, without] = scopes(['a'], ['a'])
    const at = elementWithout(FOR_EACH, scope, without)
    expect(at({ key: 'a', value: 'a', unkeyed: true })).toEqual(NONE)
  })

  it('takes a key of a map that was given by the key that is never worked out', () => {
    const key = `${interp('local.name')}-orders`
    const given = { [key]: { env: 'production' } }
    const [scope, without] = scopes(given, unworked(given))
    expect(
      elementWithout(FOR_EACH, scope, without)(el(key, given[key])),
    ).toEqual(el(key + NEVER_KNOWN, { env: 'production' }))
  })

  it('leaves a key that the block writes itself as it is written', () => {
    const key = interp('var.own')
    const forEach = { [key]: 1, production: 2 }
    const scope: Scope = new Map()
    expect(elementWithout(forEach, scope, scope)(el(key, 1))).toEqual(
      el(key, 1),
    )
  })
})

describe('scopingValueOf', () => {
  // What says which environment or region a resource is in: worked out in the
  // scope, and again in the scope without what was given.
  const RAW = interp('var.env')
  const marked = (held: unknown, mark: unknown): Scope =>
    new Map<string, unknown>([
      ['var.env', held],
      [argumentGiven('env'), mark],
    ])

  it('is the value where it is the same without what was given', () => {
    expect(scopingValueOf(RAW, marked('production', 'production'))).toEqual({
      kind: 'literal',
      value: 'production',
    })
  })

  it('is not known where it is not known there', () => {
    expect(scopingValueOf(RAW, marked('production', NEVER_KNOWN))).toEqual({
      kind: 'unresolved',
      expr: RAW,
      because: GIVEN_BY_CALL,
    })
  })

  it('is not known where it is another value there', () => {
    // The binder marks an argument with the value that it binds, or with one
    // that is not known: no call makes this scope. If one ever does, pluvian
    // must not choose between the two values.
    expect(scopingValueOf(RAW, marked('production', 'staging'))).toEqual({
      kind: 'unresolved',
      expr: RAW,
      because: GIVEN_BY_CALL,
    })
  })
})
