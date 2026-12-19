/**
 * The keys an HCL object constructor sets (`{ team = …, "Cost Center" = …,
 * owner: … }`), read at the object's own level on the code mask
 * (`code-mask.ts`): text in a string, a template, a heredoc or a nested
 * object is not one of its keys. An entry ends at a comma or a line's end,
 * and a newline in a string's interpolation, a heredoc's body or a block
 * comment is none: HCL reads no line end there.
 *
 * hcl2json hands an object inside a function call (`merge({ … }, …)`) back
 * as source text, so pluvian reads the keys itself, as HCL does: an
 * identifier is its own name and a quoted key the string, decoded, both
 * NFC-normalized as Terraform's `cty` strings are (hcl2json, which does not
 * evaluate, keeps an identifier as written). Any other key is an expression
 * (`(var.k) = …`, `"${var.k}" = …`) whose value pluvian does not know; of a
 * template key, it knows the text the key starts with.
 */

import { codeMask } from './code-mask'

/** A key the object sets: `key` as HCL reads it, `raw` as written (between
 *  its quotes, for a quoted key), and `value`, the text of its value as
 *  written, with its comments blanked. */
export interface ObjectKey {
  readonly key: string
  readonly raw: string
  readonly value: string
}

export interface ObjectKeys {
  /** The keys read, in the order written. */
  readonly keys: readonly ObjectKey[]
  /** One entry for each key that cannot be read (`(var.k) = …`,
   *  `"k8s/${var.k}" = …`, a `for` expression's keys): a text that key
   *  starts with, '' when none is known. Empty when every key is read. */
  readonly unknown: readonly string[]
}

/** A key as `readKey` reads it: its value ends where its entry does. */
type KeyRead = Omit<ObjectKey, 'value'>

/** What an entry's key is: read, or not known (with the text it starts
 *  with). */
type Entry =
  | { readonly kind: 'key'; readonly key: KeyRead; readonly end: number }
  | { readonly kind: 'unknown'; readonly prefix: string }

const UNKNOWN: Entry = { kind: 'unknown', prefix: '' }

/** One space a strip marker takes off, by Go's count or JavaScript's. */
const STRIPPED = /[\s\u0085]/

/** Printable ASCII from the start of a text. */
const ASCII_LEAD = /^[ -~]*/

/** An HCL identifier: a letter or `_`, then letters, digits, `_` and `-`. */
const IDENT = /(?:\p{ID_Start}|_)(?:\p{ID_Continue}|-)*/uy

/** The hexadecimal digits of a `\u` and a `\U` escape. */
const HEX4 = /^[0-9A-Fa-f]{4}$/
const HEX8 = /^[0-9A-Fa-f]{8}$/

/** The escapes a quoted HCL string can hold, other than `\u` and `\U`. */
const ESCAPES = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['"', '"'],
  ['\\', '\\'],
])

/**
 * The keys of the object constructor `text` is, or null when `text` is not
 * one object constructor and nothing else: text after it (an index, an
 * operator) makes the value something else, so its keys are not the
 * value's. Null too when the text cannot be read whole (`codeMask`) or its
 * brackets do not balance. A `for` expression (`{ for k, v in … }`) has
 * keys pluvian does not know: none read, one unknown.
 */
export function objectKeys(text: string): ObjectKeys | null {
  const read = codeMask(text)
  if (read === null) return null
  const { code, mask } = read
  const open = skipSpaces(mask, 0, true)
  if (mask[open] !== '{') return null
  const keys: ObjectKey[] = []
  const unknown: string[] = []
  let depth = 0 // brackets opened inside the object
  let atEntry = true // where an entry, and so its key, starts
  let first = true
  // The key whose value is being read, and where that value starts.
  let reading: { readonly key: KeyRead; readonly from: number } | null = null
  const endEntry = (at: number): void => {
    if (reading === null) return
    keys.push({ ...reading.key, value: code.slice(reading.from, at).trim() })
    reading = null
  }
  let i = open + 1
  while (i < mask.length) {
    const c = mask[i]!
    if (depth === 0) {
      if (c === '}') {
        endEntry(i)
        return mask.slice(i + 1).trim() === '' ? { keys, unknown } : null
      }
      if (c === ',' || c === '\n') {
        endEntry(i)
        atEntry = true // HCL ends an entry at a comma or a line's end
        i++
        continue
      }
      if (atEntry && !isSpace(c)) {
        // `{ for k, v in … }`: an expression, not entries. HCL reads an
        // object whose first token is `for` as one, whatever follows it.
        if (first && isFor(mask, i)) return { keys: [], unknown: [''] }
        const entry = readKey(code, mask, i)
        if (entry.kind === 'unknown') {
          unknown.push(entry.prefix) // the rest of the entry is read as a value
        } else {
          reading = { key: entry.key, from: entry.end }
          i = entry.end
        }
        atEntry = false
        first = false
        continue
      }
      if (c === '<' && mask[i + 1] === '<') {
        // A heredoc: its body's lines are blank on the mask, and its closing
        // marker is not a key.
        i = heredocEnd(mask, i)
        continue
      }
    }
    if (c === '"') {
      // A string: its insides are blank on the mask, but its newlines (in an
      // interpolation) stay, and they are not line ends.
      i = mask.indexOf('"', i + 1) + 1
      if (i === 0) return null
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return null // a bracket the object did not open
      depth--
    }
    i++
  }
  return null // the object does not end
}

/** The key of the entry that starts at `at`, and where its value starts:
 *  read when it is an identifier or a quoted string with no template;
 *  unknown otherwise, with the text a template key starts with. */
function readKey(code: string, mask: string, at: number): Entry {
  let key: KeyRead | null
  let prefix = ''
  let i: number
  if (mask[at] === '"') {
    // A string's insides are blank on the mask, so the next quote ends it.
    const close = mask.indexOf('"', at + 1)
    if (close === -1) return UNKNOWN
    const raw = code.slice(at + 1, close)
    const read = decodeHclString(raw)
    if (read === null) return UNKNOWN
    key = read.whole ? { key: read.text.normalize('NFC'), raw } : null
    if (!read.whole) prefix = knownPrefix(read.text)
    i = close + 1
  } else {
    IDENT.lastIndex = at
    const name = IDENT.exec(mask)?.[0]
    if (name === undefined) return UNKNOWN
    // Terraform makes the name a string, which cty NFC-normalizes (hcl2json,
    // which does not evaluate, keeps it as written).
    key = { key: name.normalize('NFC'), raw: name }
    i = at + name.length
  }
  i = skipSpaces(mask, i, false)
  // `=` or `:` sets the key; `==` compares, `=>` belongs to a `for` and `::`
  // to a provider function's name (`provider::ns::fn(…)`).
  const sep = mask[i]
  const next = mask[i + 1]
  const sets =
    (sep === ':' && next !== ':') ||
    (sep === '=' && next !== '=' && next !== '>')
  if (!sets) return UNKNOWN
  return key === null
    ? { kind: 'unknown', prefix }
    : { kind: 'key', key, end: i + 1 }
}

/**
 * The text every value of a template key starts with, from its text before
 * the template: cut at the first character that is not printable ASCII, and
 * less its last one, since Terraform NFC-normalizes the whole key and a
 * combining mark at the start of the template's value could join that
 * character. '' when nothing is known.
 */
function knownPrefix(lead: string): string {
  return (ASCII_LEAD.exec(lead)?.[0] ?? '').slice(0, -1)
}

/**
 * What is known of a key that hcl2json gives for an object that is a value by
 * itself (`tags = { … }`): null when the key is all there, else the text that
 * it starts with, as `ObjectKeys.unknown` has it (`(var.k)` and `"${var.k}"`:
 * none, `"k8s/${var.k}"`: `k8s`). hcl2json gives such a key with its escapes
 * decoded and its templates as written, `$${` and `%%{` too.
 */
export function templateKeyPrefix(key: string): string | null {
  if (!key.includes('{')) return null
  // A backslash in the key is one of the key, not the start of an escape.
  const read = decodeHclString(key.replace(/\\/g, '\\\\'))
  return read?.whole === false ? knownPrefix(read.text) : null
}

/**
 * A quoted HCL string's text, as HCL reads it, up to its first template
 * (`${…}`, `%{…}`): escapes decoded (`\n`, `\"`,
 * `\u00e9`, …), `$${` and `%%{` read as `${` and `%{`. `whole` when there
 * is no template, so the text is all of it: HCL then NFC-normalizes it
 * (probed with hcl2json), which the caller does. A template that opens with
 * `~` (`${~`, `%{~`) strips the spaces before it, so they are not part of
 * the text. Null for an escape HCL does not accept.
 */
function decodeHclString(raw: string): { text: string; whole: boolean } | null {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if ((c === '$' || c === '%') && raw[i + 1] === c && raw[i + 2] === '{') {
      out += `${c}{`
      i += 2
    } else if ((c === '$' || c === '%') && raw[i + 1] === '{') {
      return { text: raw[i + 2] === '~' ? stripSpaces(out) : out, whole: false }
    } else if (c === '\\') {
      const e = raw[i + 1] ?? ''
      const simple = ESCAPES.get(e)
      if (simple !== undefined) {
        out += simple
        i++
        continue
      }
      const digits = e === 'u' ? 4 : e === 'U' ? 8 : 0
      const hex = raw.slice(i + 2, i + 2 + digits)
      if (!(digits === 4 ? HEX4 : HEX8).test(hex)) return null
      const point = Number.parseInt(hex, 16)
      // A surrogate or a point past Unicode's end: HCL refuses the file.
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return null
      out += String.fromCodePoint(point)
      i += 1 + digits
    } else {
      out += c
    }
  }
  return { text: out, whole: true }
}

/**
 * `text` less the spaces a `~` strip marker takes off its end. HCL trims
 * with Go's `unicode.IsSpace`, which counts U+0085; JavaScript's `\s` does
 * not, but counts U+FEFF, which Go does not. Both are taken off: taking off
 * more only shortens the known prefix. A loop, so a long run costs one pass.
 */
function stripSpaces(text: string): string {
  let end = text.length
  while (end > 0 && STRIPPED.test(text[end - 1]!)) end--
  return text.slice(0, end)
}

/** Whether the token at `at` is the keyword `for`. */
function isFor(mask: string, at: number): boolean {
  IDENT.lastIndex = at
  return IDENT.exec(mask)?.[0] === 'for'
}

/** The end of the heredoc whose `<<` is at `at`: past its closing marker,
 *  the first text on the mask after the opening line. */
function heredocEnd(mask: string, at: number): number {
  const line = mask.indexOf('\n', at)
  if (line === -1) return mask.length
  IDENT.lastIndex = skipSpaces(mask, line + 1, true)
  const marker = IDENT.exec(mask)
  return marker === null ? line + 1 : marker.index + marker[0].length
}

/** The first position from `from` that is not a space (nor a newline, when
 *  `newlines`). */
function skipSpaces(mask: string, from: number, newlines: boolean): number {
  let i = from
  while (
    i < mask.length &&
    (isSpace(mask[i]!) || (newlines && mask[i] === '\n'))
  )
    i++
  return i
}

/** A space between HCL tokens on one line (`\r` of a CRLF included). */
function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r'
}
