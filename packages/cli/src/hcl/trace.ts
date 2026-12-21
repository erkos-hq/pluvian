import { endsAsTf } from './tf-files'

/**
 * The file-trace format (owned by `parse.ts`). A resource's `file` is either
 *  - a root file, project-root-relative: `env/prd/main.tf`, or
 *  - a hop chain through followed modules (doc 08), each module hop carrying
 *    its call label: `env/prd › modules/sg/main.tf (sg[key])`.
 */
const HOP = ' › '

/**
 * Escapes applied where a trace is BUILT (`parse.ts`), so the printed trace
 * is unambiguous. Module labels, `for_each` keys and directory names are free
 * text; unescaped, two different call chains could print the same trace and
 * one file's `pluvian:ignore` would suppress a finding in another (and two
 * module instances could share a scope key). Ordinary names are untouched.
 *
 *  - paths: `%` and the hop separator `›` (so hops split uniquely);
 *  - the root directory: also parentheses (so it never looks like a hop);
 *  - labels / keys: also parentheses and brackets (so a hop's LAST ` (` always
 *    starts its label, and the first `[` starts its key);
 *  - everywhere: control characters (C0, DEL, C1 — U+009B is a one-character
 *    CSI), line separators, bidi and invisible format marks, tag characters
 *    (so a trace carries nothing a terminal would act on). Other look-alikes
 *    (NBSP, soft hyphen, homoglyphs) may still PRINT alike — harmless to
 *    suppression, which compares bytes. This covers traces only: what the
 *    terminal prints (resource names, files, reasons) goes through
 *    `report/sanitize.ts` instead.
 *
 * Linear string walk, not a regex (a control-character class trips
 * `no-control-regex`, and these run on attacker-sized input).
 */
function isUnsafe(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) || // DEL + C1 (U+0085 NEL, U+009B CSI, …)
    cp === 0x61c || // Arabic letter mark
    cp === 0x180e || // Mongolian vowel separator
    (cp >= 0x200b && cp <= 0x200f) || // zero-width + LRM/RLM
    (cp >= 0x2028 && cp <= 0x202e) || // line/para separators + bidi embeds
    (cp >= 0x2060 && cp <= 0x206f) || // word joiner … bidi isolates
    cp === 0xfeff || // BOM / zero-width no-break space
    (cp >= 0xe0000 && cp <= 0xe007f) // tag characters
  )
}

/** Percent-encode one character (UTF-8, uppercase hex, like `%E2%80%BA`). */
function pct(c: string): string {
  const cp = c.codePointAt(0) ?? 0
  return cp < 0x80
    ? '%' + cp.toString(16).toUpperCase().padStart(2, '0')
    : encodeURIComponent(c)
}

const escaper =
  (extra: string) =>
  (s: string): string => {
    let out = ''
    for (const c of s) {
      out +=
        c === '%' ||
        c === '›' ||
        extra.includes(c) ||
        isUnsafe(c.codePointAt(0) ?? 0)
          ? pct(c)
          : c
    }
    return out
  }

export const tracePath = escaper('')
export const traceRootPath = escaper('()')
export const traceLabel = escaper('()[]')

/**
 * A bare root DIRECTORY used as a `file` (the synthesized default
 * `terraform {}` settings entry): escaped like a root hop, and never ending as a
 * Terraform file does — so it can equal neither a root file's raw path nor a
 * module trace (ends `)`). The project's own directory is `.`.
 */
export const traceRootDir = (rootRel: string): string => {
  const e = traceRootPath(rootRel) || '.'
  return endsAsTf(e) ? `${e}/` : e
}

/**
 * Split one hop into its physical path and its ` (label)` call suffix (empty for
 * a root file); `undefined` when the hop is not a Terraform file.
 * String ops, not a regex (a lazy-match regex here is quadratic on long
 * input). A label is paren-free (`traceLabel`), so the LAST ` (` starts it —
 * even when the path itself contains ` (`.
 */
function splitHop(hop: string): { tf: string; label: string } | undefined {
  if (hop.endsWith(')')) {
    const at = hop.lastIndexOf(' (')
    if (at !== -1 && endsAsTf(hop.slice(0, at)))
      return { tf: hop.slice(0, at), label: hop.slice(at) }
    return undefined
  }
  if (endsAsTf(hop)) return { tf: hop, label: '' }
  return undefined
}

/** The root a file or a module trace belongs to, as a trace starts with it. */
export function traceRoot(file: string): string {
  if (!file.endsWith(')')) return traceRootPath(moduleInstance(file))
  // A module the project's own directory calls starts with a call.
  const first = file.split(HOP, 1)[0]!
  return first.endsWith(')') ? '.' : first
}

/**
 * The module instance a file trace belongs to: the trace with its LAST
 * physical file replaced by that file's directory. A Terraform module is a
 * directory, so every file of one root — or of one call of a followed
 * module — shares this key, while two calls of the same module, two roots, and
 * a root vs a module it calls stay distinct.
 *
 * Root files and module calls live in DISJOINT key spaces: a root file is a
 * raw project-relative path (its directory is arbitrary text, e.g. `foo (bar)`)
 * and keys as that directory; a followed-module file is a trace ending in its
 * call label and keys as `<dir>\0 (label)`. NUL cannot occur in a path or (after
 * the escapes above) in a label, so a root directory can never equal a module
 * instance.
 *
 * This is the scope of a bare `type.name` reference: it resolves within its
 * own module instance (cross-module refs go through `module.x.y` outputs).
 * Anything that is neither (`<project>`, a root dir) is returned as-is.
 */
export function moduleInstance(file: string): string {
  if (!file.endsWith(')')) {
    // A root file (raw path; may itself contain ` › `, ` (` …) — or not a file.
    if (!endsAsTf(file)) return file
    const slash = file.lastIndexOf('/')
    return slash === -1 ? '.' : file.slice(0, slash)
  }
  const hops = file.split(HOP)
  const hop = splitHop(hops[hops.length - 1] ?? '')
  if (!hop) return file
  const slash = hop.tf.lastIndexOf('/')
  const dir = slash === -1 ? '.' : hop.tf.slice(0, slash)
  hops[hops.length - 1] = `${dir}\0${hop.label}`
  return hops.join(HOP)
}

/**
 * The module instances (`moduleInstance`) from which the one of a file was
 * called: its caller, then the caller of that, and the root last. Empty for a
 * root. What a call gives a module can name a resource of any of them.
 */
export function callersOf(file: string): string[] {
  if (!file.endsWith(')')) return []
  const hops = file.split(HOP)
  // A module that the directory of the project calls has no hop for the root.
  // The name of any other root is written with escapes there, and without them
  // in the paths of its files.
  const root = hops[0]!.endsWith(')') ? '.' : decodeURIComponent(hops.shift()!)
  const from = root === '.' ? '' : `${file.split(HOP, 1)[0]!}${HOP}`
  const calls = hops
    .slice(0, -1)
    .map((_, i) => moduleInstance(from + hops.slice(0, i + 1).join(HOP)))
  return [...calls.reverse(), root]
}
