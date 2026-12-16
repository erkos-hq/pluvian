/**
 * The folder of a local module, as Terraform and OpenTofu find it from the
 * `source` of a call (`internal/addrs/module_source.go` and
 * `internal/initwd/module_install.go` in both).
 */
import * as path from 'path'
import { isBelow, isValidText, realPath } from './paths'

/** Whether a source is a path. Any other one is the address of a module. */
export const isLocalSource = (s: unknown): s is string =>
  typeof s === 'string' && /^\.\.?[/\\]/.test(s)

/** Why it is not known where a path leads. It is never to a folder of that very
 *  name. An escaped `$${` counts as an expression too. */
export function unknownSource(source: string): string | undefined {
  if (/[$%]\{/.test(source)) return 'source has an expression'
  if (!isValidText(source)) return 'source has a character that is not valid'
  return undefined
}

/** One form for an accented letter, which can be one character or two. HCL gives
 *  a text this one, also in a `.tf.json` file. */
export const oneForm = (text: string): string => text.normalize('NFC')

/** The path in a source, with `/` for `\` on every system, and no `..` after a
 *  name: a link there is not followed to go up from it. */
export const cleanSource = (source: string): string =>
  path.posix.normalize(oneForm(source).replaceAll('\\', '/')).replace(/\/$/, '')

export interface ModuleFolder {
  /** To read it from, and to name it by. */
  readonly dir: string
  /** The same for every path to it. */
  readonly real: string
  readonly inProject: boolean
}

/**
 * Where a module is that is called in `callerDir`. The tools go from the real
 * folder of the caller, so `../n` in a module that is called by a link is beside
 * the module, not beside the link.
 */
export function moduleFolder(
  callerDir: string,
  source: string,
  projectRoot: string,
): ModuleFolder {
  const clean = cleanSource(source)
  const found = path.resolve(realPath(callerDir), clean)
  const real = realPath(found)
  // The name that a person sees in the source, where it is the same folder.
  let dir = path.resolve(callerDir, clean)
  if (realPath(dir) !== real) {
    const rel = path.relative(realPath(projectRoot), found)
    dir = isBelow(rel) ? path.join(projectRoot, rel) : found
  }
  return { dir, real, inProject: isBelow(path.relative(projectRoot, dir)) }
}
