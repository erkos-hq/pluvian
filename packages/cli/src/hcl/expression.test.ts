import { describe, expect, it } from 'vitest'
import {
  conditionalIn,
  conditionsIn,
  expressionIn,
  givesText,
  mayBeWritten,
  mayHaveConditional,
  readCode,
  withTexts,
} from './expression'
import { RESERVED_UNKNOWN_VARIABLE } from './unwritten'

const read = (text: string) => {
  const e = readCode(text)
  if (!e) throw new Error(`cannot read ${text}`)
  return e
}

describe('conditionalIn', () => {
  it('finds the `:` that belongs to the first `?`', () => {
    for (const [text, condition, yes, no] of [
      ['a ? b : c', 'a', 'b', 'c'],
      ['a ? b ? 1 : 2 : c', 'a', 'b ? 1 : 2', 'c'],
      ['a ? b ? c ? 1 : 2 : 3 : 4', 'a', 'b ? c ? 1 : 2 : 3', '4'],
      ['a ? 1 : b ? 2 : 3', 'a', '1', 'b ? 2 : 3'],
      ['(a ? b : c) ? { d : 1 } : "?:"', '(a ? b : c)', '{ d : 1 }', '"?:"'],
      ['a /* ? */ ? "x:${b ? 1 : 2}" : c', 'a', '"x:${b ? 1 : 2}"', 'c'],
    ] as const) {
      const parts = conditionalIn(read(text))
      expect(
        [parts?.condition, parts?.yes, parts?.no].map((p) => p?.code),
      ).toEqual([condition, yes, no])
    }
  })

  it('is undefined for what is no conditional, or is not all there', () => {
    for (const text of ['a', 'a && b', '(a ? b : c)', 'a ? b', 'a ? b ? 1 : 2'])
      expect(conditionalIn(read(text))).toBeUndefined()
  })
})

describe('conditionsIn', () => {
  it('finds them on every level, the widest only', () => {
    for (const [text, ...expected] of [
      ['a', ''],
      ['a ? b : c', 'a'],
      ['a && b', 'a && b'],
      ['f({ a = !b, c = d == 1, e = [g] })', '!b', 'd == 1'],
      ['(a || b) && c ? (d ? 1 : 2) : e', '(a || b) && c', 'd'],
      ['f(a ? 1 : 2)[0] != 3 ? 4 : 5', 'f(a ? 1 : 2)[0] != 3'],
      ['{ a = b >= 1 && c }', 'b >= 1 && c'],
      ['{ a = b >= 1, c => d, "?" = "&& !" }', ''],
    ] as const) {
      const e = read(text)
      expect([
        text,
        ...conditionsIn(e).map(([from, to]) => e.code.slice(from, to)),
      ]).toEqual([text, ...expected.filter(Boolean)])
    }
  })
})

describe('a quoted text that does not end', () => {
  it('goes on to the end of the expression', () => {
    expect(conditionsIn(read('a ? "b ? c'))).toEqual([[0, 1]])
    expect(withTexts(read('a ? "b ? c'), (t) => t.toUpperCase())).toBe(
      'a ? "B ? C"',
    )
  })
})

describe('expressionIn', () => {
  it('gives the inside of a text that is one `${…}`', () => {
    expect(expressionIn('${ a /* } */ }')?.code).toBe('a')
    expect(expressionIn('${ {a = "}"} }')?.code).toBe('{a = "}"}')
    // hcl2json leaves out the line end after a heredoc.
    const heredoc = 'a ? b : <<EOT\n}\nEOT'
    expect(expressionIn(`\${${heredoc}}`)?.code).toBe(heredoc)
    for (const text of ['a', 'a-${b}', '${a}-b', '${a}${b}', '${a'])
      expect(expressionIn(text)).toBeUndefined()
  })
})

describe('mayHaveConditional', () => {
  it('is for a text with a `?` in a `${…}`, not for a reference', () => {
    expect(mayHaveConditional('a-${b ? 1 : 2}')).toBe(true)
    for (const text of ['a', 'a ? b : c', '${a}', 'why? ${a}'])
      expect([text, mayHaveConditional(text)]).toEqual([text, false])
  })
})

describe('givesText', () => {
  it('says whether a conditional can give a text that is written in it', () => {
    for (const text of [
      'a ? "b" : c',
      'a ? b : ("c")',
      'a ? b : c ? "d-${e}" : f',
      'a ? "${b}-${c}" : d',
      '((a ? b : "c"))',
      'a ? b : <<EOT\nc\nEOT\n',
      // Not known.
      'each.value',
      'a ? b : each["key"]',
      'a ? "${count.index}" : b',
    ])
      expect([text, givesText(read(text))]).toEqual([text, true])
    for (const text of [
      '"a"',
      'a ? b : c',
      'a ? "${b}" : ""',
      'f(a ? "b" : c)',
    ])
      expect([text, givesText(read(text))]).toEqual([text, false])
  })
})

describe('mayBeWritten', () => {
  it('says whether a value can have a text that is written in the code', () => {
    for (const value of [
      '${each.value.a["b"]}',
      'a-${each.key}',
      '${var.a}-${ count . index }',
      `\${var.${RESERVED_UNKNOWN_VARIABLE}}`,
      '${a ? "b" : c}',
    ])
      expect([value, mayBeWritten(value)]).toEqual([value, true])
    for (const value of [
      '${var.a}',
      '${f("${each.key}")}',
      '${a.b[each.key].c}',
      '${a.for-each.c}',
      '${each.key == "a" ? b : c}',
      '${each.key == "a"}',
      // Said in the comment of `mayBeWritten`.
      'a-${var.a}',
      '${f(each.value)}',
    ])
      expect([value, mayBeWritten(value)]).toEqual([value, false])
  })
})
