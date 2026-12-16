import { describe, it, expect, vi } from 'vitest'
import { remembering } from './transpile'

describe('remembering', () => {
  const setup = () => {
    let n = 0
    const transpile = vi.fn((o: { source: string }) => `${o.source} #${++n}`)
    return { transpile, transform: remembering(transpile) }
  }

  it('transpiles a file once while nothing about it changes', () => {
    const { transpile, transform } = setup()
    const file = { filename: 'spec.ts', source: 'a', ts: true }
    expect(transform(file)).toEqual({ code: 'a #1' })
    expect(transform({ ...file })).toEqual({ code: 'a #1' })
    expect(transpile).toHaveBeenCalledTimes(1)
    expect(transpile).toHaveBeenCalledWith(file)
  })

  it.each([
    ['its text', { source: 'b' }, 'b #2'],
    ['how it is transpiled', { async: true }, 'a #2'],
    ['which file it is', { filename: 'other.ts' }, 'a #2'],
  ])('transpiles again for a change in %s', (_, change, code) => {
    const { transform } = setup()
    const file = { filename: 'spec.ts', source: 'a' }
    transform(file)
    expect(transform({ ...file, ...change })).toEqual({ code })
  })

  it('remembers each file on its own', () => {
    const { transpile, transform } = setup()
    for (const filename of ['spec.ts', 'other.ts', 'spec.ts'])
      transform({ filename, source: 'a' })
    expect(transpile).toHaveBeenCalledTimes(2)
  })

  it('keeps only the last text of a file', () => {
    const { transform } = setup()
    for (const source of ['a', 'b']) transform({ filename: 'spec.ts', source })
    expect(transform({ filename: 'spec.ts', source: 'a' })).toEqual({
      code: 'a #3',
    })
  })
})
