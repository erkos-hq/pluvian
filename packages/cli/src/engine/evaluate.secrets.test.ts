import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Rule } from '../spec/rule'
import { NormalizedResource, NormalizedValue } from '../hcl/model'
import { buildScope, mayHoldConstant, normalize } from '../hcl/normalize'
import { AwsResource, AwsAttribute, Effect } from '../vocabulary'

const secret = (v?: NormalizedValue): NormalizedResource => ({
  type: AwsResource.SecretsmanagerSecretVersion,
  name: 's',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: v ? { secret_string: v } : {},
})

const rule: Rule = {
  id: 'no-hardcoded-secret',
  target: {
    kind: 'resource',
    types: [AwsResource.SecretsmanagerSecretVersion],
  },
  conditions: [{ kind: 'denyLiteral', attrs: [AwsAttribute.SecretString] }],
  effect: Effect.Block,
  message: 'secret_string must be a reference, not a literal',
}

describe('evaluate (denyLiteral — hardcoded secrets)', () => {
  it('flags a hardcoded literal secret', () => {
    const r = secret({ kind: 'literal', value: 'hunter2' })
    expect(evaluate([rule], [r]).violations).toHaveLength(1)
  })

  it('passes when the value is a reference (var/data)', () => {
    const r = secret({ kind: 'unresolved', expr: '${var.db_password}' })
    expect(evaluate([rule], [r]).violations).toHaveLength(0)
    expect(evaluate([rule], [r]).passed).toBe(1)
  })

  it('passes when the attribute is absent', () => {
    expect(evaluate([rule], [secret(undefined)]).violations).toHaveLength(0)
  })

  // 7c security gate round 3: a directive with no live `${` picks between
  // texts written in the file — every branch is hardcoded. hcl2json renders
  // `"P@ss-${var.prod ? "prod" : "dev"}-2024"` this way too. Since P1 a
  // directive is not a literal, and the secret passed.
  it('flags a directive whose every branch is text', () => {
    for (const expr of [
      'P@ss-%{if var.prod}prod%{else}dev%{endif}-2024',
      '%{~ if var.prod ~}Sup3rS3cret%{~ else ~}devpass%{~ endif ~}',
    ])
      expect(
        evaluate([rule], [secret({ kind: 'unresolved', expr })]).violations,
      ).toHaveLength(1)
  })

  it('flags a bare conditional whose every operand is text', () => {
    const r = secret({
      kind: 'unresolved',
      expr: '${var.prod ? "Sup3rS3cret" : "devpass"}',
      candidates: { refs: [], open: false, constant: true },
    })
    expect(evaluate([rule], [r]).violations).toHaveLength(1)
    // No operand written in the file (`null` beside `null`): no value.
    const nulls = secret({
      kind: 'unresolved',
      expr: '${var.prod ? null : null}',
      candidates: { refs: [], open: false },
    })
    expect(evaluate([rule], [nulls]).violations).toHaveLength(0)
    const ref = secret({
      kind: 'unresolved',
      expr: '${var.prod ? var.a : "devpass"}',
      candidates: { refs: [], open: true },
    })
    expect(evaluate([rule], [ref]).violations).toHaveLength(0)
  })

  // 7c test gate round 4: read from the HCL, a nested conditional over text
  // is still text — its true branch ends at the `:` that closes it.
  it('flags a nested conditional whose every operand is text', () => {
    const parsed = {
      variable: { a: [{}], b: [{}] },
      resource: {
        [AwsResource.SecretsmanagerSecretVersion]: {
          s: [{ secret_string: '${var.a ? var.b ? "p1" : "p2" : "p3"}' }],
        },
      },
    }
    const rs = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(evaluate([rule], rs).violations).toHaveLength(1)
  })

  // 7c security gate round 6: a heredoc operand last (hcl2json writes it as
  // `…EOT}`), first or in parentheses hid a conditional over text — the
  // secret passed.
  // 7c gates round 8–9: a template pluvian cannot read to its end is neither
  // known hardcoded nor known computed. A conditional over text in one
  // passed (round 8, as on `main`); a `${var.pw}` past the point where the
  // scan stopped was flagged as hardcoded (round 9).
  it('a template it cannot read to its end is could-not-evaluate', () => {
    const D = '$' + '{'
    for (const value of [
      D + 'var.c ? "a" : <<EOT\nhunter2\nEOT}\nEOT}',
      '%{if var.c == <<EOT\nEOT}\nEOT}' + D + 'var.pw}%{endif}',
    ]) {
      const parsed = {
        variable: { c: [{}], pw: [{}] },
        resource: {
          [AwsResource.SecretsmanagerSecretVersion]: {
            s: [{ secret_string: value }],
          },
        },
      }
      const report = evaluate(
        [rule],
        normalize(
          parsed as never,
          'main.tf',
          '',
          buildScope([parsed as never]),
        ),
      )
      expect(report.violations).toEqual([])
      expect(report.couldNotEvaluate).toHaveLength(1)
    }
  })

  // 7c test gate round 10: a value held as a list is read item by item.
  it('a held list with an item it cannot read to its end is could-not-evaluate', () => {
    const D = '$' + '{'
    const r: NormalizedResource = {
      ...secret(undefined),
      lists: {
        secret_string: {
          kind: 'resolved',
          items: [
            { kind: 'unresolved', expr: D + 'var.pw}' },
            {
              kind: 'unresolved',
              expr: '%{if var.c == <<EOT\nEOT}\nEOT}x%{endif}',
            },
          ],
        },
      },
    }
    const report = evaluate([rule], [r])
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate).toHaveLength(1)
  })

  // 7c round 24: an item a conditional pluvian cannot decide may be the
  // constant it writes.
  it('a held list with an item that may be a constant is could-not-evaluate', () => {
    const D = '$' + '{'
    const r: NormalizedResource = {
      ...secret(undefined),
      lists: {
        secret_string: {
          kind: 'resolved',
          items: [
            { kind: 'unresolved', expr: D + 'var.pw}' },
            {
              kind: 'unresolved',
              expr: D + 'var.c ? "S3cret" : var.pw}',
              candidates: { refs: [], open: true, constant: true },
            },
          ],
        },
      },
    }
    const report = evaluate([rule], [r])
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate).toHaveLength(1)
  })

  // 7c quality gate round 24 (F2): a list a function builds held its items
  // as written, and an item that is a reference read as literal text — a
  // false violation (`main` passed it).
  it.each([
    ['concat of references', 'concat(local.refs, [])', 'pass'],
    ['tolist of references', 'tolist(local.refs)', 'pass'],
    ['flatten of references', 'flatten([local.refs])', 'pass'],
    ['concat of a conditional', 'concat(local.mixed, [])', 'cannot'],
    ['concat of text', 'concat(local.lit, [])', 'violation'],
  ])('a list a function builds: %s', (_, call, verdict) => {
    const D = '$' + '{'
    const parsed = {
      variable: { pw: [{}], c: [{}] },
      locals: [
        {
          refs: [D + 'var.pw}'],
          mixed: [D + 'var.c ? "S3cret" : var.pw}'],
          lit: ['S3cret'],
        },
      ],
      resource: {
        [AwsResource.SecretsmanagerSecretVersion]: {
          s: [{ secret_string: D + call + '}' }],
        },
      },
    }
    const report = evaluate(
      [rule],
      normalize(parsed as never, 'main.tf', '', buildScope([parsed as never])),
    )
    expect(
      report.violations.length > 0
        ? 'violation'
        : report.couldNotEvaluate.length > 0
          ? 'cannot'
          : 'pass',
    ).toBe(verdict)
  })

  // 7c security gate round 24 (F3): `for_each` keys that evaluate alike are
  // one instance whose value is unknown — it read as a reference and passed
  // (`main` flagged both instances; it never evaluated a key).
  describe('for_each keys that evaluate alike', () => {
    const D = '$' + '{'
    const verdicts = (forEach: unknown, password: string) => {
      const parsed = {
        variable: { env: [{ default: 'prod' }], pw: [{}], pw2: [{}] },
        resource: {
          [AwsResource.SecretsmanagerSecretVersion]: {
            s: [{ for_each: forEach, secret_string: password }],
          },
        },
      }
      const report = evaluate(
        [rule],
        normalize(
          parsed as never,
          'main.tf',
          '',
          buildScope([parsed as never]),
        ),
      )
      return {
        v: report.violations.length,
        c: report.couldNotEvaluate.length,
        p: report.passed,
      }
    }

    it('different constants: could-not-evaluate', () => {
      const each = D + 'each.value}'
      expect(
        verdicts({ [D + 'var.env}']: 'S3cretA', prod: 'S3cretB' }, each),
      ).toEqual({ v: 0, c: 1, p: 0 })
    })

    it('a field of different constants: could-not-evaluate', () => {
      const field = D + 'each.value.pw}'
      expect(
        verdicts(
          { [D + 'var.env}']: { pw: 'S3cretA' }, prod: { pw: 'S3cretB' } },
          field,
        ),
      ).toEqual({ v: 0, c: 1, p: 0 })
    })

    it('a constant beside a reference: could-not-evaluate', () => {
      const each = D + 'each.value}'
      expect(
        verdicts({ [D + 'var.env}']: 'S3cretA', prod: D + 'var.pw}' }, each),
      ).toEqual({ v: 0, c: 1, p: 0 })
    })

    it('different numbers: could-not-evaluate', () => {
      const each = D + 'each.value}'
      expect(verdicts({ [D + 'var.env}']: 1234, prod: 5678 }, each)).toEqual({
        v: 0,
        c: 1,
        p: 0,
      })
    })

    it('the same constant: the value both wrote', () => {
      const each = D + 'each.value}'
      expect(
        verdicts({ [D + 'var.env}']: 'S3cretA', prod: 'S3cretA' }, each),
      ).toEqual({ v: 1, c: 0, p: 0 })
    })

    it('references only: a pass', () => {
      const each = D + 'each.value}'
      expect(
        verdicts(
          { [D + 'var.env}']: D + 'var.pw}', prod: D + 'var.pw2}' },
          each,
        ),
      ).toEqual({ v: 0, c: 0, p: 1 })
    })
  })

  it('flags a conditional whose heredoc operand is text', () => {
    const D = '$' + '{'
    const read = (value: string) => {
      const parsed = {
        variable: { prod: [{}], pw: [{}] },
        resource: {
          [AwsResource.SecretsmanagerSecretVersion]: {
            s: [{ secret_string: value }],
          },
        },
      }
      return evaluate(
        [rule],
        normalize(
          parsed as never,
          'main.tf',
          '',
          buildScope([parsed as never]),
        ),
      ).violations
    }
    for (const value of [
      D + 'var.prod ? "p1" : <<EOT\np2\nEOT}',
      D + 'var.prod ? "p1" : <<-EOT\n    p2\n    EOT}',
      D + '(var.prod ? "p1" : <<EOT\np2\nEOT\n)}',
      D + '(var.prod ? <<EOT\np1\nEOT\n : "p2")}',
    ])
      expect(read(value)).toHaveLength(1)
    // A heredoc that interpolates a reference is not text.
    expect(
      read(D + 'var.prod ? "p1" : <<EOT\n' + D + 'var.pw}\nEOT}'),
    ).toHaveLength(0)
  })

  // 7c round 24, the user's decision: a conditional pluvian cannot decide,
  // one of whose branches is written in the file, may be hardcoded — never
  // a pass (it passed, and every comparison pluvian refused was a pass).
  describe('a conditional pluvian cannot decide', () => {
    const D = '$' + '{'
    const read = (value: string, prod: unknown[] = [{}]) => {
      const parsed = {
        variable: { prod, pw: [{}], c: [{}], acct: [{}] },
        resource: {
          [AwsResource.SecretsmanagerSecretVersion]: {
            s: [{ secret_string: value }],
          },
        },
      }
      const report = evaluate(
        [rule],
        normalize(
          parsed as never,
          'main.tf',
          '',
          buildScope([parsed as never]),
        ),
      )
      return report.violations.length > 0
        ? 'violation'
        : report.couldNotEvaluate.length > 0
          ? 'cannot'
          : 'pass'
    }

    it.each([
      ['a literal beside a variable', 'var.acct != "" ? "S3cret" : var.pw'],
      ['a literal second', 'var.prod ? var.pw : "S3cret"'],
      [
        'a literal beside a resource attribute',
        'var.prod ? "S3cret" : aws_secretsmanager_secret_version.x.secret_string',
      ],
      ['a nested literal', 'var.prod ? (var.c ? "p1" : var.pw) : var.pw'],
      ['a number', 'var.prod ? 1234 : var.pw'],
      // 7c gates round 24: a number with an exponent is a number written.
      ['a number with an exponent', 'var.prod ? 1e10 : var.pw'],
      ['a number with a capital exponent', 'var.prod ? 4E3 : var.pw'],
      ['text with an escape', 'var.prod ? "S3\\tcret" : var.pw'],
      ['a text heredoc', 'var.prod ? <<EOT\nS3cret\nEOT\n : var.pw'],
      [
        'a template of constants',
        'var.prod ? "pw-' + D + 'var.c ? "a" : "b"}" : var.pw',
      ],
      [
        'a template a splice of which may be a constant',
        'var.prod ? "pw-' + D + 'var.c ? "a" : var.pw}" : var.pw',
      ],
      ['a list holding one', 'var.prod ? ["S3cret"] : var.pw'],
    ])('%s is could-not-evaluate', (_, expr) => {
      expect(read(D + expr + '}')).toBe('cannot')
    })

    it.each([
      ['references only', 'var.prod ? var.c : var.pw'],
      ['null beside a reference', 'var.prod ? null : var.pw'],
      [
        'text built from a reference',
        'var.prod ? "x-' + D + 'var.c}" : var.pw',
      ],
      // 7c quality gate round 24 (F1): no operand is written in the file —
      // it was a violation (`main` passed it).
      ['null beside null', 'var.prod ? null : null'],
      ['nested nulls', 'var.prod ? null : (var.c ? null : null)'],
      ['a list of null beside null', 'var.prod ? [null] : null'],
    ])('%s passes', (_, expr) => {
      expect(read(D + expr + '}')).toBe('pass')
    })

    // Whatever it is when it is set, it is hardcoded (as on `main`).
    it('null beside a constant is a violation', () => {
      expect(read(D + 'var.prod ? null : "S3cret"}')).toBe('violation')
    })

    it('a conditional pluvian decides is the branch it takes', () => {
      const expr = D + 'var.prod ? "S3cret" : var.pw}'
      expect(read(expr, [{ default: true }])).toBe('violation')
      expect(read(expr, [{ default: false }])).toBe('pass')
      // A condition in parentheses is the same condition (7c round 24).
      const wrapped = D + '(var.prod) ? "S3cret" : var.pw}'
      expect(read(wrapped, [{ default: true }])).toBe('violation')
      expect(read(wrapped, [{ default: false }])).toBe('pass')
      const compared = D + '(var.acct == "a") ? "S3cret" : var.pw}'
      const acct = (v: string) => {
        const parsed = {
          variable: { acct: [{ default: v }], pw: [{}] },
          resource: {
            [AwsResource.SecretsmanagerSecretVersion]: {
              s: [{ secret_string: compared }],
            },
          },
        }
        return evaluate(
          [rule],
          normalize(
            parsed as never,
            'main.tf',
            '',
            buildScope([parsed as never]),
          ),
        ).violations.length
      }
      expect(acct('a')).toBe(1)
      expect(acct('b')).toBe(0)
    })

    // 7c round 23 (ROADMAP): a literal condition was never read, so the
    // conditional was undecided and passed.
    it.each([
      ['true ? "S3cret" : var.pw', 'violation'],
      ['false ? var.pw : "S3cret"', 'violation'],
      ['(true) ? "S3cret" : var.pw', 'violation'],
      ['false ? "S3cret" : var.pw', 'pass'],
      ['true ? var.pw : "S3cret"', 'pass'],
      // 7c gates round 24: a number with an exponent is the number chosen,
      // and a conditional in parentheses is that conditional.
      ['true ? 1e10 : var.pw', 'violation'],
      ['(true ? "S3cret" : var.pw)', 'violation'],
      ['((false ? var.pw : "S3cret"))', 'violation'],
      ['true ? (false ? "S3cret" : var.pw) : "x"', 'pass'],
    ])('a literal condition: %s is a %s', (expr, verdict) => {
      expect(read(D + expr + '}')).toBe(verdict)
    })

    // 7c security gate round 24, the user's decision (Q2): a branch naming a
    // value written in the file — a variable's default, a local, the
    // `for_each` element — is that value, read for each instance. It read as
    // a reference, and `denyLiteral` passed.
    describe('a branch naming a value written in the file', () => {
      const named = (
        value: string,
        block: Record<string, unknown> = {},
        asWritten = false,
      ): string[] => {
        const parsed = {
          variable: {
            pw: [{}],
            pw2: [{}],
            c: [{}],
            d: [{}],
            default_pw: [{ default: 'S3cret' }],
            nul: [{ default: null }],
          },
          locals: [
            {
              fallback: 'S3cret',
              k: 'a',
              alias: D + 'local.fallback}',
              n: 1234,
              maybe: D + 'var.d ? "x" : var.pw}',
              either: D + 'var.d ? "x" : "y"}',
              dir: '%{if true}S3cret%{endif}',
              dir_live: '%{if var.d}' + D + 'var.pw}%{endif}',
              ref: D + 'var.pw}',
              nul: null,
              res: D + 'aws_secretsmanager_secret.s.arn}',
              res_or_text: D + 'var.d ? aws_secretsmanager_secret.s.arn : "x"}',
              list: ['S3cret'],
              refs: [D + 'var.pw}'],
              // Nested past the 8 levels pluvian reads: unread.
              deep:
                D +
                Array.from({ length: 9 }, () => 'var.d ? (').join('') +
                '"S3cret"' +
                ') : var.pw'.repeat(9) +
                '}',
            },
          ],
          resource: {
            [AwsResource.SecretsmanagerSecretVersion]: {
              s: [
                {
                  ...block,
                  secret_string: asWritten ? value : D + value + '}',
                },
              ],
            },
          },
        }
        const report = evaluate(
          [rule],
          normalize(
            parsed as never,
            'main.tf',
            '',
            buildScope([parsed as never]),
          ),
        )
        const verdict = (r: { resource: string }) => r.resource
        return [
          ...report.violations.map((v) => 'violation ' + verdict(v)),
          ...report.couldNotEvaluate.map((u) => 'cannot ' + verdict(u)),
        ].sort()
      }
      const S = 'aws_secretsmanager_secret_version.s'

      it.each([
        ['a local holding text', 'var.pw != "" ? var.pw : local.fallback'],
        ['a variable’s default', 'var.c ? var.default_pw : var.pw'],
        ['second', 'var.c ? var.pw : var.default_pw'],
        ['in quotes', 'var.c ? "' + D + 'local.fallback}" : var.pw'],
        ['in parentheses', 'var.c ? (local.fallback) : var.pw'],
        ['a local naming one', 'var.c ? local.alias : var.pw'],
        ['a local holding a number', 'var.c ? local.n : var.pw'],
        ['a local that may be one', 'var.c ? local.maybe : var.pw'],
        ['a local that is one either way', 'var.c ? local.either : var.pw'],
        ['a local holding a directive of text', 'var.c ? local.dir : var.pw'],
        ['nested', 'var.c ? (var.d ? local.fallback : var.pw) : var.pw2'],
        [
          'beside a resource attribute',
          'var.c ? aws_secretsmanager_secret.s.arn : local.fallback',
        ],
        // What it holds names a resource: it may be that resource's value.
        [
          'a local naming a resource or text',
          'var.c ? local.res_or_text : "y"',
        ],
        ['a local holding a list of text', 'var.c ? local.list : var.pw'],
        // Read past what pluvian reads: hardcoded or not, unknown.
        [
          'a local nested past what pluvian reads',
          'var.c ? local.deep : var.pw',
        ],
      ])('%s is could-not-evaluate', (_, expr) => {
        expect(named(expr)).toEqual(['cannot ' + S])
      })

      it.each([
        ['both branches', 'var.c ? local.fallback : var.default_pw'],
        ['beside a constant', 'var.c ? local.fallback : "x"'],
        ['beside null', 'var.c ? local.fallback : null'],
        ['beside a local holding null', 'var.c ? local.nul : "x"'],
      ])('a constant %s is a violation', (_, expr) => {
        expect(named(expr)).toEqual(['violation ' + S])
      })

      // A decided conditional's branch is read the same way.
      it('a decided branch holding a list naming a local is a violation', () => {
        const parsed = {
          variable: { prod: [{ default: true }], pw: [{}] },
          locals: [{ fallback: 'S3cret' }],
          resource: {
            [AwsResource.SecretsmanagerSecretVersion]: {
              s: [
                { secret_string: D + 'var.prod ? [local.fallback] : var.pw}' },
              ],
            },
          },
        }
        const report = evaluate(
          [rule],
          normalize(
            parsed as never,
            'main.tf',
            '',
            buildScope([parsed as never]),
          ),
        )
        expect(report.violations).toHaveLength(1)
      })

      // A value cut short by the depth pluvian follows is not remembered
      // where more is left (`heldOperand`).
      it('a value read at the depth bound is read again where more is left', () => {
        const chain = Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [
            'a' + i,
            i === 0 ? 'S3cret' : D + 'local.a' + (i - 1) + '}',
          ]),
        )
        const parsed = {
          variable: { c: [{}], d: [{}], pw: [{}] },
          locals: [{ ...chain, h: D + 'var.d ? local.a6 : var.pw}' }],
          resource: {
            [AwsResource.SecretsmanagerSecretVersion]: {
              // Read first, from deep inside `local.h`.
              a_deep: [{ secret_string: D + 'var.c ? local.h : var.pw}' }],
              b_shallow: [{ secret_string: D + 'var.c ? local.a6 : var.pw}' }],
            },
          },
        }
        const report = evaluate(
          [rule],
          normalize(
            parsed as never,
            'main.tf',
            '',
            buildScope([parsed as never]),
          ),
        )
        expect(report.couldNotEvaluate.map((u) => u.resource)).toContain(
          'aws_secretsmanager_secret_version.b_shallow',
        )
      })

      it.each([
        ['a variable with no default', 'var.c ? var.pw2 : var.pw'],
        ['a local holding a reference', 'var.c ? local.ref : var.pw'],
        ['a local holding null', 'var.c ? local.nul : var.pw'],
        ['a variable defaulting to null', 'var.c ? var.nul : var.pw'],
        ['a local naming a resource', 'var.c ? local.res : var.pw'],
        ['a local no file declares', 'var.c ? local.missing : var.pw'],
        ['a local holding a live directive', 'var.c ? local.dir_live : var.pw'],
        ['a local holding a list of references', 'var.c ? local.refs : var.pw'],
      ])('%s passes', (_, expr) => {
        expect(named(expr)).toEqual([])
      })

      it('each.value is read for each instance', () => {
        const forEach = { a: 'S3cret', b: D + 'var.pw}' }
        expect(
          named('var.c ? each.value : var.pw', { for_each: forEach }),
        ).toEqual(['cannot ' + S + '[a]'])
        expect(
          named('var.c ? each.key : var.pw', { for_each: forEach }),
        ).toEqual(['cannot ' + S + '[a]', 'cannot ' + S + '[b]'])
      })

      it('count.index is a number written in the file', () => {
        expect(named('var.c ? count.index : var.pw', { count: 2 })).toEqual([
          'cannot ' + S + '[0]',
          'cannot ' + S + '[1]',
        ])
      })

      // 7c quality gate round 25: an element whose text names `each.value`
      // in every branch (invalid Terraform, read all the same) was read again
      // for each — 2^depth reads, 6 s at depth 6, 92 s at depth 7.
      it('an element naming itself in every branch is read once a level', () => {
        const tree = (d: number): string =>
          d === 0 ? 'each.value' : `(var.c ? ${tree(d - 1)} : ${tree(d - 1)})`
        const start = performance.now()
        named('var.c ? each.value : var.pw', {
          for_each: { k: D + tree(6) + '}' },
        })
        expect(performance.now() - start).toBeLessThan(1000)
      })

      // 7c gates round 25: keys that evaluate alike are one instance whose
      // value is either entry's — each read for what it names. Read as text
      // alone, a local holding a constant passed, where `main` flagged it.
      it('keys that evaluate alike: either value, read for what it names', () => {
        const k = D + 'local.k}'
        expect(
          named('each.value', {
            for_each: { [k]: D + 'var.pw}', a: D + 'local.fallback}' },
          }),
        ).toEqual(['cannot ' + S + '[a]'])
        expect(
          named('each.value', {
            for_each: { [k]: D + 'var.pw}', a: D + 'var.default_pw}' },
          }),
        ).toEqual(['cannot ' + S + '[a]'])
        expect(
          named('each.value', {
            for_each: { [k]: D + 'var.pw}', a: D + 'var.pw2}' },
          }),
        ).toEqual([])
        // An object holding one names it too.
        expect(
          named('each.value.p', {
            for_each: {
              [k]: { p: D + 'var.pw}' },
              a: { p: D + 'local.fallback}' },
            },
          }),
        ).toEqual(['cannot ' + S + '[a]'])
      })

      // A splice read only in part leaves the text read only in part.
      it('text splicing a value read only in part is read only in part', () => {
        const part =
          D +
          'var.d ? "x" : ' +
          Array.from({ length: 9 }, () => '(var.d ? ').join('') +
          'var.pw' +
          ' : var.pw)'.repeat(9) +
          '}'
        const parsed = {
          variable: { d: [{}], pw: [{}] },
          locals: [{ part }],
          resource: {
            [AwsResource.SecretsmanagerSecretVersion]: {
              s: [{ secret_string: 'pre-' + D + 'local.part}' }],
            },
          },
        }
        const [r] = normalize(
          parsed as never,
          'main.tf',
          '',
          buildScope([parsed as never]),
        )
        expect(r!.attributes['secret_string']).toMatchObject({
          kind: 'unresolved',
          candidates: { unread: true, constant: true },
        })
      })

      // What a list holds is read for each depth asked: an answer cut short
      // at one depth is not another's (`heldConstants`).
      it('a list read at one depth is read again at another', () => {
        let inner: unknown = 'S3cret'
        for (let i = 0; i < 8; i++) inner = [inner]
        expect(mayHoldConstant([inner])).toBe(false)
        expect(mayHoldConstant(inner)).toBe(true)
      })

      // …and spliced into text it may be that constant too: read as a
      // reference, the template passed (round 25, where `main` flagged it).
      it.each([
        [
          'the value keys that evaluate alike hold',
          'pre-' + D + 'each.value}',
          { for_each: { a: D + 'var.pw}', [D + 'local.k}']: 'S3cret' } },
          ['cannot ' + S + '[a]'],
        ],
        [
          'a field of it',
          D + 'each.value.p}!',
          {
            for_each: { a: { p: D + 'var.pw}' }, [D + 'local.k}']: { p: 'x' } },
          },
          ['cannot ' + S + '[a]'],
        ],
        [
          'a local that may be one',
          'pre-' + D + 'local.maybe}',
          {},
          ['cannot ' + S],
        ],
        ['a reference', 'pre-' + D + 'var.pw}', {}, []],
        ['a local holding a reference', 'pre-' + D + 'local.ref}', {}, []],
      ])('text splicing %s', (_, raw, block, expected) => {
        expect(named(raw, block, true)).toEqual(expected)
      })
    })
  })

  it('a directive with a live reference is not hardcoded', () => {
    const r = secret({
      kind: 'unresolved',
      expr: '%{if var.prod}${var.a}%{else}${var.b}%{endif}',
    })
    expect(evaluate([rule], [r]).violations).toHaveLength(0)
  })

  it('flags a hardcoded cluster master_password', () => {
    const clusterRule: Rule = {
      id: 'no-hardcoded-master-password',
      target: {
        kind: 'resource',
        types: [AwsResource.RdsCluster, AwsResource.RedshiftCluster],
      },
      conditions: [
        { kind: 'denyLiteral', attrs: [AwsAttribute.MasterPassword] },
      ],
      effect: Effect.Block,
      message: 'master_password must be a reference',
    }
    const cluster: NormalizedResource = {
      type: AwsResource.RdsCluster,
      name: 'main',
      file: 'main.tf',
      line: 1,
      ingress: [],
      tags: { kind: 'resolved', keys: [] },
      attributes: { master_password: { kind: 'literal', value: 'p' } },
    }
    expect(evaluate([clusterRule], [cluster]).violations).toHaveLength(1)
  })
})
