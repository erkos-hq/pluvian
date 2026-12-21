/**
 * The references of a file (`aws_subnet.a.id`, `var.x`) in one form. Terraform
 * reads names there, not text, so all of these are the same reference:
 * `aws_subnet . a . id`, the same with a comment or a line end in it,
 * `resource.aws_subnet.a.id`, and `(aws_subnet.a.id)`. hcl2json gives each as it
 * is written. They are written in the plain form right after parsing, once for
 * each file, so that all that looks for a reference in a text finds it.
 */
import { codeInTemplate } from './code-mask'
import type { Hcl2JsonRoot } from './normalize'
import { RESOURCE } from './resources-named'

/** From where to where a text has something that is not in the plain form. */
type Cut = readonly [from: number, to: number]

/** A space, what a comment starts with, a parenthesis or the prefix: a reference
 *  in another form has one of these. */
const MAY_HAVE_CUTS = /[\s/#(]|resource/

/** A dot between two steps of a reference, and not one of `...`. Where it finds
 *  the dot of a number, there is nothing to take out. */
const DOT = /(?<=[\p{ID_Continue}\-*\])])\s*\.\s*(?=[\p{ID_Start}_*\d])/gu

/**
 * `resource.` in front of a type and a name. A type has the name of its provider
 * and a `_`: `resource.value.x` is the iterator of a `dynamic "resource"` block.
 */
const PREFIX =
  /(?<![\p{ID_Continue}-]|\.\s*)resource\s*\.\s*(?=[a-z][a-z\d-]*_[\p{ID_Continue}-]*\s*\.\s*[\p{ID_Start}_])/gu

/** A `for` whose variable has that name, so `resource.aws_x.y` is a part of it. */
const FOR_RESOURCE =
  /(?<![\p{ID_Continue}-])for\s+(?:[\p{ID_Continue}-]+\s*,\s*)?resource(?![\p{ID_Continue}-])/u

/** The name that a reference starts with, and a step after it that is no index. */
const ROOT = /[\p{ID_Start}_][\p{ID_Continue}-]*/uy
const STEP = /\.\s*(?:[\p{ID_Start}_][\p{ID_Continue}-]*|\*|\d+)/uy

const SPACE = /\s/
const NAME = /[\p{ID_Continue}\-*]/u

/**
 * A text of hcl2json with the references in it in the plain form: no spaces,
 * comments or line ends in one, also not around an index, no `resource.` in front
 * of it, and nothing of that or parentheses around one that is the whole value.
 * All other text stays as it is, and so does one that cannot be read.
 */
export function plainReferences(text: string): string {
  return plain(text, true)
}

function plain(text: string, isValue: boolean): string {
  if (!/[$%]\{/.test(text) || !MAY_HAVE_CUTS.test(text)) return text
  const code = codeInTemplate(text)
  if (code === null) return text
  const ends = bracketEnds(code)
  return without(text, [
    ...aroundDots(code),
    ...prefixes(code),
    ...aroundIndexes(code, ends),
    ...(isValue ? aroundValue(code, ends) : []),
  ])
}

const aroundDots = (code: string): Cut[] =>
  [...code.matchAll(DOT)].flatMap((m): Cut[] => {
    const dot = m.index + m[0].indexOf('.')
    return [
      [m.index, dot],
      [dot + 1, m.index + m[0].length],
    ]
  })

const prefixes = (code: string): Cut[] =>
  FOR_RESOURCE.test(code)
    ? []
    : [...code.matchAll(PREFIX)].map((m) => [m.index, m.index + m[0].length])

/** Where each bracket of the code ends, by where it starts: all in one pass, as
 *  a text can have many. */
function bracketEnds(code: string): Map<number, number> {
  const ends = new Map<number, number>()
  const open: number[] = []
  for (const { 0: bracket, index } of code.matchAll(/[([{}\])]/g)) {
    if ('([{'.includes(bracket)) open.push(index)
    else {
      const from = open.pop()
      if (from !== undefined) ends.set(from, index)
    }
  }
  return ends
}

/** The first place from `at` on that has no space, in steps of 1 or -1. */
function skipSpace(code: string, at: number, step: 1 | -1): number {
  while (SPACE.test(code[at] ?? '')) at += step
  return at
}

/** The spaces before an index of a reference, and those at its two ends. */
function aroundIndexes(code: string, ends: Map<number, number>): Cut[] {
  const cuts: Cut[] = []
  for (const [open, end] of ends) {
    if (code[open] !== '[') continue
    const before = skipSpace(code, open - 1, -1)
    if (!endsStep(code, before)) continue
    cuts.push([before + 1, open])
    cuts.push([open + 1, skipSpace(code, open + 1, 1)])
    cuts.push([skipSpace(code, end - 1, -1) + 1, end])
  }
  return cuts
}

/** Whether a step of a reference ends at `at`: `.name`, or an index. The `in` of
 *  `for a in [1]` is none. */
function endsStep(code: string, at: number): boolean {
  if (code[at] === ']') return true
  let from = at
  while (NAME.test(code[from] ?? '')) from--
  return from < at && code[skipSpace(code, from, -1)] === '.'
}

/**
 * What is around the reference of `${( … )}` or `${ … }`, if the text is one
 * alone. Parentheses around any other expression stay: what it gives is worked
 * out, or not, by what reads the value.
 */
function aroundValue(code: string, ends: Map<number, number>): Cut[] {
  if (!code.startsWith('${') || ends.get(1) !== code.length - 1) return []
  let from = skipSpace(code, 2, 1)
  let to = skipSpace(code, code.length - 2, -1)
  while (code[from] === '(' && ends.get(from) === to) {
    from = skipSpace(code, from + 1, 1)
    to = skipSpace(code, to - 1, -1)
  }
  if (endOfReference(code, from, ends) !== to + 1) return []
  return [
    [2, from],
    [to + 1, code.length - 1],
  ]
}

/** Where a reference ends that starts at `at`: a name, then one step or more.
 *  Undefined where none does. */
function endOfReference(
  code: string,
  at: number,
  ends: Map<number, number>,
): number | undefined {
  ROOT.lastIndex = at
  if (!ROOT.test(code)) return undefined
  let end = ROOT.lastIndex
  for (let steps = 0; ; steps++) {
    const next = skipSpace(code, end, 1)
    const closing = code[next] === '[' ? ends.get(next) : undefined
    STEP.lastIndex = next
    if (closing !== undefined) end = closing + 1
    else if (STEP.test(code)) end = STEP.lastIndex
    else return steps > 0 ? end : undefined
  }
}

/** A text without its cuts. Two of them can have a part in common. */
function without(text: string, cuts: Cut[]): string {
  let out = ''
  let at = 0
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (to <= at) continue
    out += text.slice(at, Math.max(at, from))
    at = to
  }
  return out + text.slice(at)
}

/**
 * What hcl2json gives for a file, with each reference in the plain form, and with
 * the resource in the place of an `each.value` that is one. The parentheses of a
 * key stay: in `{ (var.k) = 1 }` they say that it is one.
 */
export function withPlainReferences(root: Hcl2JsonRoot): Hcl2JsonRoot {
  const plain = inForm(root, plainReferences, plainKey) as Hcl2JsonRoot
  const out: Record<string, unknown> = { ...plain }
  for (const kind of ['resource', 'data'] as const)
    if (plain[kind]) out[kind] = inBlocks(plain[kind], withoutEachValue)
  return out as Hcl2JsonRoot
}

const plainKey = (key: string): string => plain(key, false)

type Rewrite = (text: string) => string

/** A value with each text and each key in it rewritten. */
function inForm(value: unknown, text: Rewrite, key: Rewrite): unknown {
  if (typeof value === 'string') return text(value)
  if (Array.isArray(value)) return value.map((v) => inForm(v, text, key))
  if (value === null || typeof value !== 'object') return value
  const keys = keysInForm(Object.keys(value), key)
  return Object.fromEntries(
    Object.values(value).map((v, i) => [keys[i], inForm(v, text, key)]),
  )
}

/**
 * The keys of one object rewritten, but for those that would be the same one.
 * They stay as they are written: Terraform takes the last one of them, and
 * hcl2json does not say which that is, as it sorts the keys.
 */
function keysInForm(keys: string[], rewrite: Rewrite): string[] {
  const inOneForm = keys.map(rewrite)
  const once = new Set<string>()
  const twice = new Set<string>()
  for (const key of inOneForm) (once.has(key) ? twice : once).add(key)
  return inOneForm.map((key, i) => (twice.has(key) ? keys[i]! : key))
}

/** The blocks of a file by type and name, each one rewritten. */
function inBlocks(types: object, rewrite: (block: unknown) => unknown): object {
  const each = (value: unknown, f: (v: unknown) => unknown): unknown =>
    value === null || typeof value !== 'object' || Array.isArray(value)
      ? value
      : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, f(v)]))
  return each(types, (names) =>
    each(names, (blocks) =>
      Array.isArray(blocks) ? blocks.map(rewrite) : rewrite(blocks),
    ),
  ) as object
}

/** `for_each` of a resource, and of no instance or attribute of it. */
const OF_A_RESOURCE = new RegExp(String.raw`^\$\{(${RESOURCE})\}$`, 'u')

const EACH_VALUE = /(?<![\p{ID_Continue}.-])each\.value(?![\p{ID_Continue}-])/gu

/** The word `each` with no step after it, so that it is no `each.key`. */
const BARE_EACH = /(?<![\p{ID_Continue}.-])each(?![\p{ID_Continue}-]|\.)/u

/** Whether something in a block has the name `each` for something of its own: a
 *  `for`, a `dynamic` block, or its iterator. */
function namesEach(value: unknown): boolean {
  if (typeof value === 'string')
    return (
      value.includes('each') &&
      (value === 'each' || BARE_EACH.test(codeInTemplate(value) ?? value))
    )
  if (value === null || typeof value !== 'object') return false
  return Object.hasOwn(value, 'each') || Object.values(value).some(namesEach)
}

/**
 * A block with `for_each = aws_subnet.public`, and `aws_subnet.public[each.key]`
 * for each `each.value` in it: the elements are the instances of that resource,
 * with the same keys.
 */
function withoutEachValue(block: unknown): unknown {
  const forEach = (block as { for_each?: unknown } | null)?.for_each
  if (typeof forEach !== 'string') return block
  const resource = OF_A_RESOURCE.exec(forEach)?.[1]
  if (resource === undefined || namesEach(block)) return block
  const instance = `${resource}[each.key]`
  const rewrite: Rewrite = (text) => {
    if (!text.includes('each.value')) return text
    const code = codeInTemplate(text)
    if (code === null) return text
    let out = ''
    let at = 0
    for (const { 0: name, index } of code.matchAll(EACH_VALUE)) {
      out += text.slice(at, index) + instance
      at = index + name.length
    }
    return out + text.slice(at)
  }
  return inForm(block, rewrite, rewrite)
}
