import { describe, it, expect } from 'vitest'
import { codeInTemplate, codeMask } from './code-mask'

/** `n` blanks. */
const sp = (n: number): string => ' '.repeat(n)

/** `s` blanked as the mask blanks it: every character but a newline. */
const hid = (s: string): string => s.replace(/[^\n]/g, ' ')

describe('codeMask', () => {
  it('keeps the length, so a position means the same in all three', () => {
    const text = 'merge({ A = "x" }, # c (\n { B = <<EOT\n)\nEOT\n })'
    const read = codeMask(text)
    expect(read?.code).toHaveLength(text.length)
    expect(read?.mask).toHaveLength(text.length)
  })

  it('leaves code with no comment or string as it is', () => {
    const text = 'concat([1], [2 / 1])'
    expect(codeMask(text)).toEqual({ code: text, mask: text })
  })

  describe('a comment is blanked in the code and the mask', () => {
    it.each([
      ['#', 'a # c (\nb', `a ${sp(5)}\nb`],
      ['//', 'a // c (\nb', `a ${sp(6)}\nb`],
      // HCL reads no line end in a block comment.
      ['/* */, its newlines too', 'a /* (\n */ b', `a ${sp(8)} b`],
      ['# at the end of the text', 'a # c', `a ${sp(3)}`],
      ['#, before a CRLF', 'a # c (\r\nb', `a ${sp(6)}\nb`],
    ])('%s', (_, text, blanked) => {
      expect(codeMask(text)).toEqual({ code: blanked, mask: blanked })
    })
  })

  describe('a string keeps its text in the code and is blanked in the mask', () => {
    it.each([
      ['a parenthesis', 'f("a)", b)', `f("${sp(2)}", b)`],
      ['an escaped quote', 'f("a\\")", b)', `f("${sp(4)}", b)`],
      ['a #, which starts no comment', 'f("a # b", c)', `f("${sp(5)}", c)`],
      ['$${, which starts no template', '"$${" , x', `"${sp(3)}" , x`],
      ['%%{, which starts no directive', '"%%{" , x', `"${sp(3)}" , x`],
      ['a directive', '"%{ if a }x%{ endif }", y', `"${sp(20)}", y`],
      ['a directive with ~', '"%{~ if a ~}x%{~ endif ~}", y', `"${sp(24)}", y`],
    ])('%s', (_, text, mask) => {
      expect(codeMask(text)).toEqual({ code: text, mask })
    })
  })

  describe('a template interpolation is blanked in the mask', () => {
    it('with a string and an escaped quote in it', () => {
      const text = '"${"\\""}" # "\nx'
      expect(codeMask(text)).toEqual({
        code: `"\${"\\""}"${sp(4)}\nx`,
        mask: `"${sp(7)}"${sp(4)}\nx`,
      })
    })

    it('with an object, whose braces do not end it', () => {
      expect(codeMask('"${ {a = "}"}.a }", z')?.mask).toBe(`"${sp(16)}", z`)
    })

    it('with a comment in it, blanked in the code too', () => {
      expect(codeMask('"${ a # }\n}", y')).toEqual({
        code: `"\${ a ${sp(3)}\n}", y`,
        mask: `"${hid('${ a # }\n}')}", y`,
      })
    })

    it('with a heredoc in it', () => {
      const inner = '${<<EOT\nx(\nEOT\n}'
      expect(codeMask(`"${inner}", y`)?.mask).toBe(`"${hid(inner)}", y`)
    })
  })

  describe("a heredoc's body is blanked in the mask", () => {
    it.each([
      ['<<', 'f(<<EOT\n(" \nEOT\n, b)', `f(<<EOT\n${sp(3)}\nEOT\n, b)`],
      [
        '<<-, its marker indented',
        'f(<<-EOT\n  )\n  EOT\n, b)',
        `f(<<-EOT\n${sp(3)}\n  EOT\n, b)`,
      ],
      [
        '<<, its marker between ASCII spaces',
        'f(<<EOT\n)\n \t EOT \t\n, b)',
        `f(<<EOT\n${sp(1)}\n \t EOT \t\n, b)`,
      ],
      [
        '<<, with CRLF line ends',
        'f(<<EOT\r\n)\r\nEOT\r\n, b)',
        `f(<<EOT\r\n${sp(2)}\nEOT\r\n, b)`,
      ],
      ['an empty <<', 'f(<<EOT\nEOT\n, b)', 'f(<<EOT\nEOT\n, b)'],
    ])('%s', (_, text, mask) => {
      expect(codeMask(text)).toEqual({ code: text, mask })
    })

    // HCL ends a heredoc only at the start of one of its own lines: a line
    // inside an interpolation is code, not the end (an expression island).
    it.each([
      ['an interpolation', '${\nEOT\n}\n'],
      ['a directive', '%{ if\nEOT\n}x%{ endif }\n'],
      ['a heredoc in an interpolation', '${<<B\nEOT\nB\n}\n'],
      ['a string in an interpolation', '${ "a" }\n'],
    ])('reads a marker line inside %s as code', (_, body) => {
      const text = `f(<<EOT\n${body}EOT\n, b)`
      expect(codeMask(text)?.mask).toBe(`f(<<EOT\n${hid(body)}EOT\n, b)`)
    })

    it('reads $${ in a body as text, not an interpolation', () => {
      const text = 'f(<<EOT\n$${\nEOT\n, b)'
      expect(codeMask(text)?.mask).toBe(`f(<<EOT\n${sp(3)}\nEOT\n, b)`)
    })
  })

  // HCL trims a marker line with Go's whitespace set, JavaScript with its
  // own; they differ (U+0085, U+FEFF). A line that is the marker only once
  // a non-ASCII space is trimmed is not read.
  it.each([
    ['U+FEFF before it', 'f(<<EOT\n\uFEFFEOT\n)\nEOT\n, b)'],
    ['U+0085 after it', 'f(<<EOT\nEOT\u0085\n, b)\nEOT\n)'],
    ['U+00A0 before it', 'f(<<EOT\n\u00A0EOT\n, b)'],
    ['U+3000 after it', 'f(<<EOT\nEOT\u3000\n, b)'],
  ])('returns null for a marker line with %s', (_, text) => {
    expect(codeMask(text)).toBeNull()
  })

  // Every space but ASCII that either language trims, on either side.
  it.each(
    [
      0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
      0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
      0x3000, 0xfeff,
    ].map(
      (cp) => [cp.toString(16).toUpperCase().padStart(4, '0'), cp] as const,
    ),
  )('returns null for a marker line beside U+%s', (_, cp) => {
    const space = String.fromCodePoint(cp)
    expect(codeMask(`f(<<EOT\n${space}EOT\n, b)`)).toBeNull()
    expect(codeMask(`f(<<EOT\nEOT${space}\n, b)`)).toBeNull()
  })

  // What cannot be read whole is not read: the caller leaves the value
  // unresolved (could-not-evaluate).
  it.each([
    ['an unterminated string', 'f("a, b)'],
    ['a string ending in a backslash', 'f("a\\'],
    ['an unterminated block comment', 'a /* b'],
    ['an unterminated interpolation', '"${a'],
    ['an unterminated heredoc', 'f(<<EOT\nx)'],
    ['a heredoc with no marker', 'f(<< x)'],
    // HCL takes a Unicode marker; pluvian reads ASCII ones only.
    ['a heredoc whose marker is not ASCII', 'f(<<\u00c9OT\nx\n\u00c9OT\n, b)'],
  ])('returns null for %s', (_, text) => {
    expect(codeMask(text)).toBeNull()
  })
})

describe('codeInTemplate', () => {
  it.each([
    ['the text round it', 'a.b ${c.d} e', '    ${c.d}  '],
    ['a directive', '%{if a}b.c%{endif}', '%{if a}   %{endif}'],
    ['a comment', '${a /* b.c */ . d # e\n}', `\${a ${sp(9)} . d ${sp(3)}\n}`],
    ['a string', '${f("a.b", c)}', '${f("   ", c)}'],
    ['the code in a string', '${f("a.${b.c}")}', '${f("  ${b.c}")}'],
    ['code at any depth', '"${"${a.b}.c"}.d"', ' ${"${a.b}  "}   '],
    ['an object', '${{ a = { b = 1 } }}.c', '${{ a = { b = 1 } }}  '],
    ['a heredoc', '${f(<<E\na.${b}\nE\n)}', '${f(<<E\n  ${b}\nE\n)}'],
    // hcl2json writes the `}` of the expression on the line of the marker.
    [
      'one at the end',
      '${a ? b : <<E\na.${b}\nE}',
      '${a ? b : <<E\n  ${b}\nE}',
    ],
    [
      'one with spaces',
      '${a ? b : <<-E\n  a.b\n  E}',
      '${a ? b : <<-E\n     \n  E}',
    ],
    // The text itself is no heredoc, also where it holds a script with one.
    [
      'a line like a marker',
      'cat <<EOT\n${a}\nEOT\n${b}',
      `${sp(9)}\n\${a}\n   \n\${b}`,
    ],
    // A space after the marker is there too.
    [
      'one with a space after it',
      '${a ? b : <<E\n.\nE }',
      '${a ? b : <<E\n \nE }',
    ],
    [
      'one with a long marker',
      '${a ? b : <<aB_1-c\n.\naB_1-c}',
      '${a ? b : <<aB_1-c\n \naB_1-c}',
    ],
    ['a text that ends like one', '${a}\nE}', '${a}\n  '],
    ['a line end before the end', '${f(a\n)\n}', '${f(a\n)\n}'],
    ['what is no code', '$${a.b} %%{c.d} "\\', sp(18)],
  ])('keeps the code, and blanks the rest: %s', (_, text, code) => {
    expect(codeInTemplate(text)).toBe(code)
    expect(codeInTemplate(text)).toHaveLength(text.length)
  })

  it.each([
    ['an interpolation', 'a ${b'],
    ['a string', '${f("a)}'],
    ['a comment', '${a /* b}'],
    ['a heredoc', '${<<E\na}'],
    ['a heredoc before others', '${<<E\nE}\na}'],
  ])('returns null where %s does not end', (_, text) => {
    expect(codeInTemplate(text)).toBeNull()
  })
})
