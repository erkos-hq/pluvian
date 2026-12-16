import { describe, expect, it } from 'vitest'
import { follow } from './paths'

describe('whether it is known where a path leads', () => {
  it.each([
    ['/srv/m', true],
    ['/proc/self/cwd/m', false],
    ['/dev/fd/3', false],
    // On Linux a folder like any other: some builds run there.
    ['/dev/shm/build/env/m', true],
    ['/srv/proc/self', true],
    ['/process/m', true],
  ])('%s: %s', (p, isKnown) => {
    expect(follow(p).isKnown).toBe(isKnown)
  })

  // No link in it can be read by its whole path.
  it('is not for one that is longer than a system takes', () => {
    expect(follow('/srv' + '/m'.repeat(5_000)).isKnown).toBe(false)
  })
})
