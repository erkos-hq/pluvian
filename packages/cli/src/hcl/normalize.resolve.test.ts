import { describe, it, expect } from 'vitest'
import { normalize, buildScope, resolveLiteral, settledIn } from './normalize'

const raw = `resource "aws_security_group" "sg" {}`

function root(extra: Record<string, unknown>) {
  return {
    variable: {
      admin_cidr: [{ default: '0.0.0.0/0', type: '${string}' }],
      no_default: [{ type: '${string}' }],
    },
    locals: [{ chained: '${var.admin_cidr}' }],
    resource: {
      aws_security_group: {
        sg: [{ ingress: [{ from_port: 22, to_port: 22, ...extra }] }],
      },
    },
  }
}

const cidrOf = (parsed: ReturnType<typeof root>) => {
  const scope = buildScope([parsed])
  const sg = normalize(parsed, 'main.tf', raw, scope).find(
    (r) => r.name === 'sg',
  )
  return sg?.ingress[0]?.cidrBlocks[0]
}

describe('normalize — var/local resolution', () => {
  it('resolves a sole var reference to its default literal', () => {
    expect(cidrOf(root({ cidr_blocks: ['${var.admin_cidr}'] }))).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })

  it('resolves a local that chains to a var', () => {
    expect(cidrOf(root({ cidr_blocks: ['${local.chained}'] }))).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })

  // 7c gates round 24: a number with an exponent is a number; chosen beside
  // text it is the text Terraform writes for it.
  it.each([
    ['var.b ? 1e10 : "x"', '10000000000'],
    ['var.b ? 4E3 : 5', 4000],
    ['true ? 1.5e3 : "x"', '1500'],
  ])('a number with an exponent: %s is %j', (expr, expected) => {
    const scope = buildScope([
      { variable: { b: [{ default: true }] } } as never,
    ])
    expect(resolveLiteral('$' + '{' + expr + '}', scope)).toBe(expected)
  })

  it('leaves a var without a default unresolved', () => {
    expect(cidrOf(root({ cidr_blocks: ['${var.no_default}'] }))).toEqual({
      kind: 'unresolved',
      expr: '${var.no_default}',
    })
  })

  it('leaves an unknown reference unresolved', () => {
    expect(cidrOf(root({ cidr_blocks: ['${var.missing}'] }))).toEqual({
      kind: 'unresolved',
      expr: '${var.missing}',
    })
  })

  describe('compound interpolation — prefix${sole_ref}suffix (ROADMAP #5)', () => {
    it('resolves a prefix + sole var ref to a concatenated literal', () => {
      expect(
        cidrOf(root({ cidr_blocks: ['prefix-${var.admin_cidr}'] })),
      ).toEqual({
        kind: 'literal',
        value: 'prefix-0.0.0.0/0',
      })
    })

    it('resolves a suffix-only compound interpolation', () => {
      expect(
        cidrOf(root({ cidr_blocks: ['${var.admin_cidr}-suffix'] })),
      ).toEqual({
        kind: 'literal',
        value: '0.0.0.0/0-suffix',
      })
    })

    it('resolves prefix + suffix around a sole var ref', () => {
      expect(
        cidrOf(root({ cidr_blocks: ['pre-${var.admin_cidr}-suf'] })),
      ).toEqual({
        kind: 'literal',
        value: 'pre-0.0.0.0/0-suf',
      })
    })

    it('resolves through a local chain inside a compound interpolation', () => {
      expect(
        cidrOf(root({ cidr_blocks: ['serviceAccount:${local.chained}'] })),
      ).toEqual({
        kind: 'literal',
        value: 'serviceAccount:0.0.0.0/0',
      })
    })

    it('resolves a number-typed default into the concatenated string', () => {
      const parsed = {
        variable: { port: [{ default: 22 }] },
        resource: {
          aws_security_group: {
            sg: [
              {
                ingress: [
                  { from_port: 22, to_port: 22, cidr_blocks: [':${var.port}'] },
                ],
              },
            ],
          },
        },
      }
      const scope = buildScope([parsed as never])
      const sg = normalize(parsed as never, 'main.tf', raw, scope).find(
        (r) => r.name === 'sg',
      )
      expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
        kind: 'literal',
        value: ':22',
      })
    })

    it('leaves a compound interpolation unresolved when the ref has no default', () => {
      expect(
        cidrOf(root({ cidr_blocks: ['prefix-${var.no_default}'] })),
      ).toEqual({
        kind: 'unresolved',
        expr: 'prefix-${var.no_default}',
      })
    })

    it('leaves a compound interpolation unresolved for an unknown ref', () => {
      expect(cidrOf(root({ cidr_blocks: ['prefix-${var.missing}'] }))).toEqual({
        kind: 'unresolved',
        expr: 'prefix-${var.missing}',
      })
    })

    it('leaves a multi-interpolation string unresolved (conservative)', () => {
      expect(
        cidrOf(
          root({ cidr_blocks: ['pre-${var.admin_cidr}-${var.no_default}'] }),
        ),
      ).toEqual({
        kind: 'unresolved',
        expr: 'pre-${var.admin_cidr}-${var.no_default}',
      })
    })

    it('leaves a compound interpolation unresolved when the inner expr is not a sole ref', () => {
      // Compound inner (a ternary) — tryEvalTernary/Concat both refuse; the
      // whole expr stays unresolved honestly. Either branch is text written
      // in the file, so the whole is too (7c gates round 25).
      expect(
        cidrOf(root({ cidr_blocks: ['prefix-${var.x == "y" ? "a" : "b"}'] })),
      ).toEqual({
        kind: 'unresolved',
        expr: 'prefix-${var.x == "y" ? "a" : "b"}',
        candidates: { refs: [], open: false, constant: true },
      })
    })

    it('leaves a resource-attribute compound interpolation unresolved', () => {
      // The GKE-module pattern: `member = "serviceAccount:${google_sa.x.email}"`.
      // The ref is NOT a var/local/each — the resolver cannot follow it. The
      // string stays unresolved (the engine's denyValue compound-literal rule
      // turns this into a definite PASS — see evaluate denyValue tests).
      // `refAtBottom` still surfaces the bottom resource ref for association
      // linking, but the value itself is unresolved.
      expect(
        cidrOf(
          root({
            cidr_blocks: ['serviceAccount:${google_service_account.x.email}'],
          }),
        ),
      ).toEqual({
        kind: 'unresolved',
        expr: 'serviceAccount:${google_service_account.x.email}',
        resolvedRef: { type: 'google_service_account', name: 'x' },
      })
    })
  })
})

// The unknown module argument is itself a `var` ref: its name is never bound.
describe('buildScope — the reserved unknown-argument name', () => {
  it('a variable declared with that name is not bound', () => {
    const scope = buildScope([
      {
        variable: {
          __pluvian_unknown_module_argument__: [{ default: true }],
          ok: [{ default: 1 }],
        },
      } as never,
    ])
    expect(scope.has('var.__pluvian_unknown_module_argument__')).toBe(false)
    expect(scope.get('var.ok')).toBe(1)
  })

  // 7c security gate round 24: the unknown that may be a constant is a
  // reserved name too — declared, it would give every such unknown a value.
  it('nor is one declared with the name of the unknown that may be a constant', () => {
    const parsed = {
      variable: {
        __pluvian_unknown_may_be_constant__: [{ default: 'x' }],
        env: [{ default: 'prod' }],
      },
      resource: {
        aws_db_instance: {
          d: [
            {
              for_each: { ['$' + '{var.env}']: 'S3cretA', prod: 'S3cretB' },
              password: '$' + '{each.value}',
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed as never])
    expect(scope.has('var.__pluvian_unknown_may_be_constant__')).toBe(false)
    const [d] = normalize(parsed as never, 'main.tf', '', scope)
    expect(d?.attributes.password).toMatchObject({
      kind: 'unresolved',
      candidates: { constant: true },
    })
  })
})

// 7c security gate round 10: Terraform converts a variable's value to its
// declared type — `"080"` for a `number` is 80, whose key is "80".
describe('buildScope — a default is converted to its declared type', () => {
  const D = '$' + '{'
  const scopeOf = (type: string, value: unknown) =>
    buildScope([
      { variable: { v: [{ type: D + type + '}', default: value }] } } as never,
    ]).get('var.v')

  it.each([
    ['number', '080', 80],
    ['number', '1.0', 1],
    ['number', '-2.50', -2.5],
    ['number', '1e3', 1000],
    ['number', '0.000', 0],
    ['number', 8080, 8080],
    ['bool', 'true', true],
    ['bool', 'false', false],
    ['bool', '1', true],
    ['bool', '0', false],
    ['list(number)', ['080', '1'], [80, 1]],
    ['set(number)', ['1.0'], [1]],
    ['map(number)', { a: '080' }, { a: 80 }],
    ['map( number )', { a: '080' }, { a: 80 }],
    ['list(number)', null, null],
    ['map(number)', ['080'], ['080']],
    ['string', '080', '080'],
    ['string', 80, '80'],
    ['string', 0.5, '0.5'],
    ['string', true, 'true'],
    ['string', false, 'false'],
    ['list(string)', [80, true, 'x'], ['80', 'true', 'x']],
    ['list(list(number))', [['080']], [[80]]],
    ['map(list(number))', { a: ['080'] }, { a: [80] }],
    ['list(map(bool))', [{ a: '1' }], [{ a: true }]],
    ['any', '080', '080'],
    ['object({ n = number })', { n: '080' }, { n: '080' }],
  ])('%s holding %j is %j', (type, value, expected) => {
    expect(scopeOf(type, value)).toEqual(expected)
  })

  it.each([
    ['number', 'eighty'],
    ['number', ' 1'],
    ['bool', 'yes'],
    ['bool', 'True'],
    // 7c test gate round 17: text that looks like a number is kept only for
    // a `number` variable; Terraform refuses it as a bool.
    ['bool', '2'],
    ['bool', '-1'],
    ['bool', '.5'],
  ])('%s holding %j is unknown', (type, value) => {
    const scope = buildScope([
      {
        variable: { v: [{ type: D + type + '}', default: value }] },
        resource: { aws_lb_listener: { l: [{ port: D + 'var.v}' }] } },
      } as never,
    ])
    const [l] = normalize(
      {
        resource: { aws_lb_listener: { l: [{ port: D + 'var.v}' }] } },
      } as never,
      'main.tf',
      '',
      scope,
    )
    expect(l?.attributes.port?.kind).toBe('unresolved')
  })

  // 7c gates round 15: unknown hid a constant from `denyLiteral`, which
  // `main` (no conversion) flagged. A text check finds no text in it.
  it.each([[12345678901234567890], [1e21], [1e-7], [-0]])(
    'a string variable holding %j, which pluvian cannot write, keeps the number',
    (value) => {
      expect(scopeOf('string', value)).toBe(value)
    },
  )

  // 7c gates round 16: unknown hid a constant from `denyLiteral` (a
  // `password = "svc-${var.pin}"` that `main` flagged). Number text pluvian
  // cannot read exactly stays as written, as on `main`; a check that needs
  // the number cannot read it either.
  it.each([
    '0x10',
    '1_000',
    '+1',
    '-0',
    '4111111111111111',
    '123456789012345678',
    '0.10000000000000001',
    '1e21',
    '1e-7',
    '1e400',
    '1e-400',
    '.5',
    '-.5',
  ])(
    'a number variable holding %j, which pluvian cannot read exactly, keeps the text',
    (value) => {
      expect(scopeOf('number', value)).toBe(value)
    },
  )

  it('a template is left for the resolver', () => {
    expect(scopeOf('number', D + 'local.p}')).toBe(D + 'local.p}')
  })
})

// 7c gates round 26: hcl2json writes a conditional in a template, or in a
// map key, as a directive — `"${var.c ? each.key : "S3cret"}"` as
// `%{if var.c}…%{else}S3cret%{endif}`. One with no live interpolation is
// text whichever branch runs (`denyLiteral` reads it so), and one pluvian
// cannot read to its end may be: read as neither, a key that may be a
// constant was the plain unknown at the next call, and `denyLiteral` passed.
describe('settledIn — a directive', () => {
  const D = '$' + '{'
  const P = '%' + '{'
  const scope = buildScope([{ variable: { c: [{}], pw: [{}] } }])
  const maybe = (raw: string): boolean => settledIn(raw, scope).mayBeConstant

  it('with no live interpolation may be a constant', () => {
    expect(maybe(P + 'if var.c}one' + P + 'else}S3cret' + P + 'endif}')).toBe(
      true,
    )
    expect(maybe('x-' + P + 'if var.c}a' + P + 'endif}')).toBe(true)
  })

  it('one pluvian cannot read to its end may be a constant', () => {
    expect(maybe(P + 'if var.c')).toBe(true)
    expect(maybe('x-' + D + 'var.pw')).toBe(true)
  })

  it('splicing a reference is no constant of its own', () => {
    expect(maybe(P + 'if var.c}' + D + 'var.pw}' + P + 'endif}')).toBe(false)
  })
})
