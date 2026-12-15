/**
 * Which resources a rule's condition judges, beyond the rule's own types.
 * The engine's resource pass reads these (`evaluate.ts`), and so does the
 * corpus oracle (scripts/oracle/scope.ts), to know when a rule has nothing
 * to judge.
 */
import type { Condition } from '../spec/rule'
import {
  AwsResource,
  AzureResource,
  GcpAttribute,
  GcpResource,
  type AnyAttribute,
  type AnyResource,
} from '../vocabulary'

/**
 * Conditions checked in a pass of their own (outputs, variables and
 * locals, settings, module calls, the project), whatever the rule's target:
 * never against a resource.
 */
export const PROJECT_KINDS: ReadonlySet<Condition['kind']> = new Set<
  Condition['kind']
>([
  'denyInsensitiveSecretOutput',
  'denyInsensitiveVariable',
  'denyPlaintextLocalSecret',
  'requireExactTerraformVersion',
  'denyFloatingProviderVersion',
  'requireEncryptedBackend',
  'denyLocalBackend',
  'denyFloatingModuleVersion',
  'requireResource',
])

/** A separate resource that a condition on its parent type judges too. */
export interface ChildScope {
  readonly kind: Condition['kind']
  readonly parent: AnyResource
  readonly child: AnyResource
  /** If given, only a condition on one of these attributes judges it. */
  readonly attrs?: readonly AnyAttribute[]
}

/** What another way to write a GCP grant says too (`grants` in `hcl/model.ts`). */
const MEMBER = [GcpAttribute.Member]
const MEMBER_AND_ROLE = [GcpAttribute.Member, GcpAttribute.Role]

/**
 * Decomposed "child" resources, governed by a rule on their parent type:
 * separate ingress- and egress-rule resources for `denyIngress` and
 * `denyEgress` (of an Azure group, for `denyIngress` only: the engine reads no
 * egress of it), separate bucket-ACL resources for `denyAcl`. Each stands for
 * an inline block or argument of its parent. Per condition, so `mustHaveTags`
 * on a security group does not reach its rules.
 *
 * For a GCP `_iam_member`, the parent is one way to write a grant and the child
 * another: `denyValue` on its member or role judges a binding and a policy too,
 * and on its member the access control lists of a bucket, whose roles are others.
 *
 * An entry changes what a rule has to judge, and the corpus oracle gives P to
 * a rule with nothing to judge: after a change here, run
 * `npm run corpus:label`. tests/corpus/labels.corpus.ts fails on a committed P
 * that an entry added here makes wrong.
 */
export const CHILD_SCOPES: readonly ChildScope[] = [
  {
    kind: 'denyIngress',
    parent: AwsResource.SecurityGroup,
    child: AwsResource.VpcSecurityGroupIngressRule,
  },
  {
    kind: 'denyIngress',
    parent: AwsResource.SecurityGroup,
    child: AwsResource.SecurityGroupRule,
  },
  {
    kind: 'denyIngress',
    parent: AzureResource.NetworkSecurityGroup,
    child: AzureResource.NetworkSecurityRule,
  },
  {
    kind: 'denyEgress',
    parent: AwsResource.SecurityGroup,
    child: AwsResource.VpcSecurityGroupEgressRule,
  },
  {
    kind: 'denyAcl',
    parent: AwsResource.S3Bucket,
    child: AwsResource.S3BucketAcl,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.StorageBucketIamMember,
    child: GcpResource.StorageBucketIamBinding,
    attrs: MEMBER_AND_ROLE,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.StorageBucketIamMember,
    child: GcpResource.StorageBucketIamPolicy,
    attrs: MEMBER_AND_ROLE,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.StorageBucketIamMember,
    child: GcpResource.StorageBucketAccessControl,
    attrs: MEMBER,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.StorageBucketIamMember,
    child: GcpResource.StorageBucketAcl,
    attrs: MEMBER,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.StorageBucketIamMember,
    child: GcpResource.StorageDefaultObjectAcl,
    attrs: MEMBER,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.ProjectIamMember,
    child: GcpResource.ProjectIamBinding,
    attrs: MEMBER_AND_ROLE,
  },
  {
    kind: 'denyValue',
    parent: GcpResource.ProjectIamMember,
    child: GcpResource.ProjectIamPolicy,
    attrs: MEMBER_AND_ROLE,
  },
]
