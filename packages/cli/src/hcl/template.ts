/**
 * The structure of a template string, as `@cdktf/hcl2json` renders it.
 *
 * hcl2json keeps a template's sequences as written — `${…}` interpolations,
 * `%{…}` directives, and the escapes `$${` / `%%{` — after decoding quote and
 * backslash escapes, applying `~` strip markers, and rewriting a ternary that
 * sits inside a multi-part template as `%{if c}a%{else}b%{endif}`. The
 * resolver evaluates a template only when it can tell what it is (ROADMAP,
 * "Template directives and escapes"): plain text, or exactly one
 * interpolation. A directive picks its text at apply time, so a string with
 * one is never a value.
 *
 * Sequences are read left to right, as HCL's scanner does: a `$` followed by
 * `${` is the escape for the text `${` (`%` likewise), a `${` / `%{` opens a
 * sequence, and any other `$` / `%` is text — so `$$${x}` is `$` followed by
 * the text `${x}`. One ambiguity is hcl2json's, not ours: it renders the rare
 * `${"$"}${x}` (a literal `$`, then a live `${x}`) as `$${x}` too, so that
 * form reads as the escape (ROADMAP, "Template directives and escapes").
 *
 * Inside `${…}` hcl2json keeps the expression's source text, comments and
 * heredocs included, so the scanner skips those as well as quoted strings: a
 * brace in them is not one.
 */

export type Template =
  /** No live sequence: the value is `text`, its escapes resolved. */
  | { readonly kind: 'text'; readonly text: string }
  /** Exactly one `${…}` and no directive; `prefix`/`suffix` are text. */
  | {
      readonly kind: 'interp'
      readonly prefix: string
      readonly expr: string
      readonly suffix: string
    }
  /**
   * Anything else: several interpolations, a directive, or a sequence the
   * scanner cannot close (unbalanced, nested past `MAX_NESTING`, or a
   * heredoc whose end is ambiguous). It tells whether a live `${` occurs
   * before the scan stopped, and whether its text is chosen at apply time
   * (`directive`): a `%{…}`, or a sequence the scanner could not close — read
   * no further, it is read as a directive, so a ref anywhere in it is a
   * candidate, never the value (7c security gate; quality gate round 8: an
   * unread end left only the first ref read, and a resource operand passed).
   */
  | {
      readonly kind: 'compound'
      readonly interpolates: boolean
      readonly directive: boolean
      /**
       * The scan stopped early: what follows is unread, so the value may
       * hold an interpolation or be all text. Only a reader for which
       * `directive` is not the cautious reading needs it — `denyLiteral`
       * reads a directive without `${` as hardcoded (7c test gate round 9).
       */
      readonly unread?: true
    }

/** How deep templates may nest inside quoted strings (real ones: one or two). */
const MAX_NESTING = 32

/**
 * Where the sequence opened before `start` closes: the index of its `}`, or
 * -1. The text from `start` is an expression, kept by hcl2json as written:
 * braces nest, and these are skipped — a quoted string (with its backslash
 * escapes, its template escapes, and any template of its own, followed the
 * same way up to `MAX_NESTING` deep; deeper is -1, never a stack overflow),
 * a comment (`# …` / `// …` to the end of the line, `/* … *\/`) and a heredoc
 * (`<<EOT` / `<<-EOT` to its closing marker line). One that never ends is -1.
 */
function closeOf(s: string, start: number, nesting = 0): number {
  if (nesting > MAX_NESTING) return -1
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (c === '"') {
      i = closingQuote(s, i + 1, nesting)
      if (i === -1) return -1
    } else if (c === '#' || (c === '/' && s[i + 1] === '/')) {
      i = s.indexOf('\n', i)
      if (i === -1) return -1
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      if (end === -1) return -1
      i = end + 1
    } else if (c === '<' && s[i + 1] === '<') {
      const end = heredocEnd(s, i, nesting)
      if (end === -1) return -1
      if (end !== undefined) i = end
    } else if (c === '{') depth++
    else if (c === '}') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/** `<<ID` / `<<-ID` (an HCL identifier) and the line break that ends the opener. */
const HEREDOC_OPEN = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy

/** The space Go's `bytes.TrimSpace` strips (HCL trims a marker line with it). */
const GO_SPACE = new Set(
  [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680]
    .concat(Array.from({ length: 11 }, (_, k) => 0x2000 + k))
    .concat([0x2028, 0x2029, 0x202f, 0x205f, 0x3000]),
)

/** `s[from..to)` without Go's spaces at either end. */
function goTrimmed(s: string, from: number, to: number): string {
  while (from < to && GO_SPACE.has(s.charCodeAt(from))) from++
  while (to > from && GO_SPACE.has(s.charCodeAt(to - 1))) to--
  return s.slice(from, to)
}

/** `s` without Go's spaces at one end — as a strip marker trims its text. */
function goTrimmedAt(s: string, side: 'start' | 'end'): string {
  let from = 0
  let to = s.length
  if (side === 'start')
    while (from < to && GO_SPACE.has(s.charCodeAt(from))) from++
  else while (to > from && GO_SPACE.has(s.charCodeAt(to - 1))) to--
  return s.slice(from, to)
}

/**
 * The last index of the heredoc opening at `at` (its closing marker line:
 * the marker alone, maybe indented); -1 when it never closes; `undefined`
 * when `<<` at `at` opens no heredoc. Its body is a template, read as HCL's
 * scanner reads it (7c security gate round 5): text, where a brace or a
 * quote is no code — but a live `${…}`/`%{…}` is code to its closing brace,
 * so a marker line inside one does not end the heredoc, and a line one ended
 * in is not a marker line. hcl2json ends an expression's source at its last
 * token, so a heredoc that ends a template's one expression is followed by
 * the `}` around it with no line break (`… : <<EOT\nbob\nEOT}`): the marker
 * line also ends there — at the template's last character only (7c security
 * gate round 6). Not when an earlier body line is the marker and a brace too:
 * hcl2json may have ended an interpolation there, the rest being the
 * template's text, and both readings render alike — unread (-1; 7c quality
 * gate round 7).
 */
function heredocEnd(s: string, at: number, nesting = 0): number | undefined {
  HEREDOC_OPEN.lastIndex = at
  const m = HEREDOC_OPEN.exec(s)
  if (m === null) return undefined
  const marker = m[1] as string
  const markerThenBrace = (from: number, to: number): boolean => {
    while (to > from && GO_SPACE.has(s.charCodeAt(to - 1))) to--
    return s[to - 1] === '}' && goTrimmed(s, from, to - 1) === marker
  }
  let line = at + m[0].length
  let text = true // the line so far is text from its start
  let ambiguous = false // a body line was the marker and a brace
  for (let i = line; i <= s.length; i++) {
    const c = s[i]
    if (i === s.length || c === '\n') {
      if (text && goTrimmed(s, line, i) === marker) return i - 1
      if (text && i === s.length && s.endsWith('}') && markerThenBrace(line, i))
        return ambiguous ? -1 : i - 2
      if (text && markerThenBrace(line, i)) ambiguous = true
      line = i + 1
      text = true
    } else if ((c === '$' || c === '%') && s[i + 1] === c && s[i + 2] === '{')
      i += 2 // an escape: text
    else if ((c === '$' || c === '%') && s[i + 1] === '{') {
      i = closeOf(s, i + 2, nesting + 1)
      if (i === -1) return -1
      text = false
    }
  }
  return -1
}

/** The index of the `"` that ends a quoted string starting at `start`, or -1. */
function closingQuote(s: string, start: number, nesting: number): number {
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (c === '"') return i
    if (c === '\\') i++
    else if ((c === '$' || c === '%') && s[i + 1] === c && s[i + 2] === '{')
      i += 2
    else if ((c === '$' || c === '%') && s[i + 1] === '{') {
      i = closeOf(s, i + 2, nesting + 1)
      if (i === -1) return -1
    }
  }
  return -1
}

/** A template string read (`Template`): a long one once, shared by its readers. */
export function readTemplate(s: string): Template {
  return s.includes('{') ? templates(s) : { kind: 'text', text: s }
}

const templates = readOnce(templateOf)

function templateOf(s: string): Template {
  let text = ''
  let first: { prefix: string; expr: string } | undefined
  let interps = 0
  let directive = false
  for (let i = 0; i < s.length;) {
    const c = s[i] as string
    if ((c === '$' || c === '%') && s[i + 1] === c && s[i + 2] === '{') {
      text += c + '{' // the escape: the text `${` / `%{`
      i += 3
    } else if ((c === '$' || c === '%') && s[i + 1] === '{') {
      if (c === '$') interps++
      else directive = true
      const end = closeOf(s, i + 2)
      if (end === -1)
        // Stopped early: the rest is unread — a directive, for every reader.
        return {
          kind: 'compound',
          interpolates: interps > 0,
          directive: true,
          unread: true,
        }
      if (c === '$' && interps === 1)
        first = { prefix: text, expr: s.slice(i + 2, end) }
      text = ''
      i = end + 1
    } else {
      text += c
      i++
    }
  }
  if (directive || interps > 1)
    return { kind: 'compound', interpolates: interps > 0, directive }
  if (first === undefined) return { kind: 'text', text }
  return { kind: 'interp', ...first, suffix: text }
}

/**
 * The text inside the `[…]` that opens at `pos` in an expression (a ref's
 * instance index: `data["a"]`, `data[each.key]`) — brackets nest, quoted
 * strings are skipped. `undefined` when there is no `[` at `pos`, or no `]`
 * closes it.
 */
export function bracketAt(s: string, pos: number): string | undefined {
  return groupAt(s, pos, '[', ']')
}

function groupAt(
  s: string,
  pos: number,
  open: string,
  close: string,
): string | undefined {
  if (s[pos] !== open) return undefined
  let depth = 0
  for (let i = pos + 1; i < s.length; i++) {
    const c = s[i]
    if (c === '"') {
      i = closingQuote(s, i + 1, 0)
      if (i === -1) return undefined
    } else if (c === open) depth++
    else if (c === close) {
      if (depth === 0) return s.slice(pos + 1, i)
      depth--
    }
  }
  return undefined
}

/**
 * An expression with everything that is not code blanked, at the same
 * length: the content of each quoted string (its templates included), each
 * comment and each heredoc's body become spaces, line breaks kept. A quoted
 * string keeps its quotes and a heredoc its delimiters (the `<<ID` opener and
 * the closing marker line), so neither is blank (7c security gate round 6: a
 * heredoc operand was trimmed away as blanks). A reader looking for an
 * operator or a bracket scans this, and an index in it is the same index in
 * `expr`. One that never closes blanks the rest.
 */
export function codeMask(expr: string): string {
  return masks(expr)
}

/**
 * `read` of a long text, done once for that text: a value many readers
 * share — a `local` every resource or instance reads, a module argument
 * under `for_each` — is read once, not again by each reader and for each of
 * its operands (7c security gate round 6: a 600 KB `local` read by 200
 * policies; 7c gates round 24: a 100 KB conditional read by 5000 instances,
 * 14× slower than `main`). Bounded by the characters it holds; when full it
 * starts over, and a text too long to hold is not held and empties nothing
 * (round 7: a 4 MB value cleared it at every read). A short text is cheaper
 * to read again than to look up. `read` depends on the text alone, and what
 * it returns is shared: no reader changes it.
 */
export function readOnce<T>(read: (text: string) => T): (text: string) => T {
  const held = new Map<string, T>()
  let chars = 0
  return (text) => {
    if (text.length < ONCE_MIN) return read(text)
    if (held.has(text)) return held.get(text) as T
    const out = read(text)
    if (text.length <= ONCE_CHARS) {
      if (chars + text.length > ONCE_CHARS) {
        held.clear()
        chars = 0
      }
      held.set(text, out)
      chars += text.length
    }
    return out
  }
}

const ONCE_MIN = 256
const ONCE_CHARS = 1 << 22

const masks = readOnce(maskOf)

function maskOf(expr: string): string {
  let out = ''
  const blank = (from: number, to: number) => {
    out += expr.slice(from, to).replace(/[^\n]/g, ' ')
  }
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i] as string
    if (c === '"') {
      const end = closingQuote(expr, i + 1, 0)
      out += c
      blank(i + 1, end === -1 ? expr.length : end)
      if (end === -1) break
      out += c
      i = end
    } else if (c === '#' || (c === '/' && expr[i + 1] === '/')) {
      const end = expr.indexOf('\n', i)
      blank(i, end === -1 ? expr.length : end)
      if (end === -1) break
      i = end - 1 // the line break is code
    } else if (c === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2)
      const stop = end === -1 ? expr.length : end + 2
      blank(i, stop)
      i = stop - 1
    } else if (c === '<' && expr[i + 1] === '<') {
      const end = heredocEnd(expr, i)
      if (end === undefined) out += c
      else {
        HEREDOC_OPEN.lastIndex = i
        const body = i + (HEREDOC_OPEN.exec(expr)?.[0].length ?? 0)
        const stop = end === -1 ? expr.length : end + 1
        const closer = end === -1 ? stop : expr.lastIndexOf('\n', end) + 1
        out += expr.slice(i, body)
        blank(body, closer)
        out += expr.slice(closer, stop)
        i = stop - 1
      }
    } else out += c
  }
  return out
}

/**
 * Whether an expression is exactly one heredoc whose body is text — no live
 * `${…}` / `%{…}` (an escape is text). Its value is written in the file, as a
 * quoted literal's is (7c security gate round 6: a conditional's heredoc
 * operand was read as unknown, so every outcome being text went unseen).
 */
export function isTextHeredoc(expr: string): boolean {
  const t = expr.trim()
  if (!t.startsWith('<<')) return false
  const end = heredocEnd(t, 0)
  if (end !== t.length - 1) return false
  HEREDOC_OPEN.lastIndex = 0
  const opener = HEREDOC_OPEN.exec(t)?.[0].length ?? 0
  const markerLine = t.lastIndexOf('\n', end) + 1
  return readTemplate(t.slice(opener, markerLine)).kind === 'text'
}

/**
 * The content of an expression that is exactly one quoted string (`"a"`,
 * `"${each.key}"`), as written — backslash escapes not decoded; `undefined`
 * for anything else, such as `"x" == "x" ? "a" : "b"`, which only starts and
 * ends with a quote.
 */
export function quotedString(expr: string): string | undefined {
  return quotedStrings(expr)
}

// A long branch every instance reads is read once (7c gates round 24: under
// coverage, re-reading it per instance was most of the time).
const quotedStrings = readOnce((expr): string | undefined => {
  const t = expr.trim()
  if (t[0] !== '"') return undefined
  const end = closingQuote(t, 1, 0)
  return end === t.length - 1 ? t.slice(1, end) : undefined
})

/** HCL's one-character backslash escapes in a quoted string. */
const SHORT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['"', '"'],
  ['\\', '\\'],
])

/** The digits of a `\uNNNN` / `\UNNNNNNNN` escape. */
const HEX4 = /^[0-9A-Fa-f]{4}$/
const HEX8 = /^[0-9A-Fa-f]{8}$/

/** `${` or `%{` in text, which a template writes as its escape. */
const OPENER_TEXT = /[$%]\{/g

/**
 * Text as a template that reads back as that text: each `${` / `%{` in it
 * written as the escape `$${` / `%%{`, as hcl2json writes text.
 */
export const asTemplateText = (text: string): string =>
  text.replace(OPENER_TEXT, (m) => (m[0] as string) + m)

/**
 * A sequence's expression without its strip markers, and which it has. The
 * expression is kept as written: trimmed, the line break that ends a comment
 * or a heredoc went, and the sequence never closed (7c security gate round
 * 19). Its readers trim it.
 */
function unmarked(body: string): {
  readonly expr: string
  readonly before: boolean
  readonly after: boolean
} {
  const before = body.startsWith('~')
  const rest = before ? body.slice(1) : body
  const after = rest.endsWith('~')
  return { expr: after ? rest.slice(0, -1) : rest, before, after }
}

/**
 * A quoted string's content, as written inside an expression, decoded as
 * hcl2json decodes the string written alone (7c gates rounds 17–18): its
 * text's backslash escapes decoded, in NFC, trimmed by the strip markers
 * (`${~ … ~}`) next to it, and any `${` / `%{` in it — an escape's included
 * — written as the template escape; each `${…}` / `%{…}` kept as written,
 * without its markers. Not done: hcl2json also folds a constant
 * (`${"a"}`) into the text and writes a conditional as a directive.
 * `undefined` when it holds an escape HCL refuses or pluvian does not decode
 * (`\uD83D`: HCL writes no surrogate), a sequence that never closes, or text
 * ending in the `$` / `%` of a sequence that follows (`$${x}`), which
 * would read as the escape.
 */
export function quotedTemplate(content: string): string | undefined {
  let out = ''
  let text = ''
  let stripStart = false
  const flush = (stripEnd: boolean): string => {
    let run = text.normalize('NFC')
    if (stripStart) run = goTrimmedAt(run, 'start')
    if (stripEnd) run = goTrimmedAt(run, 'end')
    text = ''
    return asTemplateText(run)
  }
  for (let i = 0; i < content.length;) {
    const c = content[i] as string
    if (
      (c === '$' || c === '%') &&
      content[i + 1] === c &&
      content[i + 2] === '{'
    ) {
      text += c + '{' // the escape's text
      i += 3
    } else if ((c === '$' || c === '%') && content[i + 1] === '{') {
      const end = closeOf(content, i + 2)
      if (end === -1) return undefined
      const seq = unmarked(content.slice(i + 2, end))
      const run = flush(seq.before)
      if (run.endsWith(c)) return undefined
      out += run + c + '{' + seq.expr + '}'
      stripStart = seq.after
      i = end + 1
    } else if (c === '\\') {
      const escaped = escapeAt(content, i + 1)
      if (escaped === undefined) return undefined
      text += escaped.text
      i = escaped.next
    } else {
      text += c
      i++
    }
  }
  return out + flush(false)
}

/**
 * The expression of each `${…}` a template splices in, without its strip
 * markers — a directive and an escape splice nothing; `undefined` when a
 * sequence never closes.
 */
export function interpolationBodies(s: string): string[] | undefined {
  const all = sequences(s)
  if (all.some((q) => !q.closed)) return undefined
  return all.filter((q) => q.opener === '$').map((q) => unmarked(q.body).expr)
}

/** One live `${…}` / `%{…}` sequence of a template, as `sequences` finds it. */
interface Sequence {
  readonly opener: '$' | '%'
  readonly body: string
  /** `false` for one that never closes: its body runs to the end. */
  readonly closed: boolean
}

/**
 * Every live sequence of a template, in order (escapes skipped); the scan
 * stops after one that never closes.
 */
function sequences(s: string): Sequence[] {
  const out: Sequence[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c !== '$' && c !== '%') continue
    if (s[i + 1] === c && s[i + 2] === '{') i += 2
    else if (s[i + 1] === '{') {
      const end = closeOf(s, i + 2)
      const closed = end !== -1
      out.push({
        opener: c,
        body: s.slice(i + 2, closed ? end : s.length),
        closed,
      })
      if (!closed) break
      i = end
    }
  }
  return out
}

/** The escape after a backslash at `at`, and where the text resumes. */
function escapeAt(
  s: string,
  at: number,
): { readonly text: string; readonly next: number } | undefined {
  const c = s[at]
  const short = c === undefined ? undefined : SHORT_ESCAPES.get(c)
  if (short !== undefined) return { text: short, next: at + 1 }
  const digits = c === 'u' ? HEX4 : c === 'U' ? HEX8 : undefined
  const width = c === 'u' ? 4 : 8
  const hex = s.slice(at + 1, at + 1 + width)
  if (digits === undefined || !digits.test(hex)) return undefined
  const point = Number.parseInt(hex, 16)
  if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return undefined
  return { text: String.fromCodePoint(point), next: at + 1 + width }
}

/**
 * The body of every live sequence in a template — each `${…}` and `%{…}`
 * (escapes skipped); a sequence that never closes runs to the end of the
 * string (it may still name something).
 */
function liveExpressions(s: string): string[] {
  return sequences(s).map((q) => q.body)
}

/** A `type.name` at the start of a traversal: not after a `.` (an attribute) or inside a name. */
const REFERENCE = /(?<![A-Za-z0-9_.])([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)/g

/**
 * Collect the `type.name` references of one expression into `out`: in its
 * code, and in the live sequences of each quoted string and heredoc it holds
 * (their text is not code); comments are skipped. Nesting past
 * `MAX_NESTING` is not read.
 */
function expressionReferences(
  expr: string,
  out: Array<readonly [string, string]>,
  nesting: number,
): void {
  if (nesting > MAX_NESTING) return
  const inner = (template: string) => {
    for (const e of liveExpressions(template))
      expressionReferences(e, out, nesting + 1)
  }
  let code = ''
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i] as string
    if (c === '"') {
      const end = closingQuote(expr, i + 1, nesting)
      inner(expr.slice(i + 1, end === -1 ? expr.length : end))
      code += ' '
      if (end === -1) break
      i = end
    } else if (c === '#' || (c === '/' && expr[i + 1] === '/')) {
      const end = expr.indexOf('\n', i)
      code += '\n'
      if (end === -1) break
      i = end
    } else if (c === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2)
      code += ' '
      if (end === -1) break
      i = end + 1
    } else if (c === '<' && expr[i + 1] === '<') {
      const end = heredocEnd(expr, i, nesting)
      if (end === undefined) {
        code += c
        continue
      }
      HEREDOC_OPEN.lastIndex = i
      const opener = HEREDOC_OPEN.exec(expr)?.[0].length ?? 0
      inner(expr.slice(i + opener, end === -1 ? expr.length : end + 1))
      code += ' '
      if (end === -1) break
      i = end
    } else code += c
  }
  for (const m of code.matchAll(REFERENCE))
    out.push([m[1] as string, m[2] as string])
}

/**
 * Every `type.name` a template string refers to — anywhere in its
 * live sequences, not only right after `${`: a conditional's operands, a
 * function's arguments, a list's items, a nested quoted template. The
 * caller decides which prefixes name resources (`var.x`, `local.y`, `each.v`
 * come back too). Quoted text, comments and escapes name nothing.
 */
export function referenceTokens(s: string): Tokens {
  return templateTokens(s)
}

/** The `type.name` references of one expression (no `${…}` around it). */
export function expressionTokens(expr: string): Tokens {
  return codeTokens(expr)
}

/** `type.name` references, in order; shared by their readers (`readOnce`). */
export type Tokens = ReadonlyArray<readonly [string, string]>

const templateTokens = readOnce((s): Tokens => {
  const out: Array<readonly [string, string]> = []
  for (const e of liveExpressions(s)) expressionReferences(e, out, 0)
  return out
})

const codeTokens = readOnce((expr): Tokens => {
  const out: Array<readonly [string, string]> = []
  expressionReferences(expr, out, 0)
  return out
})

/** The value of `s` when it is plain text (escapes resolved); `undefined` otherwise. */
export function literalText(s: string): string | undefined {
  const t = readTemplate(s)
  return t.kind === 'text' ? t.text : undefined
}

/**
 * Whether `s` holds a live `${` anywhere — an escaped `$${` is text. A
 * template read only in part may (its unread rest), so it does: its readers
 * take a value that interpolates for computed, never for written text.
 */
export function interpolates(s: string): boolean {
  const t = readTemplate(s)
  return (
    t.kind === 'interp' ||
    (t.kind === 'compound' && (t.interpolates || t.unread === true))
  )
}

/** Whether `s` is a template the scanner could not read to its end. */
export function unreadTemplate(s: string): boolean {
  const t = readTemplate(s)
  return t.kind === 'compound' && t.unread === true
}

/** Whether a string holds a live `%{…}` directive (its text is not its value). */
export function hasDirective(s: string): boolean {
  const t = readTemplate(s)
  return t.kind === 'compound' && t.directive
}

/** The expression of a string that is exactly one `${…}`; `undefined` otherwise. */
export function wholeInterpolation(s: string): string | undefined {
  const t = readTemplate(s)
  return t.kind === 'interp' && t.prefix === '' && t.suffix === ''
    ? t.expr
    : undefined
}
