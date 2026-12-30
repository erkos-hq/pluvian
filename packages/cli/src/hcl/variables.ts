/**
 * The variables that a folder declares, and their types. Terraform converts a
 * value to the type of its variable, wherever the value comes from: the default,
 * a `.tfvars` file or the call of a module. What it then compares is the result:
 * a `default = 1` of a `string` is `"1"`, and that is not equal to `1`.
 *
 * Only a value of a simple type is converted here. An object loses what its type does
 * not name, and all that is kept of the rest of its type is what it leaves out
 * (`object-type.ts`) and that a `null` in it can stand for a default
 * (`mayHaveDefaults`): each attribute that is `optional(…)` is there.
 */
import type { Hcl2JsonRoot, Scope } from './normalize'
import {
  addLeavingOut,
  beforeLoss,
  canHave,
  copyLoss,
  hasLostKey,
  shapeOf,
  withoutUnnamed,
  type Shape,
} from './object-type'
import { holdsExpression } from './outside'
import { toBool, toNumber } from './scalar'
import { RESERVED_UNKNOWN_VARIABLE } from './unwritten'

/** Scope key: the `Types` of a folder. */
const TYPES = 'pluvian:types'

interface Types {
  readonly typeOf: Map<string, unknown>
  /** The variables with an `optional(…)` in their type, or in that of a variable that the
   *  call of the module gives them. */
  readonly withOptional: Set<string>
  /** The shapes of the types, where they have one. */
  readonly shapes: Map<string, Shape>
  /** The objects that leave something out of the type that a variable here has. */
  readonly leavingOut: WeakSet<object>
  /** Whether each text that was asked for names one of `withOptional`. */
  readonly namesOne: Map<string, boolean>
  /** The variables whose value Terraform may hold as one of another type. */
  readonly unlike: Set<string>
  /** Whether each condition that was asked for, and each local in it, compares one
   *  of these. */
  readonly compares: Map<string, boolean>
  /** Whether each value that is compared is one of these. */
  readonly isOne: Map<string, boolean>
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const typesIn = (scope: Scope): Types | undefined =>
  scope.get(TYPES) as Types | undefined

/**
 * What the folder says of each variable. `roots` are its files in the order that
 * Terraform reads them in: an override file is last, and only what it says is
 * replaced.
 */
export function declaredVariables(
  roots: readonly Hcl2JsonRoot[],
): Map<string, Map<string, unknown>> {
  const declared = new Map<string, Map<string, unknown>>()
  for (const { variable } of roots)
    for (const [name, blocks] of Object.entries(variable ?? {})) {
      if (name === RESERVED_UNKNOWN_VARIABLE) continue
      const said = declared.get(name) ?? new Map<string, unknown>()
      declared.set(name, said)
      for (const block of Array.isArray(blocks) ? blocks : [])
        if (isObject(block))
          for (const [argument, value] of Object.entries(block))
            said.set(argument, value)
    }
  return declared
}

/** The digits that a number with a fraction always keeps. */
const MOST_DIGITS = 15

/** Whether a number has all of its digits when it is no text any more. */
const keepsDigits = (text: string): boolean =>
  text.replace(/^-?0*|\./g, '').length <= MOST_DIGITS

/** Whether a number is certain to be the one that is written, and Terraform would
 *  write it so in a text. */
const isExact = (n: number): boolean =>
  Number.isInteger(n)
    ? Number.isSafeInteger(n) && !Object.is(n, -0)
    : /^-?\d+\.\d+$/.test(String(n)) && keepsDigits(String(n))

/** Whether two values of different types are one if Terraform makes a text of both:
 *  `3` and `"3"`. */
export const isSameAsText = (a: unknown, b: unknown): boolean =>
  typeof a !== typeof b &&
  String(a) === String(b) &&
  [a, b].every((v) => typeof v !== 'number' || isExact(v))

/** A type as it is written: `number` for `${number}`, which is the same. */
const typeName = (type: unknown): string =>
  String(type).replace(/^\$\{|\}$/g, '')

/**
 * A value as one of the type, where that is a simple one. What Terraform would
 * refuse stays as it is, and so does a number that has lost digits, or would, or
 * that Terraform writes in another way: `"1e3"` or `"-0"` for a `number`.
 */
function converted(value: unknown, type: unknown): unknown {
  const to = typeName(type)
  if (to === 'number') {
    const n = toNumber(value)
    return keepsDigits(String(value)) && !Object.is(n, -0) ? n : value
  }
  // Terraform refuses a number, but takes the text that a conditional makes of it.
  // The two look the same here.
  if (to === 'bool')
    return toBool(value === 0 || value === 1 ? String(value) : value)
  if (to !== 'string') return value
  return typeof value === 'boolean' ||
    (typeof value === 'number' && isExact(value))
    ? String(value)
    : value
}

/** A value as the variable `name` of the folder of `scope` holds it. */
export function asVariable(
  scope: Scope,
  name: string,
  value: unknown,
): unknown {
  const types = typesIn(scope)
  return withoutUnnamed(
    converted(value, types?.typeOf.get(name)),
    types?.shapes.get(name),
  )
}

/**
 * Whether the variable `name` can have a key in its value. `asVariable` drops one that
 * its type does not name, but not in an expression: that is a text.
 */
export const canHaveKey = (scope: Scope, name: string, key: string): boolean =>
  canHave(typesIn(scope)?.shapes.get(name), key)

/**
 * Whether a value is one of a type, where that is `number` or `string`, as far as
 * the value is known. A `bool` is always held as one: `toBool` knows each text that
 * Terraform takes for it.
 */
function isOfType(value: unknown, type: unknown): boolean {
  const to = typeName(type)
  return (
    (to !== 'number' && to !== 'string') ||
    value === null ||
    holdsExpression(value) ||
    typeof value === to
  )
}

/** Gives the variable `name` of the folder of `scope` a value. */
export function bindVariable(scope: Scope, name: string, value: unknown): void {
  const types = typesIn(scope)
  const held = asVariable(scope, name, value)
  scope.set(`var.${name}`, held)
  if (types?.withOptional.has(name))
    addLeavingOut(types.leavingOut, held, types.shapes.get(name))
  if (isOfType(held, types?.typeOf.get(name))) types?.unlike.delete(name)
  else types?.unlike.add(name)
}

/** The shapes of the types in a folder, by their text, for the first of its files. */
const shapesIn = new WeakMap<Hcl2JsonRoot, Map<string, Shape | undefined>>()

/** The shape of a type in a folder. It is read once for all instances of a module. */
function shapeFor(
  type: unknown,
  [file]: readonly Hcl2JsonRoot[],
): Shape | undefined {
  if (!file) return shapeOf(type)
  const read = shapesIn.get(file) ?? new Map<string, Shape | undefined>()
  shapesIn.set(file, read)
  const text = String(type)
  if (!read.has(text)) read.set(text, shapeOf(text))
  return read.get(text)
}

/** Puts the variables in the scope of their folder, with their defaults. */
export function declareVariables(
  scope: Scope,
  roots: readonly Hcl2JsonRoot[],
): void {
  const typeOf = new Map<string, unknown>()
  const withOptional = new Set<string>()
  const shapes = new Map<string, Shape>()
  const types: Types = {
    typeOf,
    withOptional,
    shapes,
    leavingOut: new WeakSet(),
    namesOne: new Map(),
    unlike: new Set(),
    compares: new Map(),
    isOne: new Map(),
  }
  scope.set(TYPES, types)
  for (const [name, said] of declaredVariables(roots)) {
    const type = said.get('type')
    typeOf.set(name, type)
    if (/\boptional\b/.test(String(type))) withOptional.add(name)
    const shape = shapeFor(type, roots)
    if (shape) shapes.set(name, shape)
    if (said.has('default')) bindVariable(scope, name, said.get('default'))
  }
}

/** A variable or a local, or an element of a `for_each`. */
const REFERENCES = /(?<![\w.-])(?:(var|local)\.([\w-]+)|each\.value(?![\w-]))/g

/** The texts with an expression in a value: itself, or those in a list or a map. */
const textsOf = (value: unknown): string[] =>
  typeof value === 'string'
    ? value.includes('${')
      ? [value]
      : []
    : value !== null && typeof value === 'object'
      ? Object.values(value).flatMap(textsOf)
      : []

/**
 * Whether a value names one of `withOptional`. An element of a `for_each` is one, if the
 * folder has one. Each text is read once: many calls can be given a long local.
 */
function namesOneWithOptional(raw: unknown, scope: Scope): boolean {
  const types = typesIn(scope)
  if (!types?.withOptional.size) return false
  return textsOf(raw).some((text) => {
    const answer = types.namesOne.get(text) ?? leadsToOne(text, scope, types)
    types.namesOne.set(text, answer)
    return answer
  })
}

/** What `namesOneWithOptional` remembers of a text. */
function leadsToOne(text: string, scope: Scope, types: Types): boolean {
  const seen = new Set<string>()
  const values: unknown[] = [text]
  // Goes on over what is added on the way: what a local stands for.
  for (const value of values)
    for (const written of textsOf(value))
      for (const [name, root, own = ''] of written.matchAll(REFERENCES)) {
        if (root === undefined) return true
        if (seen.has(name)) continue
        seen.add(name)
        if (root === 'local') values.push(scope.get(name))
        else if (types.withOptional.has(own)) return true
      }
  return false
}

/** The objects in what a call gives that left something out in the scope of the caller:
 *  they do so in each module, whatever type it has for them. */
const givenLeavingOut = new WeakSet<object>()

/** Whether a value is an object that a variable has, and that leaves an `optional(…)`
 *  attribute of its type out: Terraform has that one too. */
export const leavesOut = (value: unknown, scope: Scope): boolean =>
  isObject(value) &&
  (givenLeavingOut.has(beforeLoss(value)) ||
    typesIn(scope)?.leavingOut.has(value) === true)

/** Whether an object has another element in the place of a key that it lost to its type:
 *  an attribute that it leaves out. */
export const hasOneUnseen = (value: object, scope: Scope): boolean =>
  hasLostKey(value) && leavesOut(value, scope)

/** Whether a value has something in it although it reads as an empty map: an object of
 *  which each attribute is optional. */
export const isOnlyLeftOut = (value: unknown, scope: Scope): boolean =>
  isObject(value) && Object.keys(value).length === 0 && leavesOut(value, scope)

/** Remembers for the copy of an object, which a call gives, what `leavesOut` says of it
 *  in the scope of the caller, and whether it has lost something (`hasLost`). */
export function passOn(object: object, copy: unknown, caller: Scope): void {
  if (!isObject(copy)) return
  if (leavesOut(object, caller)) givenLeavingOut.add(copy)
  copyLoss(object, copy)
}

/** Whether a value is a list or a map that is written, maybe in a local: there is no
 *  more in it than that. */
function isWritten(raw: unknown, scope: Scope): boolean {
  const { value, variable } = behindLocals(raw, scope)
  return variable === undefined && typeof value === 'object'
}

/**
 * Whether what a list or a map has as `null` can have a default in its place: it is of
 * a variable with an `optional(…)` in its type.
 */
export const mayHaveDefaults = (raw: unknown, scope: Scope): boolean =>
  !isWritten(raw, scope) && namesOneWithOptional(raw, scope)

/** A variable or a local, with the sign of a comparison after or before it. */
const COMPARED =
  /(?<![\w.-])(var|local)\.([\w-]+)(?=(\s*[!=]=)?)|[!=]=\s*"\$\{\s*(var|local)\.([\w-]+)/g

/** Locals in locals are not followed for longer, nor those in a circle. */
const MOST_LOCALS = 20

/**
 * Whether a condition compares a variable whose value Terraform may hold as one of
 * another type (`unlike`): then it is not known whether it holds. A switch, which
 * is compared with nothing, is a bool in any case.
 */
export function comparesUnlike(code: string, scope: Scope): boolean {
  const types = typesIn(scope)
  return (
    !!types && types.unlike.size > 0 && comparesIn(code, false, scope, types)
  )
}

/** The same for a local in it, which is a condition of its own or a value that is
 *  `compared`. Each is read once: a thousand resources can share a long one. */
function comparesIn(
  text: unknown,
  compared: boolean,
  scope: Scope,
  types: Types,
  depth = MOST_LOCALS,
): boolean {
  if (typeof text !== 'string') return false
  if (depth === 0) return true
  const answers = compared ? types.isOne : types.compares
  const had = answers.get(text)
  if (had !== undefined) return had
  const answer = [...text.matchAll(COMPARED)].some(
    ([, left, leftName, sign, right, rightName]) => {
      const name = leftName ?? rightName ?? ''
      const isCompared = compared || sign !== undefined || right !== undefined
      return (left ?? right) === 'local'
        ? comparesIn(
            scope.get(`local.${name}`),
            isCompared,
            scope,
            types,
            depth - 1,
          )
        : isCompared && types.unlike.has(name)
    },
  )
  answers.set(text, answer)
  return answer
}

const SOLE = /^\$\{(var|local)\.([\w-]+)\}$/

/**
 * What stands behind a value that is only a local, or one through another: the
 * value of the last one, or a variable.
 */
function behindLocals(
  raw: unknown,
  scope: Scope,
): { readonly value: unknown; readonly variable?: string } {
  let value = raw
  for (let left = MOST_LOCALS; left > 0; left--) {
    const [, root, name = ''] =
      (typeof value === 'string' && SOLE.exec(value)) || []
    if (root === undefined) return { value }
    if (root === 'var')
      return { value: scope.get(`var.${name}`), variable: name }
    value = scope.get(`local.${name}`)
  }
  return { value }
}

/**
 * Whether the value of a variable or a local is written as it is, here or in a call.
 * What a call gives as an expression has the names of the caller in it, who has other
 * variables.
 */
export const isWrittenOut = (name: string, scope: Scope): boolean =>
  !holdsExpression(behindLocals(`\${${name}}`, scope).value)

/** A text that can be a number or a bool. */
const CONVERTIBLE =
  /^(?:[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[ep][+-]?\d+)?|inf)|true|false)$/i

/**
 * Whether a value is the same for a variable of a type, whatever type it had before.
 * For a `string`, `5` and `"5"` are one, but `"1e3"` is `"1000"` if it was a number,
 * and `"1"` is `"true"` if it was a bool.
 */
function hasOneReading(value: unknown, type: unknown): boolean {
  const to = typeName(type)
  if (to === 'number' || to === 'bool') return true
  if (value === undefined || typeof value === 'object') return true
  const text = String(value)
  if (!CONVERTIBLE.test(text)) return true
  return to === 'string' && (typeof value !== 'string' || isWrittenSo(text))
}

/** Whether a text is the one that Terraform makes of the number or the bool in it. */
const isWrittenSo = (text: string): boolean =>
  text === 'true' ||
  text === 'false' ||
  (toBool(text) === text && String(Number(text)) === text)

/** Whether an argument of a call is certain to be of the type that it is held as:
 *  it is written out, or a variable that is. Not if a conditional gives it, whose
 *  other branch can make a text of it, or a part of a map (`each.value`). */
function isOfOneType(raw: unknown, caller: Scope): boolean {
  const { value, variable } = behindLocals(raw, caller)
  if (holdsExpression(value)) return false
  return variable === undefined || !typesIn(caller)?.unlike.has(variable)
}

/**
 * Gives a variable what a call gives it: `known`, which is the value of `raw` in
 * the scope of the caller. That something in it can have a default (`withOptional`)
 * holds for the variable too. It is `unlike` if its type leaves more than one reading of
 * the value (`hasOneReading`), and the call does not settle which (`isOfOneType`).
 */
export function bindGiven(
  scope: Scope,
  name: string,
  known: unknown,
  raw: unknown,
  caller: Scope,
): void {
  bindVariable(scope, name, known)
  const types = typesIn(scope)
  if (typeof known === 'object' && namesOneWithOptional(raw, caller))
    types?.withOptional.add(name)
  if (
    !hasOneReading(known, types?.typeOf.get(name)) &&
    !isOfOneType(raw, caller)
  )
    types?.unlike.add(name)
}
