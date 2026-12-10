import { codeMask } from './code-mask'

/** A top-level block, by its header. */
export interface BlockHeader {
  /** The block's type: `resource`, `locals`, … */
  readonly keyword: string
  readonly labels: readonly string[]
  /** 1-based line its type is on. */
  readonly line: number
  /** Where in that line its type starts: 0, unless indented or after a comment. */
  readonly column: number
}

/** An argument (`name = …`) outside any block. */
export interface TopLevelArgument {
  readonly name: string
  /** 1-based line and 0-based column its name starts at. */
  readonly line: number
  readonly column: number
}

/**
 * Where a file's top-level blocks start. hcl2json gives no positions, so they
 * are read from the text — as HCL reads it (`codeMask`), so a header in a
 * comment, a string, a heredoc or another block is not taken for the block.
 */
export interface Blocks {
  /** In the order of the file. */
  readonly headers: readonly BlockHeader[]
  /** Terraform accepts none, hcl2json does. None are looked for in a file that
   *  is not `exact`. */
  readonly topLevelArguments: readonly TopLevelArgument[]
  /** The text with its comments blanked, the same length (the text as it is
   *  when not `exact`). */
  readonly code: string
  /** False when `codeMask` cannot read the file whole (say, a heredoc marker
   *  that is not ASCII). The headers are then every line that looks like one:
   *  a guess, good enough to show a line, not to match a directive by. */
  readonly exact: boolean
}

const NAME = '[\\p{ID_Start}_][\\p{ID_Continue}-]*'
/** What stands before a block's `{` on its line. A label without quotes comes
 *  after a space or a quote: without that, a long word could be split in so
 *  many ways that the match never ends. */
const HEADER = new RegExp(
  `^([ \\t\\uFEFF]*)(${NAME})((?:[ \\t]*"[^"]*"|[ \\t]*(?<=[ \\t"])${NAME})*)[ \\t]*$`,
  'u',
)
const LABEL = new RegExp(`"[^"]*"|${NAME}`, 'gu')
const ARGUMENT = new RegExp(`^([ \\t\\uFEFF]*)(${NAME})[ \\t]*=(?!=)`, 'u')

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' }

/** A label as hcl2json gives it: no quotes, escapes read. */
function labelText(source: string): string {
  if (!source.startsWith('"')) return source
  return source
    .slice(1, -1)
    .replace(
      /\\(?:u([\dA-Fa-f]{4})|U(00(?:0[\dA-Fa-f]|10)[\dA-Fa-f]{4})|(.))|([$%])\4(?=\{)/g,
      (
        _,
        short?: string,
        long?: string,
        one?: string,
        template?: string,
      ): string => {
        const hex = short ?? long
        if (hex) return String.fromCodePoint(parseInt(hex, 16))
        return template ?? ESCAPES[one!] ?? one!
      },
    )
}

/** The top-level blocks of `text`, a file hcl2json accepted. */
export function readBlocks(text: string): Blocks {
  const read = codeMask(text)
  const { code, mask } = read ?? { code: text, mask: text }
  const headers: BlockHeader[] = []
  const topLevelArguments: TopLevelArgument[] = []
  let depth = 0
  // The line being read, up to its first brace: a header, if one opens there.
  let start: { text: string; from: number } | undefined
  // Line ends are counted in `text`: the mask has none in a block comment.
  let line = 1
  let lineStart = 0
  let counted = 0
  const place = (at: number): { line: number; column: number } => {
    for (; counted < at; counted++)
      if (text[counted] === '\n') {
        line++
        lineStart = counted + 1
      }
    return { line, column: at - lineStart }
  }
  for (const { 0: found, index } of mask.matchAll(/[{}\n]|^[^{}\n]+/gm)) {
    if (found !== '{' && found !== '}') {
      start = found === '\n' ? undefined : { text: found, from: index }
      const argument = depth === 0 && read ? ARGUMENT.exec(found) : null
      if (argument) {
        const [, indent = '', name = ''] = argument
        topLevelArguments.push({ name, ...place(index + indent.length) })
      }
      continue
    }
    const header =
      found === '{' && start && (depth === 0 || !read)
        ? HEADER.exec(start.text)
        : null
    if (start && header) {
      const [, indent = '', keyword = '', labels = ''] = header
      const at = start.from + indent.length
      const labelsAt = at + keyword.length
      headers.push({
        keyword,
        ...place(at),
        // The mask says where a label is, the code what it says.
        labels: [...labels.matchAll(LABEL)].map((l) =>
          labelText(
            code.slice(labelsAt + l.index, labelsAt + l.index + l[0].length),
          ),
        ),
      })
    }
    depth += found === '{' ? 1 : -1
    start = undefined
  }
  return { headers, topLevelArguments, code, exact: read !== null }
}

/** The line of the `nth` block (the first is 0) with a type and labels: 1 when
 *  there is none. */
export type LineFinder = (
  keyword: string,
  labels?: readonly string[],
  nth?: number,
) => number

/** A `LineFinder` for the blocks of a file. */
export function linesOf(headers: readonly BlockHeader[]): LineFinder {
  const byName = new Map<string, number[]>()
  const key = (keyword: string, labels: readonly string[]): string =>
    [keyword, ...labels].join('\0')
  for (const { keyword, labels, line } of headers) {
    const name = key(keyword, labels)
    const lines = byName.get(name)
    if (lines) lines.push(line)
    else byName.set(name, [line])
  }
  return (keyword, labels = [], nth = 0) =>
    byName.get(key(keyword, labels))?.[nth] ?? 1
}

/** A `LineFinder` for a file's text. Given a finder, gives it back: a module's
 *  file is read once, not again for every instance of the module. */
export const lineFinder = (source: string | LineFinder): LineFinder =>
  typeof source === 'string' ? linesOf(readBlocks(source).headers) : source
