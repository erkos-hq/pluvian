/** Paths with links in them, and names that a disk may take for one. */
import * as fs from 'fs'
import * as path from 'path'

/** A path with no link in it. One that leads nowhere stays as it is. */
export function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/** Whether a relative path stays in the folder that it starts from. */
export const isBelow = (rel: string): boolean =>
  rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)

/** The same for two names, or two paths, that some disk or Go's JSON reader takes
 *  for one: `ſource` is `Source` for Go, and macOS has a second name for each
 *  folder that is not its own. */
export const fold = (name: string): string =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/^\/system\/volumes\/data(?=\/)/, '')

/** Node and Go read bytes that are no text as another number of these signs. So
 *  with one in it, also from half a character, what a text names is not known. */
export const isValidText = (text: string): boolean =>
  !Buffer.from(text).toString().includes('\ufffd')

/** Throws for a file whose name is no valid text. Another one can have the same
 *  name then, and one of them would not be read. */
export function checkName(file: string): void {
  if (!isValidText(path.basename(file)))
    throw new Error('The name of this file has a character that is not valid.')
}

/** Far more than a system follows (Linux: 40), also for a path that starts in a
 *  folder with as many on its way. */
const MAX_LINKS = 255
/** Windows takes both in a link. Elsewhere `\` is part of a name. */
const SEPARATOR = path.sep === '\\' ? /[/\\]/ : path.sep

/** The links on the way of a path, each by its real place, and where it leads,
 *  also if nothing is there yet. */
export interface Way {
  readonly links: readonly string[]
  readonly end: string
  /** False where it can lead another program to another place, or where a link on
   *  it, or its text, cannot be read. */
  readonly isKnown: boolean
}

/** `/proc/self/cwd` is the folder that a program starts in: not the same for
 *  pluvian as for the tools. */
const PER_PROCESS = /^\/(?:proc|dev\/fd)\//

export function follow(p: string): Way {
  const links: string[] = []
  let isKnown = true
  const whole = path.resolve(p)
  let { root: at } = path.parse(whole)
  const rest = whole.slice(at.length).split(path.sep)
  for (let name = rest.shift(); name !== undefined; name = rest.shift()) {
    const next = path.resolve(at, name)
    let to: string
    try {
      to = fs.readlinkSync(next)
    } catch (e) {
      // No link, or nothing there, or nothing that this user can read. But the
      // system gets to a link by the text of the one before it, also where the whole
      // path is too long to ask for it.
      if ((e as NodeJS.ErrnoException).code === 'ENAMETOOLONG') isKnown = false
      at = next
      continue
    }
    links.push(next)
    if (!isValidText(to)) isKnown = false
    if (links.length > MAX_LINKS) return { links, end: next, isKnown }
    const { root } = path.parse(to)
    if (root !== '') at = root
    rest.unshift(...to.slice(root.length).split(SEPARATOR))
  }
  if ([...links, at].some((p) => PER_PROCESS.test(p))) isKnown = false
  return { links, end: at, isKnown }
}
