import { describe, it, expect } from 'vitest'
import { AwsResource } from '../../src/vocabulary/aws'
import { judgedTypes } from '../../scripts/oracle/scope'

describe('judgedTypes', () => {
  const group = [AwsResource.SecurityGroup]

  it('judges the rule’s own types', () => {
    expect(judgedTypes('mustHaveTags', group)).toEqual({
      types: [AwsResource.SecurityGroup],
      children: [],
    })
  })

  // inScope in src/engine/evaluate.ts.
  it('judges the separate resources that replace a block of the type', () => {
    expect(judgedTypes('denyIngress', group)?.children).toEqual([
      AwsResource.VpcSecurityGroupIngressRule,
      AwsResource.SecurityGroupRule,
    ])
    expect(judgedTypes('denyEgress', group)?.children).toEqual([
      AwsResource.VpcSecurityGroupEgressRule,
    ])
    expect(judgedTypes('denyAcl', [AwsResource.S3Bucket])?.children).toEqual([
      AwsResource.S3BucketAcl,
    ])
  })

  it('judges no child of a type the rule is not on', () => {
    expect(judgedTypes('denyIngress', [AwsResource.Instance])).toEqual({
      types: [AwsResource.Instance],
      children: [],
    })
  })

  // The engine checks these in passes of their own, whatever the target.
  it('judges no resource type for a condition on the project', () => {
    for (const kind of [
      'requireResource',
      'denyFloatingModuleVersion',
      'denyLocalBackend',
      'denyInsensitiveVariable',
      'denyInsensitiveSecretOutput',
    ] as const)
      expect(judgedTypes(kind, group)).toBeUndefined()
  })
})
