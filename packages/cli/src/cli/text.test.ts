import { describe, it, expect } from 'vitest'
import * as path from 'path'
import { quoted, runIn } from './text'

describe('quoted', () => {
  it('shows a name as inert text that cannot end its quotes', () => {
    const esc = String.fromCodePoint(0x1b)
    expect(quoted('infra')).toBe('"infra"')
    expect(quoted(`x". Run: ${esc}y`)).toBe(String.raw`"x\x22. Run: \x1by"`)
    // A backslash before the quote does not undo it.
    const back = String.fromCharCode(92)
    expect(quoted(`x${back}". Run: y`).slice(1, -1)).not.toContain('"')
  })
})

describe('runIn', () => {
  it.each(['.', './', '', process.cwd()])(
    'names no folder for the current one: %j',
    (dir) => {
      expect(runIn(dir, 'npx x')).toBe('run: npx x')
    },
  )

  it('names another folder', () => {
    expect(runIn('my infra', 'npx x')).toBe('run in "my infra": npx x')
    expect(runIn('..', 'npx x')).toBe('run in "..": npx x')
    const parent = path.dirname(process.cwd())
    expect(runIn(parent, 'npx x')).toContain('run in "')
  })
})
