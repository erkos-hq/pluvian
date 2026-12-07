import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import type { Condition, Rule } from '../spec/rule'
import { buildScope, normalize } from '../hcl/normalize'
import type { NormalizedResource, NormalizedValue } from '../hcl/model'
import { AwsAttribute, AwsResource, Cidr, Effect, Port } from '../vocabulary'

// 7c security gate round 11: a provider converts text to the bool or number
// its attribute takes, so `publicly_accessible = "true"` is public — and
// since a `string` variable holds `true` as the text "true" (quality gate
// round 11), a check that could not read the text passed where main had kept
// the bool and found it. Terraform converts "true"/"1" and "false"/"0" to a
// bool, and decimal text to a number.

const parsed = (
  type: string,
  attrs: Record<string, unknown>,
  variables: Record<string, unknown> = {},
) => ({
  variable: Object.fromEntries(
    Object.entries(variables).map(([k, v]) => [k, [v]]),
  ),
  resource: { [type]: { x: [attrs] } },
})

const resources = (
  type: string,
  attrs: Record<string, unknown>,
  variables?: Record<string, unknown>,
) => {
  const p = parsed(type, attrs, variables)
  return normalize(p as never, 'main.tf', '', buildScope([p as never]))
}

const ruleOf = (type: AwsResource, condition: Condition): Rule => ({
  id: 'r',
  target: { kind: 'resource', types: [type] },
  conditions: [condition],
  effect: Effect.Block,
  message: 'm',
})

const verdict = (report: ReturnType<typeof evaluate>) =>
  report.violations.length > 0
    ? 'violation'
    : report.couldNotEvaluate.length > 0
      ? 'cannot'
      : report.passed > 0
        ? 'pass'
        : 'none'

const db = (attrs: Record<string, unknown>, vars?: Record<string, unknown>) =>
  resources(
    AwsResource.DbInstance,
    { instance_class: 'db.t3.micro', ...attrs },
    vars,
  )
const dbRule = (condition: Condition) =>
  ruleOf(AwsResource.DbInstance, condition)
const pub = AwsAttribute.PubliclyAccessible

describe('a bool attribute written as text', () => {
  const deny = dbRule({ kind: 'denyWhenTrue', attrs: [pub] })
  const mustTrue = dbRule({ kind: 'mustBeTrue', attrs: [pub] })
  const mustFalse = dbRule({ kind: 'mustBeFalse', attrs: [pub] })

  it.each([
    ['true', 'violation', 'pass', 'violation'],
    ['1', 'violation', 'pass', 'violation'],
    ['false', 'pass', 'violation', 'pass'],
    ['0', 'pass', 'violation', 'pass'],
  ])(
    '"%s" is the bool the provider converts it to',
    (text, denied, mustBeTrue, mustBeFalse) => {
      const at = db({ [pub]: text })
      expect(verdict(evaluate([deny], at))).toBe(denied)
      expect(verdict(evaluate([mustTrue], at))).toBe(mustBeTrue)
      expect(verdict(evaluate([mustFalse], at))).toBe(mustBeFalse)
    },
  )

  it('read from a string variable holding a bool, is still the bool', () => {
    const at = db(
      { [pub]: '$' + '{var.p}' },
      { p: { type: '$' + '{string}', default: true } },
    )
    expect(verdict(evaluate([deny], at))).toBe('violation')
  })
})

describe('a number attribute written as text', () => {
  const retention = AwsAttribute.BackupRetentionPeriod
  const atLeast = dbRule({ kind: 'mustBeAtLeast', attr: retention, min: 7 })
  const atMost = dbRule({ kind: 'mustBeAtMost', attr: retention, max: 35 })

  it.each([
    ['7', 'pass', 'pass'],
    ['35.0', 'pass', 'pass'],
    ['3', 'violation', 'pass'],
    ['36', 'pass', 'violation'],
  ])('"%s" is the number', (text, least, most) => {
    const at = db({ [retention]: text })
    expect(verdict(evaluate([atLeast], at))).toBe(least)
    expect(verdict(evaluate([atMost], at))).toBe(most)
  })

  it.each(['6.9999999999999999999', '0x10', '+40'])(
    '"%s", number text pluvian does not read exactly, is not known',
    (text) => {
      const at = db({ [retention]: text })
      expect(verdict(evaluate([atLeast], at))).toBe('cannot')
      expect(verdict(evaluate([atMost], at))).toBe('cannot')
    },
  )

  it('read from a string variable holding a number, is still the number', () => {
    const at = db(
      { [retention]: '$' + '{var.days}' },
      { days: { type: '$' + '{string}', default: 30 } },
    )
    expect(verdict(evaluate([atLeast], at))).toBe('pass')
    expect(verdict(evaluate([atMost], at))).toBe('pass')
  })

  it('in a port range, opens that port', () => {
    const ssh = ruleOf(AwsResource.SecurityGroup, {
      kind: 'denyIngress',
      ports: [Port.SSH],
      from: [Cidr.Internet],
    })
    const sg = (from: string, to: string) =>
      resources(AwsResource.SecurityGroup, {
        ingress: [
          {
            from_port: from,
            to_port: to,
            protocol: 'tcp',
            cidr_blocks: ['0.0.0.0/0'],
          },
        ],
      })
    expect(verdict(evaluate([ssh], sg('22', '22')))).toBe('violation')
    expect(verdict(evaluate([ssh], sg('20', '30')))).toBe('violation')
    expect(verdict(evaluate([ssh], sg('80', '80')))).toBe('pass')
    expect(verdict(evaluate([ssh], sg('0x16', '22')))).toBe('cannot')
  })
})

describe('a network ACL rule whose egress is written as text', () => {
  const ssh = ruleOf(AwsResource.NetworkAclRule, {
    kind: 'denyIngress',
    ports: [Port.SSH],
    from: [Cidr.Internet],
  })
  const rule = (egress: string) =>
    resources(AwsResource.NetworkAclRule, {
      network_acl_id: 'acl',
      rule_number: 100,
      egress,
      protocol: 'tcp',
      rule_action: 'allow',
      cidr_block: '0.0.0.0/0',
      from_port: 22,
      to_port: 22,
    })

  it.each([
    ['true', 'pass'],
    ['1', 'pass'],
    ['false', 'violation'],
    ['0', 'violation'],
  ])('"%s" is the direction the provider reads', (egress, expected) => {
    expect(verdict(evaluate([ssh], rule(egress)))).toBe(expected)
  })
})

// 7c gates round 12: the list checks compared items as they were held, so a
// number item (a variable's `[22]`, now read as a list since 7c) never
// equalled the spec's "22" — a silent pass for `listContains`.
describe('a list item that is a number or bool', () => {
  const ports = 'allowed_ports' as AwsAttribute
  const at = (held: unknown[]) =>
    db({ [ports]: '$' + '{var.ports}' }, { ports: { default: held } })

  it('is the text the spec names, for listContains', () => {
    const rule = dbRule({ kind: 'listContains', attr: ports, values: ['22'] })
    expect(verdict(evaluate([rule], at([22])))).toBe('violation')
    expect(verdict(evaluate([rule], at([80])))).toBe('pass')
  })

  it('is the text the spec names, for listMustInclude', () => {
    const rule = dbRule({
      kind: 'listMustInclude',
      attr: ports,
      values: ['443', 'true'],
    })
    expect(verdict(evaluate([rule], at([443, true])))).toBe('pass')
    expect(verdict(evaluate([rule], at([443])))).toBe('violation')
  })
})

// 7c gates round 12: Terraform converts a condition's text to the bool it
// needs, so `var.public ? … : …` with a `string` variable holding true
// takes the true branch.
describe('a conditional over a string variable holding a bool', () => {
  const deny = dbRule({ kind: 'denyWhenTrue', attrs: [pub] })
  const pick = (held: unknown) =>
    db(
      { [pub]: '$' + '{var.public ? true : false}' },
      { public: { type: '$' + '{string}', default: held } },
    )

  it.each([
    [true, 'violation'],
    [false, 'pass'],
  ])('holding %s, takes that branch', (held, expected) => {
    expect(verdict(evaluate([deny], pick(held)))).toBe(expected)
  })
})

// 7c test gate round 12: the readings of text a provider would refuse, and
// of a value of the wrong type, pinned so a change to them is deliberate.
// Terraform rejects each at plan, so none of them deploys.
describe('a value a provider would refuse for the attribute', () => {
  const retention = AwsAttribute.BackupRetentionPeriod
  const atLeast = dbRule({ kind: 'mustBeAtLeast', attr: retention, min: 7 })

  it.each(['seven', '', ' 30', 'Inf'])(
    'text "%s" that is no number is below a bound',
    (text) => {
      expect(verdict(evaluate([atLeast], db({ [retention]: text })))).toBe(
        'violation',
      )
    },
  )

  it('a bool is no number', () => {
    expect(verdict(evaluate([atLeast], db({ [retention]: true })))).toBe(
      'violation',
    )
  })

  it.each([
    [1, 'pass', 'violation', 'violation'],
    [0, 'pass', 'violation', 'violation'],
  ])('the number %s is no bool', (value, denied, mustBeTrue, mustBeFalse) => {
    const at = db({ [pub]: value })
    expect(
      verdict(evaluate([dbRule({ kind: 'denyWhenTrue', attrs: [pub] })], at)),
    ).toBe(denied)
    expect(
      verdict(evaluate([dbRule({ kind: 'mustBeTrue', attrs: [pub] })], at)),
    ).toBe(mustBeTrue)
    expect(
      verdict(evaluate([dbRule({ kind: 'mustBeFalse', attrs: [pub] })], at)),
    ).toBe(mustBeFalse)
  })

  it('text that is no number in a port range is could-not-evaluate', () => {
    const ssh = ruleOf(AwsResource.SecurityGroup, {
      kind: 'denyIngress',
      ports: [Port.SSH],
      from: [Cidr.Internet],
    })
    const sg = resources(AwsResource.SecurityGroup, {
      ingress: [
        {
          from_port: 'ssh',
          to_port: 22,
          protocol: 'tcp',
          cidr_blocks: ['0.0.0.0/0'],
        },
      ],
    })
    expect(verdict(evaluate([ssh], sg))).toBe('cannot')
  })
})

// 7c security gate round 13: a value is compared as the text Terraform
// gives it. `String()` gave JavaScript's text — `1e+21`, `-0` as "0", a
// nested list joined with commas — and threw on an object with a
// `toString` key, aborting the whole run. What has no such text (a list, an
// object, a number Terraform prints otherwise) is could-not-evaluate.
describe('a value compared as text', () => {
  // An object reaches the engine at runtime (hcl2json), though the model's
  // type has no room for one.
  const lit = (value: unknown): NormalizedValue => ({
    kind: 'literal',
    value: value as never,
  })
  const listener = (
    attrs: Record<string, unknown>,
    lists: Record<string, unknown[]> = {},
  ): NormalizedResource => ({
    type: AwsResource.LbListener,
    name: 'l',
    file: 'main.tf',
    line: 1,
    ingress: [],
    tags: { kind: 'resolved', keys: [] },
    attributes: Object.fromEntries(
      Object.entries(attrs).map(([k, v]) => [k, lit(v)]),
    ),
    lists: Object.fromEntries(
      Object.entries(lists).map(([k, items]) => [
        k,
        { kind: 'resolved' as const, items: items.map(lit) },
      ]),
    ),
  })
  const on = (condition: Condition) => ruleOf(AwsResource.LbListener, condition)
  const proto = AwsAttribute.Protocol
  const object = { toString: 'x' }
  // Wrapped: it.each spreads an array argument.
  const noText = [object, ['a', 'b'], 1e21, -0, 1e-7].map((v) => [v])

  it.each(noText)('%j has no text: listContains cannot say', (item) => {
    const contains = on({ kind: 'listContains', attr: proto, values: ['x'] })
    expect(
      verdict(evaluate([contains], [listener({}, { [proto]: [item] })])),
    ).toBe('cannot')
    expect(
      verdict(evaluate([contains], [listener({}, { [proto]: [item, 'x'] })])),
    ).toBe('violation')
  })

  it.each(noText)('%j has no text: listMustInclude cannot say', (item) => {
    const include = on({ kind: 'listMustInclude', attr: proto, values: ['x'] })
    expect(
      verdict(evaluate([include], [listener({}, { [proto]: [item] })])),
    ).toBe('cannot')
    expect(
      verdict(evaluate([include], [listener({}, { [proto]: [item, 'x'] })])),
    ).toBe('pass')
  })

  it.each(noText)(
    '%j has no text: denyValue over a list cannot say',
    (item) => {
      const deny = on({ kind: 'denyValue', attr: proto, values: ['HTTP'] })
      expect(
        verdict(evaluate([deny], [listener({}, { [proto]: [item] })])),
      ).toBe('cannot')
      expect(
        verdict(evaluate([deny], [listener({}, { [proto]: [item, 'HTTP'] })])),
      ).toBe('violation')
    },
  )

  it.each(noText)('%j has no text: the scalar checks cannot say', (value) => {
    for (const condition of [
      { kind: 'mustEqual', attr: proto, value: 'HTTPS' },
      { kind: 'mustBeOneOf', attr: proto, values: ['HTTPS'] },
      { kind: 'denyValue', attr: proto, values: ['HTTP'] },
      { kind: 'denyPlaintextListener' },
    ] as Condition[])
      expect(
        verdict(evaluate([on(condition)], [listener({ [proto]: value })])),
      ).toBe('cannot')
  })

  it('null is no value, as before', () => {
    const at = listener({ [proto]: null })
    expect(
      verdict(
        evaluate(
          [on({ kind: 'denyValue', attr: proto, values: ['HTTP'] })],
          [at],
        ),
      ),
    ).toBe('pass')
    expect(
      verdict(
        evaluate(
          [on({ kind: 'mustEqual', attr: proto, value: 'HTTPS' })],
          [at],
        ),
      ),
    ).toBe('violation')
  })

  it('a number a spec names is its text', () => {
    // The DSL types values as strings; jiti does not type-check a spec.
    const contains = on({
      kind: 'listContains',
      attr: proto,
      values: [22] as never,
    })
    const include = on({
      kind: 'listMustInclude',
      attr: proto,
      values: [22] as never,
    })
    const at = [listener({}, { [proto]: [22] })]
    expect(verdict(evaluate([contains], at))).toBe('violation')
    expect(verdict(evaluate([include], at))).toBe('pass')
  })

  // 7c test gate round 15: the list path of `denyValue` too.
  it.each([[22], ['22']])(
    'a number a spec names matches the list item %j in denyValue',
    (item) => {
      const deny = on({ kind: 'denyValue', attr: proto, values: [22] as never })
      expect(
        verdict(evaluate([deny], [listener({}, { [proto]: [item] })])),
      ).toBe('violation')
    },
  )

  // 7c security gate round 14: round 13 read the spec's numbers as text in
  // the list checks only, so `denyValue(attr, 22)` never matched `22`.
  it.each([[22], ['22']])(
    'a number a spec names matches the scalar %j in every scalar check',
    (value) => {
      const at = [listener({ [proto]: value })]
      const deny = on({ kind: 'denyValue', attr: proto, values: [22] as never })
      const equal = on({ kind: 'mustEqual', attr: proto, value: 22 as never })
      const oneOf = on({
        kind: 'mustBeOneOf',
        attr: proto,
        values: [22] as never,
      })
      expect(verdict(evaluate([deny], at))).toBe('violation')
      expect(verdict(evaluate([equal], at))).toBe('pass')
      expect(verdict(evaluate([oneOf], at))).toBe('pass')
    },
  )
})

// 7c quality gate round 14: a number written into text took JavaScript's
// spelling (`"p-${var.n}"` with 1e21 → "p-1e+21"), where Terraform writes
// every digit. A number with no Terraform text leaves the text unknown.
describe('a number written into text', () => {
  const policy = (n: unknown) =>
    resources(
      AwsResource.LbListener,
      { ssl_policy: 'p-$' + '{var.n}' },
      { n: { default: n } },
    )[0]?.attributes.ssl_policy

  it.each([
    [10, 'p-10'],
    [0.5, 'p-0.5'],
    [true, 'p-true'],
  ])('%j is written as Terraform writes it', (n, text) => {
    expect(policy(n)).toEqual({ kind: 'literal', value: text })
  })

  // 7c gates round 16: round 14 left text with a number pluvian cannot write
  // unresolved, and round 15's constant marker was lost through a module
  // argument, a local and an enclosing template — `denyLiteral` passed a
  // hardcoded password `main` flagged. It is a literal again, in
  // JavaScript's text, as on `main` (ROADMAP: a number pluvian cannot write).
  it.each([[1e21], [1e-7]])("%j keeps JavaScript's text, as on main", (n) => {
    expect(policy(n)).toEqual({ kind: 'literal', value: 'p-' + String(n) })
  })
})

describe('a constant written into text is hardcoded', () => {
  const password = AwsAttribute.Password
  const db = (attrs: Record<string, unknown>, extra: object = {}) => {
    const p = {
      ...extra,
      resource: {
        [AwsResource.DbInstance]: { x: [{ instance_class: 'm', ...attrs }] },
      },
    }
    return normalize(p as never, 'main.tf', '', buildScope([p as never]))
  }
  const literal = dbRule({ kind: 'denyLiteral', attrs: [password] })
  const D = '$' + '{'
  const numbers = [12345, 1234567890123456, 1e21, 1e-7, -0].map((n) => [n])

  it.each(numbers)('%j, directly or through a local or a template', (n) => {
    const locals = { locals: [{ n, p: 'pw-' + D + 'local.n}' }] }
    for (const value of [
      'pw-' + D + 'local.n}',
      D + 'local.p}',
      'x' + D + 'local.p}',
    ])
      expect(
        verdict(evaluate([literal], db({ password: value }, locals))),
      ).toBe('violation')
  })

  it.each(numbers)('%j in a string or number variable, as on main', (n) => {
    for (const type of ['string', 'number']) {
      const variable = {
        variable: {
          n: [
            {
              type: D + type + '}',
              default: type === 'number' ? String(n) : n,
            },
          ],
        },
      }
      for (const value of [D + 'var.n}', 'pw-' + D + 'var.n}'])
        expect(
          verdict(evaluate([literal], db({ password: value }, variable))),
        ).toBe('violation')
    }
  })

  // 7c gates round 24: number text a `number` variable keeps as written,
  // which pluvian cannot write as Terraform does, left the template unknown —
  // a constant password passed where `main` flagged it.
  it.each([['-0'], ['-0.0'], ['1e1000'], ['5e5000'], ['-1e1000']])(
    'number text %j a number variable keeps, spliced into text',
    (text) => {
      const variable = {
        variable: { n: [{ type: D + 'number}', default: text }] },
        locals: [{ p: 'pw' + D + 'var.n}' }],
      }
      for (const value of ['pw' + D + 'var.n}', D + 'local.p}'])
        expect(
          verdict(evaluate([literal], db({ password: value }, variable))),
        ).toBe('violation')
    },
  )

  // 7c security gate round 16: a quoted template branch was read as
  // `${"…"}`, which is never evaluated, so the conditional fell back to open
  // and `denyLiteral` passed it (`main` took its text as a literal).
  it.each([
    ['prod', 'violation'],
    ['dev', 'violation'],
  ])('a conditional choosing a quoted template (env %s)', (env, expected) => {
    const at = db(
      {
        password:
          D + 'var.env == "prod" ? "Prod-' + D + 'local.suffix}" : "dev-pass"}',
      },
      { variable: { env: [{ default: env }] }, locals: [{ suffix: '2024x' }] },
    )
    expect(verdict(evaluate([literal], at))).toBe(expected)
  })

  // 7c gates round 17: hcl2json keeps a branch as written, so its escapes
  // are decoded as written alone (round 16 left it unread: could-not-evaluate).
  it.each([
    ['a"b', 'pass'],
    ['a\\"b', 'violation'],
  ])(
    'a quoted branch with a backslash escape is compared decoded (%j)',
    (value, expected) => {
      const at = db(
        { password: D + 'var.env == "prod" ? "a\\"b" : "c"}' },
        { variable: { env: [{ default: 'prod' }] } },
      )
      const equal = dbRule({ kind: 'mustEqual', attr: password, value })
      expect(verdict(evaluate([equal], at))).toBe(expected)
    },
  )

  it('a conditional choosing a quoted template over a reference is not hardcoded', () => {
    const at = db(
      { password: D + 'var.env == "prod" ? "Prod-' + D + 'var.pw}" : "dev"}' },
      { variable: { env: [{ default: 'prod' }], pw: [{}] } },
    )
    expect(verdict(evaluate([literal], at))).toBe('pass')
  })

  it('a reference spliced into text is still not hardcoded', () => {
    const at = db({ password: 'pw-' + D + 'var.n}' }, { variable: { n: [{}] } })
    expect(verdict(evaluate([literal], at))).toBe('pass')
  })
})

// 7c gates round 17: when the condition was known but the chosen branch did
// not read to a literal, the whole conditional was read instead, and an
// escaped constant, a directive or `${"…"}` in it made it open: `denyLiteral`
// passed a password `main` flagged. The value is the chosen branch's.
describe('a conditional whose condition is known is its chosen branch', () => {
  const password = AwsAttribute.Password
  const D = '$' + '{'
  const extra = {
    variable: { env: [{ default: 'prod' }], pw: [{}], d: [{}] },
    locals: [{ suffix: '2024x' }],
  }
  const db = (value: string, more: object = {}) => {
    const p = {
      ...extra,
      ...more,
      resource: {
        [AwsResource.DbInstance]: {
          x: [{ instance_class: 'm', password: value }],
        },
      },
    }
    return normalize(p as never, 'main.tf', '', buildScope([p as never]))
  }
  const literal = dbRule({ kind: 'denyLiteral', attrs: [password] })
  const chosen = (branch: string) =>
    D + 'var.env == "prod" ? ' + branch + ' : var.pw}'

  // The branch as written in the conditional, and as hcl2json gives it alone.
  it.each([
    ['"hunt\\"er2"', 'hunt"er2', 'violation'],
    ['"C:\\\\dir"', 'C:\\dir', 'violation'],
    [
      '"Pr\\"od-' + D + 'local.suffix}\\t"',
      'Pr"od-' + D + 'local.suffix}\t',
      'violation',
    ],
    ['"%{if true}Prod%{endif}"', '%{if true}Prod%{endif}', 'violation'],
    [
      '"%{if var.d}A1%{else}B2%{endif}"',
      '%{if var.d}A1%{else}B2%{endif}',
      'violation',
    ],
    ['"' + D + '"hunter2"}"', 'hunter2', 'violation'],
    ['"Pr\\"od-' + D + 'var.pw}"', 'Pr"od-' + D + 'var.pw}', 'pass'],
    [
      '"%{if true}' + D + 'var.pw}%{endif}"',
      '%{if true}' + D + 'var.pw}%{endif}',
      'pass',
    ],
    ['var.pw', D + 'var.pw}', 'pass'],
  ])('%s reads as written alone', (branch, alone, expected) => {
    expect(verdict(evaluate([literal], db(chosen(branch))))).toBe(expected)
    expect(verdict(evaluate([literal], db(alone)))).toBe(expected)
  })

  it('a branch whose escape pluvian does not decode is hardcoded, its text unknown', () => {
    const at = db(chosen('"\\uD83D-x"'))
    const equal = dbRule({ kind: 'mustEqual', attr: password, value: 'x' })
    expect(verdict(evaluate([literal], at))).toBe('violation')
    expect(verdict(evaluate([equal], at))).toBe('cannot')
  })

  // As hcl2json gives `var.env != "prod" ? var.pw : <<EOT … EOT`.
  it.each([
    ['!=', 'violation'],
    ['==', 'pass'],
  ])('a heredoc of text, chosen or not (%s)', (op, expected) => {
    const at = db(
      D + 'var.env ' + op + ' "prod" ? var.pw : <<EOT\nhunter2\nEOT}',
    )
    expect(verdict(evaluate([literal], at))).toBe(expected)
  })

  it('escaped constants in both branches are hardcoded whatever the condition', () => {
    const at = db(D + 'var.pw == "x" ? "Pa\\\\ss" : "hunt\\"er2"}')
    expect(verdict(evaluate([literal], at))).toBe('violation')
  })

  // 7c gates round 18: round 17 read a chosen `null` as a constant, so the
  // RDS module idiom was a hardcoded password; `null` is no secret.
  it.each([
    D + 'var.env == "prod" ? null : var.pw}',
    D + 'var.env != "prod" ? var.pw : null}',
    D + 'var.env == "prod" ? (null) : var.pw}',
    // 7c gates round 19: `"${null}"` is `null` (a sole interpolation is its
    // value).
    D + 'var.env == "prod" ? "' + D + 'null}" : var.pw}',
    D + 'var.env == "prod" ? ("' + D + 'null}") : var.pw}',
    // 7c test gate round 20: nested too.
    D + 'var.env == "prod" ? "' + D + '"' + D + 'null}"}" : var.pw}',
  ])('a chosen null is no hardcoded value: %s', (value) => {
    expect(verdict(evaluate([literal], db(value)))).toBe('pass')
  })

  // 7c test gate round 19: with the other branch a constant, only reading the
  // condition tells the two apart.
  it.each([
    ['==', 'pass'],
    ['!=', 'violation'],
  ])('null or a constant, chosen by the condition (%s)', (op, expected) => {
    const at = db(D + 'var.env ' + op + ' "prod" ? null : "hunter2"}')
    expect(verdict(evaluate([literal], at))).toBe(expected)
  })

  // 7c gates round 19: a branch `quotedTemplate` will not read (text ending
  // in the `$` of the sequence after it) is unread, never open: open, the
  // other branch's variable made `denyLiteral` pass a constant.
  it.each(['"\\u0024' + D + '"a"}"', '"hunter2$ ' + D + '~ var.d}"'])(
    'a branch it will not read cannot be evaluated: %s',
    (branch) => {
      expect(verdict(evaluate([literal], db(chosen(branch))))).toBe('cannot')
      const unknown = D + 'var.d ? ' + branch + ' : "x"}'
      expect(verdict(evaluate([literal], db(unknown)))).toBe('cannot')
    },
  )

  // 7c test gate round 19: a strip-marked `"${~ ref ~}"` operand is that ref.
  it('a strip-marked sole reference operand is that reference', () => {
    const at = db(
      D +
        'var.d ? "' +
        D +
        '~ aws_db_instance.c.id ~}" : aws_db_instance.e.id}',
    )
    expect(at[0]?.attributes.password).toMatchObject({
      candidates: {
        refs: [
          { type: 'aws_db_instance', name: 'c' },
          { type: 'aws_db_instance', name: 'e' },
        ],
        open: false,
      },
    })
  })

  // 7c test gate round 20: a sole interpolation is its value, with its type,
  // spaced or strip-marked too. Read as text, a chosen `"${~ var.port ~}"`
  // was "22", and a module comparing it with 22 picked the other branch.
  it.each([
    [' var.v ', 22],
    ['~ var.v ~', 22],
    ['~ var.v', true],
  ])(
    'a chosen sole interpolation %j is its value, with its type',
    (body, v) => {
      const typed = { variable: { ...extra.variable, v: [{ default: v }] } }
      const at = db(chosen('"' + D + body + '}"'), typed)
      expect(at[0]?.attributes.password).toEqual({ kind: 'literal', value: v })
    },
  )

  // 7c gates round 21: a conditional has one type. A template with text
  // around its interpolation is text — even text a strip marker removes —
  // and a number or bool chosen beside a branch of text is that text.
  it.each([
    ['"' + D + '~ var.v ~} "', 'var.pw', 22, '22'],
    ['"\\n' + D + '~ var.v}"', 'var.pw', 22, '22'],
    ['"' + D + '~ var.v ~} "', 'var.pw', true, 'true'],
    ['"' + D + ' var.v }"', '"none"', 22, '22'],
    ['22', '"x"', 0, '22'],
    ['true', '<<EOT\nx\nEOT', 0, 'true'],
    ['"' + D + ' var.v }"', 'null', 22, 22],
    ['"' + D + ' var.v }"', '0', 22, 22],
  ])('%s chosen beside %s, holding %j, is %j', (branch, other, v, value) => {
    const typed = { variable: { ...extra.variable, v: [{ default: v }] } }
    const at = db(
      D + 'var.env == "prod" ? ' + branch + ' : ' + other + '}',
      typed,
    )
    expect(at[0]?.attributes.password).toEqual({ kind: 'literal', value })
  })

  // 7c gates round 22: a branch's type is the type of what it holds — a
  // sole interpolation of text is text, a declared type is that type, kept
  // as written or not — and number text a `number` variable holds is the
  // text Terraform writes for it.
  it.each([
    ['"' + D + ' var.v }"', '"' + D + 'var.t}"', '22'],
    ['22', 'var.t', '22'],
    ['22', 'var.ts', '22'],
    ['var.n', '"x"', '5'],
    ['var.n', '0', '+5'],
    ['var.ts', '0', 4111111111111111],
  ])('%s chosen beside %s is %j', (branch, other, value) => {
    const typed = {
      variable: {
        ...extra.variable,
        v: [{ default: 22 }],
        t: [{ default: 'web' }],
        ts: [{ type: D + 'string}', default: 4111111111111111 }],
        n: [{ type: D + 'number}', default: '+5' }],
      },
    }
    const at = db(
      D + 'var.env == "prod" ? ' + branch + ' : ' + other + '}',
      typed,
    )
    expect(at[0]?.attributes.password).toEqual({ kind: 'literal', value })
  })

  // 7c test gate round 20: the guard that keeps a refused branch unread.
  // Without it the template's text was read again as a reference: the
  // resource's secret, which `denyLiteral` passes.
  it('a refused branch splicing a resource attribute cannot be evaluated', () => {
    const secret = 'aws_secretsmanager_secret_version.s.secret_string'
    const at = db(chosen('"\\u0024' + D + secret + '}"'))
    expect(verdict(evaluate([literal], at))).toBe('cannot')
  })

  // 7c security gate round 19: a comment inside a stripped sequence.
  it('a constant beside a comment in a stripped sequence is hardcoded', () => {
    const at = db(chosen('"' + D + '~ "hunter2" # c\n~}"'))
    expect(verdict(evaluate([literal], at))).toBe('violation')
  })

  // 7c gates round 18: an escape that spells `${` is text, as hcl2json
  // writes it alone (`$${`); round 17 decoded it into a live reference.
  it.each([
    ['"\\u0024{var.d}"', '$' + '{var.d}'],
    ['"\\u0024\\u007bvar.d}"', '$' + '{var.d}'],
    ['"$\\u0024{var.d}"', '$$' + '{var.d}'],
    ['"%\\u0025{x}"', '%%{x}'],
  ])('%s is the text %j', (branch, text) => {
    const at = db(chosen(branch), {
      variable: { ...extra.variable, d: [{ default: 'zzz' }] },
    })
    const equal = dbRule({ kind: 'mustEqual', attr: password, value: text })
    expect(verdict(evaluate([literal], at))).toBe('violation')
    expect(verdict(evaluate([equal], at))).toBe('pass')
  })

  it('an escape that spells a resource reference is text, hardcoded', () => {
    const at = db(chosen('"\\u0024{aws_db_instance.c.id}"'))
    expect(verdict(evaluate([literal], at))).toBe('violation')
  })

  // 7c gates round 18: hcl2json applies `~` strip markers to the string
  // written alone; a chosen branch kept them, and `~ local.s ~` read as no
  // reference.
  it.each([
    ['"' + D + '~ local.suffix ~}"', '2024x'],
    ['"pw - ' + D + '~ local.suffix ~} -x"', 'pw -2024x-x'],
    ['" \\t' + D + '~ local.suffix}"', '2024x'],
  ])('strip markers apply: %s', (branch, text) => {
    const at = db(chosen(branch))
    const equal = dbRule({ kind: 'mustEqual', attr: password, value: text })
    expect(verdict(evaluate([equal], at))).toBe('pass')
    expect(verdict(evaluate([literal], at))).toBe('violation')
  })

  // 7c gates round 18: hcl2json writes a template whose every splice is a
  // constant alone as text or a directive of text (it folds `${"…"}` and
  // rewrites a conditional); read in a conditional it was open.
  it.each([
    '"x-' + D + 'var.d ? "a" : "b"}"',
    '"' + D + '"hunter"}2"',
    '"hunter2 ' + D + '~ "" ~}"',
    '"x' + D + '"' + D + '"y"}"}"',
  ])('a template of constants is hardcoded, chosen or not: %s', (branch) => {
    expect(verdict(evaluate([literal], db(chosen(branch))))).toBe('violation')
    const unknown = D + 'var.d ? ' + branch + ' : "x"}'
    expect(verdict(evaluate([literal], db(unknown)))).toBe('violation')
  })

  it('a template splicing a reference is not hardcoded', () => {
    const branch = '"x-' + D + 'var.pw}-' + D + '"y"}"'
    expect(verdict(evaluate([literal], db(chosen(branch))))).toBe('pass')
  })

  // 7c round 24, the user's decision: a splice pluvian cannot decide that
  // may be a constant (`"b"`) may make the whole one — never a pass.
  it('a template splicing a conditional that may be a constant cannot be evaluated', () => {
    const branch = '"x-' + D + 'var.d ? aws_db_instance.c.id : "b"}"'
    expect(verdict(evaluate([literal], db(chosen(branch))))).toBe('cannot')
    // Beside a reference spliced in, it is no constant whichever it takes.
    const beside =
      '"x-' + D + 'var.d ? aws_db_instance.c.id : "b"}-' + D + 'var.pw}"'
    expect(verdict(evaluate([literal], db(chosen(beside))))).toBe('pass')
  })

  // 7c round 18 (found verifying it): past the nesting pluvian follows, a
  // constant read as open, like a `var` — a pass where `main` flagged it.
  it('a constant nested past what pluvian follows cannot be evaluated, never passes', () => {
    const nest = (n: number, inner: string): string =>
      n === 0 ? inner : nest(n - 1, '"' + D + inner + '}"')
    for (const branch of [
      nest(12, '"hunter2"'),
      '"x' + D + nest(12, '"y"') + '}"',
      // 7c test gate round 20: one of several splices.
      '"' + D + '"a"}-' + D + nest(12, '"y"') + '}"',
    ]) {
      expect(verdict(evaluate([literal], db(chosen(branch))))).toBe('cannot')
      const unknown = D + 'var.d ? ' + branch + ' : "x"}'
      expect(verdict(evaluate([literal], db(unknown)))).toBe('cannot')
    }
    // …and one it follows is hardcoded.
    const near = chosen(nest(4, '"hunter2"'))
    expect(verdict(evaluate([literal], db(near)))).toBe('violation')
  })

  // 7c test gate round 18: the fallback is the conditional as written.
  it('a branch it cannot read keeps the conditional as its expression', () => {
    const raw = chosen('upper(var.pw)')
    expect(db(raw)[0]?.attributes.password).toEqual({
      kind: 'unresolved',
      expr: raw,
      candidates: { refs: [], open: true },
    })
  })
})

// 7c quality gate round 18: a variable's declared type may have converted a
// value pluvian keeps as written (a number it cannot write, number text it
// cannot read), and Terraform's `==` converts neither side: pluvian picked
// the branch Terraform does not. 7c gates round 21: refusing it is no
// answer either — an unknown condition passes `denyLiteral` beside a
// reference — so the comparison is made as Terraform makes it, and refused
// only where pluvian cannot tell.
describe('a comparison on a value a declared type converted', () => {
  const D = '$' + '{'
  const policy = AwsAttribute.Password
  const at = (cond: string, variable: object, locals: object[] = []) => {
    const p = {
      variable,
      locals,
      resource: {
        [AwsResource.DbInstance]: {
          x: [{ instance_class: 'm', password: D + cond + ' ? "A" : "B"}' }],
        },
      },
    }
    return normalize(p as never, 'main.tf', '', buildScope([p as never]))
  }
  const equalA = dbRule({ kind: 'mustEqual', attr: policy, value: 'A' })
  const typed = (type: string, value: unknown) => ({
    v: [{ type: D + type + '}', default: value }],
  })

  // A number in a `string` variable is that number's text: no number, and
  // no other text; pluvian cannot write it, so text that may be it is
  // unknown. Number text in a `number` variable is that decimal, exactly.
  it.each([
    ['string', 4111111111111111, 'var.v == "4111111111111111"', 'cannot'],
    ['string', 4111111111111111, 'var.v == 4111111111111111', 'violation'],
    ['string', 4111111111111111, 'var.v != ""', 'pass'],
    ['string', 4111111111111111, 'var.v == "0"', 'violation'],
    ['number', '+1', 'var.v == 1', 'pass'],
    ['number', '+1', 'var.v == 1.0', 'pass'],
    ['number', '+1', 'var.v == "+1"', 'violation'],
    ['number', '.5', 'var.v == 0.5', 'pass'],
    ['number', '4111111111111111', 'var.v != 4111111111111111', 'violation'],
    ['number', '0x10', 'var.v == 16', 'cannot'],
    // 7c gates round 22: Terraform writes a number in plain decimal, never
    // with an exponent: "1e21" is not its text.
    ['string', 1e21, 'var.v == "1e21"', 'violation'],
    ['string', 1e21, 'var.v == "1000000000000000000000"', 'cannot'],
  ])('a %s variable holding %j: %s is %s', (type, value, cond, expected) => {
    expect(verdict(evaluate([equalA], at(cond, typed(type, value))))).toBe(
      expected,
    )
  })

  it('through a local holding the comparison', () => {
    const local = [{ is: D + 'var.v == "4111111111111111"}' }]
    expect(
      verdict(
        evaluate(
          [equalA],
          at('local.is', typed('string', 4111111111111111), local),
        ),
      ),
    ).toBe('cannot')
  })

  // 7c gates round 19: the literal is read as written — `80.0000000000000001`
  // is no number pluvian holds exactly. 7c gates round 21: `1e21` is one.
  it.each([
    ['var.v == 80.0000000000000001', 80, 'cannot'],
    ['var.v == 1e21', 1e21, 'pass'],
    ['var.v == 80.0000000000000001', '80', 'violation'],
  ])('the literal of %s, against %j', (cond, value, expected) => {
    const untyped = { v: [{ default: value }] }
    expect(verdict(evaluate([equalA], at(cond, untyped)))).toBe(expected)
  })

  // 7c gates rounds 19–21: a local naming the variable, at any remove, is
  // that variable; an element of a typed collection is not read.
  it.each([
    [
      'a local naming it',
      typed('number', '+1'),
      [{ n: D + 'var.v}' }],
      'local.n == 1',
      'pass',
    ],
    [
      'a chain of locals',
      typed('number', '+1'),
      [{ a: D + 'var.v}', b: D + 'local.a}' }],
      'local.b == 1',
      'pass',
    ],
    [
      'a list(number) element',
      { v: [{ type: D + 'list(number)}', default: ['+1'] }] },
      [{ e: D + 'var.v[0]}' }],
      'local.e == 1',
      'cannot',
    ],
    [
      'a map(number) element',
      { v: [{ type: D + 'map(number)}', default: { k: '4111111111111111' } }] },
      [{ e: D + 'var.v["k"]}' }],
      'local.e == "4111111111111111"',
      'cannot',
    ],
  ])('through %s', (_, variable, locals, cond, expected) => {
    expect(verdict(evaluate([equalA], at(cond, variable, locals)))).toBe(
      expected,
    )
  })

  // 7c gates round 21: what a declared type did is the variable's, not its
  // text's — round 20 refused the same text in any variable.
  it('an untyped variable holding text a typed one converted compares as text', () => {
    const both = {
      n: [{ type: D + 'number}', default: '+1' }],
      v: [{ default: '+1' }],
    }
    expect(verdict(evaluate([equalA], at('var.v == "+1"', both)))).toBe('pass')
  })

  it.each([
    ['string', '2024-01-01', 'var.v == "2024-01-01"', 'pass'],
    ['number', '1.0', 'var.v == 1', 'pass'],
    ['string', '80', 'var.v == 80', 'violation'],
    ['string', '123456789012', 'var.v == "123456789012"', 'pass'],
    // 7c gates round 19: text no declared type converted compares as text,
    // exactly as Terraform's `==` does — refused, a conditional over a
    // card number passed `denyLiteral` where `main` flagged it.
    ['string', '4111111111111111', 'var.v == "4111111111111111"', 'pass'],
    ['string', '+1', 'var.v == "+1"', 'pass'],
  ])(
    'a %s variable holding %j still compares: %s',
    (type, value, cond, expected) => {
      expect(verdict(evaluate([equalA], at(cond, typed(type, value))))).toBe(
        expected,
      )
    },
  )

  it.each([
    ['+1', 'var.v == "+1"'],
    ['.5', 'var.v == ".5"'],
    ['4111111111111111', 'var.v == "4111111111111111"'],
  ])(
    'an untyped variable holding %j compares as that text: %s',
    (value, cond) => {
      const untyped = { v: [{ default: value }] }
      expect(verdict(evaluate([equalA], at(cond, untyped)))).toBe('pass')
    },
  )

  it('a local holding number text compares as that text', () => {
    const local = [{ s: '4111111111111111' }]
    const cond = 'local.s == "4111111111111111"'
    expect(verdict(evaluate([equalA], at(cond, {}, local)))).toBe('pass')
  })

  // The security gate's shape: the other branch a variable, `denyLiteral`.
  it('a conditional over a string card number flags its literal branch', () => {
    const p = {
      variable: {
        card: [{ type: D + 'string}', default: '4111111111111111' }],
        pw: [{}],
      },
      resource: {
        [AwsResource.DbInstance]: {
          x: [
            {
              instance_class: 'm',
              password:
                D + 'var.card == "4111111111111111" ? "hunter2" : var.pw}',
            },
          ],
        },
      },
    }
    const rs = normalize(p as never, 'main.tf', '', buildScope([p as never]))
    const literal = dbRule({ kind: 'denyLiteral', attrs: [policy] })
    expect(verdict(evaluate([literal], rs))).toBe('violation')
  })

  // 7c gates round 23: number text whose text pluvian cannot write, chosen
  // beside text, is still the constant it is — unresolved, it passed.
  it('a conditional choosing number text pluvian cannot write is a constant', () => {
    const p = {
      variable: {
        n: [{ type: D + 'number}', default: '1e1000' }],
        b: [{ default: true }],
      },
      resource: {
        [AwsResource.DbInstance]: {
          x: [{ instance_class: 'm', password: D + 'var.b ? var.n : "x"}' }],
        },
      },
    }
    const rs = normalize(p as never, 'main.tf', '', buildScope([p as never]))
    const literal = dbRule({ kind: 'denyLiteral', attrs: [policy] })
    expect(verdict(evaluate([literal], rs))).toBe('violation')
  })
})
