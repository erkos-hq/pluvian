import { describe, it, expect } from 'vitest'
import { serialRunner } from './serial-runner'
import type { RunReason } from './project-state'

/** A task whose completion the test controls. */
function controlled() {
  const calls: {
    reason: RunReason
    finish: () => void
    fail: (e: Error) => void
  }[] = []
  const task = (reason: RunReason): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      calls.push({ reason, finish: resolve, fail: reject })
    })
  return { calls, task }
}
const tick = () => new Promise<void>((r) => setImmediate(r))

describe('serialRunner — one check at a time, and a request made meanwhile is not lost', () => {
  it('runs a request at once when idle', async () => {
    const { calls, task } = controlled()
    const run = serialRunner(task)
    void run('startup')
    await tick()
    expect(calls.map((c) => c.reason)).toEqual(['startup'])
  })

  it('never runs two at once; a save during a run triggers exactly one more run after it', async () => {
    const { calls, task } = controlled()
    const run = serialRunner(task)
    void run('file change')
    await tick()
    void run('file change')
    void run('file change')
    await tick()
    expect(calls).toHaveLength(1) // still the first
    calls[0]!.finish()
    await tick()
    expect(calls.map((c) => c.reason)).toEqual(['file change', 'file change'])
    calls[1]!.finish()
    await tick()
    expect(calls).toHaveLength(2) // nothing left over
  })

  it('a manual check requested during a run is not downgraded by a later automatic one', async () => {
    const { calls, task } = controlled()
    const run = serialRunner(task)
    void run('file change')
    await tick()
    void run('command')
    void run('file change')
    calls[0]!.finish()
    await tick()
    expect(calls[1]?.reason).toBe('command')
  })

  it('a task that throws does not wedge the runner or lose the queued request', async () => {
    const { calls, task } = controlled()
    const run = serialRunner(task)
    const first = run('file change')
    await tick()
    void run('command')
    calls[0]!.fail(new Error('boom'))
    await expect(first).rejects.toThrow('boom')
    await tick()
    expect(calls[1]?.reason).toBe('command')
    calls[1]!.finish()
    await tick()
    void run('file change')
    await tick()
    expect(calls).toHaveLength(3)
  })
})
