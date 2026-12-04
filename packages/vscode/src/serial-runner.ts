// One check at a time — and a request that arrives while one is running is
// not lost. (A save that fixes the file while the previous, failing, check is
// still running would otherwise be dropped, leaving a stale Error on screen.)
// Pure: the task is injected, so the policy is tested without an editor.
import type { RunReason } from './project-state'

/**
 * Wrap `task` so calls never overlap. Requests made while it runs collapse
 * into ONE follow-up run once it finishes; a manual check ('command') is never
 * downgraded by a later automatic one. The task is expected to report its own
 * failures: a rejection from a queued follow-up has no caller to reach.
 */
export function serialRunner(
  task: (reason: RunReason) => Promise<void>,
): (reason: RunReason) => Promise<void> {
  let running = false
  let pending: RunReason | undefined

  const run = async (reason: RunReason): Promise<void> => {
    if (running) {
      pending = reason === 'command' || pending !== 'command' ? reason : pending
      return
    }
    running = true
    try {
      await task(reason)
    } finally {
      running = false
      const next = pending
      pending = undefined
      if (next !== undefined) void run(next).catch(() => undefined)
    }
  }
  return run
}
