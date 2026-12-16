// CRLF is matched as a pair so multiline mode can show it as one line break.
// Beyond Cc/Cf: line/paragraph separators, the WHOLE tag block (U+E0000-E007F,
// assigned or not: invisible payload) and the variation-selector supplement
// (U+E0100-E01EF). U+FE00-FE0F stay: U+FE0F is what makes an emoji an emoji.
const UNSAFE =
  /\r\n|[\p{Cc}\p{Cf}\u2028\u2029\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu

/**
 * Make the hidden characters in a JSON text visible. `JSON.stringify` escapes
 * only those below U+0020, so the others would be in the file as they are, where
 * a viewer may act on them. Written as JSON's own escapes they can be seen, and
 * whoever parses the file gets the same values. (A character of two UTF-16 units
 * takes two escapes. A line break here is one of the layout, not of a value.)
 */
export const showHiddenInJson = (json: string): string =>
  json.replace(UNSAFE, (ch) =>
    ch === '\n'
      ? ch
      : ch
          .split('')
          .map(
            (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
          )
          .join(''),
  )

/**
 * Make text that came from a repository file safe to print to a terminal.
 *
 * A path, a JSON parse message or a version pin from `pluvian.json` is
 * attacker-controlled when the repository is. Printed raw it can drive the
 * terminal (ESC/CSI/OSC: clear the screen, retitle the window, forge a hyperlink,
 * overwrite earlier lines with CR), forge extra lines (LF), or reorder what the
 * reader sees (bidirectional controls, zero-width characters, invisible "tag"
 * characters). Every control (Cc) and format (Cf) character, and the Unicode
 * line/paragraph separators, is replaced by a visible escape: `\x1b`, `\u202e`,
 * `\u{e0041}`. Everything else is kept — non-Latin text, emoji. (Exceptions that
 * look like noise: the joiners U+200C/U+200D and the directional marks
 * U+200E/U+200F/U+061C are format characters too, so they are escaped.)
 *
 * `multiline` is for a `detail` that may legitimately span lines: LF and TAB are
 * kept, everything else is escaped as above.
 */
export function sanitizeForTerminal(
  text: string,
  options: { readonly multiline?: boolean } = {},
): string {
  return text.replace(UNSAFE, (ch) => {
    // Error detail can legitimately span lines (a code frame): keep LF and TAB
    // there, and show a CRLF (a file checked out on Windows) as a plain line
    // break. A lone CR still goes — it rewrites the line the reader is looking at.
    if (options.multiline) {
      if (ch === '\n' || ch === '\t') return ch
      if (ch === '\r\n') return '\n'
    }
    if (ch === '\r\n') return '\\x0d\\x0a'
    const cp = ch.codePointAt(0) ?? 0
    if (cp < 0x100) return `\\x${cp.toString(16).padStart(2, '0')}`
    if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, '0')}`
    return `\\u{${cp.toString(16)}}`
  })
}
