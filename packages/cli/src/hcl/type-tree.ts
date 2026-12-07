/**
 * A variable's declared `type`, read whole (7c gates round 24): which parts
 * of its value Terraform holds as numbers, which as text, which as it finds
 * them (`any`). `normalize.ts` converts only the types `Declared` names; for
 * the rest — objects, tuples — pluvian holds the value as written, and this
 * says what Terraform holds instead.
 */
import { isDecimalText, looksNumeric, printsAsTerraform } from './scalar'

export type TypeTree =
  | { readonly kind: 'number' | 'string' | 'bool' | 'any' }
  | { readonly kind: 'list' | 'set' | 'map'; readonly of: TypeTree }
  | {
      readonly kind: 'object'
      readonly fields: ReadonlyMap<string, TypeTree>
    }
  | { readonly kind: 'tuple'; readonly items: readonly TypeTree[] }

/** One step into a value: an attribute, a constant key, a position, any item. */
export type Step =
  | { readonly field: string }
  | { readonly key: string }
  | { readonly index: number }
  | { readonly item: true }

/** How deep a type is read: deeper, it is not one pluvian knows. */
const MAX_DEPTH = 64

interface Reader {
  readonly s: string
  i: number
}

/** Skip blanks and comments (`#`, `//`, `/* … *\/`). */
function blank(r: Reader): void {
  for (;;) {
    const c = r.s[r.i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') r.i++
    else if (c === '#' || (c === '/' && r.s[r.i + 1] === '/')) {
      const end = r.s.indexOf('\n', r.i)
      r.i = end === -1 ? r.s.length : end
    } else if (c === '/' && r.s[r.i + 1] === '*') {
      const end = r.s.indexOf('*/', r.i + 2)
      r.i = end === -1 ? r.s.length : end + 2
    } else return
  }
}

function eat(r: Reader, ch: string): boolean {
  blank(r)
  if (r.s[r.i] !== ch) return false
  r.i++
  return true
}

const WORD = /[A-Za-z_][A-Za-z0-9_-]*/y

function word(r: Reader): string | undefined {
  blank(r)
  WORD.lastIndex = r.i
  const m = WORD.exec(r.s)
  if (m === null) return undefined
  r.i = WORD.lastIndex
  return m[0]
}

/** A quoted attribute name (`"a-b" = string`). */
function quoted(r: Reader): string | undefined {
  blank(r)
  if (r.s[r.i] !== '"') return undefined
  const end = r.s.indexOf('"', r.i + 1)
  if (end === -1) return undefined
  const name = r.s.slice(r.i + 1, end)
  if (name.includes('\\')) return undefined
  r.i = end + 1
  return name
}

/** Skip an `optional(…)` default up to its closing `)`, left unread. */
function skipDefault(r: Reader): boolean {
  let depth = 0
  while (r.i < r.s.length) {
    const c = r.s[r.i] as string
    if (c === '"') {
      let j = r.i + 1
      while (j < r.s.length && r.s[j] !== '"') j += r.s[j] === '\\' ? 2 : 1
      if (j >= r.s.length) return false
      r.i = j + 1
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return c === ')'
      depth--
    }
    r.i++
  }
  return false
}

function field(r: Reader, depth: number): TypeTree | undefined {
  const at = r.i
  if (word(r) === 'optional' && eat(r, '(')) {
    const t = typeAt(r, depth + 1)
    if (t === undefined) return undefined
    if (eat(r, ',') && !skipDefault(r)) return undefined
    return eat(r, ')') ? t : undefined
  }
  r.i = at
  return typeAt(r, depth + 1)
}

function typeAt(r: Reader, depth: number): TypeTree | undefined {
  if (depth > MAX_DEPTH) return undefined
  const name = word(r)
  switch (name) {
    case 'number':
    case 'string':
    case 'bool':
    case 'any':
      return { kind: name }
    case 'list':
    case 'set':
    case 'map': {
      if (!eat(r, '(')) return undefined
      const of = typeAt(r, depth + 1)
      return of !== undefined && eat(r, ')') ? { kind: name, of } : undefined
    }
    case 'object': {
      if (!eat(r, '(') || !eat(r, '{')) return undefined
      const fields = new Map<string, TypeTree>()
      for (;;) {
        while (eat(r, ','));
        if (eat(r, '}')) break
        const key = quoted(r) ?? word(r)
        if (key === undefined || !eat(r, '=')) return undefined
        const t = field(r, depth)
        if (t === undefined) return undefined
        fields.set(key, t)
      }
      return eat(r, ')') ? { kind: 'object', fields } : undefined
    }
    case 'tuple': {
      if (!eat(r, '(') || !eat(r, '[')) return undefined
      const items: TypeTree[] = []
      for (;;) {
        if (eat(r, ']')) break
        if (items.length > 0 && !eat(r, ',')) return undefined
        if (eat(r, ']')) break
        const t = typeAt(r, depth + 1)
        if (t === undefined) return undefined
        items.push(t)
      }
      return eat(r, ')') ? { kind: 'tuple', items } : undefined
    }
    default:
      return undefined
  }
}

/** A `type = …` expression's text, read whole; `undefined` for one it does not know. */
export function typeTree(text: string): TypeTree | undefined {
  const r: Reader = { s: text, i: 0 }
  const t = typeAt(r, 0)
  blank(r)
  return t !== undefined && r.i === r.s.length ? t : undefined
}

/** The part of `tree` a path of steps names; `any` stays `any`. */
export function treeAt(
  tree: TypeTree | undefined,
  path: readonly Step[],
): TypeTree | undefined {
  let t = tree
  for (const step of path) {
    if (t === undefined || t.kind === 'any') return t
    if (t.kind === 'list' || t.kind === 'set')
      t = 'field' in step || 'key' in step ? undefined : t.of
    // An index is a key to a map: HCL converts it (`m[0]` is `m["0"]`).
    else if (t.kind === 'map') t = t.of
    else if (t.kind === 'object')
      t =
        'field' in step
          ? t.fields.get(step.field)
          : 'key' in step
            ? t.fields.get(step.key)
            : undefined
    else if (t.kind === 'tuple')
      t = 'index' in step ? t.items[step.index] : undefined
    else return undefined
  }
  return t
}

/**
 * Whether `value` holds a part Terraform converts that pluvian holds as
 * written: text where `tree` has a number, a number pluvian cannot write
 * (`printsAsTerraform`) where it has text. With no tree, any number text or
 * such number counts. `any` converts nothing.
 */
export function keptIn(value: unknown, tree: TypeTree | undefined): boolean {
  if (tree === undefined) return anyNumberText(value)
  if (value === null || value === undefined) return false
  switch (tree.kind) {
    case 'number':
      return typeof value === 'string' && looksNumeric(value)
    case 'string':
      return typeof value === 'number' && !printsAsTerraform(value)
    case 'bool':
    case 'any':
      return false
    case 'list':
    case 'set':
      return Array.isArray(value) && value.some((v) => keptIn(v, tree.of))
    case 'map':
      return (
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.values(value).some((v) => keptIn(v, tree.of))
      )
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) return false
      for (const [k, t] of tree.fields)
        if (
          Object.hasOwn(value, k) &&
          keptIn((value as Record<string, unknown>)[k], t)
        )
          return true
      return false
    case 'tuple':
      return (
        Array.isArray(value) && tree.items.some((t, i) => keptIn(value[i], t))
      )
  }
}

function anyNumberText(value: unknown): boolean {
  if (typeof value === 'string') return isDecimalText(value)
  if (typeof value === 'number') return !printsAsTerraform(value)
  if (value === null || typeof value !== 'object') return false
  return Object.values(value).some(anyNumberText)
}
