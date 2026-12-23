import { describe, expect, it } from 'vitest'
import {
  canBe,
  canGive,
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

describe('canBe', () => {
  const one = (n: number) => '${a}'.repeat(n)
  it.each([
    ['', '*', true],
    ['${a}', '*', true],
    ['${a}*', '*', true],
    ['${a}x', '*', false],
    ['x${a}', '*', false],
    ['${a}x${b}', '*', false],
    ['${a}:${b}', '*', false],
    ['${a}:${b}', '*:*', true],
    ['*:${b}', '*:*', true],
    [':${a}:', '*:*', false],
    ['${a}s3:*', '*:*', false],
    // A `}` that does not end it.
    ['${{ b = { c = "d" } }}', '*', true],
    ['${f("}x")}', '*', true],
    ['${f("${g("}")}x")}', '*', true],
    ['${f("}x")}x', '*', false],
    // What is in one is not known, if it cannot be read.
    ['x${a', '*', true],
    ['x%{ if a }y%{ endif }', '*', true],
    // Nor what is too long, or has too much in it, to be read each time.
    [`x${one(8)}`, '*', false],
    [`x${one(9)}`, '*', true],
    [`x${'y'.repeat(495)}${one(1)}`, '*', false],
    [`x${'y'.repeat(496)}${one(1)}`, '*', true],
  ])('%s as %s: %s', (text, wanted, expected) => {
    expect(canBe(text, wanted)).toBe(expected)
  })

  it.each([
    ['aws_iam_role.r.arn', false],
    ['aws_iam_role.r.unique_id', true],
    ['aws_s3_object.o.id', true],
    ['data.aws_iam_policy_document.d.policy_id', true],
    ['data.aws_service.s.service_id', true],
    ['aws_cloudfront_origin_access_identity.o.iam_arn', false],
    ['data.aws_caller_identity.c.id', false],
    ['data.aws_caller_identity.c.arn', false],
    ['aws_caller_identity.c.account_id', true],
    ['data.aws_other.c.account_id', true],
    ['aws_lambda_permission.p.source_arn', true],
    ['aws_iam_role.r[0].arn', false],
    ['aws_iam_role.r["a"].arn', false],
    ['aws_iam_role.r[*].arn', false],
    ['aws_iam_role.r.*.arn', false],
    ['data.aws_caller_identity.c.account_id', false],
    ['data.aws_service_principal.s.name', false],
    ['data.aws_service_principal.s[0].name', false],
    ['aws_service_principal.s.name', true],
    ['data.aws_iam_role.s.name', true],
    ['aws_iam_role.r.tags.arn', true],
    ['aws_ssm_parameter.p.value', true],
    ['data.external.e.arn', true],
    ['var.aws_role.arn', true],
    ['aws_a.b.valid', true],
    ['aws_a.b.arns', true],
    ['a ? "*" : aws_a.b.arn', true],
    ['aws_a.b.arn == "" ? "*" : aws_a.b.arn', true],
  ])('${%s} as a wildcard: %s', (expression, expected) => {
    expect(canBe(`\${${expression}}`, '*')).toBe(expected)
  })
})

describe('canGive', () => {
  it.each([
    ['redirect', true],
    ['rect', false],
    ['${var.a}', true],
    ['${var.a ? "forward" : "redirect"}', true],
    ['${var.a ? "redirect" : "forward"}', true],
    ['${var.a ? "forward" : "rect"}', false],
    ['${var.a ? "forward" : var.b}', true],
    ['${var.a ? "forward" : "x${var.b}"}', false],
    ['${var.a ? ("forward") : (var.b ? "a" : "b")}', false],
    ['${var.a ? "a" : var.b ? "b" : "redirect"}', true],
    ['${(var.a ? "forward" : "a")}', false],
  ])('%s as "redirect": %s', (text, expected) => {
    expect(canGive(text, 'redirect')).toBe(expected)
  })

  it('stops at a depth, and then it can', () => {
    const inside = (depth: number) =>
      `\${${'('.repeat(depth)}"forward"${')'.repeat(depth)}}`
    expect(canGive(inside(30), 'redirect')).toBe(false)
    expect(canGive(inside(40), 'redirect')).toBe(true)
  })
})
