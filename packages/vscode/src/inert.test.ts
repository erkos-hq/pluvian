import { describe, it, expect } from 'vitest'
import { inert } from './inert'

// Invisible/control characters are built from code points, never typed as
// literals: a raw bidi character in a test file trips the repo's own scanner.
const cp = (...n: number[]): string => String.fromCodePoint(...n)

describe('inert — repository text made safe to show as plain text', () => {
  it('shows terminal and bidi controls as visible escapes', () => {
    expect(inert(`a${cp(0x1b)}[2Jb`)).toBe('a\\x1b[2Jb')
    expect(inert(`file${cp(0x202e)}fdp.tf`)).toBe('file\\u202efdp.tf')
    expect(inert(`x${cp(0xe0041)}y`)).toBe('x\\u{e0041}y')
    expect(inert(`x${cp(0x2028)}y`)).toBe('x\\u2028y')
  })

  it('keeps line breaks and tabs (error detail can span lines), shows a lone CR', () => {
    expect(inert('a\nb\tc')).toBe('a\nb\tc')
    expect(inert('a\r\nb')).toBe('a\nb')
    expect(inert('a\rb')).toBe('a\\x0db')
  })

  it('keeps ordinary text, non-Latin scripts and single-code-point emoji as they are', () => {
    const s = 'résumé 日本語 🙂 [link](x) $(icon)'
    expect(inert(s)).toBe(s)
  })

  it('cuts long text and says it was cut', () => {
    expect(inert('a'.repeat(50), 10)).toBe(`${'a'.repeat(10)}…`)
    expect(inert('short', 10)).toBe('short')
  })

  it('singleLine also escapes LF, CRLF and TAB (labels, a first line: no forged extra line)', () => {
    const one = { singleLine: true }
    expect(inert('a\nb', 100, one)).toBe('a\\x0ab')
    expect(inert('a\r\nb', 100, one)).toBe('a\\x0d\\x0ab')
    expect(inert('a\tb', 100, one)).toBe('a\\x09b')
  })

  it('does not cut a surrogate pair in half', () => {
    expect(inert('ab🙂cd', 3)).toBe('ab…')
    expect(inert('ab🙂cd', 4)).toBe('ab🙂…')
  })

  it('a hostile 5 MB line is cut before it costs anything', () => {
    const t = Date.now()
    const out = inert('x = = = '.repeat(700_000))
    expect(out.length).toBeLessThanOrEqual(2001)
    expect(Date.now() - t).toBeLessThan(1000)
  })
})
