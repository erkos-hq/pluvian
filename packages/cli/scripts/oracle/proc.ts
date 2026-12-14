/**
 * Run OpenTofu so that nothing it starts outlives it. tofu starts each
 * provider as a child process; killing tofu alone, as `execFile`'s own
 * timeout does, left them running with no parent.
 */
import { spawn } from 'child_process'

export interface RunOptions {
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  /** Milliseconds; then the program and its children are killed. */
  readonly timeout: number
  readonly maxBuffer?: number
}

export interface Ran {
  readonly stdout: string
  readonly stderr: string
}

/** The process groups still running. */
const running = new Set<number>()

/** Kill a process group; one that has already ended is no error. */
function killGroup(pid: number): void {
  // -0 is our own group, -1 every process of the user's.
  if (pid <= 1) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // The group has ended.
  }
}

/**
 * Run a program in a process group of its own, and kill the group when it
 * ends or its time is up, so its children go with it. No shell is involved.
 * A run that fails rejects with an Error that also has `stdout`, `stderr`,
 * `killed` (its time ran out) and `truncated` (it wrote more than `maxBuffer`).
 */
export function runGroup(
  file: string,
  args: readonly string[],
  opts: RunOptions,
): Promise<Ran> {
  // `spawn`, as `execFile` does not take `detached`.
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- no shell: argv array; `file` is the pinned tofu binary from the oracle's cache (tools.ts), `args` fixed tokens of run.ts.
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const max = opts.maxBuffer ?? 64 * 1024 * 1024
  const out: Buffer[] = []
  const err: Buffer[] = []
  let size = 0
  let timedOut = false
  let tooLarge = false
  let exited = false
  const pid = child.pid
  if (pid !== undefined) running.add(pid)
  // Once the program has exited and its group is killed, its number may be
  // given to another process: nothing signals it again.
  const stop = () => {
    if (pid !== undefined && !exited) killGroup(pid)
  }
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, opts.timeout)
  const keep = (into: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length
    if (size > max) {
      tooLarge = true
      stop()
    } else into.push(chunk)
  }
  child.stdout.on('data', keep(out))
  child.stderr.on('data', keep(err))
  return new Promise((resolve, reject) => {
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(
        Object.assign(e, {
          stdout: '',
          stderr: '',
          killed: false,
          truncated: false,
        }),
      )
    })
    // A child that keeps the output open would hold back 'close'.
    child.on('exit', () => {
      stop()
      exited = true
      clearTimeout(timer)
      if (pid !== undefined) running.delete(pid)
      // A process that left the group may still hold the output open.
      setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1_000).unref()
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (pid !== undefined) running.delete(pid)
      stop()
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      if (code === 0 && !timedOut && !tooLarge) {
        resolve({ stdout, stderr })
        return
      }
      const why = tooLarge
        ? 'output over maxBuffer'
        : `exit ${code ?? 'none'}${signal ? `, ${signal}` : ''}`
      reject(
        Object.assign(new Error(`${file} failed: ${why}`), {
          stdout,
          stderr,
          killed: timedOut,
          truncated: tooLarge,
        }),
      )
    })
  })
}

/** Kill every program `runGroup` started that is still running, with its children. */
export function stopAll(): void {
  for (const pid of running) killGroup(pid)
}

/**
 * Run every step, even when one throws, and give back what failed: a signal's
 * cleanup must reach its exit whatever a step meets (a busy folder).
 */
export function eachStep(steps: readonly (() => unknown)[]): string[] {
  const failed: string[] = []
  for (const step of steps)
    try {
      step()
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e))
    }
  return failed
}
