/**
 * What the type of a variable says of the objects in its value: whether one leaves an
 * `optional(…)` attribute out, and what one has that its type does not name. Terraform
 * gives an object each attribute of its type, a `null` or a default in the place of what
 * is left out, and no other. Only syntax: no value is looked up here.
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
import { oneForm } from './module-folder'
import { templateKeyPrefix } from './object-keys'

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

type ReadShape = Exclude<Shape, 'unread'>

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
    // Terraform takes a name only: no text with an escape in it, and no expression.
    if (!key || /[\\(]/.test(key.code)) return 'unread'
    const optional = inCall(gives, 'optional')
    attributes.set(oneForm(quotedText(key.code) ?? key.code), {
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
    const of = shape.each()
    if (of) for (const item of Object.values(value)) addLeavingOut(to, item, of)
    return
  }
  // Only what the value has is gone through: the type can have much more.
  let missing = shape.optional
  for (const [name, item] of Object.entries(value)) {
    const attribute = shape.attributes.get(oneForm(name))
    if (!attribute) continue
    if (attribute.isOptional) missing--
    addLeavingOut(to, item, attribute.shape())
  }
  if (missing > 0) to.add(value)
}

/**
 * Whether an object of a type can have what is under a key. Which name a key that is an
 * expression gives is not known, so it can.
 */
export const canHave = (shape: Shape | undefined, key: string): boolean =>
  !shape ||
  shape === 'unread' ||
  'each' in shape ||
  shape.attributes.has(oneForm(key)) ||
  templateKeyPrefix(key) !== null

/** The shape of what a list, a map or an object of a shape has under a key. */
const shapeUnder = (shape: ReadShape, key: string): Shape | undefined =>
  'each' in shape ? shape.each() : shape.attributes.get(oneForm(key))?.shape()

/** The objects that `withoutUnnamed` made, each with what it was before any loss. */
const before = new WeakMap<object, object>()

/** Whether an object, or one in it, has lost something to the type of a variable. */
export const hasLost = (value: object): boolean => before.has(value)

/** What an object was before it lost something. */
export const beforeLoss = (value: object): object => before.get(value) ?? value

/** The objects that lost a key of their own, and not only one of an object in them. */
const lostKey = new WeakSet<object>()

/** Whether an object has lost a key of its own to the type of a variable. */
export const hasLostKey = (value: object): boolean => lostKey.has(value)

/** Remembers that the copy of an object has lost what the object has. */
export function copyLoss(value: object, copy: object): void {
  if (hasLost(value)) before.set(copy, copy)
  if (hasLostKey(value)) lostKey.add(copy)
}

/** What `withoutUnnamed` said of a value, by the shape. Each instance of a module can be
 *  given the same large map. */
const said = new WeakMap<ReadShape, WeakMap<object, unknown>>()

/**
 * A value without what its objects have and their type does not name: Terraform drops
 * that. It is the same value where there is nothing of that in it, and what is in it is
 * never changed (`beforeLoss`).
 */
export function withoutUnnamed(
  value: unknown,
  shape: Shape | undefined,
): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (!shape || shape === 'unread') return value
  // Of a list or a map of texts there is nothing to drop. Terraform refuses a list for
  // an object.
  if ('each' in shape ? !shape.each() : Array.isArray(value)) return value
  const ofShape = said.get(shape) ?? new WeakMap<object, unknown>()
  said.set(shape, ofShape)
  const had = ofShape.get(value)
  if (had !== undefined) return had
  const answer = kept(value, shape)
  ofShape.set(value, answer)
  return answer
}

/** What `withoutUnnamed` leaves of a list, a map or an object. */
function kept(value: object, shape: ReadShape): object {
  const held: [string, unknown][] = []
  let isSame = true
  let losesKey = hasLostKey(value)
  for (const [key, item] of Object.entries(value)) {
    if (!canHave(shape, key)) {
      isSame = false
      losesKey = true
      continue
    }
    const left = withoutUnnamed(item, shapeUnder(shape, key))
    if (left !== item) isSame = false
    held.push([key, left])
  }
  if (isSame) return value
  const to = Array.isArray(value)
    ? held.map(([, item]) => item)
    : Object.fromEntries(held)
  before.set(to, beforeLoss(value))
  if (losesKey) lostKey.add(to)
  return to
}
