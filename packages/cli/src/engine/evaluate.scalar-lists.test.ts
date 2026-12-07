import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import type { Condition, Rule } from '../spec/rule'
import { buildScope, normalize } from '../hcl/normalize'
import { Acl, AwsResource, AwsAttribute, Effect } from '../vocabulary'

// 7c security gate round 4: a `var`/`local` holding a list is read as one
// (its items keep their refs, n4) — so a single-value attribute set from one
// was no attribute at all, and checks that pass on an absent attribute
// passed. Quality gate round 5: a key repeated across blocks is held the same
// way — a single-value check judges each item: a failing literal item is a
// violation, an unresolved one could-not-evaluate, otherwise a pass.

const U = '$' + '{var.unknown}'

const db = (
  attrs: Record<string, unknown>,
  locals: Record<string, unknown>,
) => {
  const parsed = {
    locals: [locals],
    resource: { aws_db_instance: { db: [attrs] } },
  }
  return normalize(
    parsed as never,
    'main.tf',
    '',
    buildScope([parsed as never]),
  )
}

const ruleOf = (condition: Condition): Rule => ({
  id: 'r',
  target: { kind: 'resource', types: [AwsResource.DbInstance] },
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

describe('a single-value attribute set from a list', () => {
  const at = (attrs: Record<string, unknown>, held: unknown[]) =>
    db(attrs, { held })
  const pub = { publicly_accessible: '$' + '{local.held}' }
  const deny = ruleOf({
    kind: 'denyWhenTrue',
    attrs: [AwsAttribute.PubliclyAccessible],
  })

  it('is judged item by item for a check that passes when it is absent', () => {
    expect(verdict(evaluate([deny], at(pub, [false, U])))).toBe('cannot')
    expect(verdict(evaluate([deny], at(pub, [false, true])))).toBe('violation')
    expect(verdict(evaluate([deny], at(pub, [true, false])))).toBe('violation')
    expect(verdict(evaluate([deny], at(pub, [U, true])))).toBe('violation')
    expect(verdict(evaluate([deny], at(pub, [false])))).toBe('pass')
  })

  it('is judged item by item for a check that fails when it is absent', () => {
    const enc = { storage_encrypted: '$' + '{local.held}' }
    const must = ruleOf({
      kind: 'mustBeTrue',
      attrs: [AwsAttribute.StorageEncrypted],
    })
    expect(verdict(evaluate([must], at(enc, [true, U])))).toBe('cannot')
    expect(verdict(evaluate([must], at(enc, [true, false])))).toBe('violation')
    expect(verdict(evaluate([must], at(enc, [false, true])))).toBe('violation')
    expect(verdict(evaluate([must], at(enc, [U, false])))).toBe('violation')
    expect(verdict(evaluate([must], at(enc, [])))).toBe('cannot')
    expect(verdict(evaluate([must], at(enc, [true])))).toBe('pass')
  })

  it('holds a hardcoded secret when an item is one', () => {
    const rs = db({ password: '$' + '{local.pw}' }, { pw: ['hunter2'] })
    const report = evaluate(
      [ruleOf({ kind: 'denyLiteral', attrs: [AwsAttribute.Password] })],
      rs,
    )
    expect(report.violations).toHaveLength(1)
  })
})

// The two checks that pass on an absent value (`denyAcl`,
// `denyPlaintextListener`) would be false passes if they read the attribute
// alone; the others would report a violation for the wrong reason.
describe('every single-value check, given a list', () => {
  const one = (
    type: AwsResource,
    attr: string,
    held: unknown[],
    condition: Condition,
  ) => {
    const parsed = {
      locals: [{ held }],
      resource: { [type]: { x: [{ [attr]: '$' + '{local.held}' }] } },
    }
    const rs = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    return verdict(
      evaluate(
        [{ ...ruleOf(condition), target: { kind: 'resource', types: [type] } }],
        rs,
      ),
    )
  }
  const cases: [
    string,
    AwsResource,
    string,
    { good: unknown; bad: unknown },
    Condition,
  ][] = [
    [
      'denyAcl',
      AwsResource.S3Bucket,
      'acl',
      { good: Acl.Private, bad: Acl.PublicRead },
      { kind: 'denyAcl', acls: [Acl.PublicRead] },
    ],
    [
      'denyPlaintextListener',
      AwsResource.LbListener,
      'protocol',
      { good: 'HTTPS', bad: 'HTTP' },
      { kind: 'denyPlaintextListener' },
    ],
    [
      'mustBeFalse',
      AwsResource.DbInstance,
      AwsAttribute.PubliclyAccessible,
      { good: false, bad: true },
      { kind: 'mustBeFalse', attrs: [AwsAttribute.PubliclyAccessible] },
    ],
    [
      'mustEqual',
      AwsResource.DbInstance,
      AwsAttribute.MultiAz,
      { good: true, bad: false },
      { kind: 'mustEqual', attr: AwsAttribute.MultiAz, value: 'true' },
    ],
    [
      'mustBeAtLeast',
      AwsResource.DbInstance,
      AwsAttribute.BackupRetentionPeriod,
      { good: 7, bad: 1 },
      {
        kind: 'mustBeAtLeast',
        attr: AwsAttribute.BackupRetentionPeriod,
        min: 7,
      },
    ],
    [
      'mustBeAtMost',
      AwsResource.DbInstance,
      AwsAttribute.BackupRetentionPeriod,
      { good: 7, bad: 30 },
      {
        kind: 'mustBeAtMost',
        attr: AwsAttribute.BackupRetentionPeriod,
        max: 7,
      },
    ],
    [
      'mustBeOneOf',
      AwsResource.DbInstance,
      AwsAttribute.MultiAz,
      { good: true, bad: false },
      { kind: 'mustBeOneOf', attr: AwsAttribute.MultiAz, values: ['true'] },
    ],
  ]
  it.each(cases)('%s judges each item', (_, type, attr, { good, bad }, c) => {
    expect(one(type, attr, [good, U], c)).toBe('cannot')
    expect(one(type, attr, [good, bad], c)).toBe('violation')
    expect(one(type, attr, [good], c)).toBe('pass')
    // Test gate round 6: any item, in any order; a violation beats an
    // unknown item; an empty list is no value — never a pass.
    expect(one(type, attr, [bad, good], c)).toBe('violation')
    expect(one(type, attr, [U, bad], c)).toBe('violation')
    expect(one(type, attr, [], c)).toBe('cannot')
  })
})

// Quality gate round 5 (s1): every item of a repeated block a literal — a
// verdict, as before round 4 (which made it could-not-evaluate).
describe('a key repeated across blocks', () => {
  const cluster = (values: string[]) => {
    const parsed = {
      resource: {
        aws_ecs_cluster: {
          c: [
            {
              name: 'c',
              setting: values.map((value) => ({
                name: 'containerInsights',
                value,
              })),
            },
          ],
        },
      },
    }
    return normalize(parsed as never, 'main.tf', '', buildScope([]))
  }
  const insights: Rule = {
    ...ruleOf({
      kind: 'mustEqual',
      attr: AwsAttribute.EcsSettingValue,
      value: 'enabled',
    }),
    target: { kind: 'resource', types: [AwsResource.EcsCluster] },
  }

  it('is a verdict when every item is a literal', () => {
    const both = ['disabled', 'disabled']
    expect(verdict(evaluate([insights], cluster(both)))).toBe('violation')
    const on = ['enabled', 'enabled']
    expect(verdict(evaluate([insights], cluster(on)))).toBe('pass')
  })
})

// Test gate round 6: a listener redirects only when every default action
// does — one `forward` beside a `redirect` serves plaintext.
describe('a plaintext listener with several default actions', () => {
  const listener = (types: string[]) => {
    const parsed = {
      resource: {
        aws_lb_listener: {
          l: [
            {
              protocol: 'HTTP',
              default_action: types.map((type) => ({ type })),
            },
          ],
        },
      },
    }
    return normalize(parsed as never, 'main.tf', '', buildScope([]))
  }
  const plaintext: Rule = {
    ...ruleOf({ kind: 'denyPlaintextListener' }),
    target: { kind: 'resource', types: [AwsResource.LbListener] },
  }

  it('redirects only when every action does', () => {
    expect(verdict(evaluate([plaintext], listener(['redirect'])))).toBe('pass')
    expect(
      verdict(evaluate([plaintext], listener(['redirect', 'redirect']))),
    ).toBe('pass')
    expect(
      verdict(evaluate([plaintext], listener(['redirect', 'forward']))),
    ).toBe('violation')
  })
})
