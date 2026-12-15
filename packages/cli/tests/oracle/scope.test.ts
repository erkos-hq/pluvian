import { describe, it, expect } from 'vitest'
import { AwsResource } from '../../src/vocabulary/aws'
import { AzureResource } from '../../src/vocabulary/azure'
import { GcpResource } from '../../src/vocabulary/gcp'
import { judgedTypes, namedLike } from '../../scripts/oracle/scope'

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
    expect(
      judgedTypes('denyIngress', [AzureResource.NetworkSecurityGroup])
        ?.children,
    ).toEqual([AzureResource.NetworkSecurityRule])
    expect(
      judgedTypes('denyValue', [GcpResource.ProjectIamMember])?.children,
    ).toEqual([GcpResource.ProjectIamBinding, GcpResource.ProjectIamPolicy])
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

describe('namedLike', () => {
  it('finds a declared type named as a type is, all but its last word', () => {
    expect(
      namedLike(
        [AwsResource.S3Bucket],
        [AwsResource.IamUser, AwsResource.S3BucketVersioning],
      ),
    ).toEqual({
      type: AwsResource.S3BucketVersioning,
      like: AwsResource.S3Bucket,
    })
    expect(
      namedLike([AwsResource.DbInstance], [AwsResource.DbSubnetGroup]),
    ).toEqual({ type: AwsResource.DbSubnetGroup, like: AwsResource.DbInstance })
  })

  it('reads each of the rule’s types', () => {
    expect(
      namedLike(
        [AwsResource.S3Bucket, AwsResource.DbInstance],
        [AwsResource.DbSubnetGroup],
      ),
    ).toEqual({ type: AwsResource.DbSubnetGroup, like: AwsResource.DbInstance })
  })

  // A type of two words shares its first, the provider's, with every type of
  // the provider.
  it('reads a type of two words by its provider', () => {
    expect(namedLike([AwsResource.Instance], [AwsResource.IamUser])).toEqual({
      type: AwsResource.IamUser,
      like: AwsResource.Instance,
    })
  })

  it('finds none in a type named otherwise, nor in the type itself', () => {
    expect(
      namedLike(
        [AwsResource.S3Bucket],
        [
          AwsResource.S3Bucket,
          AwsResource.IamUser,
          'aws_s3control_bucket',
          'google_s3_bucket_x',
        ],
      ),
    ).toBeUndefined()
    expect(namedLike([AwsResource.S3Bucket], [])).toBeUndefined()
  })
})
