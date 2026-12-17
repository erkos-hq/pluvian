import * as fs from 'fs'
import { breakJobCommands, sanitizeForTerminal } from '../report/sanitize'

/** What is used of the streams to stdout and stderr. */
export interface Target {
  readonly fd: number
  write(text: string, done: (e?: Error | null) => void): boolean
  on(event: 'error', heard: (e: Error) => void): unknown
}

export interface Output {
  readonly print: (text: string) => void
  readonly printError: (text: string) => void
  /**
   * Waits until all is written. Needed before something else writes to where
   * stdout or stderr leads.
   */
  readonly written: () => Promise<void>
  /**
   * Waits too, and gives the exit code to end with: `code`, or 2 if stdout could
   * not take all of it. Nothing may be printed after it.
   */
  readonly finish: (code: number) => Promise<number>
}

// The reader has what it wants, as in `| head`. Windows says EOF.
const READER_LEFT = ['EPIPE', 'ECONNRESET', 'EOF']

const isFile = (fd: number): boolean => {
  try {
    return fs.fstatSync(fd).isFile()
  } catch {
    return false
  }
}

const channel = (to: Target) => {
  let failed: NodeJS.ErrnoException | undefined
  const note = (e?: Error | null): void => {
    if (e) failed ??= e
  }
  to.on('error', note) // without this, an error ends the process
  const file = isFile(to.fd)
  let pending = 0
  let last: Promise<void> = Promise.resolve()
  return {
    // JSON and SARIF were done with their own escape, so they do not change.
    write: (text: string): void => {
      if (failed) return
      const inert = breakJobCommands(text)
      pending++
      last = new Promise((resolve) => {
        const done = (e?: Error | null): void => {
          note(e)
          pending--
          resolve()
        }
        try {
          if (file) {
            // Node's stream says nothing if the disk is full in the middle of a text.
            fs.writeFileSync(to.fd, inert)
            done()
          } else to.write(inert, done)
        } catch (e) {
          done(e as Error) // a stream of Node 18.0 and 20.0 can throw too
        }
      })
    },
    busy: (): boolean => pending > 0,
    /** Waits for the last text, as a pipe is written in the background. */
    written: () => last,
    failure: () => failed,
  }
}
type Channel = ReturnType<typeof channel>

/** All that this version prints goes through here (a test looks for another way out). */
export function createOutput(stdout: Target, stderr: Target): Output {
  const out = channel(stdout)
  const err = channel(stderr)
  // Both can lead to one pipe (`2>&1`), which takes a long text in pieces. A
  // text in between would cut a line, and the rest of it would start a new one:
  // a CI runner can take that for a command. So a text waits for the ones before
  // it. It goes out at once as long as none had to wait: the re-run of a pinned
  // version blocks right after its note.
  let queue: Promise<void> | undefined
  const inOrder =
    (to: Channel, other: Channel) =>
    (text: string): void => {
      if (!queue && !other.busy()) return to.write(text)
      queue = (queue ?? Promise.resolve())
        .then(() => other.written())
        .then(() => to.write(text))
    }
  const written = async (): Promise<void> => {
    await queue
    await Promise.all([out.written(), err.written()])
  }
  return {
    print: inOrder(out, err),
    printError: inOrder(err, out),
    written,
    finish: async (code) => {
      await written()
      const failed = out.failure()
      const lost = failed && !READER_LEFT.includes(failed.code ?? '')
      if (lost)
        err.write(
          `✗ cannot write all of the output: ${sanitizeForTerminal(failed.message)}\n`,
        )
      await err.written()
      return lost ? 2 : code
    },
  }
}
