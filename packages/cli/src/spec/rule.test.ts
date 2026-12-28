import { describe, it, expect } from 'vitest'
import { rule, type RuleBuilder } from './rule'
import { AwsAttribute, AwsResource, Port, Cidr, Effect } from '../vocabulary'

describe('RuleBuilder.validate', () => {
  it('produces a normalized Rule for a complete rule', () => {
    const r = rule()
      .resource(AwsResource.SecurityGroup)
      .denyIngress(Port.SSH, Port.RDP)
      .message('no public ssh/rdp')
      .validate(0)

    expect(r).toEqual({
      ok: true,
      value: {
        id: 'rule-1',
        target: { kind: 'resource', types: [AwsResource.SecurityGroup] },
        conditions: [
          {
            kind: 'denyIngress',
            ports: [Port.SSH, Port.RDP],
            from: [Cidr.Internet, Cidr.InternetV6],
          },
        ],
        effect: Effect.Block,
        message: 'no public ssh/rdp',
        rationale: undefined,
      },
    })
  })

  it('accumulates all problems for an incomplete rule', () => {
    const r = rule().validate(2)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      const problems = r.error.map((e) => e.problem)
      expect(problems).toContain('missing .message()')
      expect(problems).toContain('missing .resource() or .allResources()')
      expect(problems).toContain('no conditions')
      expect(r.error.every((e) => e.ruleIndex === 2)).toBe(true)
    }
  })

  it('honors an explicit effect override', () => {
    const r = rule()
      .resource(AwsResource.SecurityGroup)
      .denyIngress(Port.SSH)
      .onViolation(Effect.Warn)
      .message('warn only')
      .validate(0)
    expect(r.ok && r.value.effect).toBe(Effect.Warn)
  })

  it('carries .unlessTrue() into the rule, and has none without it', () => {
    const base = () =>
      rule()
        .resource(AwsResource.DbInstance)
        .mustBeTrue(AwsAttribute.StorageEncrypted)
        .message('m')
    const given = base().unlessTrue(AwsAttribute.PubliclyAccessible).validate(0)
    expect(given.ok && given.value.unlessTrue).toBe('publicly_accessible')
    expect(given.ok && given.value.conditions).toHaveLength(1)
    const none = base().validate(0)
    expect(none.ok).toBe(true)
    expect(none.ok && none.value.unlessTrue).toBeUndefined()
  })

  it('takes one attribute in .unlessTrue(), once', () => {
    const problems = (build: (b: RuleBuilder) => RuleBuilder) => {
      const r = build(
        rule()
          .resource(AwsResource.DbInstance)
          .mustBeTrue(AwsAttribute.StorageEncrypted)
          .message('m'),
      ).validate(0)
      return r.ok ? [] : r.error.map((e) => e.problem)
    }
    const untyped = (...attrs: unknown[]) =>
      problems((b) =>
        (
          b as unknown as { unlessTrue: (...a: unknown[]) => RuleBuilder }
        ).unlessTrue(...attrs),
      )
    expect(untyped()).toEqual([
      '.unlessTrue(): argument 1 is undefined. Is an enum member misspelled, or no longer there?',
    ])
    expect(untyped('a', 'b')).toEqual([
      '.unlessTrue() takes 1 argument (got 2)',
    ])
    expect(
      problems((b) =>
        b
          .unlessTrue(AwsAttribute.PubliclyAccessible)
          .unlessTrue(AwsAttribute.MultiAz),
      ),
    ).toEqual(['.unlessTrue() is given twice: only the last one would count'])
  })

  it('builds a requireResource condition (project-level presence)', () => {
    const r = rule()
      .allResources()
      .requireResource(AwsResource.AccessAnalyzer)
      .message('an Access Analyzer must exist')
      .validate(0)
    expect(r).toEqual({
      ok: true,
      value: {
        id: 'rule-1',
        target: { kind: 'all' },
        conditions: [
          { kind: 'requireResource', type: AwsResource.AccessAnalyzer },
        ],
        effect: Effect.Block,
        message: 'an Access Analyzer must exist',
        rationale: undefined,
      },
    })
  })
})
