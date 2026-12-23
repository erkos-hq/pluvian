/**
 * The parts of an HCL expression that hcl2json gives as text: its brackets, its
 * `&&` and `||`, the branches of a conditional. Only syntax: no value is looked
 * up here. `codeMask` says what is code and what is in a text or a comment.
 */
import { codeMask, CodeMask } from './code-mask'
import { RESERVED_UNKNOWN_VARIABLE } from './unwritten'

/**
 * Find the matching closing bracket for an opening `{`/`[`/`(` at position
 * `open`, tracking nesting and quotes. Returns the index of the matching
 * close, or -1 if unbalanced.
 */
export function matchBracket(s: string, open: number): number {
  const openCh = s[open]
  const closeCh = openCh === '{' ? '}' : openCh === '[' ? ']' : ')'
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote && s[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === openCh) depth++
    else if (c === closeCh) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * What is between the quotes, as it is written, when an expression is one quoted
 * text. `"dev" || var.env == "test"` is more than one, and is none of them.
 */
export function quotedText(t: string): string | undefined {
  if (t.length < 2 || !t.startsWith('"') || !t.endsWith('"')) return undefined
  const text = t.slice(1, -1)
  const inner = text.indexOf('"')
  if (inner === -1) return text
  // That quote is the end of the first text, unless it is escaped or in a `${…}`.
  if (!/\\|[$%]\{/.test(text.slice(0, inner))) return undefined
  return codeMask(t)?.mask.indexOf('"', 1) === t.length - 1 ? text : undefined
}

/** An expression with all that is in quotes or brackets blanked, and these too. */
export function topLevel(s: string): string {
  let out = ''
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    let here = false
    if (quote) {
      if (c === quote && s[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') depth--
    else here = depth === 0
    out += here ? c : ' '
  }
  return out
}

/** `codeMask` of an expression. Most are their own mask: no comment, escape or
 *  `${…}` in them, and what reads a mask here skips a plain text by itself. */
export function readCode(expression: string): CodeMask | null {
  return /[\\#]|[$%]\{|\/[/*]|<</.test(expression)
    ? codeMask(expression)
    : { code: expression, mask: expression }
}

/** Whether the bracket that an expression starts with ends where it does. */
export const inBrackets = (mask: string): boolean =>
  matchBracket(mask, 0) === mask.length - 1

/** Whether all of an expression is in one pair of parentheses. */
export const inParentheses = (mask: string): boolean =>
  mask[0] === '(' && inBrackets(mask)

/** A part of an expression, without the spaces around it. */
export const partOf = (e: CodeMask, from: number, to?: number): CodeMask => ({
  code: e.code.slice(from, to).trim(),
  mask: e.mask.slice(from, to).trim(),
})

/** Whether an expression has a sign that is not in quotes or brackets. */
export const hasSign = ({ mask }: CodeMask, sign: '&&' | '||' | '?') =>
  mask.includes(sign) && topLevel(mask).includes(sign)

/** The parts of an expression between its own `&&`, its own `||` or its commas. */
export function partsOf(e: CodeMask, sign: '&&' | '||' | ','): CodeMask[] {
  if (!e.mask.includes(sign)) return [e]
  const top = topLevel(e.mask)
  const parts: CodeMask[] = []
  let from = 0
  for (let at = top.indexOf(sign); at !== -1; at = top.indexOf(sign, from)) {
    parts.push(partOf(e, from, at))
    from = at + sign.length
  }
  return [...parts, partOf(e, from)]
}

/** The parts between the commas, without what is after the last one. */
export const argumentsOf = (e: CodeMask): CodeMask[] =>
  partsOf(e, ',').filter((part) => part.code !== '')

/** The entries that are written in the brackets of a map. */
export function entriesOf(
  e: CodeMask,
): { readonly key: CodeMask | undefined; readonly gives: CodeMask }[] {
  const top = topLevel(e.mask)
  const entries: { key: CodeMask | undefined; gives: CodeMask }[] = []
  let from = 0
  for (let at = 0; at <= top.length; at++) {
    if (at < top.length && top[at] !== ',' && top[at] !== '\n') continue
    const entry = partOf(e, from, at)
    from = at + 1
    if (entry.code === '') continue
    const sign = topLevel(entry.mask).search(/[=:]/)
    entries.push(
      sign === -1
        ? { key: undefined, gives: entry }
        : { key: partOf(entry, 0, sign), gives: partOf(entry, sign + 1) },
    )
  }
  return entries
}

/** The parts of a `for`, that is in the brackets of a list or a map. */
export interface ForParts {
  /** The names of its variables. */
  readonly key: string | undefined
  readonly value: string
  readonly over: CodeMask
  /** What is before the `=>`, in a map. */
  readonly givesKey: CodeMask | undefined
  /** Without the `...` that puts all that has one key in a list. */
  readonly gives: CodeMask
  readonly filter: CodeMask | undefined
}

/** A letter, a digit, `_` or `-`: what a name is made of. */
export const IN_NAME = String.raw`[\p{ID_Continue}-]`
export const NAME = String.raw`[\p{ID_Start}_]${IN_NAME}*`

const FOR = new RegExp(
  String.raw`^for\s+(?:(${NAME})\s*,\s*)?(${NAME})\s+in(?!${IN_NAME})`,
  'u',
)

/** The parts of the `for` that is all of an expression, if it is one. */
export function forIn(e: CodeMask): ForParts | undefined {
  const start = FOR.exec(e.mask)
  if (!start) return undefined
  const [head, key, value] = start
  const top = topLevel(e.mask)
  const colon = colonOf(top, head.length)
  if (colon === -1) return undefined
  const at = top.slice(colon).search(/\sif\s/)
  const end = at === -1 ? undefined : colon + at
  const arrow = top.indexOf('=>', colon)
  const gives = partOf(e, arrow === -1 ? colon + 1 : arrow + 2, end)
  return {
    key,
    value: value!,
    over: partOf(e, head.length, colon),
    givesKey: arrow === -1 ? undefined : partOf(e, colon + 1, arrow),
    gives: gives.mask.endsWith('...') ? partOf(gives, 0, -3) : gives,
    filter: end === undefined ? undefined : partOf(e, end + 4),
  }
}

/** The `:` from `from` on that is not one of a conditional, nor of the name of a
 *  function: `provider::aws::f`. */
function colonOf(top: string, from: number): number {
  let open = 0
  for (let at = from; at < top.length; at++) {
    if (top[at] === '?') open++
    else if (top[at] !== ':') continue
    else if (top[at + 1] === ':') at++
    else if (open === 0) return at
    else open--
  }
  return -1
}

/** The parts of `<condition> ? <yes> : <no>`, if an expression is that. */
export function conditionalIn(
  e: CodeMask,
): { condition: CodeMask; yes: CodeMask; no: CodeMask } | undefined {
  const top = topLevel(e.mask)
  const then = top.indexOf('?')
  if (then === -1) return undefined
  // A conditional in the first branch has a `:` of its own.
  let open = 1
  let otherwise = then
  while (open > 0 && ++otherwise < top.length) {
    if (top[otherwise] === '?') open++
    else if (top[otherwise] === ':') open--
  }
  if (open > 0) return undefined
  return {
    condition: partOf(e, 0, then),
    yes: partOf(e, then + 1, otherwise),
    no: partOf(e, otherwise + 1),
  }
}

/** Where the quoted text ends that starts at `open`. */
export function endOfText(mask: string, open: number): number {
  const end = mask.indexOf('"', open + 1)
  return end === -1 ? mask.length : end
}

/**
 * Where the conditions in an expression are, from and to: what is before a `?`, or
 * has `&&`, `||`, `!` or `==` in it. Also one in an argument of a call, or in an
 * entry of a list or a map. One that is in another is not given by itself.
 */
export function conditionsIn({ mask }: CodeMask): [number, number][] {
  const found: [number, number][] = []
  // What is read now, and what it is in: from where, and whether it has a sign
  // of a condition in it. One in brackets says nothing about what is around them.
  let part = { from: 0, asks: false }
  const around: (typeof part)[] = []
  const endsAt = (to: number) => {
    const { from, asks } = part
    part = { from: to + 1, asks: false }
    if (!asks) return
    while ((found.at(-1)?.[0] ?? -1) >= from) found.pop()
    const text = mask.slice(from, to)
    const start = from + text.length - text.trimStart().length
    found.push([start, from + text.trimEnd().length])
  }
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i]!
    if (c === '"') i = endOfText(mask, i)
    else if (/[([{]/.test(c)) {
      around.push(part)
      part = { from: i + 1, asks: false }
    } else if (/[)\]}]/.test(c)) {
      endsAt(i)
      part = around.pop() ?? part
    } else if (c === '?') {
      part.asks = true
      endsAt(i)
    } else if (/[,:]/.test(c)) endsAt(i)
    else if (/^(?:&&|\|\||==|!)/.test(mask.slice(i, i + 2))) {
      part.asks = true
      if (c !== '!' || mask[i + 1] === '=') i++
    }
    // The `=` of an entry in a map.
    else if (c === '=' && !/[<>]/.test(mask[i - 1] ?? '')) endsAt(i)
  }
  endsAt(mask.length)
  return found
}

/** The code of an expression, with `change` done to the inside of each text. */
export function withTexts(
  e: CodeMask,
  change: (text: string) => string,
): string {
  let out = ''
  let at = 0
  for (let i = e.mask.indexOf('"'); i !== -1; i = e.mask.indexOf('"', at)) {
    const end = endOfText(e.mask, i)
    out += `${e.code.slice(at, i)}"${change(e.code.slice(i + 1, end))}"`
    at = end + 1
  }
  return out + e.code.slice(at)
}

/** Whether a text can have a conditional in a `${…}`. Not slow for a long one. */
export function mayHaveConditional(text: string): boolean {
  const open = text.indexOf('${')
  return open !== -1 && text.lastIndexOf('?') > open
}

/** A list or a map that is one value has the text of its JSON
 *  (`NormalizedValue`): that list or map, or undefined for another text. */
export function jsonIn(text: string): unknown {
  if (!/^[[{]/.test(text)) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What is in the `${…}`, if a text is one and nothing more. */
export function expressionIn(text: string): CodeMask | undefined {
  const t = text.trim()
  if (!t.startsWith('${') || !t.endsWith('}')) return undefined
  const read = readCode(t.slice(2, -1))
  // Not if a `}` before the last one ends it: there is more after that.
  return read && inBrackets(`{${read.mask}}`) ? partOf(read, 0) : undefined
}

/**
 * An element of a `for_each`, the index of a `count`, or an argument of a module.
 * Where pluvian does not know it, it can be a text that is written in the code.
 */
const NOT_KNOWN = `\\s*(?:each\\s*[.[]|count\\s*\\.\\s*index\\b|var\\.${RESERVED_UNKNOWN_VARIABLE}\\b)[\\w\\s.[\\]"-]*`
const IS_NOT_KNOWN = new RegExp(`^${NOT_KNOWN}$`)
const HAS_NOT_KNOWN = new RegExp(`\\$\\{${NOT_KNOWN}\\}`)

/**
 * Whether a value that is not known can be, or have in it, a text that is written
 * in the code. Not seen: one in a function, or beside a reference.
 */
export function mayBeWritten(value: string): boolean {
  const e = expressionIn(value)
  return e ? givesText(e) : HAS_NOT_KNOWN.test(value)
}

/**
 * The same for an expression: a conditional that can give a written text, or what
 * is `NOT_KNOWN`. A text that is one reference (`"${var.a}"`) is not one, and nor
 * is an empty one.
 */
export function givesText(e: CodeMask): boolean {
  if (inParentheses(e.mask)) return givesText(partOf(e, 1, -1))
  const parts = conditionalIn(e)
  if (!parts) return IS_NOT_KNOWN.test(e.code)
  return isWritten(parts.yes) || isWritten(parts.no)
}

function isWritten(e: CodeMask): boolean {
  if (inParentheses(e.mask)) return isWritten(partOf(e, 1, -1))
  if (e.code.startsWith('<<')) return true // a heredoc
  const text = quotedText(e.code)
  if (!text) return givesText(e)
  const inner = expressionIn(text)
  return inner ? givesText(inner) : true
}

/** More of a text than `ownText` reads: each `}` can be the end of a `${…}`. */
const MOST_CHARACTERS = 500
const MOST_ENDS = 8

const INDEX = '(?:\\[[^\\]]*\\]|\\.\\*)?'

/**
 * An ARN that AWS gives, the account of the caller, or the name of a service. Not
 * any ID: that of an `aws_s3_object` is the text that its author wrote.
 */
const NAMES_ONE = new RegExp(
  `^\\$\\{(?:(?:data\\.)?aws_\\w+\\.[\\w-]+${INDEX}\\.(?:iam_)?arn` +
    `|data\\.aws_caller_identity\\.[\\w-]+${INDEX}\\.(?:account_)?id` +
    `|data\\.aws_service_principal\\.[\\w-]+${INDEX}\\.name)\\}$`,
)

/**
 * Whether a text with a `${…}` in it can be `wanted`, such as `*` or `allow`. Not
 * if it is `NAMES_ONE`, or has characters of its own that `wanted` does not have
 * in this order: `"s3:${var.a}"` is never a `*`.
 */
export function canBe(text: string, wanted: string): boolean {
  if (NAMES_ONE.test(text)) return false
  const own = ownText(text)
  if (own === undefined) return true
  let at = 0
  for (const c of wanted) if (c === own[at]) at++
  return at === own.length
}

/** How many conditionals and parentheses, one in the other, `canGive` looks into. */
const DEEPEST_BRANCH = 32

/**
 * The same, and of a conditional whether one of its branches can be `wanted`: not
 * `var.a ? "forward" : "fixed-response"`, where that is `redirect`.
 */
export function canGive(
  text: string,
  wanted: string,
  depth = DEEPEST_BRANCH,
): boolean {
  if (!/[$%]\{|\\/.test(text)) return text === wanted
  const e = expressionIn(text)
  if (!e || depth === 0) return canBe(text, wanted)
  const inner = (part: CodeMask): boolean =>
    canGive(quotedText(part.code) ?? `\${${part.code}}`, wanted, depth - 1)
  if (inParentheses(e.mask)) return inner(partOf(e, 1, -1))
  const parts = conditionalIn(e)
  return parts ? inner(parts.yes) || inner(parts.no) : canBe(text, wanted)
}

/** What is outside each `${…}` of a text, or undefined if that cannot be told. */
const ownText = (text: string): string | undefined => splitText(text)?.own

/**
 * The `${…}` of a text, and what is outside of them, or undefined if that cannot
 * be told. One that is long, or has many `}`, would be slow: each can be the end
 * of a `${…}`.
 */
export function splitText(
  text: string,
): { own: string; live: string[] } | undefined {
  if (text.length > MOST_CHARACTERS || text.split('}').length > MOST_ENDS + 1)
    return undefined
  if (text.includes('%{')) return undefined
  const live: string[] = []
  let own = ''
  let at = 0
  for (let i = text.indexOf('${'); i !== -1; i = text.indexOf('${', at)) {
    own += text.slice(at, i)
    at = i
    // A `}` can also be in a map or in quotes.
    do at = text.indexOf('}', at) + 1
    while (at > 0 && !expressionIn(text.slice(i, at)))
    if (at === 0) return undefined
    live.push(text.slice(i, at))
  }
  return { own: own + text.slice(at), live }
}
