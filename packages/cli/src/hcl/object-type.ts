/**
 * What the type of a variable says of the objects in its value: whether one leaves an
 * `optional(…)` attribute out. Terraform gives an object each attribute of its type, a
 * `null` or a default in the place of what is left out. Only syntax: no value is looked
 * up here.
 */
import type { CodeMask } from './code-mask'
import {
  argumentsOf,
  entriesOf,
  expressionIn,
  inBrackets,
  partOf,
  quotedText,
} from './expression'

/** A type, as far as it says what is in an object or in a list or a map. A type in it is
 *  read when a value has something there: it can go much deeper than any value does. */
export type Shape =
  | {
      readonly attributes: ReadonlyMap<string, Attribute>
      /** How many of them are optional. */
      readonly optional: number
    }
  | { readonly each: Inner }
  /** An object type that cannot be read. */
  | 'unread'

type Inner = () => Shape | undefined

interface Attribute {
  readonly isOptional: boolean
  readonly shape: Inner
}

/** The shape of a type in another one, which is read once. */
function inner(type: CodeMask): Inner {
  let read: { readonly shape: Shape | undefined } | undefined
  return () => (read ??= { shape: shapeIn(type) }).shape
}

/** What is in the parentheses of `<name>(…)`, if a type is that. */
function inCall(type: CodeMask, name: string): CodeMask | undefined {
  const [start] = new RegExp(`^${name}\\s*(?=\\()`).exec(type.mask) ?? []
  return start === undefined
    ? undefined
    : partOf(partOf(type, start.length), 1, -1)
}

function shapeIn(type: CodeMask): Shape | undefined {
  for (const collection of ['map', 'list', 'set']) {
    const of = inCall(type, collection)
    if (of) return { each: inner(of) }
  }
  const inside = inCall(type, 'object')
  if (!inside) return undefined
  if (!inBrackets(inside.mask)) return 'unread'
  const attributes = new Map<string, Attribute>()
  for (const { key, gives } of entriesOf(partOf(inside, 1, -1))) {
    if (!key) return 'unread'
    const optional = inCall(gives, 'optional')
    attributes.set(quotedText(key.code) ?? key.code, {
      isOptional: optional !== undefined,
      shape: inner((optional && argumentsOf(optional)[0]) ?? gives),
    })
  }
  const optional = [...attributes.values()].filter((a) => a.isOptional).length
  return { attributes, optional }
}

/** The shape of a type, as it is written: `${object({…})}`, or without the `${…}` in a
 *  `.tf.json` file. */
export function shapeOf(type: unknown): Shape | undefined {
  const text = String(type)
  const whole = expressionIn(text.startsWith('${') ? text : `\${${text}}`)
  return whole && shapeIn(whole)
}

/** Adds the objects in a value that leave out an `optional(…)` attribute of its type. */
export function addLeavingOut(
  to: WeakSet<object>,
  value: unknown,
  shape: Shape | undefined,
): void {
  if (typeof value !== 'object' || value === null || !shape) return
  if (shape === 'unread') {
    to.add(value)
    return
  }
  if ('each' in shape) {
    for (const item of Object.values(value))
      addLeavingOut(to, item, shape.each())
    return
  }
  // Only what the value has is gone through: the type can have much more.
  let missing = shape.optional
  for (const [name, item] of Object.entries(value)) {
    const attribute = shape.attributes.get(name)
    if (!attribute) continue
    if (attribute.isOptional) missing--
    addLeavingOut(to, item, attribute.shape())
  }
  if (missing > 0) to.add(value)
}
