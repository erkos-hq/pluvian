import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { normalize, buildScope } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { rule, Rule } from '../spec/rule'
import { AwsResource, AwsAttribute, Environment } from '../vocabulary'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.validate(0) as { ok: true; value: Rule }).value

// #16: a CONSERVATIVE ternary evaluator. Only a condition made of switches and
// comparisons `<ref> (==|!=) <scalar>`, with scalar branches, resolves to a
// literal; anything else stays unresolved (could-not-evaluate, never a guess).
// Test through normalize + evaluate (the public surface).
describe('evaluate — conservative ternary eval (#16)', () => {
  const encRule = valid(
    rule()
      .resource(AwsResource.DbInstance)
      .mustBeTrue(AwsAttribute.StorageEncrypted)
      .message('DB must encrypt storage'),
  )

  const dbWith = (encryptedExpr: string, envDefault?: unknown) => {
    const parsed = {
      variable:
        envDefault !== undefined ? { env: [{ default: envDefault }] } : {},
      resource: {
        aws_db_instance: { x: [{ storage_encrypted: encryptedExpr }] },
      },
    }
    return normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
  }

  it('resolves var.env == "prod" ? true : false to true when env=prod', () => {
    const res = dbWith('${var.env == "prod" ? true : false}', 'prod')
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
    const r = evaluate([encRule], res)
    // definite PASS (not could-not-evaluate)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('resolves var.env == "prod" ? true : false to false when env=dev', () => {
    const res = dbWith('${var.env == "prod" ? true : false}', 'dev')
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: false,
    })
    const r = evaluate([encRule], res)
    // definite VIOLATION (not could-not-evaluate)
    expect(r.violations).toHaveLength(1)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('resolves != operator (var.env != "prod" ? false : true) → true when env=prod', () => {
    const res = dbWith('${var.env != "prod" ? false : true}', 'prod')
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  it('resolves a number comparison', () => {
    const parsed = {
      variable: { count: [{ default: 3 }] },
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${var.count == 3 ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  it('resolves string branches (not just booleans)', () => {
    const parsed = {
      variable: { env: [{ default: 'prod' }] },
      resource: {
        aws_db_instance: {
          x: [{ engine: '${var.env == "prod" ? "postgres" : "mysql"}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.engine).toEqual({
      kind: 'literal',
      value: 'postgres',
    })
  })

  it('stays unresolved when the ref has no default (unresolvable) — no guess', () => {
    const res = dbWith('${var.env == "prod" ? true : false}')
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
    const r = evaluate([encRule], res)
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(1) // honest, not a false verdict
  })

  it('resolves a compound condition (&&) when its parts are known', () => {
    const parsed = {
      variable: { env: [{ default: 'prod' }], x: [{ default: true }] },
      resource: {
        aws_db_instance: {
          x: [
            {
              storage_encrypted: '${var.env == "prod" && var.x ? true : false}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  describe('a condition of several parts', () => {
    const VARIABLES = {
      env: [{ default: 'prod' }],
      other: [{ default: 'dev' }],
      on: [{ default: true }],
      off: [{ default: false }],
      n: [{ default: 3 }],
      three: [{ type: '${number}', default: '3' }],
      // What a module has for an argument its caller could not settle.
      passed: [{ default: '${var.env == "prod"}' }],
      label: [{ default: 'app-prod' }],
      suffix: [{ default: 'od' }],
      unknown: [{}],
      yes: [{ default: 'true' }],
      no: [{ default: 'false' }],
      zero: [{ default: '0' }],
      given: [{ default: '${var.no}' }],
    }
    const LOCALS = [
      {
        aText: '${var.no}',
        given: '${var.given}',
        both: '${var.env != "dev" && var.env != "test"}',
        chosen: '${var.off && var.on ? false : true}',
        alias: '${local.both}',
        self: '${local.self}',
        converted: '${var.on && var.three == 3}',
        one: '${var.n == "3"}',
        // What the parser makes of `"app-${var.on ? "prod" : "dev"}"`.
        name: 'app-%{if var.on}prod%{else}dev%{endif}',
      },
    ]
    /** What a rule sees of `<condition> ? true : false`. */
    const held = (condition: string, inRoot = false) => {
      const parsed = {
        variable: VARIABLES,
        locals: LOCALS,
        resource: {
          aws_db_instance: {
            x: [{ storage_encrypted: `\${${condition} ? true : false}` }],
          },
        },
      } as never
      const scope = buildScope([parsed])
      if (inRoot) scope.set(ROOT_SCOPE, true)
      const [db] = normalize(parsed, 'main.tf', '', scope)
      const value = db?.attributes.storage_encrypted
      return value?.kind === 'literal' ? value.value : 'unknown'
    }

    it.each([
      ['var.env != "dev" && var.env != "test"', true],
      ['var.env != "dev" && var.env != "prod"', false],
      ['var.env == "dev" || var.env == "prod"', true],
      ['var.env == "dev" || var.env == "test"', false],
      ['var.env == "a && b" || var.on', true],
      // A number by its `type`.
      ['(var.three == 3)', true],
      ['local.converted', true],
      ['var.on&&var.n==3', true],
      ['!var.on', false],
      ['!var.off && var.on', true],
      ['! (var.env == "prod")', false],
      ['(var.env == "prod")', true],
      ['((var.on))', true],
      // `&&` binds more than `||`, and parentheses more than both.
      ['var.on || var.on && var.off', true],
      ['var.off && var.off || var.on', true],
      ['(var.on || var.on) && var.off', false],
      ['(var.off) || (var.on)', true],
      // A text with a reference in it.
      ['var.env == "${var.other}"', false],
      ['var.env != "${var.other}"', true],
      ['var.env != "dev" && var.env != "${var.other}"', true],
      ['var.env == "x${"&&"}" || var.on', true],
      ['var.env == "x${"||"})" && var.off', false],
      ['(var.env == "${")"}") || var.on', true],
      ['var.env == "pr${var.off ? "x" : "od"}" || var.on', true],
      // A comment says nothing.
      ['var.on # && var.off\n', true],
      ['var.on && /* ! ( ? */ var.env == "prod"', true],
      ['var.env == "#1" || var.off', false],
      // Through locals.
      ['local.both', true],
      ['local.alias && var.on', true],
      ['!local.both', false],
      // A part that is not known, where it does not decide.
      ['var.unknown && var.off', false],
      ['var.unknown == "x" || var.on', true],
      ['local.name == "app-prod" || var.on', true],
      // One comparison takes a value as it is written (ROADMAP: types).
      ['var.n == "3"', false],
      ['local.one', false],
      // The caller's text, with the module's `var.env` (ROADMAP: known gap).
      ['var.passed', true],
    ])('%s is %s', (condition, expected) => {
      expect([condition, held(condition)]).toEqual([condition, expected])
    })

    it.each([
      'var.unknown && var.on',
      'var.off || var.unknown == "x"',
      '!var.unknown',
      'var.env == "${var.unknown}"',
      'var.env == "pr${var.suffix}"',
      // Not a switch: Terraform reports an error.
      'var.env && var.on',
      '!var.env',
      '!var.env == "prod"',
      // This is the caller's `var.env`, not the module's.
      'var.passed && var.on',
      // What pluvian does not read.
      'var.env == "pr\\u006fd"',
      'var.env == "%{if true}prod%{endif}"',
      'var.env == "$${var.other}"',
      'local.name != "app-prod" || var.off',
      '!(local.name == "app-prod")',
      'var.label == "${local.name}" && var.on',
      '!var.on == var.off',
      'var.on /* && var.off',
      'var.n > 2',
      // The other branch of a conditional can make `3` and `"3"` one value.
      'var.n == "3" && var.on',
      '!(var.n != "3")',
      'var.off || var.on == "true"',
      '(var.three == "3")',
      'var.on == var.on',
      'local.chosen',
      'local.self',
      '(var.on) == (var.on)',
      '(var.on || var.on) == (var.off || var.off)',
    ])('%s is not known', (condition) => {
      expect([condition, held(condition)]).toEqual([condition, 'unknown'])
    })

    it('reads a text as a bool, as Terraform does', () => {
      for (const [condition, expected] of [
        ['var.yes', true],
        ['var.no', false],
        ['local.aText', false],
        ['!var.zero', true],
        ['var.yes && var.no', false],
        ['var.env', 'unknown'],
      ] as const)
        expect([condition, held(condition, true)]).toEqual([
          condition,
          expected,
        ])
      // In a module too, but not a text with an expression that its caller wrote:
      // `var.no` is another variable there.
      for (const [condition, expected] of [
        ['var.yes', true],
        ['local.aText', false],
        ['!var.zero', true],
        ['var.given', 'unknown'],
        ['local.given', 'unknown'],
        ['!var.given', 'unknown'],
      ] as const)
        expect([condition, held(condition)]).toEqual([condition, expected])
    })
  })

  it('works out a local once, however often the next one asks for it', () => {
    // 30 references to the local before it, in each of 8: 30 ** 8 in all.
    const locals: Record<string, string> = { l0: '${var.unknown}' }
    for (let i = 1; i <= 8; i++)
      locals[`l${i}`] = `\${${Array(30)
        .fill(`local.l${i - 1}`)
        .join(' && ')}}`
    const parsed = {
      variable: { unknown: [{}] },
      locals: [locals],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.l8 && local.l8 ? true : false}' }],
        },
      },
    } as never
    const [db] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    expect(db?.attributes.storage_encrypted?.kind).toBe('unresolved')
  })

  it('splits a conditional at its own `:`, after those inside its first branch', () => {
    const given = (text: string) =>
      dbWith(`\${${text}}`, 'prod')[0]?.attributes.storage_encrypted
    for (const [text, value] of [
      ['var.env == "x" ? var.env == "x" ? true : true : false', false],
      ['(var.env == "x") ? var.env == "x" ? true : true : false', false],
      ['var.env == "prod" ? var.env == "x" ? true : false : true', false],
      ['var.env == "x" ? 1 : var.env == "x" ? 2 : 3', 3],
    ] as const)
      expect([text, given(text)]).toEqual([text, { kind: 'literal', value }])
    // With one `:` too few it is no conditional.
    expect(
      given('var.env == "prod" ? var.env == "x" ? true : false')?.kind,
    ).toBe('unresolved')
  })

  it('does not follow conditionals in a comparison, which can name each other', () => {
    // 60 comparisons with the next local, in each of 6: 60 ** 6 in all.
    const locals: Record<string, string> = { l6: '${var.env}' }
    for (let i = 0; i < 6; i++)
      locals[`l${i}`] = `\${${Array(60)
        .fill(`var.env != "\${local.l${i + 1}}"`)
        .join(' && ')} ? "a" : "b"}`
    const parsed = {
      variable: { env: [{ default: 'prod' }] },
      locals: [locals],
      resource: { aws_db_instance: { x: [{ port: '${local.l0}' }] } },
    } as never
    const [db] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    expect(db?.attributes.port?.kind).toBe('unresolved')
  })

  it('reads what single conditions lead to, whatever stands in the rest', () => {
    const verdict = (text: string) => {
      const parsed = {
        variable: {
          env: [{ default: 'dev' }],
          on: [{ default: true }],
          off: [{ default: false }],
          flag: [{}],
        },
        locals: [{ rest: '${var.off && var.on ? var.flag : true}' }],
        resource: { aws_db_instance: { x: [{ storage_encrypted: text }] } },
      } as never
      const r = evaluate(
        [encRule],
        normalize(parsed, 'main.tf', '', buildScope([parsed])),
      )
      return r.violations.length > 0 ? 'violation' : r.couldNotEvaluate.length
    }
    for (const text of [
      'var.env == "dev" ? false : var.off && var.on ? var.flag : true',
      'var.env == "dev" ? false : !var.off ? var.flag : true',
      'var.env == "dev" ? false : local.rest',
      'var.off ? true : var.env == "dev" ? false : local.rest',
      'var.env == "dev" ? false : var.off ? var.flag : true',
    ])
      expect([text, verdict(`\${${text}}`)]).toEqual([text, 'violation'])
  })

  it('reads a whole conditional strictly if one of its conditions is joined', () => {
    // The parser makes a `%{if}` of the conditional in this text.
    const first = 'local.name == "x-b" ? false : '
    const kindOf = (text: string) => {
      const parsed = {
        variable: { on: [{ default: true }], off: [{ default: false }] },
        locals: [
          {
            name: 'x-%{ if var.on }b%{ else }a%{ endif }',
            joined: '${var.on && var.off ? false : true}',
            single: '${var.off ? false : true}',
          },
        ],
        resource: { aws_db_instance: { x: [{ storage_encrypted: text }] } },
      } as never
      return normalize(parsed, 'main.tf', '', buildScope([parsed]))[0]
        ?.attributes.storage_encrypted?.kind
    }
    for (const rest of [
      'var.on && var.off ? false : true',
      'var.off ? false : !var.on ? false : true',
      'local.joined',
      '"${local.joined}"',
      'var.on ? local.joined : true',
    ])
      expect([rest, kindOf(`\${${first}${rest}}`)]).toEqual([
        rest,
        'unresolved',
      ])
    // As before (ROADMAP).
    for (const rest of [
      'true',
      'local.single',
      'var.off ? false : true',
      'var.off ? local.joined : true',
    ])
      expect([rest, kindOf(`\${${first}${rest}}`)]).toEqual([rest, 'literal'])
  })

  it('does not decide a condition of the caller by way of a local', () => {
    const module = {
      locals: [{ skip: '${var.is_dev}', again: '${local.skip}' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.skip ? false : true}' }],
          y: [{ storage_encrypted: '${local.again ? false : true}' }],
          z: [{ storage_encrypted: '${(local.skip) ? false : true}' }],
        },
      },
    } as never
    const scope = buildScope([module])
    // What the caller wrote, and a variable of the module with the same name.
    scope.set('var.is_dev', '${var.env == "dev"}')
    scope.set('var.env', 'prod')
    const r = evaluate([encRule], normalize(module, 'main.tf', '', scope))
    expect(r.couldNotEvaluate).toHaveLength(3)
  })

  it('is strict in all that a joined condition leads to', () => {
    const kindOf = (text: string) => {
      const parsed = {
        variable: {
          on: [{ default: true }],
          off: [{ default: false }],
          n: [{ default: 3 }],
          port: [{ default: 22 }],
          list: [{ default: ['a'] }],
          same: [{ default: ['a'] }],
        },
        locals: [
          {
            three: '${var.n == "3"}',
            yes: '${var.on ? true : false}',
            element: '${each.value}',
          },
        ],
        resource: { aws_db_instance: { x: [{ storage_encrypted: text }] } },
      } as never
      const scope = buildScope([parsed])
      // What the caller of the module wrote. `var.on` is true in the module.
      scope.set('var.given', '${var.on}')
      scope.set('var.asked', '${var.n == 3}')
      scope.set('var.asked_text', '${var.n == "3"}')
      // As it is for one instance.
      scope.set('each.value', true)
      scope.set('var.port_given', '${var.on ? var.port : 80}')
      const value = normalize(parsed, 'main.tf', '', scope)[0]?.attributes
        .storage_encrypted
      return value?.kind === 'literal' ? value.value : value?.kind
    }
    const deep = `${'('.repeat(9)}"a"${')'.repeat(9)}`
    for (const [text, expected] of [
      // A comparison in a local, with a number and a text.
      ['var.on && local.three ? false : true', 'unresolved'],
      // The caller's, in the second conditional. Alone it is read (ROADMAP).
      ['!var.on ? false : var.asked ? false : true', 'unresolved'],
      ['var.asked ? false : true', false],
      ['var.asked_text ? false : true', true],
      ['local.element ? false : true', false],
      // `"${var.list}"` is the list. Two of them are not compared.
      ['var.on && var.same == "${var.list}" ? false : true', 'unresolved'],
      // A number beside a text, written far down or behind a reference.
      [`!var.on ? ${deep} : 22`, 'unresolved'],
      ['!var.on ? "a" : var.port', 'unresolved'],
      // `var.port` is another one there, and may be a text.
      ['!var.on ? var.port_given : 22', 'unresolved'],
      // What is known all the same.
      ['!var.on ? null : true', true],
      ['!var.on ? (1) : 22', 22],
      ['!var.on ? false : local.yes', true],
      ['var.off && (var.n ? true : false) ? false : true', true],
    ] as const)
      expect([text, kindOf(`\${${text}}`)]).toEqual([text, expected])
  })

  it('does not compare whole numbers that lose digits here', () => {
    const left = '12345678901234567890'
    const text = `\${var.on && var.env == ${left.slice(0, -1)}1 ? false : true}`
    const parsed = {
      variable: { on: [{ default: true }], env: [{ default: Number(left) }] },
      resource: { aws_db_instance: { x: [{ storage_encrypted: text }] } },
    } as never
    const res = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
  })

  it('does not say a number beside a text stays a number', () => {
    // Terraform makes the text "22" of it, which a comparison later on sees.
    const value = (port: string) => {
      const parsed = {
        variable: {
          on: [{ default: true }],
          x: [{ default: 'x' }],
          y: [{ default: 5 }],
        },
        locals: [
          {
            both: '${var.on && var.on}',
            one: '${var.on == true}',
            mixed: '${var.on ? 22 : "x"}',
            name: 'a-%{if var.on}b%{else}c%{endif}',
          },
        ],
        resource: { aws_db_instance: { x: [{ port: `\${${port}}` }] } },
      } as never
      const [db] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
      const v = db?.attributes.port
      return v?.kind === 'literal' ? v.value : 'unknown'
    }
    for (const [text, expected] of [
      ['!var.on ? 5 : 22', 22],
      ['!var.on ? "x" : 22', 'unknown'],
      ['(var.on) ? 22 : "x"', 'unknown'],
      ['!var.on ? var.x : 22', 'unknown'],
      ['!var.on ? var.y : 22', 22],
      ['!var.on ? "n-${var.y}" : 22', 'unknown'],
      ['!var.on ? 5 : var.on ? 22 : "x"', 'unknown'],
      ['!var.on ? (var.on ? "x" : 5) : 22', 'unknown'],
      ['local.both ? false : "x"', 'unknown'],
      ['!var.on ? 5 : "x"', 'x'],
      ['var.on ? var.on ? 22 : "x" : 5', 'unknown'],
      ['!var.on ? 5 : local.mixed', 'unknown'],
      ['!var.on ? 5 : var.y == "5" ? 1 : 2', 'unknown'],
      ['!var.on ? 5 : local.name == "a-b" ? 1 : 2', 'unknown'],
      // The `:` in a text is not the one between the branches.
      ['!var.on ? "a${":"}" : "b"', 'b'],
      // After one comparison, or a switch, it is taken as it is written.
      ['var.on ? 22 : "x"', 22],
      ['local.one ? 22 : "x"', 22],
      ['var.y == 5 ? 22 : "x"', 22],
    ] as const)
      expect([text, value(text)]).toEqual([text, expected])
  })

  it('does not read a text with two conditionals as if it were one', () => {
    const value = (text: string) => {
      const parsed = {
        variable: { on: [{ default: true }], r: [{ default: 'r' }] },
        resource: { aws_db_instance: { x: [{ engine: text }] } },
      } as never
      const [db] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
      return db?.attributes.engine?.kind
    }
    for (const on of ['var.on', 'var.on && var.on'])
      for (const text of [
        `\${${on} ? "0.0.0.0" : "10.0.0.0"}/\${var.on ? 0 : 8}`,
        `\${var.on ? "\${${on} ? "Owner" : "b"}-\${var.r}" : "x"}`,
      ])
        expect([text, value(text)]).toEqual([text, 'unresolved'])
  })

  it('lets a rule for one environment see a tag with such a condition', () => {
    const production = valid(
      rule()
        .resource(AwsResource.DbInstance)
        .environment(Environment.Production)
        .mustBeTrue(AwsAttribute.StorageEncrypted)
        .message('DB must encrypt storage'),
    )
    const tagged = (env: string) => {
      const parsed = {
        variable: { env: [{ default: env }] },
        locals: [{ is_prod: '${var.env != "dev" && var.env != "test"}' }],
        resource: {
          aws_db_instance: {
            x: [
              {
                storage_encrypted: false,
                tags: {
                  environment:
                    '${local.is_prod ? "production" : "development"}',
                },
              },
            ],
          },
        },
      } as never
      const resources = normalize(parsed, 'm.tf', '', buildScope([parsed]))
      return evaluate([production], resources).violations.length
    }
    expect(tagged('prod')).toBe(1)
    expect(tagged('dev')).toBe(0)
  })

  it('stays unresolved when a quoted text is not the whole of an operand', () => {
    for (const expr of [
      'var.env == "pr\\u006fd" ? true : false',
      'var.env == "prod" ? "a" == "a" : false',
      'var.env == "prod" ? "a${var.env}" == "b" : false',
    ])
      expect([
        expr,
        dbWith(`\${${expr}}`, 'prod')[0]?.attributes.storage_encrypted?.kind,
      ]).toEqual([expr, 'unresolved'])
    // A branch that is one quoted text is resolved like any other.
    for (const [branch, value] of [
      ['"${var.env}"', 'prod'],
      ['"db-${var.env}"', 'db-prod'],
      ['"${var.env == "prod" ? "a" : "b"}"', 'a'],
    ] as const)
      expect([
        branch,
        dbWith(`\${var.env == "prod" ? ${branch} : false}`, 'prod')[0]
          ?.attributes.storage_encrypted,
      ]).toEqual([branch, { kind: 'literal', value }])
    // An apostrophe ends no text.
    expect(
      dbWith(`\${var.env == "it's" ? true : false}`, "it's")[0]?.attributes
        .storage_encrypted,
    ).toEqual({ kind: 'literal', value: true })
  })

  it('resolves a ref branch through scope (inline-compare condition)', () => {
    // var.env == "prod" is true → picks var.a → var.a has default true.
    // The ref branch resolves through scope (ref-branch resolution).
    const parsed = {
      variable: { env: [{ default: 'prod' }], a: [{ default: true }] },
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${var.env == "prod" ? var.a : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  it('stays unresolved for a nested ternary in a branch — no guess', () => {
    const parsed = {
      variable: { env: [{ default: 'prod' }], x: [{ default: true }] },
      resource: {
        aws_db_instance: {
          x: [
            {
              storage_encrypted:
                '${var.env == "prod" ? (var.x ? true : false) : false}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
  })

  it('a non-ternary interpolation stays unresolved', () => {
    const res = dbWith('${var.env}')
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
  })

  it('resolves through a local indirection in the ref', () => {
    // local.env → var.env → "prod"; the ternary ref is local.env.
    const parsed = {
      variable: { env: [{ default: 'prod' }] },
      locals: [{ env: '${var.env}' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.env == "prod" ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  it('resolves a bare-ref condition whose local is a boolean literal', () => {
    // local.is_prod = true; ternary on the bare ref.
    const parsed = {
      locals: [{ is_prod: true }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.is_prod ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
    const r = evaluate([encRule], res)
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('resolves a bare-ref condition whose local is a comparison interpolation (ROADMAP #3)', () => {
    // local.is_prod = "${var.env == \"prd\"}" — the canonical realistic-fixture
    // pattern. The ternary condition is a bare ref; the local's scope entry
    // is itself a conservative comparison interpolation.
    const parsed = {
      variable: { env: [{ default: 'prd' }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.is_prod ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: true,
    })
    const r = evaluate([encRule], res)
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('resolves a bare-ref condition through a comparison local when the comparison is false', () => {
    const parsed = {
      variable: { env: [{ default: 'dev' }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.is_prod ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted).toEqual({
      kind: 'literal',
      value: false,
    })
    const r = evaluate([encRule], res)
    expect(r.violations).toHaveLength(1)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('stays unresolved when a bare-ref condition resolves to a non-boolean literal (string) — no guess', () => {
    // Terraform forbids non-boolean conditions; a string local is a type
    // mismatch, not a truthy value. Refuse rather than guess.
    const parsed = {
      locals: [{ name: 'prod' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.name ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
    const r = evaluate([encRule], res)
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it("stays unresolved when a bare-ref condition's comparison local is unresolvable — no guess", () => {
    // local.is_prod = var.env == "prd" but var.env has no default.
    const parsed = {
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [{ storage_encrypted: '${local.is_prod ? true : false}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.storage_encrypted?.kind).toBe('unresolved')
    const r = evaluate([encRule], res)
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('resolves a ref branch through scope (local.is_prod ? 30 : var.retention)', () => {
    // The false branch is a var ref with a default — should resolve to
    // the default value (7), not degrade to could-not-evaluate.
    const parsed = {
      variable: { env: [{ default: 'dev' }], retention: [{ default: 7 }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [
            {
              backup_retention_period: '${local.is_prod ? 30 : var.retention}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.backup_retention_period).toEqual({
      kind: 'literal',
      value: 7,
    })
  })

  it('resolves a ref branch through scope when the true branch is chosen', () => {
    // env=prd → is_prod=true → picks the true branch (30, a scalar).
    // The false branch (var.retention) is NOT evaluated.
    const parsed = {
      variable: { env: [{ default: 'prd' }], retention: [{ default: 7 }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [
            {
              backup_retention_period: '${local.is_prod ? 30 : var.retention}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.backup_retention_period).toEqual({
      kind: 'literal',
      value: 30,
    })
  })

  it('resolves a ref branch through a local chain (var → local → literal)', () => {
    // false branch is local.retention which resolves to var.retention
    // which resolves to 7 — two hops through scope.
    const parsed = {
      variable: { env: [{ default: 'dev' }], retention: [{ default: 7 }] },
      locals: [
        { is_prod: '${var.env == "prd"}' },
        { retention: '${var.retention}' },
      ],
      resource: {
        aws_db_instance: {
          x: [
            {
              backup_retention_period:
                '${local.is_prod ? 30 : local.retention}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.backup_retention_period).toEqual({
      kind: 'literal',
      value: 7,
    })
  })

  it('stays unresolved when the ref branch has no default — no guess', () => {
    // var.retention has NO default → resolveRaw returns undefined →
    // toValue returns unresolved → could-not-evaluate (honest degrade).
    const parsed = {
      variable: { env: [{ default: 'dev' }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [
            {
              backup_retention_period: '${local.is_prod ? 30 : var.retention}',
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.backup_retention_period?.kind).toBe('unresolved')
  })

  it('stays unresolved for a compound branch expression (var.x * 2) — no guess', () => {
    // The false branch is an arithmetic expression, not a sole ref.
    // resolveValue won't follow it → unresolved.
    const parsed = {
      variable: { env: [{ default: 'dev' }], x: [{ default: 5 }] },
      locals: [{ is_prod: '${var.env == "prd"}' }],
      resource: {
        aws_db_instance: {
          x: [{ backup_retention_period: '${local.is_prod ? 30 : var.x * 2}' }],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    expect(res[0]?.attributes.backup_retention_period?.kind).toBe('unresolved')
  })
})
