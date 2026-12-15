import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Condition, Rule } from '../spec/rule'
import { NormalizedResource } from '../hcl/model'
import {
  AwsResource,
  AzureResource,
  GcpAttribute,
  GcpResource,
  IamMember,
  Port,
  Cidr,
  Effect,
  Tag,
} from '../vocabulary'

const denySsh: Rule = {
  id: 'no-public-ssh',
  target: { kind: 'resource', types: [AwsResource.SecurityGroup] },
  conditions: [
    { kind: 'denyIngress', ports: [Port.SSH], from: [Cidr.Internet] },
  ],
  effect: Effect.Block,
  message: 'SSH must not be open to the internet',
}

const lit = (v: string | number) => ({ kind: 'literal' as const, value: v })

describe('evaluate — ingress from other sources', () => {
  it('fires on a separate aws_vpc_security_group_ingress_rule resource', () => {
    const ruleRes: NormalizedResource = {
      type: AwsResource.VpcSecurityGroupIngressRule,
      name: 'ssh',
      file: 'main.tf',
      line: 1,
      ingress: [
        { fromPort: lit(22), toPort: lit(22), cidrBlocks: [lit('0.0.0.0/0')] },
      ],
      tags: { kind: 'resolved', keys: [] },
      attributes: {},
    }
    const report = evaluate([denySsh], [ruleRes])
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]?.resource).toBe(
      'aws_vpc_security_group_ingress_rule.ssh',
    )
  })

  it('reports couldNotEvaluate for a dynamic (unresolved) ingress', () => {
    const dyn: NormalizedResource = {
      type: AwsResource.SecurityGroup,
      name: 'dyn',
      file: 'main.tf',
      line: 1,
      ingress: [
        {
          fromPort: { kind: 'unresolved', expr: '${ingress.value.port}' },
          toPort: { kind: 'unresolved', expr: '${ingress.value.port}' },
          cidrBlocks: [{ kind: 'unresolved', expr: '${ingress.value.cidr}' }],
        },
      ],
      tags: { kind: 'resolved', keys: [] },
      attributes: {},
    }
    const report = evaluate([denySsh], [dyn])
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
  })
})

// A child resource is judged only by the condition it replaces a block of,
// and only for a rule on its parent (`CHILD_SCOPES` in ./scope.ts).
describe('evaluate — which rules judge a child resource', () => {
  const openSsh: NormalizedResource = {
    type: AwsResource.VpcSecurityGroupIngressRule,
    name: 'ssh',
    file: 'main.tf',
    line: 1,
    ingress: [
      { fromPort: lit(22), toPort: lit(22), cidrBlocks: [lit('0.0.0.0/0')] },
    ],
    tags: { kind: 'resolved', keys: [] },
    attributes: {},
  }

  // The separate form of a group's `security_rule` block.
  const azureRule: NormalizedResource = {
    ...openSsh,
    type: AzureResource.NetworkSecurityRule,
  }
  const onAzureGroups: Rule = {
    ...denySsh,
    target: {
      kind: 'resource',
      types: [AzureResource.NetworkSecurityGroup],
    },
  }

  it('judges a separate rule of an Azure group by denyIngress', () => {
    const report = evaluate([onAzureGroups], [azureRule])
    expect(report.violations.map((v) => v.resource)).toEqual([
      'azurerm_network_security_rule.ssh',
    ])
  })

  it('judges it once in a rule that names both types', () => {
    const onBoth: Rule = {
      ...denySsh,
      target: {
        kind: 'resource',
        types: [
          AzureResource.NetworkSecurityGroup,
          AzureResource.NetworkSecurityRule,
        ],
      },
    }
    expect(evaluate([onBoth], [azureRule]).violations).toHaveLength(1)
  })

  // The engine reads no egress of an Azure rule: a pass here would be one
  // nothing was checked for.
  it('does not judge it by denyEgress, nor in a rule on AWS groups', () => {
    const outbound: Rule = {
      ...onAzureGroups,
      conditions: [
        { kind: 'denyEgress', ports: [Port.SSH], from: [Cidr.Internet] },
      ],
    }
    for (const r of [outbound, denySsh]) {
      const report = evaluate([r], [azureRule])
      expect(report.violations).toHaveLength(0)
      expect(report.couldNotEvaluate).toHaveLength(0)
      expect(report.passed).toBe(0)
    }
  })

  it('does not judge it by another condition of a rule on its parent', () => {
    const tagged: Rule = {
      id: 'tagged',
      target: { kind: 'resource', types: [AwsResource.SecurityGroup] },
      conditions: [{ kind: 'mustHaveTags', tags: [Tag.Environment] }],
      effect: Effect.Block,
      message: 'tag it',
    }
    const report = evaluate([tagged], [openSsh])
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(0)
    expect(report.passed).toBe(0)
  })

  it('does not judge it by its condition in a rule on another type', () => {
    const onInstances: Rule = {
      ...denySsh,
      target: { kind: 'resource', types: [AwsResource.Instance] },
    }
    const report = evaluate([onInstances], [openSsh])
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(0)
    expect(report.passed).toBe(0)
  })
})

// Ways to write a GCP grant: an `_iam_member` and the resources that say the
// same in other words.
describe('evaluate — which rules judge another way to write a grant', () => {
  const made = (
    type: GcpResource,
    said: Partial<NormalizedResource>,
  ): NormalizedResource => ({
    type,
    name: 'x',
    file: 'main.tf',
    line: 1,
    ingress: [],
    tags: { kind: 'resolved', keys: [] },
    attributes: {},
    ...said,
  })
  const lit = (value: string) => ({ kind: 'literal' as const, value })
  const binding = made(GcpResource.StorageBucketIamBinding, {
    grants: { member: [lit(IamMember.AllUsers)], role: [lit('roles/owner')] },
  })
  const bucketAcl = made(GcpResource.StorageBucketAccessControl, {
    attributes: { role: lit('OWNER') },
    grants: { member: [lit(IamMember.AllUsers)] },
  })
  const onMembers = (condition: Condition, ...types: GcpResource[]): Rule => ({
    id: 'r',
    target: {
      kind: 'resource',
      types: [GcpResource.StorageBucketIamMember, ...types],
    },
    conditions: [condition],
    effect: Effect.Block,
    message: 'm',
  })
  const deny = (attr: GcpAttribute, value: string): Condition => ({
    kind: 'denyValue',
    attr,
    values: [value],
  })
  const said = (r: Rule, resource: NormalizedResource) => {
    const report = evaluate([r], [resource])
    return [
      report.violations.length,
      report.couldNotEvaluate.length,
      report.passed,
    ]
  }

  it('judges its member and its role by denyValue', () => {
    const everyone = deny(GcpAttribute.Member, IamMember.AllUsers)
    expect(said(onMembers(everyone), binding)).toEqual([1, 0, 0])
    expect(said(onMembers(everyone), bucketAcl)).toEqual([1, 0, 0])
    expect(
      said(onMembers(deny(GcpAttribute.Role, 'roles/owner')), binding),
    ).toEqual([1, 0, 0])
  })

  it('judges it once in a rule that names both types', () => {
    const both = onMembers(
      deny(GcpAttribute.Member, IamMember.AllUsers),
      GcpResource.StorageBucketIamBinding,
    )
    expect(said(both, binding)).toEqual([1, 0, 0])
  })

  // A pass here would be one nothing was checked for.
  it('does not judge it by what it does not say', () => {
    const notJudged: [Rule, NormalizedResource][] = [
      // The roles of an access control list are others.
      [onMembers(deny(GcpAttribute.Role, 'OWNER')), bucketAcl],
      [onMembers(deny(GcpAttribute.SpecialGroup, 'allUsers')), binding],
      [onMembers({ kind: 'mustBeSet', attrs: [GcpAttribute.Member] }), binding],
      // A grant on a project is none on a bucket.
      [
        onMembers(deny(GcpAttribute.Member, IamMember.AllUsers)),
        { ...binding, type: GcpResource.ProjectIamBinding },
      ],
    ]
    for (const [r, resource] of notJudged)
      expect(said(r, resource)).toEqual([0, 0, 0])
  })
})
