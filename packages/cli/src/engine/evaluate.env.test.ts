import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Rule } from '../spec/rule'
import { NormalizedResource, NormalizedValue } from '../hcl/model'
import { AwsResource, AwsAttribute, Environment, Effect } from '../vocabulary'

const prodOnly: Rule = {
  id: 'prod-rds-deletion-protection',
  target: { kind: 'resource', types: [AwsResource.DbInstance] },
  environment: Environment.Production,
  conditions: [
    { kind: 'mustBeTrue', attrs: [AwsAttribute.DeletionProtection] },
  ],
  effect: Effect.Block,
  message: 'Production RDS requires deletion protection',
}

const db = (
  environment?: NormalizedValue,
  attributes: NormalizedResource['attributes'] = {}, // deletion_protection absent -> would violate mustBeTrue
): NormalizedResource => ({
  type: AwsResource.DbInstance,
  name: 'd',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes,
  environment,
})

const envLit = (v: string): NormalizedValue => ({ kind: 'literal', value: v })

describe('evaluate — environment scoping', () => {
  it('applies to a resource whose environment matches', () => {
    const r = evaluate([prodOnly], [db(envLit('production'))])
    expect(r.violations).toHaveLength(1)
  })

  it('skips a resource in a different environment', () => {
    const r = evaluate([prodOnly], [db(envLit('staging'))])
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(0) // skipped entirely, not counted as a pass
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  // Up to 2.8.2 such a resource was left out, and nothing said so.
  it('reports a resource with no environment tag that the rule would not hold on', () => {
    const r = evaluate([prodOnly], [db(undefined)])
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(0)
    expect(r.couldNotEvaluate).toEqual([
      {
        ruleId: 'prod-rds-deletion-protection',
        resource: 'aws_db_instance.d',
        file: 'main.tf',
        line: 1,
        reason: 'environment is not known',
        detail:
          'no environment tag, and pluvian.json gives this root no environment. If it is production: must be true: deletion_protection',
      },
    ])
  })

  it('passes a resource with no environment tag that the rule holds on', () => {
    const r = evaluate(
      [prodOnly],
      [
        db(undefined, {
          deletion_protection: { kind: 'literal', value: true },
        }),
      ],
    )
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('reports a resource whose environment tag has a value that is not known', () => {
    const r = evaluate(
      [prodOnly],
      [db({ kind: 'unresolved', expr: '${var.env}' })],
    )
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate.map((c) => [c.reason, c.detail])).toEqual([
      [
        'environment is not known',
        'the environment tag is not known. If it is production: must be true: deletion_protection',
      ],
    ])
  })

  it('an unscoped rule still applies regardless of environment', () => {
    const unscoped: Rule = { ...prodOnly, environment: undefined }
    expect(evaluate([unscoped], [db(undefined)]).violations).toHaveLength(1)
  })
})
