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

/**
 * Where a file's top-level blocks start. hcl2json gives no positions, so they
 * are read from the text — as HCL reads it (`codeMask`), so a header in a
 * comment, a string, a heredoc or another block is not taken for the block.
 */
export interface Blocks {
  /** In the order of the file. */
  readonly headers: readonly BlockHeader[]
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
  let depth = 0
  // The line being read, up to its first brace: a header, if one opens there.
  let start: { text: string; from: number } | undefined
  // Line ends are counted in `text`: the mask has none in a block comment.
  let line = 1
  let lineStart = 0
  let counted = 0
  for (const { 0: found, index } of mask.matchAll(/[{}\n]|^[^{}\n]+/gm)) {
    if (found !== '{' && found !== '}') {
      start = found === '\n' ? undefined : { text: found, from: index }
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
      for (; counted < at; counted++)
        if (text[counted] === '\n') {
          line++
          lineStart = counted + 1
        }
      headers.push({
        keyword,
        line,
        column: at - lineStart,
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
  return { headers, exact: read !== null }
}

/** The line of the `nth` block (the first is 0) with a type and labels: 1 when
 *  there is none. */
export type LineFinder = (
  keyword: string,
  labels?: readonly string[],
  nth?: number,
) => number

/**
 * A `LineFinder` for a file's text, which it reads once, when first asked.
 * Given a finder, gives it back: a module's file is read once, not again for
 * every instance of the module.
 */
export function lineFinder(source: string | LineFinder): LineFinder {
  if (typeof source !== 'string') return source
  let byName: Map<string, number[]> | undefined
  const key = (keyword: string, labels: readonly string[]): string =>
    [keyword, ...labels].join('\0')
  return (keyword, labels = [], nth = 0) => {
    if (!byName) {
      byName = new Map()
      for (const block of readBlocks(source).headers) {
        const name = key(block.keyword, block.labels)
        const lines = byName.get(name)
        if (lines) lines.push(block.line)
        else byName.set(name, [block.line])
      }
    }
    return byName.get(key(keyword, labels))?.[nth] ?? 1
  }
}
