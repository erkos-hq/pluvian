import { describe, it, expect } from 'vitest'
import { pinMismatch, pinNote, pinNoteMarkdown } from './pin'

describe('pinMismatch', () => {
  it('returns nothing without a pin or when pin matches', () => {
    expect(pinMismatch(undefined, '2.1.0')).toBeUndefined()
    expect(pinMismatch('2.1.0', '2.1.0')).toBeUndefined()
    expect(pinMismatch('', '2.1.0')).toBeDefined()
  })

  it('flags ANY difference, including semver-compatible pins', () => {
    expect(pinMismatch('2.0.0', '2.1.0')).toEqual({
      pinned: '2.0.0',
      running: '2.1.0',
    })
  })
})

describe('pinNote', () => {
  it('names both versions, and the command that raises an older pin', () => {
    expect(pinNote({ pinned: '2.5.8', running: '2.7.0' })).toBe(
      "pluvian.json pins 2.5.8, the editor checks with 2.7.0. To raise the pin, run in the project's folder: npx @erkos/pluvian@2.7.0 update",
    )
  })

  it('says to update the extension if the pin is newer', () => {
    const note = pinNote({ pinned: '2.10.0', running: '2.7.0' })
    expect(note).toContain('2.10.0')
    expect(note).toMatch(/update the pluvian extension/)
    expect(note).not.toContain('npx')
  })

  // The pin is repository text, and a notification links [text](command:…).
  it.each([
    ['nothing', ''],
    ['a link', '[Fix](command:workbench.action.terminal.sendSequence)'],
    ['a range', '^2.5.0'],
    ['an enormous number', `${'1'.repeat(1_000_000)}.0.0`],
  ])('never repeats a pin that is no exact version: %s', (_, pinned) => {
    for (const note of [pinNote, pinNoteMarkdown])
      expect(note({ pinned, running: '2.7.0' }).replaceAll('`', '')).toBe(
        "pluvian.json pins no exact version, the editor checks with 2.7.0. To write one, run in the project's folder: npx @erkos/pluvian@2.7.0 update",
      )
  })
})

// Outside of code, Markdown makes a mail link of `pluvian@2.7.0`, and a web link
// of a pre-release part such as `www.x.y`.
describe('pinNoteMarkdown', () => {
  it.each(['2.5.8', '1.0.0-www.evil.example', '9.0.0-www.evil.example', '^1'])(
    'is the same text, with each version and the command as code: %s',
    (pinned) => {
      const mismatch = { pinned, running: '2.7.0' }
      const markdown = pinNoteMarkdown(mismatch)
      expect(markdown.replaceAll('`', '')).toBe(pinNote(mismatch))
      expect(markdown.replace(/`[^`]+`/g, '')).not.toMatch(/[@`]|www|\d/)
    },
  )
})
