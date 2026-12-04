// Repository text (an HCL error, a file name, a pin) shown in the editor.
// Plain-text surfaces — diagnostics, tooltips, the output channel — do not
// execute it, but they will happily show invisible reordering marks, terminal
// escapes and a 2 MB single line. `inert` makes such text visible and short.
//
// Same character classes as the CLI's `sanitizeForTerminal` (kept local: the
// engine's public API does not export it). Cc/Cf, line/paragraph separators,
// the tag block and the variation-selector supplement become visible escapes;
// LF and TAB stay (error detail can span lines), CRLF reads as one break.
const UNSAFE =
  /\r\n|[\p{Cc}\p{Cf}\u{2028}\u{2029}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu

const DEFAULT_MAX = 2000

export interface InertOptions {
  /** A name or a first line: LF, CRLF and TAB are escaped too, so it cannot forge a line. */
  readonly singleLine?: boolean
}

const isHighSurrogate = (unit: number): boolean =>
  unit >= 0xd800 && unit <= 0xdbff

/**
 * `maxLength` bounds the INPUT kept (the work done is bounded by it, not by
 * the input); each escape can then be up to 9 characters (`\u{e0041}`), so the
 * output is bounded too, at a few times the cap. A cut never splits a
 * surrogate pair.
 */
export function inert(
  text: string,
  maxLength: number = DEFAULT_MAX,
  options: InertOptions = {},
): string {
  const cut = text.length > maxLength
  let end = maxLength
  if (cut && isHighSurrogate(text.charCodeAt(end - 1))) end--
  const body = (cut ? text.slice(0, end) : text).replace(UNSAFE, (ch) => {
    if (!options.singleLine) {
      if (ch === '\n' || ch === '\t') return ch
      if (ch === '\r\n') return '\n'
    } else if (ch === '\r\n') {
      return '\\x0d\\x0a'
    }
    const cp = ch.codePointAt(0) ?? 0
    if (cp < 0x100) return `\\x${cp.toString(16).padStart(2, '0')}`
    if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, '0')}`
    return `\\u{${cp.toString(16)}}`
  })
  return cut ? `${body}…` : body
}
