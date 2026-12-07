/**
 * Scalars written as text, read as Terraform converts them: a `number` or
 * `bool` variable's value (7c security gate round 10), and a provider's
 * number or bool attribute (round 11). Only what a double holds exactly is
 * read; any other text is left to its caller.
 */

/** A decimal number as written; any other form is not one pluvian reads. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/** Text Terraform converts to a number, by its first characters. */
const NUMBER_LIKE = /^[+-]?\.?\d/

/**
 * The whole text a `number` variable may hold: cty's decimal syntax — a
 * sign, `.5` and `5.`, an exponent. One way to match (the digits after a
 * point only after it), so no backtracking.
 */
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

/** The text Terraform converts to a bool (cty: lowercase, or 1 and 0). */
const BOOL_TEXT: ReadonlyMap<string, boolean> = new Map([
  ['true', true],
  ['false', false],
  ['1', true],
  ['0', false],
])

/** A decimal's significant digits: no sign, point, exponent or padding zeros. */
function significant(text: string): string {
  // Linear: `/^0+|0+$/` backtracks on a long run of zeros before another
  // digit — 23 s for a 200k-character port (7c security gate round 16).
  const e = text.search(/[eE]/)
  const digits = (e === -1 ? text : text.slice(0, e)).replace(/\D/g, '')
  let start = 0
  let end = digits.length
  while (start < end && digits[start] === '0') start++
  while (end > start && digits[end - 1] === '0') end--
  return digits.slice(start, end)
}

/**
 * Whether a double prints as Terraform prints the number: finite, up to 15
 * significant digits, not `-0`, not with an exponent (`1e+21`, `1e-7`).
 */
export const printsAsTerraform = (n: number): boolean =>
  Number.isFinite(n) &&
  !Object.is(n, -0) &&
  !String(n).includes('e') &&
  significant(String(n)).length <= 15

/**
 * A number as written, as a double: the double whose own spelling is that
 * decimal (`4111111111111111`, `0.0000001` as `1e-7`), so no other decimal
 * spells it; finite; not an underflow to 0 (7c gates round 23 — fifteen
 * digits at most refused a card number a double holds).
 */
export function literalNumber(text: string): number | undefined {
  if (!NUMBER_TEXT.test(text)) return undefined
  const n = Number(text)
  return Number.isFinite(n) && sameDecimal(text, String(n)) === true
    ? n
    : undefined
}

/**
 * The number Terraform reads `text` as, when a double holds it as written
 * ({@link literalNumber}) and prints it as Terraform does.
 */
export function numberOfText(text: string): number | undefined {
  const n = literalNumber(text)
  return n !== undefined && printsAsTerraform(n) ? n : undefined
}

/**
 * The significant digits a number Terraform reads from text holds exactly:
 * cty parses it to 512 bits, some 154 digits.
 */
const EXACT_DIGITS = 150

/** The largest power of ten pluvian spells out. */
const EXACT_POWER = 100_000

/**
 * A decimal's exact value in one spelling — sign, significant digits, the
 * power of ten of the last digit — so the texts of one number (`+1`, `1.0`,
 * `10e-1`) spell it alike. `undefined` for text that is no decimal, more
 * digits than Terraform holds exactly, or a power past `EXACT_POWER`.
 */
function exactDecimal(text: string): string | undefined {
  if (!DECIMAL.test(text)) return undefined
  const e = text.search(/[eE]/)
  const mantissa = e === -1 ? text : text.slice(0, e)
  const point = mantissa.indexOf('.')
  const shift = point === -1 ? 0 : mantissa.length - point - 1
  const digits = mantissa.replace(/\D/g, '')
  let start = 0
  let end = digits.length
  while (start < end && digits[start] === '0') start++
  while (end > start && digits[end - 1] === '0') end--
  if (start === end) return '0'
  const exponent = e === -1 ? 0 : Number(text.slice(e + 1))
  const power = exponent - shift + (digits.length - end)
  if (end - start > EXACT_DIGITS || !(Math.abs(power) <= EXACT_POWER))
    return undefined
  const sign = mantissa.startsWith('-') ? '-' : ''
  return `${sign}${digits.slice(start, end)}e${power}`
}

/**
 * Whether two decimal texts are one number, exactly, as Terraform's `==`
 * reads them; `undefined` when either is no decimal.
 */
export function sameDecimal(a: string, b: string): boolean | undefined {
  const x = exactDecimal(a)
  const y = exactDecimal(b)
  return x === undefined || y === undefined ? undefined : x === y
}

/**
 * The text Terraform writes for the number `text` spells, as cty converts a
 * number to a string (`Text('f', -1)`): plain decimal, no exponent, no
 * padding zeros (7c gates round 22). `undefined` for text pluvian cannot
 * write so: no decimal, `-0`, more significant digits than Terraform holds
 * exactly (`EXACT_DIGITS`), a power of ten past `EXACT_POWER`, or one whose
 * digits and power of ten come to more than a thousand (its text, some 1000
 * characters).
 */
export function decimalText(text: string): string | undefined {
  const exact = exactDecimal(text)
  if (exact === undefined) return undefined
  if (exact === '0') return text.startsWith('-') ? undefined : '0'
  const at = exact.indexOf('e')
  const power = Number(exact.slice(at + 1))
  const sign = exact.startsWith('-') ? '-' : ''
  const digits = exact.slice(sign.length, at)
  if (Math.abs(power) + digits.length > 1000) return undefined
  if (power >= 0) return sign + digits + '0'.repeat(power)
  const point = digits.length + power
  return point > 0
    ? `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
    : `${sign}0.${'0'.repeat(-point)}${digits}`
}

/**
 * Whether `text` starts as a number does (`+40`, `.5`, `0x10`): text a
 * provider may read as a number though {@link numberOfText} does not.
 */
export const looksNumeric = (text: string): boolean => NUMBER_LIKE.test(text)

/** Whether `text` is a decimal number as Terraform reads one, whole. */
export const isDecimalText = (text: string): boolean => DECIMAL.test(text)

/** The bool Terraform converts `text` to, if any. */
export const boolOfText = (text: string): boolean | undefined =>
  BOOL_TEXT.get(text)

/**
 * A value's text as Terraform converts it to a string: a string as is, a
 * bool as "true"/"false", a number as Terraform prints it (7c security gate
 * round 13 — `String()` gave `1e+21`, joined a list with commas, and threw
 * on an object with a `toString` key). `null` keeps the text "null", which
 * no spec value names: an unset attribute. Anything else — a list, an
 * object, a number Terraform prints otherwise (`1e21`, `-0`, `1e-7`) — has
 * none, and a check reads it as unknown.
 */
export function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean' || value === null) return String(value)
  return typeof value === 'number' && printsAsTerraform(value)
    ? String(value)
    : undefined
}
