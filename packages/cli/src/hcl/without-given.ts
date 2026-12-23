/**
 * Each scope of a module as it is without what the call of the module gave
 * and the caller did not work out.
 *
 * A call can give a variable a text with an expression that the caller does
 * not work out. The names in it are the caller's, and the module can have a
 * variable or a local of the same name: what the module works out with such a
 * text is not what Terraform gives (ROADMAP, "Compound module-call arguments
 * in the caller's scope"). A module can pass the result on to a module that it
 * calls, and there it looks written.
 *
 * What says which environment or region a resource is in must not go by a
 * name that pluvian made up. So it is worked out a second time, in this scope,
 * where each such text is the unknown (`unworked`), and is known only if it is
 * the same value here (`scopingValueOf`, `normalize.ts`). In the same way, the
 * text of an attribute is one that the module wrote only if it is the same text
 * here (`isGiven`). The values are the engine's own: what the binder binds
 * (`call-args.ts`) and what the resolver works out (`normalize.ts`), in a scope
 * that differs. So a part that the caller did work out is read, beside one that
 * it did not.
 *
 * It is made of the scope itself:
 *  - a variable holds what it holds, without each text with an expression;
 *  - a variable that the call marked (`argumentGiven`, `outside.ts`) holds
 *    what it is marked with: its argument, bound in this scope of the caller;
 *  - `each.*` is the element that the scope is marked with (`ELEMENT_GIVEN`):
 *    the one in the same place in this scope of the block that has the
 *    `for_each`, and none where that has another key there
 *    (`elementWithout`, `normalize.ts`).
 *
 * In this scope a list that the module writes has the unknown for an item
 * that is not known, where another scope does not work the list out
 * (`resolveArrayLiteral`, `normalize.ts`): the items beside it are read.
 *
 * A mark is worked out when it is first read (`Later`): few arguments say an
 * environment or a region, and most scopes are never asked for.
 */
import type { ForEachElement, Scope } from './normalize'
import { argumentGiven, ELEMENT_GIVEN, holdsExpression } from './outside'
import {
  MEMO,
  NEVER_KNOWN,
  RESERVED_UNKNOWN_VARIABLE,
  ROOT_SCOPE,
} from './unwritten'
import { SAID } from './why-unknown'

/** A value that is worked out when it is first read, and once. */
export class Later<T> {
  private made: { readonly value: T } | undefined
  constructor(private make: (() => T) | undefined) {}
  get value(): T {
    if (this.made === undefined) {
      this.made = { value: (this.make as () => T)() }
      // What it was made of is not kept.
      this.make = undefined
    }
    return this.made.value
  }
}

/** A value, read now if it is one for later. */
export const now = (v: unknown): unknown => (v instanceof Later ? v.value : v)

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * What `unworked` made of a list or a map that holds an expression: a list,
 * a map, or the unknown for a map as a whole. And a list or a map that it
 * made, for itself.
 */
const left = new WeakMap<object, unknown>()

/**
 * A key of a map that was given, where it holds an expression: with the
 * unknown after it. The names in such a key are the caller's, so it must not
 * be worked out here. It is still a key: the text that it starts with says
 * whether it can be a tag (`templateKeyPrefix`), and the value under it is as
 * it is written. A key that has the unknown after it already is left so: a
 * map can be passed on, module by module, and the call copies it.
 *
 * So the ending does not say who wrote it. A project can write the name of
 * the unknown after a key itself, and then two keys of a map can become one
 * (`unworkedMap`).
 */
export const unworkedKey = (key: string): string =>
  holdsExpression(key) && !key.endsWith(NEVER_KNOWN) ? key + NEVER_KNOWN : key

/**
 * A map without what is not worked out in it. Where two of its keys become
 * one key (`unworkedKey`), an entry would have the value of another: no key
 * of the map says which element it is then, so the map is the unknown.
 */
function unworkedMap(map: object): Record<string, unknown> | string {
  const entries = Object.entries(map).map(([key, v]) => [
    unworkedKey(key),
    unworked(v),
  ])
  // fromEntries defines own properties: a `__proto__` key stays a key.
  const out: Record<string, unknown> = Object.fromEntries(entries)
  return Object.keys(out).length === entries.length ? out : NEVER_KNOWN
}

/**
 * A value without what is not worked out in it: each text with an expression
 * is the unknown, at any depth, and each key with one is a key that is never
 * worked out (`unworkedKey`), or the map is the unknown as a whole
 * (`unworkedMap`). A list or a map without one is the same object, and one
 * with one is made once: the instances of a module share what the call
 * gives. What this made is left as it is.
 */
export function unworked(value: unknown): unknown {
  if (typeof value === 'string')
    return holdsExpression(value) ? NEVER_KNOWN : value
  if (value === null || typeof value !== 'object' || !holdsExpression(value))
    return value
  const had = left.get(value)
  if (had !== undefined) return had
  const out = Array.isArray(value) ? value.map(unworked) : unworkedMap(value)
  left.set(value, out)
  if (typeof out !== 'string') left.set(out, out)
  return out
}

/**
 * A value with only what is known of it without what was given: what is the same in
 * `without`, which is what it is in that scope (`withoutGiven`), and is no text of the
 * module itself that reads what was given (`readsIt`). Each other text, number or the
 * like in it is the unknown. A map keeps its keys, as a finding can name one. A value of
 * which all is known is the same object.
 */
export function agreed(
  value: unknown,
  without: unknown,
  readsIt: (text: string) => boolean,
): unknown {
  // Not looked through: a map can be the element of very many blocks.
  if (value === without && !holdsExpression(value)) return value
  if (Array.isArray(value)) {
    if (!Array.isArray(without) || without.length !== value.length)
      return NEVER_KNOWN
    const items = value.map((item, at) => agreed(item, without[at], readsIt))
    return items.every((item, at) => item === value[at]) ? value : items
  }
  if (!isPlainObject(value))
    return value === without && !readsIt(value as string) ? value : NEVER_KNOWN
  const of = isPlainObject(without) ? without : {}
  const had = Object.entries(value)
  const entries = had.map(([key, item]) => {
    const name = Object.hasOwn(of, key) ? key : unworkedKey(key)
    const other = Object.hasOwn(of, name) ? of[name] : undefined
    return [key, agreed(item, other, readsIt)]
  })
  // fromEntries defines own properties: a `__proto__` key stays a key.
  return entries.every(([, item], at) => item === had[at]?.[1])
    ? value
    : Object.fromEntries(entries)
}

/** Scope key: the scope is one without what was given, made here. */
export const WITHOUT_GIVEN = 'pluvian:without-given'

/**
 * Scope key: the scope of the caller. The marks of a module are bound in
 * that scope without what was given (`bindCallArguments`). None where the
 * call has nothing to mark.
 */
export const CALLER = 'pluvian:caller'

/** The scope key that the unknown names: never bound. */
const UNKNOWN_KEY = `var.${RESERVED_UNKNOWN_VARIABLE}`

/** The start of the scope key of a marked argument, before its name. */
const GIVEN_ARGUMENT = argumentGiven('')

/** The scope made for each scope. */
const made = new WeakMap<Scope, Scope>()

const isElement = (v: unknown): v is ForEachElement =>
  isPlainObject(v) && typeof v.key === 'string'

const callerOf = (scope: Scope): Scope | undefined =>
  scope.get(CALLER) as Scope | undefined

/**
 * `scope` without what the call of the module gave and the caller did not
 * work out (see the module comment). A root is its own: no call gives it a
 * value. So is a scope that this made, and a copy of one. Made once for a
 * scope.
 *
 * A mark is its argument in the scope of the caller without what was given,
 * and that scope has marks of its own. So the scopes of the callers are made
 * first, from the outermost one: a long row of calls is no deep recursion.
 */
export function withoutGiven(scope: Scope): Scope {
  const waiting: Scope[] = []
  for (
    let from: Scope | undefined = scope;
    from !== undefined && !made.has(from);
    from = callerOf(from)
  )
    waiting.push(from)
  while (waiting.length > 1) oneWithout(waiting.pop() as Scope)
  return oneWithout(scope)
}

/** The one scope: those of its callers are made already (`withoutGiven`). */
function oneWithout(scope: Scope): Scope {
  if (scope.has(ROOT_SCOPE) || scope.has(WITHOUT_GIVEN)) return scope
  const had = made.get(scope)
  if (had !== undefined) return had
  const out: Scope = new Map(scope)
  for (const [key, value] of scope)
    if (key.startsWith('var.')) out.set(key, unworked(value))
  // After the variables: what one is marked with comes in its place.
  for (const [key, mark] of scope)
    if (key.startsWith(GIVEN_ARGUMENT))
      out.set(`var.${key.slice(GIVEN_ARGUMENT.length)}`, unworked(now(mark)))
  // The name of the unknown has no value in any scope, so none here.
  out.delete(UNKNOWN_KEY)
  const element = now(scope.get(ELEMENT_GIVEN))
  if (element !== undefined && element !== false) {
    out.delete('each.key')
    out.delete('each.value')
    if (isElement(element) && element.unkeyed !== true)
      out.set('each.key', element.key).set('each.value', element.value)
  }
  // What the scope remembers was said of its own values: none of it here.
  // What asks finds nothing, and keeps its own (`memoOf`, `saidIn`).
  out.delete(MEMO)
  out.delete(SAID)
  out.set(WITHOUT_GIVEN, true)
  made.set(scope, out)
  return out
}
