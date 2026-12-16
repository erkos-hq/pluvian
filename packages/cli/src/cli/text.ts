import * as path from 'path'
import { sanitizeForTerminal } from '../report/sanitize'

/** A name as inert text, that cannot end its own quotes. */
export const quoted = (name: string): string =>
  `"${sanitizeForTerminal(name).replace(/"/g, '\\x22')}"`

/** How to say where to run a command: the shell may be in another folder. */
export const runIn = (dir: string, command: string): string =>
  path.resolve(dir) === process.cwd()
    ? `run: ${command}`
    : `run in ${quoted(dir)}: ${command}`
