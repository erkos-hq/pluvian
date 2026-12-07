import { describe, it, expect } from 'vitest'
import {
  bracketAt,
  codeMask,
  interpolates,
  interpolationBodies,
  isTextHeredoc,
  literalText,
  quotedString,
  quotedTemplate,
  readTemplate,
  referenceTokens,
  wholeInterpolation,
} from './template'

// Template strings as @cdktf/hcl2json renders them: quote/backslash escapes
// already decoded, `~` strip markers applied, a ternary inside a multi-part
// template rewritten as `%{if}…%{else}…%{endif}`, and the template escapes
// `$${` / `%%{` kept as written.
describe('readTemplate — plain text', () => {
  it('text without a template sequence is the text itself', () => {
    for (const s of [
      '',
      'abc',
      '100%',
      'cost $5',
      '$',
      '$$',
      '%%',
      '{}',
      'a}b',
    ])
      expect(readTemplate(s)).toEqual({ kind: 'text', text: s })
  })

  it('an escape is the literal sequence: `$${` → `${`, `%%{` → `%{`', () => {
    expect(readTemplate('$${aws:username}')).toEqual({
      kind: 'text',
      text: '${aws:username}',
    })
    expect(readTemplate('%%{if x}')).toEqual({ kind: 'text', text: '%{if x}' })
    expect(readTemplate('a-$${b}-c')).toEqual({
      kind: 'text',
      text: 'a-${b}-c',
    })
  })

  // HCL's scanner: a `$` followed by `${` is the escape; a lone `$` is text.
  it('reads escapes left to right, as HCL does (`$$${x}` = `$` + `${x}`)', () => {
    expect(readTemplate('$$${var.x}')).toEqual({
      kind: 'text',
      text: '$${var.x}',
    })
    expect(readTemplate('$%%{x}')).toEqual({ kind: 'text', text: '$%{x}' })
  })
})

describe('readTemplate — one interpolation', () => {
  it('splits the text around one `${…}`', () => {
    expect(readTemplate('${var.x}')).toEqual({
      kind: 'interp',
      prefix: '',
      expr: 'var.x',
      suffix: '',
    })
    expect(readTemplate('pre-${var.x}-post')).toEqual({
      kind: 'interp',
      prefix: 'pre-',
      expr: 'var.x',
      suffix: '-post',
    })
  })

  it('ends the interpolation at ITS closing brace, not the first `}`', () => {
    expect(readTemplate('pre-${lookup(var.m, "k", {})}!')).toEqual({
      kind: 'interp',
      prefix: 'pre-',
      expr: 'lookup(var.m, "k", {})',
      suffix: '!',
    })
    expect(readTemplate('${jsonencode({ a = "}" })}')).toEqual({
      kind: 'interp',
      prefix: '',
      expr: 'jsonencode({ a = "}" })',
      suffix: '',
    })
    expect(readTemplate('${var.m["k\\"}"]}x')).toEqual({
      kind: 'interp',
      prefix: '',
      expr: 'var.m["k\\"}"]',
      suffix: 'x',
    })
  })

  // Inside an expression hcl2json keeps the source: a quoted string there can
  // hold a template of its own (the common jsonencode policy shape).
  it('follows a template nested in a quoted string inside the expression', () => {
    const policy =
      '${jsonencode({\n  Resource = "arn:aws:s3:::${var.bucket}/*"\n' +
      '  Sid = "${var.on ? "a" : "b"}-x"\n  Esc = "$${aws:username}"\n})}'
    expect(readTemplate(policy)).toMatchObject({
      kind: 'interp',
      prefix: '',
      suffix: '',
    })
    expect(wholeInterpolation('${upper("${var.x}-}")}')).toBe(
      'upper("${var.x}-}")',
    )
  })

  it('an escape around it is literal text in the prefix or suffix', () => {
    expect(readTemplate('$${a}-${var.x}-%%{b}')).toEqual({
      kind: 'interp',
      prefix: '${a}-',
      expr: 'var.x',
      suffix: '-%{b}',
    })
  })
})

describe('readTemplate — what it does not read', () => {
  it('two interpolations', () => {
    expect(readTemplate('${var.a}-${var.b}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: false,
    })
    // The ternary-then-text shape some evaluators used to misread.
    expect(readTemplate('${var.on ? "a" : "b"}-${var.x}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: false,
    })
  })

  it('a directive — with or without an interpolation', () => {
    expect(
      readTemplate('%{if var.open}0.0.0.0/0%{else}10.0.0.0/8%{endif}'),
    ).toEqual({ kind: 'compound', interpolates: false, directive: true })
    expect(readTemplate('%{if var.on}a%{else}b%{endif}-${var.x}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
    })
    expect(readTemplate('%{for c in var.cidrs}${c}\n%{endfor}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
    })
    // A directive whose condition holds a brace in a string.
    expect(readTemplate('%{if var.x == "}"}a%{endif}')).toEqual({
      kind: 'compound',
      interpolates: false,
      directive: true,
    })
  })

  // 7c quality gate round 8: what the scanner cannot close is read as a
  // directive — its text is not its value, and a ref anywhere in it may be.
  it('an interpolation it cannot close — at any depth — reads as a directive', () => {
    for (const s of ['${var.x', 'a-${f("}', '${upper("${var.x")}'])
      expect(readTemplate(s)).toEqual({
        kind: 'compound',
        interpolates: true,
        directive: true,
        unread: true,
      })
    // Nesting past the bound is compound — never a stack overflow.
    const deep = '${"'.repeat(100_000) + 'x' + '"}'.repeat(100_000)
    expect(readTemplate(deep)).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
      unread: true,
    })
    expect(readTemplate('%{if x')).toEqual({
      kind: 'compound',
      interpolates: false,
      directive: true,
      unread: true,
    })
  })

  // Found by the P1 security gate: a scan that stops early must not hide a
  // directive further on — a ref in its branch would be taken as the value.
  it('a directive after the point where the scan stops still counts', () => {
    const deep = '${"'.repeat(40) + 'x' + '"}'.repeat(40)
    for (const s of [
      '${f("}%{if false}${aws_s3_bucket.b.id}%{endif}',
      deep + '%{if false}x%{endif}',
    ])
      expect(readTemplate(s)).toEqual({
        kind: 'compound',
        interpolates: true,
        directive: true,
        unread: true,
      })
  })
})

// hcl2json keeps an expression's source text, comments included; a brace in a
// comment is not one (security gate: it faked a literal suffix → a pass).
describe('readTemplate — comments inside an interpolation', () => {
  it('a `/* … */`, `# …` or `// …` comment is skipped', () => {
    for (const expr of [
      'try("roles/owner" /* } */, "roles/viewer")',
      'try(\n  "roles/owner", # }\n  "roles/viewer"\n)',
      'try(\n  "roles/owner", // }\n  "roles/viewer"\n)',
      'coalesce(var.other /* { */)',
    ])
      expect(readTemplate('${' + expr + '}')).toEqual({
        kind: 'interp',
        prefix: '',
        expr,
        suffix: '',
      })
  })

  it('a directive after a comment that holds a brace is still a directive', () => {
    expect(
      readTemplate(
        '${coalesce(var.other /* { */)}%{if false}${aws_s3_bucket.b.id}%{endif}',
      ),
    ).toEqual({ kind: 'compound', interpolates: true, directive: true })
  })

  it('comment markers inside a quoted string are text', () => {
    const expr = 'format("%s # } // } /* }", var.x)'
    expect(wholeInterpolation('${' + expr + '}')).toBe(expr)
  })

  it('a heredoc body is text: its braces and quotes are not the expression’s', () => {
    for (const expr of [
      'replace(<<EOT\n} " not a brace\nEOT\n, "a", "b")',
      'replace(<<-EOT\n    } "\n    EOT\n, "a", "b")',
    ])
      expect(wholeInterpolation('${' + expr + '}')).toBe(expr)
    // `<<` that opens no heredoc is just text of the expression.
    expect(wholeInterpolation('${f(1 << 2)}')).toBe('f(1 << 2)')
    // One that never closes leaves the interpolation unclosed.
    expect(readTemplate('${f(<<EOT\n})}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
      unread: true,
    })
  })

  it('a comment that never closes leaves the interpolation unclosed', () => {
    // A line comment with no line break after it, too.
    for (const s of ['${f(# }', '${f(// }'])
      expect(readTemplate(s)).toEqual({
        kind: 'compound',
        interpolates: true,
        directive: true,
        unread: true,
      })
    expect(readTemplate('${f(/* }')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
      unread: true,
    })
  })
})

describe('bracketAt — a ref’s instance index', () => {
  it('the text inside the brackets at that position', () => {
    const s = '${aws_s3_bucket.data["a"].id}'
    expect(bracketAt(s, s.indexOf('['))).toBe('"a"')
    expect(bracketAt('x[each.key].id', 1)).toBe('each.key')
    expect(bracketAt('x[local.m["k"]].id', 1)).toBe('local.m["k"]')
    expect(bracketAt('x["]"].id', 1)).toBe('"]"')
  })

  it('nothing when no bracket opens there, or none closes it', () => {
    expect(bracketAt('x.id', 1)).toBeUndefined()
    expect(bracketAt('x[0', 1)).toBeUndefined()
    expect(bracketAt('x["a]', 1)).toBeUndefined()
  })
})

// An index or an operand written as one quoted string (expression source, as
// hcl2json keeps it): only then is its content the string's template.
// 7c gates round 4: what an operator scan may read.
describe('codeMask — the code of an expression', () => {
  const D = '$' + '{'
  it('blanks what is not code, at the same length', () => {
    const cases = [
      'a ? "x?y" : b',
      'a ? "' + D + 'f("(", ":")}" : b',
      "(\n  # don't: ?\n  a ? b : c\n)",
      'a /* ? : */ ? b : c // d ? e',
      'f(<<EOT\n  ? : ( [\nEOT\n) ? a : b',
    ]
    for (const e of cases) expect(codeMask(e)).toHaveLength(e.length)
    expect(codeMask(cases[0]!)).toBe('a ? "   " : b')
    expect(codeMask(cases[1]!).replace(/ +/g, ' ')).toBe('a ? " " : b')
    expect(codeMask(cases[2]!)).toBe(
      '(\n' + ' '.repeat("  # don't: ?".length) + '\n  a ? b : c\n)',
    )
    expect(codeMask(cases[3]!).replace(/ +/g, ' ')).toBe('a ? b : c ')
    // A heredoc keeps its delimiters, as a quoted string keeps its quotes.
    expect(codeMask(cases[4]!).replace(/\s+/g, ' ')).toBe(
      'f(<<EOT EOT ) ? a : b',
    )
  })

  it('blanks the rest after a string or comment that never closes', () => {
    expect(codeMask('a ? "b : c')).toBe('a ? "' + ' '.repeat(5))
    expect(codeMask('a /* ? b')).toBe('a' + ' '.repeat(7))
  })

  it('keeps a << that opens no heredoc, blanks the body of one that never closes', () => {
    expect(codeMask('a << b ? c : d')).toBe('a << b ? c : d')
    const open = 'f(<<EOT\n  ? : (\n'
    expect(codeMask(open)).toBe('f(<<EOT\n' + ' '.repeat(7) + '\n')
  })
})

// 7c security gate round 5 (F1): the heredoc ends where HCL ends it — a
// marker line inside an interpolation is code, a marker is any identifier,
// and the marker line is trimmed as Go trims it (NEL is a space, BOM is not).
describe('codeMask — where a heredoc ends', () => {
  const D = '$' + '{'
  const flat = (e: string) => codeMask(e).replace(/\s+/g, ' ').trim()
  it('a marker line inside an interpolation does not end it', () => {
    expect(
      flat('(a != <<EOT\n' + D + ' /*\nEOT\n*/ "z" }\nEOT\n ? b : c)'),
    ).toBe('(a != <<EOT EOT ? b : c)')
    expect(flat('(a != <<EOT\n' + D + ' x ? 1 :\nEOT\n}\nEOT\n ? b : c)')).toBe(
      '(a != <<EOT EOT ? b : c)',
    )
  })

  it('a line an interpolation ended in is not the marker', () => {
    expect(flat('<<EOT\n' + D + '\n"a"}EOT\n(\nEOT\n? b : c')).toBe(
      '<<EOT EOT ? b : c',
    )
  })

  it('an escape in the body is text; an unclosed interpolation never ends it', () => {
    const escaped = 'f(<<EOT\n$' + D + '\nEOT\n) + aws_s3_bucket.c.id'
    expect(codeMask(escaped).endsWith(') + aws_s3_bucket.c.id')).toBe(true)
    expect(
      referenceTokens(D + escaped + '}').map(([t, n]) => t + '.' + n),
    ).toContain('aws_s3_bucket.c')
    const open = 'a + <<EOT\n' + D + 'x\nEOT\n? b : c'
    expect(codeMask(open).slice(0, 4)).toBe('a + ')
    expect(codeMask(open).slice(4).trim()).toBe('<<EOT')
  })

  it('a marker is any identifier', () => {
    const e = String.fromCodePoint(0xc9)
    expect(flat('(a != <<' + e + 'OT\n(\n' + e + 'OT\n ? b : c)')).toBe(
      '(a != <<' + e + 'OT ' + e + 'OT ? b : c)',
    )
  })

  it('trims the marker line as HCL does', () => {
    const nel = String.fromCodePoint(0x85)
    const bom = String.fromCodePoint(0xfeff)
    expect(flat('(a != <<EOT\nz\nEOT' + nel + '\n ? b : c)')).toBe(
      '(a != <<EOT EOT' + nel + ' ? b : c)',
    )
    expect(flat('(a != <<EOT\n(\nEOT' + bom + '\nEOT\n ? b : c)')).toBe(
      '(a != <<EOT EOT ? b : c)',
    )
  })

  // 7c security gate round 6: hcl2json writes an expression that ends with a
  // heredoc as `${… <<EOT\nbob\nEOT}` — the marker, then the brace, with no
  // line break. The heredoc never closed, so the interpolation never did:
  // a conditional's operands went unread and both users passed.
  it('a heredoc that ends the expression closes before its brace', () => {
    for (const expr of [
      'var.c ? aws_iam_user.a.name : <<EOT\nbob\nEOT',
      'var.c ? aws_iam_user.a.name : <<-EOT\n    bob\n    EOT',
      'var.c ? aws_iam_user.a.name : var.d ? "x" : <<EOT\nbob\nEOT',
      'var.c ? "p" : <<EOT\nhunter3\nEOT\r',
    ])
      expect(wholeInterpolation(D + expr + '}')).toBe(expr)
    // 7c quality gate round 7: a body line that is the marker then a brace
    // makes the end ambiguous — hcl2json renders `"${x == <<EOT\nc\nEOT\n}
    // \nEOT}"` (an interpolation, then text) and `"${x == <<EOT\nc\nEOT}\nEOT
    // \n}"` (one interpolation) alike — so it does not close there: unread.
    for (const s of [
      D + 'var.x == <<EOT\nc\nEOT}\nEOT}',
      D + '<<EOT\nEOT}\nEOT}',
      D + '<<-EOT\n  c\n  EOT}\r\n  EOT}',
    ])
      expect(readTemplate(s)).toEqual({
        kind: 'compound',
        interpolates: true,
        directive: true,
        unread: true,
      })
    // A marker line with the brace not at the template's end is body text.
    expect(wholeInterpolation(D + '<<EOT\nEOT}x\nEOT}')).toBe(
      '<<EOT\nEOT}x\nEOT',
    )
    // …and at the end only when the brace is the template's last character
    // (a blank after it: the heredoc never closes, and the rest is body).
    expect(codeMask(D + '<<EOT\nbob\nEOT} ')).toBe(D + '<<EOT\n   \n     ')
    expect(readTemplate(D + '<<EOT\nbob\nEOT}x')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
      unread: true,
    })
    // A line an interpolation ended in is still not the marker.
    expect(readTemplate(D + '<<EOT\n' + D + '"a"}EOT}')).toEqual({
      kind: 'compound',
      interpolates: true,
      directive: true,
      unread: true,
    })
  })

  it('a marker with anything but the template’s last brace after it is body text', () => {
    expect(codeMask('f(<<EOT\nx\nEOT)')).toBe('f(<<EOT\n \n    ')
  })

  it('a long expression masks the same each time, and as itself', () => {
    const long =
      'a ? "' + 'x'.repeat(300) + '" : <<EOT\n' + '?'.repeat(300) + '\nEOT'
    const blanked =
      'a ? "' + ' '.repeat(300) + '" : <<EOT\n' + ' '.repeat(300) + '\nEOT'
    expect(codeMask(long)).toBe(blanked)
    expect(codeMask(long)).toBe(blanked)
    // Another of the same length is masked as itself.
    const other = 'b'.repeat(long.length)
    expect(codeMask(other)).toBe(other)
  })
})

describe('isTextHeredoc — a heredoc whose value is written in the file', () => {
  const D = '$' + '{'
  it('one heredoc with no live sequence', () => {
    for (const e of [
      '<<EOT\nbob\nEOT',
      '  <<-EOT\n    bob\n    EOT  ',
      '<<EOT\n$' + D + 'x}\nEOT',
      '<<EOT\nEOT',
    ])
      expect(isTextHeredoc(e)).toBe(true)
  })

  it('not a heredoc that interpolates, one that never closes, or more than one heredoc', () => {
    for (const e of [
      '<<EOT\n' + D + 'x}\nEOT',
      '<<EOT\n%{if a}b%{endif}\nEOT',
      '<<EOT\nbob\n',
      '<<EOT\nbob\nEOT\n != var.x',
      '"bob"',
      '1 << 2',
    ])
      expect(isTextHeredoc(e)).toBe(false)
  })
})

describe('quotedString — an expression that is one quoted string', () => {
  it('its content, as written', () => {
    expect(quotedString('"a"')).toBe('a')
    expect(quotedString(' "a" ')).toBe('a')
    expect(quotedString('""')).toBe('')
    expect(quotedString('"${each.key}"')).toBe('${each.key}')
    expect(quotedString('"${f("x")}-y"')).toBe('${f("x")}-y')
    expect(quotedString('"a\\"b"')).toBe('a\\"b')
  })

  it('nothing for an expression that only starts and ends with a quote', () => {
    expect(quotedString('"x" == "x" ? "a" : "b"')).toBeUndefined()
    expect(quotedString('"a" + "b"')).toBeUndefined()
    expect(quotedString('"a')).toBeUndefined()
    expect(quotedString('a"')).toBeUndefined()
    expect(quotedString('each.key')).toBeUndefined()
    expect(quotedString('"${x"')).toBeUndefined()
  })
})

// 7c gates round 17: inside an expression hcl2json keeps a quoted string as
// written; written alone it decodes the escapes and puts the text in NFC.
describe('quotedTemplate — a quoted string as hcl2json gives it alone', () => {
  const D = '$' + '{'
  const cp = (...n: number[]) => String.fromCodePoint(...n)

  it.each([
    ['a\\"b', 'a"b'],
    ['C:\\\\dir', 'C:\\dir'],
    ['a\\nb\\rc\\td', 'a\nb\rc\td'],
    ['\\u00e9\\U0001F600', cp(0xe9, 0x1f600)],
    ['e\\u0301', cp(0xe9)],
    ['e' + cp(0x301) + '-' + D + 'x}', cp(0xe9) + '-' + D + 'x}'],
    ['plain', 'plain'],
    ['', ''],
    // 7c test gate round 18: forms no test held.
    ['\\u00C9', cp(0xc9)],
    ['\\U0001f600', cp(0x1f600)],
    ['\\U0010FFFF', cp(0x10ffff)],
    ['\\uFB01', cp(0xfb01)],
    ['$$\\n', '$$\n'],
  ])('decodes the text of %j', (content, text) => {
    expect(quotedTemplate(content)).toBe(text)
  })

  // 7c gates round 18: an escape that spells `${` / `%{` is text, which
  // hcl2json writes as the template escape.
  it.each([
    ['\\u0024{x}', '$$' + '{x}'],
    ['\\u0024\\u007bx}', '$$' + '{x}'],
    ['$\\u0024{x}', '$$$' + '{x}'],
    ['%\\u0025{x}', '%%%{x}'],
    ['a$$' + '{b}', 'a$$' + '{b}'],
    ['$$$' + '{x}', '$$$' + '{x}'],
  ])('writes the text %j decodes to as text: %j', (content, text) => {
    expect(quotedTemplate(content)).toBe(text)
  })

  // 7c security gate round 18: hcl2json applies strip markers.
  it.each([
    ['a \\t' + D + '~ x ~}\\n b', 'a' + D + ' x }b'],
    ['a ' + D + '~x} b', 'a' + D + 'x} b'],
    ['a ' + D + 'x~} b', 'a ' + D + 'x}b'],
    ['%{~ if c ~} y %{~ endif ~}', '%{ if c }y%{ endif }'],
    // Only the side next to the marker (round 19 mutation check).
    [' a ' + D + '~x}', ' a' + D + 'x}'],
    [D + 'x~} b ', D + 'x}b '],
    [D + 'x~} b ' + D + 'y}', D + 'x}b ' + D + 'y}'],
    [D + 'x~} a ' + D + 'y} b', D + 'x}a ' + D + 'y} b'],
    // Go's spaces: U+0085 is one, U+FEFF is not (as hcl2json trims).
    ['a' + String.fromCodePoint(0x85) + D + '~x}', 'a' + D + 'x}'],
    [
      'a' + String.fromCodePoint(0xfeff) + D + '~x}',
      'a' + String.fromCodePoint(0xfeff) + D + 'x}',
    ],
  ])('applies the strip markers of %j', (content, text) => {
    expect(quotedTemplate(content)).toBe(text)
  })

  // 7c security gate round 19: trimmed, the line break that ends a comment
  // (or a heredoc's closing line) went, and the sequence never closed.
  it.each([
    ['a ' + D + ' x } b', 'a ' + D + ' x } b'],
    [D + '~ "a" # c\n~}', D + ' "a" # c\n}'],
    [D + '~ "a" // c\r\n~}', D + ' "a" // c\r\n}'],
  ])(
    'keeps the expression of %j as written, but for its markers',
    (content, text) => {
      expect(quotedTemplate(content)).toBe(text)
    },
  )

  it.each([
    ['x-' + D + '"a\\"b"}-\\t', 'x-' + D + '"a\\"b"}-\t'],
    [
      '%{if c}\\"' + D + 'f("\\t")}%{endif}',
      '%{if c}"' + D + 'f("\\t")}%{endif}',
    ],
    ['$$' + '{x} %%{y}', '$$' + '{x} %%{y}'],
    // 7c test gate round 18: an escape inside a directive's expression.
    ['%{if var.x == "a\\"b"}Y%{endif}', '%{if var.x == "a\\"b"}Y%{endif}'],
  ])(
    'keeps the sequences of %j, and its template escapes, as written',
    (s, text) => {
      expect(quotedTemplate(s)).toBe(text)
    },
  )

  it.each([
    ['an unknown escape', 'a\\qb'],
    ['a short \\u', '\\u12'],
    ['a short \\U', '\\U0001F6'],
    ['a surrogate', '\\uD83D'],
    ['the first surrogate', '\\uD800'],
    ['the last surrogate', '\\uDFFF'],
    ['past U+10FFFF', '\\U00110000'],
    ['a trailing backslash', 'a\\'],
    ['a sequence that never closes', 'a-' + D + 'x'],
    ['text ending in the $ of the next sequence', '\\u0024' + D + 'y}'],
    ['text ending in the % of the next sequence', 'a\\u0025%{if c}b%{endif}'],
    // The text as trimmed by the marker (7c test gate round 19).
    ['text a strip marker leaves ending in $', '$ ' + D + '~x}'],
  ])('nothing for %s', (_, content) => {
    expect(quotedTemplate(content)).toBeUndefined()
  })
})

describe('interpolationBodies — the expressions a template splices in', () => {
  const D = '$' + '{'
  it.each([
    ['plain', []],
    ['x-' + D + 'var.c ? "a" : "b"}', ['var.c ? "a" : "b"']],
    ['%{if c}' + D + 'a}%{endif}' + D + 'b}', ['a', 'b']],
    ['$$' + '{x} %%{y}', []],
  ])('%j splices %j', (s, bodies) => {
    expect(interpolationBodies(s)).toEqual(bodies)
  })

  it('nothing for a sequence that never closes', () => {
    expect(interpolationBodies('a-' + D + 'x')).toBeUndefined()
  })
})

describe('literalText / interpolates / wholeInterpolation', () => {
  it('literalText is the value of plain text only', () => {
    expect(literalText('a-$${b}')).toBe('a-${b}')
    expect(literalText('a')).toBe('a')
    expect(literalText('%{if x}a%{endif}')).toBeUndefined()
    expect(literalText('${var.x}')).toBeUndefined()
  })

  it('interpolates: a live `${` anywhere (an escape is not one)', () => {
    expect(interpolates('${var.x}')).toBe(true)
    expect(interpolates('%{if x}${var.s}%{endif}')).toBe(true)
    expect(interpolates('$${var.x}')).toBe(false)
    expect(interpolates('%{if x}a%{endif}')).toBe(false)
    expect(interpolates('${var.x')).toBe(true)
    // Unread past an early stop: it may hold one (7c test gate round 9).
    expect(
      interpolates('%{if x == <<EOT\nEOT}\nEOT}' + '$' + '{var.pw}%{endif}'),
    ).toBe(true)
  })

  it('wholeInterpolation: the expression of a string that is exactly one `${…}`', () => {
    expect(wholeInterpolation('${var.on ? "a" : "b"}')).toBe(
      'var.on ? "a" : "b"',
    )
    expect(wholeInterpolation('${var.on ? "a" : "b"}-${var.x}')).toBeUndefined()
    expect(wholeInterpolation('${concat(local.l)}${var.x}')).toBeUndefined()
    expect(wholeInterpolation(' ${var.x}')).toBeUndefined()
    expect(wholeInterpolation('var.x')).toBeUndefined()
  })
})

// 7c gate round 3: a module argument or a conditional operand names a
// resource anywhere in its expression, not only right after `${`.
describe('referenceTokens — every `type.name` a template refers to', () => {
  const tokens = (s: string) => referenceTokens(s).map(([t, n]) => `${t}.${n}`)

  it('reads operands, function arguments, lists and parentheses', () => {
    expect(
      tokens('${var.c ? aws_s3_bucket.a.id : one([aws_s3_bucket.b["k"].id])}'),
    ).toEqual(['var.c', 'aws_s3_bucket.a', 'aws_s3_bucket.b'])
    expect(tokens('${(aws_iam_user.u.name)}')).toEqual(['aws_iam_user.u'])
  })

  it('names a ref once per occurrence, never an attribute chain', () => {
    expect(tokens('${data.aws_iam_policy_document.p.json}')).toEqual([
      'data.aws_iam_policy_document',
    ])
    expect(tokens('${module.m.aws_s3_bucket.id}')).toEqual(['module.m'])
  })

  it('reads every live sequence, a directive’s too', () => {
    expect(
      tokens('a-${aws_kms_key.k.arn}-%{for s in aws_subnet.x}${s.id}%{endfor}'),
    ).toEqual(['aws_kms_key.k', 'aws_subnet.x', 's.id'])
  })

  it('quoted text and comments are not code; a nested template is', () => {
    expect(
      tokens('${lookup(var.m, "aws_s3_bucket.a") /* aws_s3_bucket.b */}'),
    ).toEqual(['var.m'])
    expect(
      tokens('${lookup(var.m, "${aws_s3_bucket.c.id}-x")}').sort(),
    ).toEqual(['aws_s3_bucket.c', 'var.m'])
    expect(tokens('${f(1) # aws_s3_bucket.d\n}')).toEqual([])
  })

  it('a heredoc body is a template: its live sequences count, its text does not', () => {
    expect(
      tokens(
        '${trimspace(<<EOT\naws_s3_bucket.t ${aws_s3_bucket.h.id}\nEOT\n)}',
      ),
    ).toEqual(['aws_s3_bucket.h'])
  })

  it('an escape is text', () => {
    const esc = '$' + '$' + '{aws_s3_bucket.a.id} %%{if aws_s3_bucket.b.id}'
    expect(tokens(esc)).toEqual([])
  })

  it('an unclosed sequence is read to the end (it may still name one)', () => {
    expect(tokens('${aws_s3_bucket.a.id')).toEqual(['aws_s3_bucket.a'])
  })

  it('what never closes inside an expression ends the code there', () => {
    expect(tokens('${aws_s3_bucket.a.id // aws_s3_bucket.b')).toEqual([
      'aws_s3_bucket.a',
    ])
    expect(tokens('${aws_s3_bucket.a.id /* aws_s3_bucket.b')).toEqual([
      'aws_s3_bucket.a',
    ])
    expect(tokens('${aws_s3_bucket.a.id == "${aws_s3_bucket.b.id}')).toEqual([
      'aws_s3_bucket.b',
      'aws_s3_bucket.a',
    ])
    expect(
      tokens('${f(<<EOT\n${aws_s3_bucket.h.id}\n) + aws_s3_bucket.c.id'),
    ).toEqual(['aws_s3_bucket.h'])
  })

  it('a `<<` that opens no heredoc is code', () => {
    expect(tokens('${a << aws_s3_bucket.x.id}')).toEqual(['aws_s3_bucket.x'])
  })

  it('deep nesting stops, in linear time', () => {
    const deep = '${"'.repeat(5000) + 'aws_s3_bucket.z' + '"}'.repeat(5000)
    const t0 = performance.now()
    referenceTokens(deep)
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})
