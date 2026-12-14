import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, expect, it } from 'vitest'
import { eachStep, runGroup, stopAll } from '../../scripts/oracle/proc'

const env = { PATH: '/usr/bin:/bin' }

/** Whether a process is still there. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Wait until `done` holds, for 5 s at most: on a loaded machine a program
 * starts late, and a killed one stays until it is reaped.
 */
const until = async (done: () => boolean): Promise<void> => {
  const end = Date.now() + 5_000
  while (!done() && Date.now() < end)
    await new Promise((r) => setTimeout(r, 20))
}

// tofu starts its providers as children: killing tofu alone left them running.
describe('runGroup', () => {
  it('gives what the program wrote', async () => {
    const ran = await runGroup('/bin/sh', ['-c', 'echo out; echo err >&2'], {
      cwd: '/',
      env,
      timeout: 5_000,
    })
    expect(ran).toEqual({ stdout: 'out\n', stderr: 'err\n' })
  })

  it('rejects with the output of a program that fails', async () => {
    await expect(
      runGroup('/bin/sh', ['-c', 'echo why; exit 3'], {
        cwd: '/',
        env,
        timeout: 5_000,
      }),
    ).rejects.toMatchObject({
      stdout: 'why\n',
      killed: false,
      truncated: false,
    })
  })

  it('stops a program that writes more than it may', async () => {
    await expect(
      runGroup('/bin/sh', ['-c', 'yes'], {
        cwd: '/',
        env,
        timeout: 5_000,
        maxBuffer: 1024,
      }),
    ).rejects.toMatchObject({ killed: false, truncated: true })
  })

  it('does not wait for a child that keeps the output open', async () => {
    const started = Date.now()
    await runGroup('/bin/sh', ['-c', 'sleep 30 & echo $!'], {
      cwd: '/',
      env,
      timeout: 4_000,
    })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('kills the program and the children it started when its time is up', async () => {
    const error = await runGroup(
      '/bin/sh',
      ['-c', 'sleep 30 & echo $!; wait'],
      { cwd: '/', env, timeout: 1_000 },
    ).catch((e: unknown) => e)
    expect(error).toMatchObject({ killed: true })
    const child = Number((error as { stdout: string }).stdout.trim())
    expect(child).toBeGreaterThan(0)
    await until(() => !alive(child))
    expect(alive(child)).toBe(false)
  })

  it('kills the children a program left behind when it ended', async () => {
    const { stdout } = await runGroup(
      '/bin/sh',
      ['-c', 'sleep 30 > /dev/null 2>&1 & echo $!'],
      { cwd: '/', env, timeout: 5_000 },
    )
    const child = Number(stdout.trim())
    expect(child).toBeGreaterThan(0)
    await until(() => !alive(child))
    expect(alive(child)).toBe(false)
  })
})

describe('a run that has ended', () => {
  // Its group number may be given to another process: nothing may signal it.
  it('is no longer stopped by stopAll', async () => {
    const kill = process.kill
    const signalled: number[] = []
    process.kill = ((pid: number, sig?: string | number) => {
      signalled.push(pid)
      return kill.call(process, pid, sig)
    }) as typeof process.kill
    try {
      await runGroup('/bin/sh', ['-c', 'exit 0'], {
        cwd: '/',
        env,
        timeout: 5_000,
      })
      const after = signalled.length
      stopAll()
      expect(signalled.length).toBe(after)
    } finally {
      process.kill = kill
    }
  })
})

describe('stopAll', () => {
  it('kills every program still running, and its children', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-test-'))
    const file = path.join(dir, 'pid')
    try {
      // The child's number in a file: the output is read only at the end.
      const pending = runGroup(
        '/bin/sh',
        // The path as an argument, not in the script: it may hold a quote.
        [
          '-c',
          'sleep 30 & echo $! > "$1.part"; mv "$1.part" "$1"; wait',
          'sh',
          file,
        ],
        { cwd: '/', env, timeout: 30_000 },
      ).catch((e: unknown) => e)
      await until(() => fs.existsSync(file))
      const child = Number(fs.readFileSync(file, 'utf8').trim())
      expect(child).toBeGreaterThan(0)
      stopAll()
      await pending
      await until(() => !alive(child))
      expect(alive(child)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A signal's cleanup: one step that throws must not keep the others, or the
// exit, from running.
describe('eachStep', () => {
  it('runs every step, and gives back what failed', () => {
    const ran: number[] = []
    const failed = eachStep([
      () => ran.push(1),
      () => {
        throw new Error('busy')
      },
      () => ran.push(3),
    ])
    expect(ran).toEqual([1, 3])
    expect(failed).toEqual(['busy'])
  })
})
