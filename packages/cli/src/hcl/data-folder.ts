/**
 * The folder `.terraform` of a root. `init` writes, replaces and deletes what is
 * in it, also where a link in it leads out. So what pluvian reads there, or where
 * such a link leads, need not be what Terraform and OpenTofu plan.
 */
import * as fs from 'fs'
import * as path from 'path'
import { EngineError } from '../result/errors'
import { follow, fold, isBelow, isValidText, realPath, Way } from './paths'
import { endsAsTf } from './tf-files'

const NAME = '.terraform'

interface DataLink {
  readonly file: string
  readonly way: Way
}

export interface DataFolder {
  /** The real folder that the paths of the project start from. */
  readonly project: string
  readonly links: readonly DataLink[]
  /** The lists of modules that `init` keeps (`installed-modules.ts`). */
  readonly lists: readonly string[]
}

const MAX_PROBLEM = 400

/** A part of the problem can be text from a file that is committed. It must not
 *  look like the advice on the next line, or hide it. */
const inOneLine = (problem: string): string => {
  const line = problem.replace(/[\s\u0085]+/g, ' ')
  return line.length > MAX_PROBLEM ? `${line.slice(0, MAX_PROBLEM)}…` : line
}

export const dataFolderInvalid = (
  file: string,
  problem: string,
): EngineError => ({
  kind: 'DataFolderInvalid',
  file,
  detail: `${inOneLine(problem)}\nTerraform and OpenTofu go by what is in the ${NAME} folder. Delete that folder, do not commit it, and run "terraform init" or "tofu init" again. If you use workspaces, select yours again after that.`,
})

/** Not where there are too many links on the way (`ELOOP`). How many that is
 *  depends on where a program starts, so the tools may find something there. */
export const isNotThere = (e: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')

const isLink = (file: string): boolean =>
  fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true

function filesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name))
  } catch (e) {
    if (isNotThere(e)) return []
    throw e
  }
}

/** In any letter case: whoever plans may have a disk that does not tell. */
const named = (name: string, files: readonly string[]): string[] =>
  files.filter((file) => fold(path.basename(file)) === name)

/** Far more than the providers of a root have. */
const MAX_FILES = 20_000

/** These folders and all that is in them, also by a link. */
function allIn(dirs: readonly string[]): string[] {
  const found = [...dirs]
  // It grows while it is read.
  for (const dir of found) {
    for (const file of filesIn(dir)) {
      if (!isValidText(path.basename(file)))
        throw new Error('A name in it has a character that is not valid.')
      found.push(file)
    }
    if (found.length > MAX_FILES)
      throw new Error('It has too many files to look through.')
  }
  return found
}

/**
 * The links by which `init` writes: of `.terraform`, of what is directly in it,
 * of the list of modules, and all in `providers`, where it unpacks them. One in
 * `modules` with the name of a module is none: `init` deletes the link, not what
 * it leads to. Throws if these cannot be looked for.
 */
export function dataFolder(root: string, projectRoot: string): DataFolder {
  let inRoot: string[] = []
  try {
    inRoot = filesIn(root)
  } catch {
    // Its own files cannot be found either, and the check stops for that.
  }
  const folders = named(NAME, inRoot)
  const inside = folders.flatMap(filesIn)
  const lists = named('modules', inside).flatMap((dir) =>
    named('modules.json', filesIn(dir)),
  )
  const providers = allIn(named('providers', inside))
  return {
    project: realPath(projectRoot),
    links: [...folders, ...inside, ...lists, ...providers]
      .filter(isLink)
      .map((file) => ({ file, way: follow(file) })),
    lists,
  }
}

/** Whether a file could be read if it were there. */
const isReadable = (file: string): boolean =>
  // `Terraform.tfvars` is read on some disks, and `b.TF` on none.
  endsAsTf(file) || /\.tfvars(?:\.json)?$/.test(fold(file))

const isIn = (dir: string, p: string): boolean =>
  isBelow(path.relative(fold(dir), fold(p)))

const writtenThrough = ({ file }: DataLink): EngineError =>
  dataFolderInvalid(
    file,
    'It is a link to what this project is read from. "init" writes there, or deletes it.',
  )

/** The link by which `init` writes to what is read at the end of this way, or on
 *  it, if there is one. */
const linkTo = ({ links }: DataFolder, way: Way): DataLink | undefined =>
  links.find((link) =>
    [...way.links, way.end].some((p) => isIn(link.way.end, p)),
  )

/** The same for a folder: also one by which `init` puts a file there. */
export function linkInto(
  data: DataFolder,
  folder: Way,
): EngineError | undefined {
  const link =
    linkTo(data, folder) ??
    data.links.find(
      ({ way: { end } }) =>
        fold(path.dirname(end)) === fold(folder.end) && isReadable(end),
    )
  return link && writtenThrough(link)
}

/** Whether a path leads to a `.terraform` folder, or by one, of any root. One
 *  that the project is in does not count. */
export const isInData = ({ project }: DataFolder, way: Way): boolean =>
  [...way.links, way.end].some((p) =>
    path.relative(fold(project), fold(p)).split(path.sep).includes(NAME),
  )

const NOT_KNOWN =
  'It is not known where this link leads: its path is too long, has a character that is not valid, or is another one for each program.'

/** For a file or a root that is read. */
export const linkNotKnown = (file: string): EngineError => ({
  kind: 'ParseFailed',
  file,
  detail: NOT_KNOWN,
})

/** A link by which it is not known where `init` writes. */
export function unknownLink({ links }: DataFolder): EngineError | undefined {
  const link = links.find(({ way }) => !way.isKnown)
  return link && dataFolderInvalid(link.file, NOT_KNOWN)
}

/** What is wrong with a file that is read, if another one can be planned. The
 *  folder it is in has been looked at. */
export function wrongFile(
  data: DataFolder,
  file: string,
): EngineError | undefined {
  if (data.links.length === 0 && !isLink(file)) return undefined
  const way = follow(file)
  const link = linkTo(data, way)
  if (link) return writtenThrough(link)
  if (!way.isKnown) return linkNotKnown(file)
  // A root may be in such a folder itself: then its files are no links.
  if (isLink(file) && isInData(data, way))
    return {
      kind: 'DataFolderInvalid',
      file,
      detail: `It is a link to a file in a ${NAME} folder, which "init" can replace or delete. Put the file itself in its place.`,
    }
  return undefined
}
