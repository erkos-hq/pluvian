import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Writable } from 'stream'
import { createOutput, Target } from './output'

/**
 * A stream that takes a text a little later, at once (`quick`), or when `release`
 * is called (`slow`), or that fails, in `write` itself if it `throws`. What it
 * took is in `log` too.
 */
const target = (
  options: {
    fd?: number
    fails?: string
    throws?: boolean
    quick?: boolean
    slow?: boolean
    log?: string[]
  } = {},
): Target & { text: () => string; release: () => void } => {
  let text = ''
  let waiting: (() => void)[] = []
  const stream = new Writable({
    decodeStrings: false,
    write(chunk: string, _, done) {
      const take = (): void => {
        if (options.fails !== undefined) {
          const e: NodeJS.ErrnoException = new Error(`${options.fails}: failed`)
          e.code = options.fails
          return done(e)
        }
        text += chunk
        options.log?.push(chunk)
        done()
      }
      if (options.quick) take()
      else if (options.slow) waiting.push(take)
      else setImmediate(take)
    },
  })
  if (options.throws) {
    let thrown = false
    stream.write = () => {
      if (thrown) return false // Node keeps it, and never calls back
      thrown = true
      throw new Error('ENOSPC: thrown')
    }
  }
  return Object.assign(stream, {
    fd: options.fd ?? -1, // no file
    text: () => text,
    release: () => {
      options.slow = false
      const all = waiting
      waiting = []
      for (const take of all) take()
    },
  })
}

describe('createOutput', () => {
  it('prints each text to its stream, in order', async () => {
    const [out, err] = [target(), target()]
    const output = createOutput(out, err)
    output.print('a\n')
    output.printError('x\n')
    output.print('b\n')
    expect(await output.finish(1)).toBe(1)
    expect([out.text(), err.text()]).toEqual(['a\nb\n', 'x\n'])
  })

  it('prints no command for a CI runner', async () => {
    const [out, err] = [target(), target()]
    const output = createOutput(out, err)
    output.print('##vso[a]b\n')
    output.printError('::add-mask::b\n')
    await output.finish(0)
    expect([out.text(), err.text()]).toEqual([
      '\\x23#vso[a]b\n',
      '\\x3a:add-mask::b\n',
    ])
  })

  it.each(['stdout', 'stderr'])(
    'waits until %s took all of it',
    async (name) => {
      const slow = target({ slow: true })
      const output =
        name === 'stdout'
          ? createOutput(slow, target())
          : createOutput(target(), slow)
      output.print('a')
      output.printError('a')
      let code: number | undefined
      const finished = output.finish(0).then((c) => (code = c))
      await new Promise((r) => setTimeout(r, 30))
      expect(code).toBeUndefined()
      slow.release()
      await finished
      expect(code).toBe(0)
      expect(slow.text()).toBe('a')
    },
  )

  it('waits for an hour if it has to', async () => {
    vi.useFakeTimers()
    try {
      const slow = target({ slow: true })
      const output = createOutput(slow, target({ quick: true }))
      output.print('a')
      let code: number | undefined
      const finished = output.finish(0).then((c) => (code = c))
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(code).toBeUndefined()
      slow.release()
      await finished
      expect(code).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  // `2>&1 | …`: a text in the middle of another one would start a line there.
  describe('if both lead to one pipe', () => {
    it.each([
      ['stdout', 'stderr'],
      ['stderr', 'stdout'],
    ])('a text waits until %s took what came before it', async (first) => {
      const log: string[] = []
      const [slow, other] = [target({ slow: true, log }), target({ log })]
      const outFirst = first === 'stdout'
      const output = outFirst
        ? createOutput(slow, other)
        : createOutput(other, slow)
      const [one, two] = outFirst
        ? [output.print, output.printError]
        : [output.printError, output.print]
      one('a')
      two('b')
      one('c')
      two('d')
      const finished = output.finish(0)
      await new Promise((r) => setTimeout(r, 30))
      expect(log).toEqual([])
      slow.release()
      expect(await finished).toBe(0)
      expect(log).toEqual(['a', 'b', 'c', 'd'])
    })

    // A re-run of the pinned version follows, and nothing else runs meanwhile.
    it('a text is printed at once if none is before it', () => {
      const log: string[] = []
      const err = target({ quick: true, log })
      const output = createOutput(target({ log }), err)
      output.printError('a')
      output.printError('b')
      expect(log).toEqual(['a', 'b'])
    })

    it('and at once again after those before it were written', async () => {
      const log: string[] = []
      const output = createOutput(target({ log }), target({ quick: true, log }))
      output.print('a')
      await output.written()
      output.printError('b')
      expect(log).toEqual(['a', 'b'])
    })

    it('`written` waits for all of them, of both', async () => {
      const log: string[] = []
      const output = createOutput(target({ log }), target({ log }))
      output.print('a')
      output.printError('b')
      output.print('c')
      output.printError('d')
      await output.written()
      expect(log).toEqual(['a', 'b', 'c', 'd'])
      output.print('e')
      await output.finish(0)
      expect(log.at(-1)).toBe('e')
    })

    it('a reader that left keeps no text waiting', async () => {
      const err = target()
      const output = createOutput(target({ fails: 'EPIPE' }), err)
      output.print('a')
      output.printError('b')
      expect(await output.finish(1)).toBe(1)
      expect(err.text()).toBe('b')
    })
  })

  it.each(['EPIPE', 'ECONNRESET', 'EOF'])(
    'keeps the code and says nothing if the reader left: %s',
    async (fails) => {
      for (const code of [0, 1]) {
        const err = target()
        const output = createOutput(target({ fails }), err)
        output.print('a')
        output.print('b')
        expect(await output.finish(code)).toBe(code)
        expect(err.text()).toBe('')
      }
    },
  )

  it('goes by the first reason: a reader that left stays one', async () => {
    const err = target()
    const output = createOutput(target({ fails: 'EPIPE' }), err)
    output.print('a')
    await new Promise((r) => setTimeout(r, 5))
    output.print('b') // the stream is closed now, and gives another reason
    expect(await output.finish(0)).toBe(0)
    expect(err.text()).toBe('')
  })

  it.each([0, 1])(
    'ends with 2, not %i, and says why if stdout could not take all of it',
    async (code) => {
      const err = target()
      const output = createOutput(target({ fails: 'ENOSPC\x1b' }), err)
      output.print('a')
      output.print('b')
      expect(await output.finish(code)).toBe(2)
      expect(err.text()).toBe(
        '✗ cannot write all of the output: ENOSPC\\x1b: failed\n',
      )
    },
  )

  it.each(['ENOSPC', 'EPIPE'])(
    'keeps the code if only stderr could not take all of it: %s',
    async (fails) => {
      const out = target()
      const output = createOutput(out, target({ fails }))
      output.printError('a')
      output.print('b')
      expect(await output.finish(1)).toBe(1)
      expect(out.text()).toBe('b')
    },
  )

  // As Node 18.0 and 20.0 do for a device that is full.
  it('takes an error that `write` throws for one of the stream', async () => {
    const err = target()
    const output = createOutput(target({ throws: true }), err)
    output.print('a')
    output.printError('b\n')
    output.print('c')
    expect(await output.finish(1)).toBe(2)
    expect(err.text()).toBe(
      'b\n✗ cannot write all of the output: ENOSPC: thrown\n',
    )
  })

  it('ends with 2 if neither could', async () => {
    const full = { fails: 'ENOSPC' }
    const output = createOutput(target(full), target(full))
    output.print('a')
    expect(await output.finish(0)).toBe(2)
  })

  // Node's own stream takes a file that is full in the middle of a text for
  // one that took all of it.
  describe('to a file', () => {
    let dir: string
    let fd: number | undefined
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-output-'))
    })
    afterEach(() => {
      if (fd !== undefined) fs.closeSync(fd)
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const open = (flags: string): Target => {
      fs.writeFileSync(path.join(dir, 'f'), 'there\n')
      fd = fs.openSync(path.join(dir, 'f'), flags)
      return target({ fd })
    }

    it('writes past the stream, after what is there', async () => {
      const output = createOutput(open('a'), target())
      output.print('a\n')
      output.print('##vso[a]b\n')
      expect(await output.finish(1)).toBe(1)
      expect(fs.readFileSync(path.join(dir, 'f'), 'utf8')).toBe(
        'there\na\n\\x23#vso[a]b\n',
      )
    })

    it('ends with 2 if it cannot be written', async () => {
      const err = target()
      const output = createOutput(open('r'), err)
      output.print('a\n')
      expect(await output.finish(0)).toBe(2)
      expect(err.text()).toMatch(/^✗ cannot write all of the output: EBADF\b/)
    })
  })
})
