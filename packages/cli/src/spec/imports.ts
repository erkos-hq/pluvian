/** Which file each import of a spec means, looked up before any of it runs. */
import * as fs from 'fs'
import { createRequire } from 'module'
import * as path from 'path'
import { realPath } from '../hcl/paths'

/** What an import may leave out: jiti's own list, which `load.ts` gives it too. */
export const CODE_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.mtsx',
  '.ctsx',
]

export interface UnclearImport {
  /** The file with the import, named from the folder of the spec. */
  readonly from: string
  /** As it is written: `./rules`. */
  readonly name: string
  /** Named from the folder of the file with the import. */
  readonly files: readonly string[]
}

/** Finds the file that a name means. Throws if there is none. */
export type Resolver = (name: string) => string

/** What cannot be looked up here, the loader cannot load from this path either. */
export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

const isScript = (file: string): boolean => /\.[cm]?jsx?$/.test(file)
const HAS_EXTENSION = /\.(?:[cm]?[jt]sx?|json)$/

/**
 * The files that an import plainly names: the one at its path, also with an
 * extension left out, or an `index` file in a folder. There is no first one among
 * them, as tools do not agree on the order.
 */
function namedBy(name: string, from: string): string[] {
  const target = path.resolve(path.dirname(from), name)
  const inFolder = CODE_EXTENSIONS.map((e) => path.join(target, 'index' + e))
  if (/(?:^|\/)\.{0,2}$/.test(name)) return inFolder.filter(isFile)
  // In TypeScript `./rules.js` can mean `rules.ts`. In JavaScript it is that file.
  const source = isScript(from)
    ? target
    : target.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')
  if (HAS_EXTENSION.test(target)) return [target, source].filter(isFile)
  return [
    target,
    ...CODE_EXTENSIONS.map((e) => target + e),
    ...inFolder,
  ].filter(isFile)
}

/** A relative path in quotes. It need not be an import, but there are many ways to
 *  write one, such as `require(isCi ? './ci' : './local')`. */
const RELATIVE = /(['"`])(\.\.?\/(?:(?!\1)[^\n])*)\1/g
/** `'..'` alone is often none, as in `path.join(__dirname, '..')`. */
const FOLDER = /\b(?:from|import|require)[\s(]*(['"`])(\.[./]*)\1/g

/** Far more than a spec has, unless it is a bundle. One that leads nowhere takes
 *  jiti about 3 ms. */
const MAX_PATHS = 1000

const importsIn = (text: string): Set<string> =>
  new Set(
    [...text.matchAll(RELATIVE)]
      .filter((m) => /[^./]/.test(m[2] ?? ''))
      .concat([...text.matchAll(FOLDER)])
      .map((m) => m[2] ?? ''),
  )

/**
 * The imports of a spec, and of the files it imports, for which the file that would
 * run is not the only one that is plainly named. So a file that is added beside the
 * rules does not take their place.
 *
 * It goes by the real place of an imported file, as jiti does, but by the given
 * path of the spec. A package is found by Node, and not looked at.
 */
export function unclearImports(
  specPath: string,
  resolverOf: (file: string) => Resolver,
): UnclearImport[] {
  const folder = path.dirname(specPath)
  const unclear: UnclearImport[] = []
  const todo: { file: string; byNode: boolean }[] = []
  const known = new Set<string>()
  let paths = 0

  const look = (
    name: string,
    file: string,
    shown: Pick<UnclearImport, 'from' | 'name'>,
    byNode: boolean,
    resolvers: readonly Resolver[],
  ): void => {
    const beside = path.dirname(file)
    // By the real place of each file, as a link and what it leads to are one.
    const files = new Map<string, string>()
    for (const resolve of resolvers) {
      try {
        const real = fs.realpathSync.native(resolve(name))
        files.set(real, path.relative(realPath(beside), real))
      } catch {
        // It finds nothing.
      }
    }
    const named = namedBy(name, file)
    for (const f of named) files.set(realPath(f), path.relative(beside, f))
    const [first, second] = files.keys()
    if (first === undefined) return
    if (second !== undefined || named.length === 0)
      unclear.push({ ...shown, files: [...files.values()].sort() })
    else if (!first.endsWith('.json') && !known.has(`${byNode} ${first}`)) {
      known.add(`${byNode} ${first}`)
      todo.push({ file: first, byNode })
    }
  }

  if (isFile(specPath)) todo.push({ file: specPath, byNode: false })
  else {
    const shown = { from: 'pluvian.json', name: path.basename(specPath) }
    look(specPath, specPath, shown, false, [resolverOf(specPath)])
  }
  for (const { file, byNode: isImportedByNode } of todo) {
    const from =
      file === specPath
        ? path.basename(file)
        : path.relative(realPath(folder), file)
    const text = fs.readFileSync(file, 'utf8')
    // Node runs some JavaScript itself, and what that imports, TypeScript too. It
    // finds files in its own way.
    const byNode =
      isImportedByNode || isScript(file) || text.includes('createRequire')
    const resolvers = [resolverOf(file)]
    if (byNode) resolvers.push(createRequire(file).resolve)
    for (const name of importsIn(text)) {
      if (++paths > MAX_PATHS)
        throw new Error(
          `there are more than ${MAX_PATHS} relative paths in it and in what it imports, the last one in ${from}. Import the files of the rules themselves, and no bundle.`,
        )
      look(name, file, { from, name }, byNode, resolvers)
    }
  }
  return unclear
}
