/**
 * The list that `init` keeps of the modules of a root, with the folder of each
 * (`.terraform/modules/modules.json`). Terraform and OpenTofu plan the folder in
 * it, not the one in the `source` of the call, as long as the source is the same
 * (`internal/modsdir/manifest.go` and `internal/initwd/module_install.go`). So a
 * list can lead them past what pluvian checks, and the check stops there: which
 * folder is planned depends on whether that list is on the machine.
 *
 * `TF_DATA_DIR` gives `.terraform` another place. It is set outside the project:
 * pluvian does not know it.
 */
import * as fs from 'fs'
import * as path from 'path'
import { Result, ok, err } from '../result/result'
import { EngineError } from '../result/errors'
import {
  DataFolder,
  dataFolder,
  dataFolderInvalid,
  isNotThere,
  linkInto,
  linkNotKnown,
  unknownLink,
} from './data-folder'
import { JsonNode, readJson } from './json-text'
import { cleanSource, ModuleFolder, oneForm } from './module-folder'
import { follow, fold, isValidText, realPath } from './paths'

interface Entry {
  readonly source: string
  /** From the root, unless it is a whole path. */
  readonly dir: string
}

interface List {
  readonly file: string
  /** The real folder of the root. */
  readonly root: string
  /** By the labels of the calls that lead to a module, with `.` between. */
  readonly entries: ReadonlyMap<string, Entry>
}

/** What `init` has left of one module of a root, and of those that it calls. */
export interface Installed {
  /** The module's own key. It is empty for the root. */
  readonly key: string
  /** Those that the tools would go by. */
  readonly lists: readonly List[]
  /** The same for every module of the root. */
  readonly data: DataFolder
}

/** The value under a name, which the tools read in any letter case. */
function field(node: JsonNode, name: string): JsonNode | undefined {
  if (node.kind !== 'object') throw new Error('It is not a list of modules.')
  const found = node.entries.filter((e) => fold(e.name) === fold(name))
  if (found.length > 1) throw new Error(`An object in it has "${name}" twice.`)
  return found[0]?.value
}

function textIn(node: JsonNode, name: string): string {
  const value = field(node, name)
  if (value === undefined) return ''
  if (value.kind !== 'string') throw new Error(`A "${name}" in it is no text.`)
  if (!isValidText(value.value))
    throw new Error(`A "${name}" in it has a character that is not valid.`)
  return value.value
}

/** Throws for what is not a list of modules, has something twice, or has a text
 *  that is not valid. */
function readEntries(text: string): Map<string, Entry> {
  const entries = new Map<string, Entry>()
  if (text === '') return entries
  const modules = field(readJson(text), 'Modules')
  if (modules === undefined) return entries
  if (modules.kind !== 'array') throw new Error('It is not a list of modules.')
  for (const item of modules.items) {
    const key = oneForm(textIn(item, 'Key'))
    if (entries.has(key)) throw new Error('It has a module twice.')
    const source = cleanSource(textIn(item, 'Source'))
    entries.set(key, { source, dir: textIn(item, 'Dir') })
  }
  return entries
}

function problemOf(e: unknown): string {
  const { code } = e as NodeJS.ErrnoException
  if (code === 'ELOOP' || code === 'ENAMETOOLONG')
    return 'The path to what is in it has too many links, or is too long.'
  return e instanceof Error ? e.message : String(e)
}

/** What `init` has left in a root: nothing before it. */
export function installedModules(
  root: string,
  projectRoot: string,
): Result<Installed, EngineError> {
  let at = path.join(root, '.terraform')
  const lists: List[] = []
  try {
    const data = dataFolder(root, projectRoot)
    const unknown = unknownLink(data)
    if (unknown) return err(unknown)
    const way = follow(root)
    const link = linkInto(data, way)
    if (link) return err(link)
    if (!way.isKnown) return err(linkNotKnown(root))
    for (const file of data.lists) {
      at = file
      let text: string
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch (e) {
        if (isNotThere(e)) continue
        throw e
      }
      lists.push({ file, root: realPath(root), entries: readEntries(text) })
    }
    return ok({ key: '', lists, data })
  } catch (e) {
    return err(dataFolderInvalid(at, problemOf(e)))
  }
}

/**
 * Whether a folder in a list is this one. The tools find it on the disk, read its
 * files by the text of the path, and go from that text to the modules that it
 * calls. A link in the path can make these three folders. `init` writes none, and
 * the shortest form of the path. In a longer one, more than the system takes, no link
 * can be found.
 */
function isSame(list: List, dir: string, folder: ModuleFolder): boolean {
  const listed = path.isAbsolute(dir) ? dir : `${list.root}${path.sep}${dir}`
  return (
    path.posix.normalize(dir) === dir &&
    realPath(listed) === folder.real &&
    realPath(path.resolve(listed)) === folder.real &&
    follow(listed).links.length === 0
  )
}

/**
 * What the lists say of a module that is called, and of those below it. One with
 * another source is from before the call was changed: `plan` refuses it, and
 * `init` writes it anew, with all below it. So it does not count, and nor does
 * what is below a module that is not listed.
 */
export function installedCall(
  installed: Installed,
  label: string,
  source: string,
  folder: ModuleFolder,
): Result<Installed, EngineError> {
  const name = oneForm(label)
  const key = installed.key === '' ? name : `${installed.key}.${name}`
  const lists: List[] = []
  for (const list of installed.lists) {
    const entry = list.entries.get(key)
    if (entry?.source !== cleanSource(source)) continue
    if (!isSame(list, entry.dir, folder))
      return err(
        dataFolderInvalid(
          list.file,
          `module "${key}" has the source "${source}", but its folder is "${entry.dir}" in this list.`,
        ),
      )
    lists.push(list)
  }
  return ok({ ...installed, key, lists })
}
