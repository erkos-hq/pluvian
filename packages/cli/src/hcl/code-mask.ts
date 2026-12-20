/**
 * HCL expression text, read for where its comments, strings, template
 * interpolations and heredocs are — so a parenthesis, a comma or a `#` inside
 * one of them is not taken for the expression's own code.
 *
 * hcl2json hands an expression it does not convert back as source text,
 * comments included (`${merge({ … } # note :)\n, …)}`). Code that splits
 * such text on parentheses and commas reads it here first. So does the code
 * that looks for a file's top-level blocks (`block-lines.ts`).
 */

/** Two copies of the text, the same length as it, so a position means the
 *  same in all three. */
export interface CodeMask {
  /** The text with its comments blanked: what the expression says. A block
   *  comment's newlines go too, since HCL reads no line end in one. */
  readonly code: string
  /** `code` with the insides of strings, template interpolations and heredoc
   *  bodies blanked as well: the expression's own structure. A string's
   *  quotes stay. */
  readonly mask: string
}

/** A frame on the reader's stack: a quoted string, a heredoc's body, the whole
 *  text of a template (these are templates), or an interpolation (`${…}`,
 *  `%{…}`) inside one — code, counting the braces it has opened. */
type Frame =
  | { kind: 'string' }
  | { kind: 'text' }
  | { kind: 'heredoc'; marker: string }
  | { kind: 'interpolation'; braces: number }

/** A heredoc's opening marker: `<<EOT` or `<<-EOT`, then the line ends. */
const HEREDOC = /<<-?([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/y

/** The spaces both HCL's scanner (Go's `bytes.TrimSpace`) and JavaScript's
 *  `trim` take off a heredoc's marker line. */
const ASCII_SPACES = ' \t\v\f\r'
/** The other spaces either takes off — Go's U+0085, JavaScript's U+FEFF
 *  among them, where the two disagree. */
const OTHER_SPACES =
  '\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007' +
  '\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

/**
 * Read `text` for its comments, strings, interpolations and heredocs, the
 * way HCL's scanner does: a heredoc ends only at the start of one of its own
 * lines, not inside an interpolation in its body. Null when one of them does
 * not end (a string, a block comment, an interpolation, a heredoc), a `<<`
 * starts no heredoc pluvian reads (its marker must be an ASCII identifier;
 * HCL takes a Unicode one too), or a line ends a heredoc only once a
 * non-ASCII space is trimmed: what cannot be read whole, as HCL reads it,
 * is not read, and the caller leaves the value unresolved (or, for a file,
 * honors no ignore directive in it).
 */
export function codeMask(text: string): CodeMask | null {
  return read(text, [], false)
}

/**
 * A template as hcl2json gives it (`a-${var.x}`, or all of one expression as
 * `${var.x}`) with only its code left, at any depth: the text around a `${…}` is
 * blanked, also in a string in it, and so are the comments. Quotes stay. The same
 * length as the text. Null as for `codeMask`.
 */
export function codeInTemplate(text: string): string | null {
  // hcl2json writes `${a ? b : <<E … E}`, where HCL ends a heredoc only on a line
  // of its own. So the last `}` is read on a line of its own too.
  const own = text.endsWith('}')
  const whole = own ? `${text.slice(0, -1)}\n}` : text
  const mask = read(whole, [{ kind: 'text' }], true)?.mask ?? null
  return own && mask !== null ? mask.slice(0, -2) + mask.slice(-1) : mask
}

/** `stack` is what the text starts in. `deep`: the mask keeps the code that is in
 *  an interpolation. */
function read(text: string, stack: Frame[], deep: boolean): CodeMask | null {
  const outermost = stack.length
  const code = text.split('')
  const mask = text.split('')
  // Newlines stay, so line structure does too (`lines` false: they go).
  const blank = (
    from: number,
    to: number,
    inCode: boolean,
    lines = true,
  ): void => {
    for (let k = from; k < Math.min(to, text.length); k++) {
      if (lines && text[k] === '\n') continue
      mask[k] = ' '
      if (inCode) code[k] = ' '
    }
  }
  /** Blanks what is not the structure of the expression itself. */
  const blankInner = (from: number, to: number): void => {
    if (!deep) blank(from, to, false)
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const top = stack.at(-1)
    if (top !== undefined && top.kind !== 'interpolation') {
      // A template: a string's text or a heredoc's body.
      if (top.kind === 'heredoc' && text[i - 1] === '\n') {
        // The start of one of the body's own lines: maybe its end.
        const end = closesHeredoc(text, i, top.marker)
        if (end === 'unsure') return null
        if (end !== 'no') {
          stack.pop()
          if (stack.length > 0) blankInner(i, end)
          i = end // the closing marker: an identifier, read as code
          continue
        }
      }
      if (top.kind === 'string' && c === '\\') {
        blank(i, i + 2, false) // an escaped character; a heredoc has none
        i += 2
      } else if (top.kind === 'string' && c === '"') {
        stack.pop()
        if (stack.length > 0) blankInner(i, i + 1)
        i++
      } else if ((c === '$' || c === '%') && text.startsWith(`${c}${c}{`, i)) {
        blank(i, i + 3, false) // `$${` and `%%{` are literal text
        i += 3
      } else if ((c === '$' || c === '%') && text[i + 1] === '{') {
        stack.push({ kind: 'interpolation', braces: 0 })
        blankInner(i, i + 2)
        i += 2
      } else {
        blank(i, i + 1, false)
        i++
      }
      continue
    }
    // Code: the expression's own (`top` undefined) or an interpolation's.
    if (c === '#' || (c === '/' && text[i + 1] === '/')) {
      const end = text.indexOf('\n', i)
      const to = end === -1 ? text.length : end
      blank(i, to, true)
      i = to
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) return null
      blank(i, end + 2, true, false) // HCL reads no line end in it
      i = end + 2
    } else if (c === '<' && text[i + 1] === '<') {
      HEREDOC.lastIndex = i
      const open = HEREDOC.exec(text)
      if (open === null) return null
      const body = i + open[0].length
      if (top !== undefined) blankInner(i, body)
      stack.push({ kind: 'heredoc', marker: open[1]! })
      i = body
    } else if (c === '"') {
      stack.push({ kind: 'string' })
      if (top !== undefined) blankInner(i, i + 1)
      i++
    } else {
      if (top !== undefined) {
        if (c === '{') top.braces++
        else if (c === '}') {
          if (top.braces === 0) stack.pop()
          else top.braces--
        }
        blankInner(i, i + 1)
      }
      i++
    }
  }
  return stack.length === outermost
    ? { code: code.join(''), mask: mask.join('') }
    : null
}

/**
 * Whether the line starting at `at` ends a heredoc whose marker is `marker`:
 * the line's end if it does, 'no' if not. HCL compares the line with its
 * spaces trimmed (Go's `bytes.TrimSpace`). A line that is the marker between
 * ASCII spaces ends it for Go and here alike; one that is the marker only
 * once another space is trimmed is 'unsure', since Go's set and
 * JavaScript's differ there.
 */
function closesHeredoc(
  text: string,
  at: number,
  marker: string,
): number | 'no' | 'unsure' {
  const nl = text.indexOf('\n', at)
  const end = nl === -1 ? text.length : nl
  if (trimmed(text, at, end, ASCII_SPACES) === marker) return end
  return trimmed(text, at, end, ASCII_SPACES + OTHER_SPACES) === marker
    ? 'unsure'
    : 'no'
}

/** `text` from `from` to `to`, with `spaces` taken off both ends. A loop, not
 *  a regular expression, so a long run of spaces costs one pass. */
function trimmed(
  text: string,
  from: number,
  to: number,
  spaces: string,
): string {
  let a = from
  let b = to
  while (a < b && spaces.includes(text[a]!)) a++
  while (b > a && spaces.includes(text[b - 1]!)) b--
  return text.slice(a, b)
}
