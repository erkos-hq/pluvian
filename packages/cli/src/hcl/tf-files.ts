import * as fs from 'fs'
import * as path from 'path'

/**
 * Which files Terraform reads, by their name: `.tf`, in its own syntax, and
 * `.tf.json`, in JSON (`tf-json.ts`).
 */
const TF_FILE = /\.tf(?:\.json)?$/

/** Whether a path ends as one, whatever comes before. */
export const endsAsTf = (file: string): boolean => TF_FILE.test(file)

export const isTfJson = (file: string): boolean => file.endsWith('.tf.json')

/** Not a file whose name starts with a dot: Terraform leaves it out. */
export const isTfFile = (name: string): boolean =>
  endsAsTf(name) && !name.startsWith('.')

const isTfEntry = (e: fs.Dirent): boolean =>
  isTfFile(e.name) && !e.isDirectory()

/** The files directly in a folder that Terraform reads. */
export const findTfFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(isTfEntry)
    .map((e) => path.join(dir, e.name))

/** Whether OpenTofu would read files in a folder that pluvian does not read. */
export const hasTofuFiles = (dir: string): boolean =>
  fs.readdirSync(dir).some((name) => /\.tofu(?:\.json)?$/.test(name))

/** Terraform puts what such a file says over what the other files say. */
export const isOverrideFile = (name: string): boolean =>
  /(?:^|_)override\.tf(?:\.json)?$/.test(name)

/** Names of folders that are no root and have none in them: a module is checked
 *  through the root that calls it. */
export const isNeverRoot = (name: string): boolean =>
  name.startsWith('.') || name === 'node_modules' || name === 'modules'

const MAX_READ = 20_000
const MAX_NAMED = 10

/**
 * The folders below `dir` that have Terraform files directly in them, named from
 * `dir` with `/`, and sorted. It is only for a message, and an editor waits for
 * it. So it stops after `maxRead` files and folders, the nearest first, and
 * names ten at most; `more` says that there may be others. A folder that cannot
 * be read is left out, and so is what is below a link, which may lead back up.
 */
export function subfoldersWithTf(
  dir: string,
  maxRead = MAX_READ,
): { names: string[]; more: boolean } {
  const found: string[] = []
  const folders = [{ name: '', isLink: false }]
  let next = 0
  // What is in a folder counts, not only the folder: many links can lead to one
  // with many files.
  for (let read = 0; next < folders.length && read < maxRead; next++) {
    const { name, isLink } = folders[next]!
    read++
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(dir, name), { withFileTypes: true })
    } catch {
      continue
    }
    read += entries.length
    if (name !== '' && entries.some(isTfEntry)) found.push(name)
    if (isLink) continue
    for (const e of entries)
      if ((e.isDirectory() || e.isSymbolicLink()) && !isNeverRoot(e.name))
        folders.push({
          name: path.posix.join(name, e.name),
          isLink: e.isSymbolicLink(),
        })
  }
  return {
    names: found.sort().slice(0, MAX_NAMED),
    more: found.length > MAX_NAMED || next < folders.length,
  }
}
