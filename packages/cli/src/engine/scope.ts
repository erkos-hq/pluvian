/**
 * Which resources a rule's condition judges, beyond the rule's own types.
 * The engine's resource pass reads these (`evaluate.ts`), and so does the
 * corpus oracle (scripts/oracle/scope.ts), to know when a rule has nothing
 * to judge.
 */
import type { Condition } from '../spec/rule'
import { AwsResource } from '../vocabulary'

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
  readonly parent: AwsResource
  readonly child: AwsResource
}

/**
 * Decomposed "child" resources, governed by a rule on their parent type:
 * separate ingress- and egress-rule resources for `denyIngress` and
 * `denyEgress`, separate bucket-ACL resources for `denyAcl` (each a modern
 * replacement for an inline block or argument). Per condition, so
 * `mustHaveTags` on a security group does not reach its rules.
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
    kind: 'denyEgress',
    parent: AwsResource.SecurityGroup,
    child: AwsResource.VpcSecurityGroupEgressRule,
  },
  {
    kind: 'denyAcl',
    parent: AwsResource.S3Bucket,
    child: AwsResource.S3BucketAcl,
  },
]
