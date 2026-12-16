import { describe, it, expect } from 'vitest'
import { breakJobCommands, sanitizeForTerminal } from './sanitize'

describe('sanitizeForTerminal — nothing from a repository file may drive the terminal', () => {
  it('leaves ordinary text, paths, punctuation and non-Latin letters alone', () => {
    for (const s of [
      'pluvian.json',
      '/home/u/proj/terraform/main.tf',
      'Unexpected token } in JSON at position 12',
      '✗ café — 日本語 — 🐊',
    ])
      expect(sanitizeForTerminal(s)).toBe(s)
  })

  it('escapes ESC so CSI/OSC sequences are inert text (clear screen, retitle, hyperlinks)', () => {
    expect(sanitizeForTerminal('\u001b[2J\u001b]0;pwned\u0007')).toBe(
      '\\x1b[2J\\x1b]0;pwned\\x07',
    )
  })

  it('escapes newlines, carriage returns, tabs and NUL (no forged extra lines or overwrites)', () => {
    expect(sanitizeForTerminal('a\nb\rc\td\u0000e')).toBe(
      'a\\x0ab\\x0dc\\x09d\\x00e',
    )
  })

  it('escapes DEL and the C1 range (8-bit CSI U+009B, OSC U+009D)', () => {
    expect(sanitizeForTerminal('\u007f\u009b31m\u009d')).toBe(
      '\\x7f\\x9b31m\\x9d',
    )
  })

  it('escapes bidirectional controls (Trojan Source) and zero-width characters', () => {
    expect(sanitizeForTerminal('a\u202eb\u2066c\u2069d')).toBe(
      'a\\u202eb\\u2066c\\u2069d',
    )
    expect(sanitizeForTerminal('a\u200bb\u200dc\ufeffd')).toBe(
      'a\\u200bb\\u200dc\\ufeffd',
    )
  })

  it('escapes line and paragraph separators', () => {
    expect(sanitizeForTerminal('a\u2028b\u2029c')).toBe('a\\u2028b\\u2029c')
  })

  it('escapes invisible tag characters outside the BMP (ASCII smuggling)', () => {
    // U+E0041 TAG LATIN CAPITAL LETTER A
    expect(sanitizeForTerminal('x\u{e0041}y')).toBe('x\\u{e0041}y')
  })

  it('is total: any value yields a string, and the result contains no control or format character', () => {
    for (let cp = 0; cp < 0x3000; cp++) {
      const out = sanitizeForTerminal(`<${String.fromCodePoint(cp)}>`)
      expect(out).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u)
    }
  })

  describe('multiline: true — for error detail that is legitimately several lines', () => {
    it('keeps LF and TAB so a code frame stays readable', () => {
      expect(sanitizeForTerminal('a\nb\tc', { multiline: true })).toBe(
        'a\nb\tc',
      )
    })

    it('still escapes CR (it overwrites the line), ESC, C1 and bidi', () => {
      const text = 'a' + String.fromCodePoint(0xd, 0x1b, 0x9b, 0x202e) + 'b'
      expect(sanitizeForTerminal(text, { multiline: true })).toBe(
        'a\\x0d\\x1b\\x9b\\u202eb',
      )
    })

    it('shows CRLF as a plain line break (a file checked out on Windows)', () => {
      expect(sanitizeForTerminal('a\r\nb', { multiline: true })).toBe('a\nb')
    })

    it('single-line is the default: LF and TAB are escaped', () => {
      expect(sanitizeForTerminal('a\nb\tc')).toBe('a\\x0ab\\x09c')
    })
  })

  it('escapes the WHOLE tag block, assigned or not, and the variation-selector supplement (payload smuggling)', () => {
    for (const cp of [0xe0000, 0xe0001, 0xe0002, 0xe001f, 0xe0020, 0xe007f]) {
      const out = sanitizeForTerminal(`a${String.fromCodePoint(cp)}b`)
      expect(out, cp.toString(16)).toBe(`a\\u{${cp.toString(16)}}b`)
    }
    for (const cp of [0xe0100, 0xe01ef]) {
      const out = sanitizeForTerminal(`a${String.fromCodePoint(cp)}b`)
      expect(out, cp.toString(16)).toBe(`a\\u{${cp.toString(16)}}b`)
    }
  })

  it('keeps U+FE0F (emoji presentation) — it is not an attack surface', () => {
    const heart = '❤️'
    expect(sanitizeForTerminal(heart)).toBe(heart)
  })
})

// CI runners read commands for themselves in what a job prints.
describe('breakJobCommands — nothing that is printed is a command for the CI runner', () => {
  it('breaks a name in brackets after ##, wherever it is in the line', () => {
    expect(breakJobCommands('a ##vso[task.debug]b')).toBe(
      'a \\x23#vso[task.debug]b',
    )
    expect(breakJobCommands('##[group]b')).toBe('\\x23#[group]b')
    expect(breakJobCommands('##My_tool-2.x[a]')).toBe('\\x23#My_tool-2.x[a]')
    expect(breakJobCommands("##teamcity[message text='b']")).toBe(
      "\\x23#teamcity[message text='b']",
    )
  })

  it('breaks each of them, also after another #', () => {
    expect(
      breakJobCommands('##[a]##[b]' + String.fromCharCode(10) + '###[c]'),
    ).toBe('\\x23#[a]\\x23#[b]' + String.fromCharCode(10) + '#\\x23#[c]')
  })

  // GitHub's runner trims white space, and finds the second :: also with a
  // character between the colons that it ignores. So the first one is enough.
  it('breaks every :: at the start of a line, after white space too', () => {
    const NEL = String.fromCodePoint(0x85)
    const NO_BREAK = String.fromCodePoint(0xa0)
    const IGNORED = String.fromCodePoint(0xfe0f)
    for (const rest of [
      'debug::b',
      'error file=a,line=1::b',
      `error:${IGNORED}:b`,
      'a token',
      '',
    ])
      for (const before of [
        '',
        '    ',
        '\t',
        NO_BREAK,
        NEL,
        ' \t ',
        'a\n',
        'a\n  ',
      ])
        expect(breakJobCommands(`${before}::${rest}`)).toBe(
          `${before}\\x3a:${rest}`,
        )
  })

  it('leaves other text as it is', () => {
    for (const s of [
      '## [a link]',
      '# [a]',
      'a # ## b',
      'port 22 open to ::/0 and ::1::',
      'git::ssh://example.com/a.git//b?ref=v1 [x]',
      'std::vec::Vec',
      '✗ 1 violation(s), 0 passed',
    ])
      expect(breakJobCommands(s)).toBe(s)
  })

  it('writes the escape that it is given', () => {
    expect(breakJobCommands('##[a]', (c) => `<${c}>`)).toBe('<#>#[a]')
  })

  it('takes no longer than the text is', () => {
    const start = Date.now()
    for (const s of ['##', '##a', '::', ' ', '##[', ' ::'])
      breakJobCommands(s.repeat(300_000))
    expect(Date.now() - start).toBeLessThan(2_000)
  })
})
