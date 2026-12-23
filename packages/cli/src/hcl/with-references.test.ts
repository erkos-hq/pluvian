import { describe, expect, it } from 'vitest'
import type { ForEachElement, Scope } from './normalize'
import { UNKNOWN_ELEMENT } from './normalize'
import { MEMO, NEVER_KNOWN } from './unwritten'
import { nothingSaid, SAID } from './why-unknown'
import {
  setWrittenIn,
  withoutEmptyTexts,
  withReferences,
} from './with-references'

const interp = (code: string): string => '$' + `{${code}}`
const scopeOf = (entries: readonly (readonly [string, unknown])[]): Scope =>
  new Map<string, unknown>(entries)

describe('withReferences', () => {
  it('has a reference for each single value with a name, and the lists and maps as they are', () => {
    const list = [{ DB_PASSWORD: 'x' }]
    const map = { DB_PASSWORD: 'x' }
    const names = new Set(['var.password'])
    const scope = scopeOf([
      ['var.password', 'hunter2'],
      ['local.password', 'hunter2'],
      ['var.count', 0],
      ['var.on', false],
      ['var.list', list],
      ['local.map', map],
      ['var.none', null],
      // The name of something else, which can be a list.
      ['local.alias', interp('var.list')],
      ['names', names],
      ['mark', true],
    ])
    expect([...withReferences(scope)]).toEqual([
      ['var.password', NEVER_KNOWN],
      ['local.password', NEVER_KNOWN],
      ['var.count', NEVER_KNOWN],
      ['var.on', NEVER_KNOWN],
      ['var.list', list],
      ['local.map', map],
      ['var.none', null],
      ['local.alias', interp('var.list')],
      ['names', names],
      ['mark', true],
    ])
    expect(scope.get('var.password')).toBe('hunter2')
  })

  it('has what the call of a module gives, worked out in that scope of the caller', () => {
    const caller = scopeOf([['var.password', 'hunter2']])
    const list = (from: Scope) => [{ DB_PASSWORD: from.get('var.password') }]
    const scope = scopeOf([
      ['var.env', list(caller)],
      ['var.password', 'hunter2'],
      ['var.other', 'x'],
      // The element of the call.
      ['each.key', 'a'],
      ['each.value', 'hunter2'],
    ])
    setWrittenIn(scope, {
      scope: caller,
      args: () => [
        ['env', list(withReferences(caller))],
        ['password', 'hunter2'],
      ],
    })
    const there = withReferences(scope)
    expect(there.get('var.env')).toEqual([{ DB_PASSWORD: NEVER_KNOWN }])
    expect(there.get('var.password')).toBe(NEVER_KNOWN)
    expect(there.get('var.other')).toBe(NEVER_KNOWN)
    expect(there.has('each.key') || there.has('each.value')).toBe(false)
  })

  it('has the element of an instance, or none', () => {
    const module = scopeOf([['var.password', 'hunter2']])
    const instance = (element: ForEachElement): Scope =>
      withReferences(
        setWrittenIn(
          new Map(module).set('each.key', 'a').set('each.value', 'hunter2'),
          { scope: module, element: () => element },
        ),
      )
    const there = instance({ key: 'a', value: NEVER_KNOWN })
    expect(there.get('each.key')).toBe('a')
    expect(there.get('each.value')).toBe(NEVER_KNOWN)
    expect(there.get('var.password')).toBe(NEVER_KNOWN)
    const none = instance(UNKNOWN_ELEMENT)
    expect(none.has('each.key') || none.has('each.value')).toBe(false)
  })

  it('is made once, and the scopes of the callers first: a long row of calls is no deep recursion', () => {
    let made = 0
    let scope = scopeOf([['var.x', ['written']]])
    const root = scope
    for (let depth = 0; depth < 20_000; depth++) {
      const caller = scope
      scope = setWrittenIn(scopeOf([['var.x', 'default']]), {
        scope: caller,
        args: () => {
          made++
          return [['x', withReferences(caller).get('var.x')]]
        },
      })
    }
    expect(withReferences(scope).get('var.x')).toBe(root.get('var.x'))
    expect(withReferences(scope)).toBe(withReferences(scope))
    expect(made).toBe(20_000)
  })

  it('has nothing of what the scope remembers: that was said of other values', () => {
    const said = nothingSaid()
    const memo = new Map([['var.a', true]])
    const scope = scopeOf([
      [SAID, said],
      [MEMO, memo],
    ])
    const there = withReferences(scope)
    expect(there.has(SAID) || there.has(MEMO)).toBe(false)
    // The scope keeps its own.
    expect([scope.get(SAID), scope.get(MEMO)]).toEqual([said, memo])
  })
})

describe('withoutEmptyTexts', () => {
  it('has a reference for each empty text, at any depth', () => {
    const value = JSON.parse(
      '{ "db": [{ "user": "app", "password": "" }, ""], "__proto__": "", "port": 0, "none": null }',
    ) as unknown
    const out = withoutEmptyTexts(value)
    expect(JSON.stringify(out)).toBe(
      JSON.stringify(value).replaceAll('""', JSON.stringify(NEVER_KNOWN)),
    )
    expect(withoutEmptyTexts('')).toBe(NEVER_KNOWN)
    expect(withoutEmptyTexts(' ')).toBe(' ')
  })

  it('is the same list or map without one, and made once with one', () => {
    const without = { list: [{ user: 'app' }], none: null }
    expect(withoutEmptyTexts(without)).toBe(without)
    const one = { password: '' }
    expect(withoutEmptyTexts(one)).toBe(withoutEmptyTexts(one))
    expect(one).toEqual({ password: '' })
  })
})
