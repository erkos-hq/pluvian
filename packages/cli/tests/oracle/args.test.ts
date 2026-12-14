import { describe, expect, it } from 'vitest'
import { labelArgs } from '../../scripts/oracle/args'

describe('labelArgs', () => {
  it('labels every case, on all but one core, at most 8', () => {
    expect(labelArgs([], 4)).toEqual({ only: '', jobs: 3 })
    expect(labelArgs([], 16)).toEqual({ only: '', jobs: 8 })
    expect(labelArgs([], 1)).toEqual({ only: '', jobs: 1 })
  })

  it('takes up to 32 jobs', () => {
    expect(labelArgs(['--jobs', '32'], 8).jobs).toBe(32)
  })

  it('takes a prefix and a number of jobs', () => {
    expect(labelArgs(['--only', 'gate22/', '--jobs', '2'], 8)).toEqual({
      only: 'gate22/',
      jobs: 2,
    })
  })

  // An --only with nothing after it would relabel every case.
  it.each([
    [['--only'], /--only takes/],
    [['--only', ''], /--only takes/],
    [['--only', '--jobs', '2'], /--only takes/],
    [['--jobs'], /--jobs takes/],
    [['--jobs', '0'], /--jobs takes/],
    [['--jobs', '1.5'], /--jobs takes/],
    [['--jobs', '1e1'], /--jobs takes/],
    [['--jobs', '0x10'], /--jobs takes/],
    [['--jobs', ' 2 '], /--jobs takes/],
    [['--jobs', '33'], /--jobs takes/],
    [['--all'], /unknown argument --all/],
  ])('refuses %j', (argv, error) => {
    expect(() => labelArgs(argv, 8)).toThrow(error)
  })
})
