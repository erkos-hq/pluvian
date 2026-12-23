/**
 * Each scope as the rule on secrets in an environment reads it: with a reference for each
 * single value that has a name.
 *
 * `DB_PASSWORD = var.db_password` is no secret in a `.tf` file, whatever default the
 * variable has. But where the call of a module gives it in a map, and an element of a
 * `dynamic` block gives it to the block, the scope of the module holds the default, which
 * looks written there. So what an element gives is written only if it is the same here
 * (`agreed`, `without-given.ts`). It is made of the scope itself:
 *  - a variable or a local that holds a single value is the unknown;
 *  - one that holds a list or a map has what is written in it;
 *  - what a call gives, or the `for_each` of a resource, is worked out again, in this
 *    scope of the one that it is written in (`WrittenIn`).
 */
import type { ForEachElement, Scope } from './normalize'
import { holdsExpression } from './outside'
import { MEMO, NEVER_KNOWN } from './unwritten'
import { SAID } from './why-unknown'

/** The scope in which a scope was given something, and what that is in `withReferences` of it. */
type WrittenIn = { readonly scope: Scope } & (
  | {
      /** Of a module: the arguments of the call. */
      readonly args: () => Iterable<readonly [name: string, value: unknown]>
    }
  | {
      /** Of an instance of a resource: its `each.*`. */
      readonly element: () => ForEachElement
    }
)

const WRITTEN_IN = 'pluvian:written-in'

export const setWrittenIn = (scope: Scope, given: WrittenIn): Scope =>
  scope.set(WRITTEN_IN, given)

const writtenIn = (scope: Scope): WrittenIn | undefined =>
  scope.get(WRITTEN_IN) as WrittenIn | undefined

/** What stands for a value that has a name. A `null` is none, and a text with an expression
 *  can be the name of a list. */
const asReference = (value: unknown): unknown =>
  typeof value === 'object' || holdsExpression(value) ? value : NEVER_KNOWN

const made = new WeakMap<Scope, Scope>()

/** `scope`, with a reference for each single value. Made once for a scope, from the
 *  outermost caller on: a long row of calls is no deep recursion. */
export function withReferences(scope: Scope): Scope {
  const waiting: Scope[] = []
  for (
    let from: Scope | undefined = scope;
    from !== undefined && !made.has(from);
    from = writtenIn(from)?.scope
  )
    waiting.push(from)
  while (waiting.length > 0) {
    const from = waiting.pop() as Scope
    made.set(from, oneWithReferences(from))
  }
  return made.get(scope) as Scope
}

/** The one scope: that of what it was given is made already. */
function oneWithReferences(scope: Scope): Scope {
  const given = writtenIn(scope)
  if (given && 'element' in given) {
    const { key, value, unkeyed } = given.element()
    const out: Scope = new Map(made.get(given.scope))
    return unkeyed ? out : out.set('each.key', key).set('each.value', value)
  }
  const out: Scope = new Map(scope)
  for (const [key, value] of scope)
    if (/^(?:var|local)\./.test(key)) out.set(key, asReference(value))
  for (const [name, value] of given?.args() ?? [])
    out.set(`var.${name}`, asReference(value))
  // The one of the call is no `each.*` of what is in the module.
  out.delete('each.key')
  out.delete('each.value')
  // What the scope remembers was said of its own values.
  out.delete(MEMO)
  out.delete(SAID)
  return out
}

const filled = new WeakMap<object, unknown>()

/**
 * A value with a reference for each empty text in it. In the default of an object, that
 * is a place for a secret and not one: `{ user = "app", password = "" }`. A list or a map
 * without one is the same object. It is made once: it can be the element of very many
 * blocks.
 */
export function withoutEmptyTexts(value: unknown): unknown {
  if (value === '') return NEVER_KNOWN
  if (value === null || typeof value !== 'object') return value
  const had = filled.get(value)
  if (had !== undefined) return had
  const entries = Object.entries(value)
  const items = entries.map(([, item]) => withoutEmptyTexts(item))
  const isSame = items.every((item, at) => item === entries[at]?.[1])
  // fromEntries defines own properties: a `__proto__` key stays a key.
  const made = Array.isArray(value)
    ? items
    : Object.fromEntries(entries.map(([key], at) => [key, items[at]]))
  const out = isSame ? value : made
  filled.set(value, out)
  return out
}
