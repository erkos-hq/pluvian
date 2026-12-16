// CRLF is matched as a pair so multiline mode can show it as one line break.
// Beyond Cc/Cf: line/paragraph separators, the WHOLE tag block (U+E0000-E007F,
// assigned or not: invisible payload) and the variation-selector supplement
// (U+E0100-E01EF). U+FE00-FE0F stay: U+FE0F is what makes an emoji an emoji.
const UNSAFE =
  /\r\n|[\p{Cc}\p{Cf}\u2028\u2029\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu

const escapeForTerminal = (ch: string): string => {
  const cp = ch.codePointAt(0) ?? 0
  if (cp < 0x100) return `\\x${cp.toString(16).padStart(2, '0')}`
  if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, '0')}`
  return `\\u{${cp.toString(16)}}`
}

/** JSON's own escape. A character of two UTF-16 units takes two. */
export const escapeInJson = (ch: string): string =>
  ch
    .split('')
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .join('')

/**
 * Make the hidden characters in a JSON text visible. `JSON.stringify` escapes
 * only those below U+0020, so the others would be in the file as they are, where
 * a viewer may act on them. Written as JSON's own escapes they can be seen, and
 * whoever parses the file gets the same values. (A line break here is one of the
 * layout, not of a value.)
 */
export const showHiddenInJson = (json: string): string =>
  json.replace(UNSAFE, (ch) => (ch === '\n' ? ch : escapeInJson(ch)))

// `##name[` anywhere (GitHub Actions without a name, Azure Pipelines with `vso`,
// TeamCity with its own), and GitHub's `::name::` at the start of a line. Of that
// one, the first `::` is enough: the runner also takes a second one with a character
// between the colons that its comparison ignores. It trims U+0085, which \s is not.
const JOB_COMMAND = /##(?=[\w.-]*\[)|(?<=^[\s\u0085]*)::/gm

/**
 * Make text that is printed no command for a CI runner. A runner reads what a
 * job prints, and takes lines of these forms as commands for itself, such as one
 * that sets a variable for the next step. pluvian prints text from the repository
 * and gives no such command, so it breaks each of them, on every machine: the
 * first character is written as an escape, `\x23#vso[`. It is for the whole output
 * and not for a part of it, as only there can be seen where a line starts.
 */
export const breakJobCommands = (
  text: string,
  escape: (ch: string) => string = escapeForTerminal,
): string =>
  text.replace(JOB_COMMAND, (found) => escape(found[0]!) + found.slice(1))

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
    return escapeForTerminal(ch)
  })
}
