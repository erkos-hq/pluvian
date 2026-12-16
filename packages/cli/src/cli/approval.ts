import * as fs from 'fs'
import * as path from 'path'
import { Result, err, ok } from '../result/result'

/**
 * Write the approval signal to a file for a later job (doc 04). What is in the
 * repository must not choose where it goes: a link in the place of the file is
 * replaced by a file, and what it led to is left alone. A link in another place,
 * such as `/dev/stdout`, is followed: whoever set up the job named it. So is a
 * link to a folder on the way to the file, which is named there too.
 *
 * The error is the reason, to be printed after the path.
 */
export function writeApprovalFile(
  file: string,
  line: string,
  cwd: string,
  project: string,
): Result<'written' | 'link replaced', string> {
  // Not normalized: the system, and the later job, read `..` after a linked
  // folder as the folder around the one it leads to.
  const target = path.isAbsolute(file) ? file : `${cwd}${path.sep}${file}`
  try {
    const replace =
      isLink(target) &&
      isInRepository(path.dirname(target), [cwd, path.resolve(cwd, project)])
    if (replace) fs.unlinkSync(target)
    fs.writeFileSync(target, line, { flag: replace ? 'wx' : 'w' }) // wx: never through a link
    return ok(replace ? 'link replaced' : 'written')
  } catch (e) {
    const { code, message } = e as NodeJS.ErrnoException
    if (code === 'EISDIR') return err('it is a folder')
    if (code === 'ENOENT') return err('a folder on the way to it is not there')
    return err(message)
  }
}

const isLink = (file: string): boolean =>
  fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true

/**
 * Is the folder in a checkout: one of the given folders, below one, or below a
 * folder with a `.git`? Nothing is in a checkout for being below the root of the
 * file system. All is, `/dev` too, and a container starts there if its image names
 * no folder.
 */
export function isInRepository(
  folder: string,
  checkouts: readonly string[],
): boolean {
  const tops = checkouts.map((c) => fs.realpathSync.native(c))
  const start = fs.realpathSync.native(folder)
  if (tops.includes(start)) return true
  for (let at = start; at !== path.dirname(at); at = path.dirname(at))
    if (tops.includes(at) || fs.existsSync(path.join(at, '.git'))) return true
  return false
}
