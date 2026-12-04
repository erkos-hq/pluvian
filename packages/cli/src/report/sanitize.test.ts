import { describe, it, expect } from 'vitest'
import { sanitizeForTerminal } from './sanitize'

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
