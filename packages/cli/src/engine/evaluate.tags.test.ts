import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Rule } from '../spec/rule'
import { NormalizedResource, TagsInfo } from '../hcl/model'
import { AwsResource, Tag, Effect } from '../vocabulary'

const requireTags: Rule = {
  id: 'required-tags',
  target: { kind: 'all' },
  conditions: [
    { kind: 'mustHaveTags', tags: [Tag.Team, Tag.CostCenter, Tag.Environment] },
  ],
  effect: Effect.Block,
  message: 'Required tags missing: team, cost_center, environment',
}

const res = (tags: TagsInfo): NormalizedResource => ({
  type: AwsResource.S3Bucket,
  name: 'data',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags,
  attributes: {},
})

describe('evaluate (mustHaveTags)', () => {
  it('flags a resource missing required tags', () => {
    const report = evaluate(
      [requireTags],
      [res({ kind: 'resolved', keys: ['team'] })],
    )
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]?.resource).toBe('aws_s3_bucket.data')
  })

  it('passes when all required tags are present', () => {
    const report = evaluate(
      [requireTags],
      [
        res({
          kind: 'resolved',
          keys: ['team', 'cost_center', 'environment', 'extra'],
        }),
      ],
    )
    expect(report.violations).toHaveLength(0)
    expect(report.passed).toBe(1)
  })

  it('reports couldNotEvaluate when tags are an unresolved reference', () => {
    const report = evaluate([requireTags], [res({ kind: 'unresolved' })])
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
    expect(report.couldNotEvaluate[0]?.reason).toMatch(/tags/i)
  })

  it('passes when required tags are within a PARTIAL set', () => {
    const report = evaluate(
      [requireTags],
      [res({ kind: 'partial', keys: ['team', 'cost_center', 'environment'] })],
    )
    expect(report.violations).toHaveLength(0)
    expect(report.passed).toBe(1)
  })

  it('could-not-evaluate (not violation) when a required tag is outside a PARTIAL set', () => {
    // team present, but cost_center/environment could still come from a
    // merged var.tags — so we must NOT claim a violation.
    const report = evaluate(
      [requireTags],
      [res({ kind: 'partial', keys: ['team'] })],
    )
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
    expect(report.couldNotEvaluate[0]?.reason).toMatch(/cost_center/)
  })

  // Every key pluvian could not read starts with known text (a template key,
  // `"kubernetes.io/cluster/${var.name}"`): a required tag that starts with
  // none of it cannot be one of those keys.
  describe('a PARTIAL set whose unread keys start with known text', () => {
    const partial = (keys: string[], unknownPrefixes: string[]) =>
      res({ kind: 'partial', keys, unknownPrefixes })

    it('is a violation for a tag none of them can be', () => {
      const report = evaluate(
        [requireTags],
        [partial(['team', 'environment'], ['kubernetes.io/cluster'])],
      )
      expect(report.violations.map((v) => v.detail)).toEqual([
        'missing tags: cost_center',
      ])
    })

    it('could-not-evaluate when one of them can be the tag', () => {
      const report = evaluate(
        [requireTags],
        [partial(['team', 'environment'], ['kubernetes.io/cluster', 'cost'])],
      )
      expect(report.violations).toHaveLength(0)
      expect(report.couldNotEvaluate[0]?.reason).toMatch(/cost_center/)
    })

    it('is a violation for the tags none can be, naming the others', () => {
      const report = evaluate([requireTags], [partial(['team'], ['cost'])])
      expect(report.violations.map((v) => v.detail)).toEqual([
        'missing tags: environment (could not evaluate: cost_center)',
      ])
    })
  })
})
