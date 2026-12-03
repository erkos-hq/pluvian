/**
 * The file-trace format (owned by `parse.ts`). A resource's `file` is either
 *  - a root file, project-root-relative: `env/prd/main.tf`, or
 *  - a hop chain through followed modules (doc 08), each module hop carrying
 *    its call label: `env/prd › modules/sg/main.tf (sg[key])`.
 */
const HOP = ' › '

/**
 * Split one hop into its physical `.tf` path and its ` (label)` call suffix
 * (empty for a root file); `undefined` when the hop is not a `.tf` file.
 * String ops, not a regex: the label may itself contain `(`, `)` or `.tf`
 * (a `for_each` key), and a lazy-match regex here is quadratic on long input.
 */
function splitHop(hop: string): { tf: string; label: string } | undefined {
  const at = hop.indexOf('.tf (')
  if (at !== -1 && hop.endsWith(')'))
    return { tf: hop.slice(0, at + 3), label: hop.slice(at + 3) }
  if (hop.endsWith('.tf')) return { tf: hop, label: '' }
  return undefined
}

/**
 * The module instance a file trace belongs to: the trace with its LAST
 * physical `.tf` file replaced by that file's directory (the call label is
 * kept). A Terraform module is a directory, so every `.tf` of one root — or
 * of one call of a followed module — shares this key, while two calls of
 * the same module, two roots, and a root vs a module it calls stay distinct.
 *
 * This is the scope of a bare `type.name` reference: it resolves within its
 * own module instance (cross-module refs go through `module.x.y` outputs).
 * Traces without a `.tf` hop (`<project>`, a root dir) are returned as-is.
 */
export function moduleInstance(file: string): string {
  const hops = file.split(HOP)
  const hop = splitHop(hops[hops.length - 1] ?? '')
  if (!hop) return file
  const slash = hop.tf.lastIndexOf('/')
  const dir = slash === -1 ? '.' : hop.tf.slice(0, slash)
  hops[hops.length - 1] = dir + hop.label
  return hops.join(HOP)
}
