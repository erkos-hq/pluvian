import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readTfJson } from './tf-json'

const parse = vi.hoisted(() => vi.fn())
vi.mock('@cdktf/hcl2json', () => ({ parse }))
beforeEach(() => {
  parse.mockReset()
})

// Two texts in one go: after an ordinary error each is tried by itself.
const texts = JSON.stringify({ locals: { a: '${ x', b: 'y ${ z' } })
const read = () => readTfJson('main.tf.json', texts)

describe('readTfJson — when the parser fails', () => {
  it('keeps a text the parser has something to say about', async () => {
    parse.mockRejectedValue(new Error('parse config: [template.tf:1,1-2: no]'))
    expect((await read()).parsed.locals).toEqual([{ a: '${ x', b: 'y ${ z' }])
    expect(parse.mock.calls.length).toBeGreaterThan(1)
  })

  // Such a parser can be dead. To go on would mean waiting for ever, or taking
  // each text for one that says nothing.
  it.each([
    new RangeError('Maximum call stack size exceeded'),
    new Error('Go program has already exited'),
  ])('gives up, and does not ask it again: %s', async (error) => {
    parse.mockRejectedValue(error)
    await expect(read()).rejects.toThrow(error.message)
    expect(parse).toHaveBeenCalledTimes(1)
  })
})
