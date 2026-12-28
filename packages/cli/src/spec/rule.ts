import {
  Port,
  Cidr,
  Effect,
  Tag,
  Acl,
  Environment,
  Approver,
  Block,
  Provisioner,
  AnyResource,
  AnyAttribute,
} from '../vocabulary'
import { Result, ok, err } from '../result/result'
import { RuleValidationError } from '../result/errors'
import { ARGUMENTS, Method, argumentProblems, repeatProblem } from './arguments'

export type ResourceTarget =
  | { readonly kind: 'resource'; readonly types: AnyResource[] }
  | { readonly kind: 'all' }

/** Discriminated union so the engine dispatches one evaluator per kind. */
export type Condition =
  | {
      readonly kind: 'denyIngress'
      readonly ports: Port[]
      readonly from: Cidr[]
    }
  | {
      readonly kind: 'denyEgress'
      readonly ports: Port[]
      readonly from: Cidr[]
    }
  | { readonly kind: 'mustHaveTags'; readonly tags: string[] }
  | { readonly kind: 'mustBeTrue'; readonly attrs: AnyAttribute[] }
  | { readonly kind: 'mustBeFalse'; readonly attrs: AnyAttribute[] }
  // AwsAttribute must be present (any value — literal or reference); absent is
  // the violation. For "must configure X" where any value beats the default,
  // e.g. CloudTrail `kms_key_id`.
  | { readonly kind: 'mustBeSet'; readonly attrs: AnyAttribute[] }
  | { readonly kind: 'denyWhenTrue'; readonly attrs: AnyAttribute[] }
  | { readonly kind: 'denyAcl'; readonly acls: Acl[] }
  | {
      readonly kind: 'mustEqual'
      readonly attr: AnyAttribute
      readonly value: string
      /** Left out: could-not-evaluate, for this reason (not a violation). */
      readonly leftOutReason?: string
    }
  | {
      readonly kind: 'mustBeAtLeast'
      readonly attr: AnyAttribute
      readonly min: number
      /** Left out: could-not-evaluate, for this reason (not a violation). */
      readonly leftOutReason?: string
    }
  | {
      readonly kind: 'mustBeAtMost'
      readonly attr: AnyAttribute
      readonly max: number
      /** Left out: could-not-evaluate, for this reason (not a violation). */
      readonly leftOutReason?: string
    }
  | { readonly kind: 'denyIamWildcard' }
  // Flag an Allow statement with `Principal: "*"` (public access — everyone
  // can access the resource). CIS AWS: S3 bucket policies should not grant
  // public access.
  | { readonly kind: 'denyPublicPrincipal' }
  // Require the resource's `policy` to deny non-SSL transport — a `Deny`
  // statement with `Condition: { Bool: { "aws:SecureTransport": "false" } }`
  // (CIS AWS — S3 bucket policies should reject HTTP). Zero-arg; targets any
  // resource with a parsed `policy` attribute (S3 bucket policies, IAM
  // policies, KMS key policies, …), or a role's policies (`policyOf`).
  | { readonly kind: 'requireSslOnlyPolicy' }
  | {
      readonly kind: 'listContains'
      readonly attr: AnyAttribute
      readonly values: string[]
    }
  | {
      readonly kind: 'listMustInclude'
      readonly attr: AnyAttribute
      readonly values: string[]
    }
  | {
      readonly kind: 'denyValue'
      readonly attr: AnyAttribute
      readonly values: string[]
    }
  // Allowlist: the attribute's value must be one of `values`; absent or any
  // other value is the violation (the mirror of denyValue).
  | {
      readonly kind: 'mustBeOneOf'
      readonly attr: AnyAttribute
      readonly values: string[]
      /** Left out: could-not-evaluate, for this reason (not a violation). */
      readonly leftOutReason?: string
    }
  | { readonly kind: 'denyPlaintextListener' }
  | { readonly kind: 'denyPrivilegedContainers' }
  // Flag ECS containers with plaintext secrets in `environment` variables —
  // an env var whose name matches a secret-like pattern (PASSWORD, SECRET,
  // KEY, TOKEN, CREDENTIAL) and whose value is a literal (not a reference).
  | { readonly kind: 'denyPlaintextEnvSecrets' }
  | { readonly kind: 'denyLiteral'; readonly attrs: AnyAttribute[] }
  // Cross-resource: this resource must be referenced by a separate resource
  // of `childType` through its `via` attribute (e.g. an S3 bucket must have a
  // matching aws_s3_bucket_server_side_encryption_configuration).
  | {
      readonly kind: 'mustHaveAssociated'
      readonly childType: AnyResource
      readonly via: AnyAttribute
    }
  // Cross-resource: flag this resource if a separate `childType` resource
  // references it via `via` (e.g. an IAM user with an inline
  // aws_iam_user_policy — managed policies are the safe pattern).
  | {
      readonly kind: 'denyIfAssociated'
      readonly childType: AnyResource
      readonly via: AnyAttribute
    }
  // Same-resource: this resource must declare a given nested block.
  | { readonly kind: 'mustHaveBlock'; readonly block: Block }
  // Same-resource: this resource must NOT declare a given nested block
  // (e.g. a GCP instance `access_config` = an ephemeral public IP).
  | { readonly kind: 'denyBlockPresence'; readonly block: Block }
  // Same-resource: flag if `lifecycle { ignore_changes = [...] }` lists any of
  // the given attribute paths — hiding drift on security-critical attrs
  // bypasses governance. `ignore_changes` entries are attribute PATHS (bare
  // identifiers hcl2json wraps as `${tags}`), not value refs, so a dedicated
  // matcher strips the interpolation wrapper.
  | { readonly kind: 'denyIgnoreChanges'; readonly attrs: string[] }
  // Same-resource: this resource must NOT declare any of the named provisioner
  // types (e.g. `local-exec`/`remote-exec`), which run arbitrary commands on
  // apply/destroy — a supply-chain / exfiltration surface.
  | { readonly kind: 'denyProvisioner'; readonly names: string[] }
  // Output-surface: an output whose `value` shows a secret-bearing
  // attribute (a full `type.attr` string, name wildcarded — e.g.
  // `aws_db_instance.password`) must set `sensitive = true`, else it
  // leaks the secret in state / CI logs. Applies to `output` blocks, evaluated
  // in the outputs pass (not against resources).
  | {
      readonly kind: 'denyInsensitiveSecretOutput'
      readonly secretAttrs: string[]
    }
  // Binding-surface: a `variable` whose name looks like a secret (PASSWORD,
  // SECRET, KEY, TOKEN, CREDENTIAL) must set `sensitive = true`, else it leaks
  // in plans / logs. Zero-arg (built-in name pattern). Evaluated in the
  // bindings pass (not against resources).
  | { readonly kind: 'denyInsensitiveVariable' }
  // Binding-surface: a `locals` entry whose name looks like a secret AND whose
  // value is a plaintext literal (not a `${ref}`) — a hardcoded secret. The
  // safe pattern is a reference (Secrets Manager / SSM). Zero-arg. Evaluated
  // in the bindings pass.
  | { readonly kind: 'denyPlaintextLocalSecret' }
  // Settings-surface: `terraform.required_version` must be an EXACT pin
  // (`= X.Y.Z`). A floating constraint (bare `X.Y.Z`, `~>`, `>=`) lets the TF
  // engine drift → supply-chain / consistency risk. Zero-arg. Evaluated in
  // the settings pass.
  | { readonly kind: 'requireExactTerraformVersion' }
  // Settings-surface: the named providers' `required_providers` version
  // constraints must be pinned (`=` exact or `~>` pessimistic — both block a
  // major-version drift). A floating constraint (bare, `>=`, `>`) is the
  // violation, or an absent entry of a provider that is in use. Evaluated in
  // the settings pass.
  | { readonly kind: 'denyFloatingProviderVersion'; readonly names: string[] }
  // Settings-surface: a declared state backend must be encrypted. Flags one whose
  // `encrypt` is not literally true; no backend passes (`denyLocalBackend` asks
  // for one). Zero-arg. Evaluated in the settings pass.
  | { readonly kind: 'requireEncryptedBackend' }
  // Settings-surface: the state backend must NOT be `local` (or absent — which
  // Terraform treats as local). Local state is unencrypted, unshared, and not
  // locked → a catastrophic leak / corruption risk for any team. Zero-arg.
  | { readonly kind: 'denyLocalBackend' }
  // Same-resource: a `connection {}` block (used by file/remote-exec
  // provisioners) with a plaintext secret — a `private_key`/`password`/token
  // literal (not a `${ref}`). The safe pattern is a reference (Secrets Manager
  // / SSM / a file path read at runtime). Zero-arg (built-in secret-name
  // pattern, scans connection.* attributes).
  | { readonly kind: 'denyPlaintextConnectionSecret' }
  // Module-call-surface: a registry module (`source = "terraform-aws-modules/
  // vpc/aws"`) must pin its `version` (`=` or `~>` — both block a major drift).
  // A floating constraint (bare, `>=`) or absent version is the violation.
  // Local modules (`./`/`../`) carry no version and are never flagged.
  // Zero-arg. Evaluated in the module-calls pass.
  | { readonly kind: 'denyFloatingModuleVersion' }
  // Same-resource: flag if the resource's provider region is NOT in the
  // approved list (GDPR/LGPD data residency — e.g. data must stay in EU
  // regions). A resource whose region is unknown (no provider block) degrades
  // to could-not-evaluate — never a false pass.
  | { readonly kind: 'denyNonApprovedRegion'; readonly regions: string[] }
  // Project-level: at least one resource of `type` must exist anywhere in the
  // scanned project (e.g. an `aws_accessanalyzer_analyzer` for CIS 1.20, or
  // an `aws_cloudtrail` for an org that mandates one). NOT a per-resource
  // check — evaluated once in the PROJECT pass. Violations carry a synthetic
  // `<project>:0` location since absence has no resource to pin to. The
  // rule's filters (`.environment()`, `.providerAlias()`, `.region()`,
  // `.unlessTrue()`) are ignored for this condition (it is about the project as a
  // whole). Pair with `.allResources()`; combine freely with per-resource conditions.
  | { readonly kind: 'requireResource'; readonly type: AnyResource }
  // v2 graph layer (doc 10): deny if this resource can reach a resource of
  // `targetType` through any chain of references. The "no DB in a public
  // subnet" rule = denyIfReachable('aws_internet_gateway'). Uses the graph's
  // bidirectional BFS (direction default 'both').
  | {
      readonly kind: 'denyIfReachable'
      readonly targetType: AnyResource
      readonly direction?: 'forward' | 'reverse' | 'both'
    }
  // v2 graph layer (doc 10): deny if this resource shares a `sharedType`
  // resource (e.g. a security group) with a resource of `otherType` (e.g.
  // a public load balancer). Lateral-movement prevention.
  | {
      readonly kind: 'denyIfSharedWith'
      readonly sharedType: AnyResource
      readonly otherType: AnyResource
    }
  // v2 graph layer (doc 10): deny if this resource can reach a `targetType`
  // whose `attr` is in `values`. Combines graph traversal + attribute check.
  // Use case: "bucket → kms_key → enable_key_rotation must not be 'false'."
  | {
      readonly kind: 'denyIfReachableAttr'
      readonly targetType: AnyResource
      readonly attr: AnyAttribute
      readonly values: readonly (string | number)[]
      readonly direction?: 'forward' | 'reverse' | 'both'
    }

/**
 * The conditions `couldNotEvaluateWhenLeftOut` applies to: each reads one
 * attribute, and a left-out attribute violates it.
 */
const LEFT_OUT_KINDS = [
  'mustEqual',
  'mustBeOneOf',
  'mustBeAtLeast',
  'mustBeAtMost',
] as const satisfies readonly Condition['kind'][]

export type LeftOutCondition = Extract<
  Condition,
  { kind: (typeof LEFT_OUT_KINDS)[number] }
>

export const isLeftOutCondition = (c: Condition): c is LeftOutCondition =>
  (LEFT_OUT_KINDS as readonly string[]).includes(c.kind)

const MISPLACED_LEFT_OUT =
  '.couldNotEvaluateWhenLeftOut() applies to the last condition before it, ' +
  'which must be .mustEqual(), .mustBeOneOf(), .mustBeAtLeast() or ' +
  '.mustBeAtMost()'

/** What a rule can want done if pluvian cannot evaluate it. It is reported anyway,
 *  so a warning would change nothing. */
export type UnknownEffect = Effect.Block | Effect.RequireApproval

export interface Rule {
  readonly id: string
  readonly target: ResourceTarget
  /** If set, the rule applies only to resources in this environment. A resource
   *  whose environment is not known may be in it: see `.environment()`. */
  readonly environment?: Environment
  /**
   * If set, the rule applies only to resources pinned to this provider alias
   * (`provider = aws.dr` → "dr"). Lets orgs scope rules to a specific account/
   * region provider without modeling the region itself. Undefined → applies to
   * every resource regardless of its provider alias.
   */
  readonly providerAlias?: string
  /** If set, the rule applies only to resources whose provider region is in
   *  this allowlist (e.g. `['eu-west-1', 'europe-west1']` for GDPR residency).
   *  A resource whose region is not known may be in it: see `.region()`. */
  readonly regions?: string[]
  /** If set, the rule does not apply to a resource where this attribute is `true`.
   *  Where its value is not known, the rule may apply: see `.unlessTrue()`. */
  readonly unlessTrue?: AnyAttribute
  readonly conditions: Condition[]
  readonly effect: Effect
  /** Without one, what could not be evaluated is only reported. */
  readonly onCouldNotEvaluate?: UnknownEffect
  readonly message: string
  readonly rationale?: string
  /** For require_approval rules: who must sign off. */
  readonly approvers?: Approver[]
}

/**
 * The authored surface (doc 02). The builder IS the rule object;
 * `validate()` (called by the engine on load) returns a normalized Rule
 * on success or ACCUMULATES problems on failure (doc 06, ROP form).
 */
export class RuleBuilder {
  private _id?: string
  private _target?: ResourceTarget
  private _environment?: Environment
  private _providerAlias?: string
  private _regions?: string[]
  private _unlessTrue?: AnyAttribute
  private _conditions: Condition[] = []
  private _effect: Effect = Effect.Block
  private _onCouldNotEvaluate?: UnknownEffect
  private _message?: string
  private _rationale?: string
  private _approvers: Approver[] = []
  /** Misuse found while building, reported by `validate()`. */
  private _problems: string[] = []
  /** The methods called since the last `validate()`. `pack()` takes some out. */
  private _called: Method[] = []

  // Every method but `validate()` has its call checked before it runs, in one
  // place: none can be without it, and an argument that a method does not
  // declare is seen.
  static {
    for (const name of Object.keys(ARGUMENTS) as Method[]) {
      const method = this.prototype[name] as (...args: unknown[]) => RuleBuilder
      Object.defineProperty(this.prototype, name, {
        value: function (this: RuleBuilder, ...args: unknown[]) {
          this._problems.push(...argumentProblems(name, args))
          const repeat = repeatProblem(name, this._called)
          if (repeat !== undefined && !this._problems.includes(repeat))
            this._problems.push(repeat)
          this._called.push(name)
          return method.apply(this, args)
        },
      })
    }
  }

  resource(...types: AnyResource[]): this {
    this._target = { kind: 'resource', types }
    return this
  }

  allResources(): this {
    this._target = { kind: 'all' }
    return this
  }

  /**
   * Assign a stable, human-readable rule ID for use in ignore directives
   * and JSON output. If not set, pluvian auto-generates `rule-<N>` (positional
   * — fragile if rules are reordered). A stable ID (`no-public-ssh`) makes
   * `# pluvian:ignore no-public-ssh: <reason>` safe across reorders. Must be
   * unique within the spec and match `[a-z][a-z0-9-]*`.
   */
  id(id: string): this {
    this._id = id
    return this
  }

  /**
   * Scope the rule to resources in this environment. The environment of a
   * resource is the one that `pluvian.json` gives its root, else what its
   * `environment` tag or label says (the key in any letter case; `Production`,
   * `prod` and `prd` are production).
   *
   * A resource in another environment is left out. One whose environment is
   * not known (no tag, a tag without a value that pluvian knows, a name such as
   * `qa`) may be in this one, so the rule is evaluated on it: where it holds,
   * that is a pass, and where it would be a violation, the finding is
   * could-not-evaluate (`environment is not known`) and says what the rule
   * would report. `.onCouldNotEvaluate()` decides what that does.
   */
  environment(env: Environment): this {
    this._environment = env
    return this
  }

  /**
   * Scope the rule to resources pinned to this provider alias (`provider =
   * aws.dr` → "dr"). Lets orgs target rules at a specific account/region
   * provider (e.g. stricter controls in the dr account) without modeling the
   * region itself. A resource on the default provider (no `provider` arg) is
   * skipped by an alias-scoped rule. This is a filter, not a check — pair it
   * with a condition. The alias is written on the resource, so it is always
   * known.
   */
  providerAlias(alias: string): this {
    this._providerAlias = alias
    return this
  }

  /**
   * Scope the rule to resources in the listed provider regions (e.g.
   * `.region('eu-west-1', 'europe-west1')` for GDPR residency). The region of
   * a resource is the one of its provider block, also where a local or a
   * variable gives it.
   *
   * A resource in another region is left out. One whose region is not known
   * (no provider block with a region, or a reference without a value) may be
   * in one of these, so the rule is evaluated on it as `.environment()` says:
   * a pass where it holds, and a could-not-evaluate finding (`region is not
   * known`) where it would be a violation.
   */
  region(...regions: (string & {})[]): this {
    this._regions = regions
    return this
  }

  /**
   * Leave out the resources where this attribute is `true`, because what the rule
   * asks for does not apply to them: `.unlessTrue(GcpAttribute.EnableAutopilot)`
   * for a setting that Google makes itself on such a cluster. This is a filter,
   * not a check: on a resource that it leaves out, the rule reports nothing and
   * counts no check that passed.
   *
   * Only a `true` that pluvian knows leaves a resource out. The rule applies
   * where the attribute is `false` or left out, also if the provider's default
   * is `true`. Where the value is not known, the rule is evaluated as
   * `.environment()` says: a pass where it holds, and a could-not-evaluate
   * finding (`enable_autopilot is not known`) where it would be a violation.
   *
   * It takes one attribute, of the resource that the finding is on. In a nested
   * block that is there more than once, it has to be `true` in each.
   */
  unlessTrue(attr: AnyAttribute): this {
    this._unlessTrue = attr
    return this
  }

  /**
   * Fails when a rule of the resource opens one of the ports to the internet:
   * a source that holds more public addresses than a /8 of IPv4 or a /16 of
   * IPv6. So `0.0.0.0/0` and `::/0`, and `0.0.0.0/1` or `2000::/3` as well.
   * Each source is judged by itself (`engine/ranges.ts`).
   */
  denyIngress(...ports: Port[]): this {
    this._conditions.push({
      kind: 'denyIngress',
      ports,
      from: [Cidr.Internet, Cidr.InternetV6],
    })
    return this
  }

  /** The same for the way out, in the security groups of AWS. */
  denyEgress(...ports: Port[]): this {
    this._conditions.push({
      kind: 'denyEgress',
      ports,
      from: [Cidr.Internet, Cidr.InternetV6],
    })
    return this
  }

  /**
   * Required tag KEYS. Accepts the built-in `Tag` enum AND org-specific
   * keys — because tag taxonomies are org-defined, unlike cloud-fixed
   * resource types/ports. Always back org keys with your OWN `enum` (never
   * bare strings) so typos stay compile errors:
   *
   *   enum OrgTag { ApmId = 'apm_id', CmdbAppId = 'cmdb_app_id' }
   *   rule().resource(...).mustHaveTags(OrgTag.ApmId, Tag.Environment)
   *
   * The `string & {}` keeps `Tag` autocomplete while allowing your enum's
   * (string-valued) members through.
   */
  mustHaveTags(...tags: (Tag | (string & {}))[]): this {
    this._conditions.push({ kind: 'mustHaveTags', tags })
    return this
  }

  mustBeTrue(...attrs: AnyAttribute[]): this {
    this._conditions.push({ kind: 'mustBeTrue', attrs })
    return this
  }

  /** AnyAttribute must be explicitly false; absent counts as a violation
   *  (use for attributes whose insecure provider default is `true`), but is
   *  could-not-evaluate where a copy can take it from its source
   *  (`engine/copies.ts`). */
  mustBeFalse(...attrs: AnyAttribute[]): this {
    this._conditions.push({ kind: 'mustBeFalse', attrs })
    return this
  }

  /** AnyAttribute must be present (any value); absent is the violation. */
  mustBeSet(...attrs: AnyAttribute[]): this {
    this._conditions.push({ kind: 'mustBeSet', attrs })
    return this
  }

  denyWhenTrue(...attrs: AnyAttribute[]): this {
    this._conditions.push({ kind: 'denyWhenTrue', attrs })
    return this
  }

  denyAcl(...acls: Acl[]): this {
    this._conditions.push({ kind: 'denyAcl', acls })
    return this
  }

  mustEqual(attr: AnyAttribute, value: string): this {
    this._conditions.push({ kind: 'mustEqual', attr, value })
    return this
  }

  mustBeAtLeast(attr: AnyAttribute, min: number): this {
    this._conditions.push({ kind: 'mustBeAtLeast', attr, min })
    return this
  }

  /** Numeric attribute must be <= max; absent/above is the violation. */
  mustBeAtMost(attr: AnyAttribute, max: number): this {
    this._conditions.push({ kind: 'mustBeAtMost', attr, max })
    return this
  }

  /**
   * Flag Allow statements that grant `Action: "*"` or `"*:*"` (full privileges),
   * or every action but a list of them (`NotAction`).
   */
  denyIamWildcard(): this {
    this._conditions.push({ kind: 'denyIamWildcard' })
    return this
  }

  /**
   * Flag an Allow statement with `Principal: "*"` (public access). CIS AWS:
   * S3 bucket policies (and IAM policies) should not grant access to everyone.
   * Passes when no policy is present; a Deny with `Principal: "*"` is fine
   * (restrictive, not public access). An Allow with `NotPrincipal` is flagged
   * too: it lets in every principal not in its list, anonymous users too,
   * unless the list has `*` for everyone.
   */
  denyPublicPrincipal(): this {
    this._conditions.push({ kind: 'denyPublicPrincipal' })
    return this
  }

  /**
   * Require the resource's `policy` to deny non-SSL transport — a `Deny`
   * statement with `Condition: { Bool: { "aws:SecureTransport": "false" } }`.
   * CIS AWS: S3 bucket policies should reject HTTP. Passes when no policy is
   * present (combine with `mustHaveAssociated` to require a policy exists).
   * Of an `aws_iam_role`, its trust policy and `inline_policy` blocks count as
   * one policy, and a role always has a trust policy: it fails unless one of
   * them denies HTTP.
   */
  requireSslOnlyPolicy(): this {
    this._conditions.push({ kind: 'requireSslOnlyPolicy' })
    return this
  }

  /** Flag a list attribute that CONTAINS any of `values` (e.g. a public CIDR). */
  listContains(attr: AnyAttribute, ...values: string[]): this {
    this._conditions.push({ kind: 'listContains', attr, values })
    return this
  }

  /** Require a list attribute to INCLUDE all of `values` (e.g. audit log types). */
  listMustInclude(attr: AnyAttribute, ...values: string[]): this {
    this._conditions.push({ kind: 'listMustInclude', attr, values })
    return this
  }

  /** Flag a scalar attribute whose value is one of `values` (e.g. a weak TLS policy). */
  denyValue(attr: AnyAttribute, ...values: string[]): this {
    this._conditions.push({ kind: 'denyValue', attr, values })
    return this
  }

  /** Require a scalar attribute's value to be one of `values` (allowlist);
   *  absent or any other value is the violation. */
  mustBeOneOf(attr: AnyAttribute, ...values: string[]): this {
    this._conditions.push({ kind: 'mustBeOneOf', attr, values })
    return this
  }

  /** Flag a plaintext listener (HTTP/TCP) unless it redirects (default_action). */
  denyPlaintextListener(): this {
    this._conditions.push({ kind: 'denyPlaintextListener' })
    return this
  }

  /** Flag an ECS task definition with any privileged container. */
  denyPrivilegedContainers(): this {
    this._conditions.push({ kind: 'denyPrivilegedContainers' })
    return this
  }

  /**
   * Flag ECS containers with plaintext secrets in `environment` variables —
   * an env var whose name matches a secret-like pattern (PASSWORD, SECRET,
   * KEY, TOKEN, CREDENTIAL) AND whose value is a literal string (not a
   * `${var.x}` reference). CIS AWS: use Secrets Manager / SSM Parameter Store,
   * not hardcoded environment values.
   */
  denyPlaintextEnvSecrets(): this {
    this._conditions.push({ kind: 'denyPlaintextEnvSecrets' })
    return this
  }

  /** Flag a hardcoded literal where a reference is expected (e.g. a secret).
   *  A `var`/`data` reference passes; a literal value is the violation. */
  denyLiteral(...attrs: AnyAttribute[]): this {
    this._conditions.push({ kind: 'denyLiteral', attrs })
    return this
  }

  /** Require a separate `childType` resource to reference this one via `via`
   *  (e.g. an S3 bucket must have a matching server-side-encryption config). */
  mustHaveAssociated(childType: AnyResource, via: AnyAttribute): this {
    this._conditions.push({ kind: 'mustHaveAssociated', childType, via })
    return this
  }

  /** Flag this resource if a separate `childType` resource references it via
   *  `via` (e.g. an IAM user with an inline `aws_iam_user_policy` — managed
   *  policies are the preferred pattern). The inverse of
   *  `mustHaveAssociated`. */
  denyIfAssociated(childType: AnyResource, via: AnyAttribute): this {
    this._conditions.push({ kind: 'denyIfAssociated', childType, via })
    return this
  }

  /** Require this resource to declare a given nested block (e.g. EKS
   *  `encryption_config`). */
  mustHaveBlock(block: Block): this {
    this._conditions.push({ kind: 'mustHaveBlock', block })
    return this
  }

  /** Flag this resource if it declares a given nested block (e.g. a GCP
   *  instance `network_interface.access_config` = a public IP). */
  denyBlockPresence(block: Block): this {
    this._conditions.push({ kind: 'denyBlockPresence', block })
    return this
  }

  /**
   * Flag a resource whose `lifecycle { ignore_changes = [...] }` lists any of
   * the given attribute paths — hiding drift on a security-critical attribute
   * (e.g. `tags`, `encryption`) silently bypasses governance over it. Entries
   * are attribute paths (`tags`, `root_block_device.encrypted`), not value
   * refs; pass them as strings (or an org enum of governed attr paths).
   */
  denyIgnoreChanges(...attrs: (string & {})[]): this {
    this._conditions.push({ kind: 'denyIgnoreChanges', attrs })
    return this
  }

  /**
   * Flag this resource if it declares any of the named provisioner types
   * (e.g. `local-exec`/`remote-exec`). Provisioners run arbitrary commands on
   * apply/destroy — a supply-chain / exfiltration surface most orgs forbid in
   * governed modules. Pass `Provisioner.LocalExec, Provisioner.RemoteExec` to
   * deny both; a resource with no provisioners passes.
   */
  denyProvisioner(...names: (Provisioner | (string & {}))[]): this {
    this._conditions.push({ kind: 'denyProvisioner', names })
    return this
  }

  /**
   * Flag an output whose `value` shows a secret-bearing attribute but does not
   * set `sensitive = true` — the secret would leak in state / CI logs. Each
   * `secretAttr` is a full `type.attr` string with the resource NAME
   * wildcarded (e.g. `aws_db_instance.password`,
   * `data.aws_secretsmanager_secret_version.secret_string`). Applies to `output`
   * blocks; use with `.allResources()` (output rules target every output).
   * The attribute of one instance or of each (`[0]`, `[*]`), through a local, or
   * in a `nonsensitive()`, is a violation. A larger value that has it (`try()`, a
   * conditional, a list, a text) or has the whole of its resource is
   * could-not-evaluate. A `sensitive = true` output passes, and so does one that
   * shows no secret (`issensitive()`, `length(aws_db_instance.a)`); a `sensitive`
   * flag that is itself an unresolvable var degrades to could-not-evaluate
   * rather than a guess.
   */
  denyInsensitiveSecretOutput(...secretAttrs: (string & {})[]): this {
    this._conditions.push({ kind: 'denyInsensitiveSecretOutput', secretAttrs })
    return this
  }

  /**
   * Flag a `variable` whose name looks like a secret (PASSWORD, SECRET, KEY,
   * TOKEN, CREDENTIAL) but does not set `sensitive = true` — its value leaks
   * in plans / CI logs. Terraform's own guidance: mark secret variables
   * sensitive. Zero-arg (built-in name pattern); use with `.allResources()`
   * (binding rules target every variable). A `sensitive = true` variable
   * passes; a `sensitive` flag that is itself an unresolvable var degrades to
   * could-not-evaluate.
   *
   * **Config-flag precision:** a variable is SKIPPED (not flagged) when its
   * name contains a secret word but it is clearly a configuration parameter,
   * not a secret value: (1) `type = bool` or `type = number` (a secret is
   * always a string); (2) a verb prefix (`allow_*`, `create_*`, `attach_*`,
   * `enable_*`, `disable_*`); (3) a config-flag suffix (`_enabled`,
   * `_disabled`, `_policy`, `_arns`, `_age`, `_length`, `_required`, etc.).
   * A `string`-typed variable (e.g. `db_password`) is still flagged.
   */
  denyInsensitiveVariable(): this {
    this._conditions.push({ kind: 'denyInsensitiveVariable' })
    return this
  }

  /**
   * Flag a `locals` entry whose name looks like a secret (PASSWORD, SECRET,
   * KEY, TOKEN, CREDENTIAL) AND whose value is a plaintext literal — a
   * hardcoded secret. The safe pattern is a reference (Secrets Manager / SSM
   * Parameter Store / Key Vault). Zero-arg; use with `.allResources()`.
   */
  denyPlaintextLocalSecret(): this {
    this._conditions.push({ kind: 'denyPlaintextLocalSecret' })
    return this
  }

  /**
   * Require `terraform.required_version` to be an EXACT pin (`= X.Y.Z`).
   * Flags when it is absent or uses a floating constraint (bare `X.Y.Z`,
   * `~>`, `>=`, …) — the TF engine would drift on `terraform init`. One exact
   * pin in any file of the directory is enough; an override file that sets a
   * version needs its own. A pin in the root counts for the local modules it
   * calls. Zero-arg; use with `.allResources()` (settings rules target the
   * terraform block).
   */
  requireExactTerraformVersion(): this {
    this._conditions.push({ kind: 'requireExactTerraformVersion' })
    return this
  }

  /**
   * Flag the named providers whose `required_providers` version constraint is
   * floating (bare, `>=`, `>`) or absent. `=` (exact) and `~>` (pessimistic —
   * blocks a major bump) pass. An absent provider entry is a violation where
   * the provider is in use (a resource, data source, `provider` block or the
   * like); one that is not in use needs no version. A pin in the root counts
   * for the local modules it calls, if it is for the same `source`. Pass
   * provider names as strings (e.g. `'aws'`, `'google'`) — they're the keys
   * under `required_providers`.
   */
  denyFloatingProviderVersion(...names: (string & {})[]): this {
    this._conditions.push({ kind: 'denyFloatingProviderVersion', names })
    return this
  }

  /**
   * Require the state backend to be encrypted (`encrypt = true`) WHEN one is
   * declared. Absence of a backend is a PASS (not a violation) — a module
   * repo intentionally declares no backend (the backend is the env/layer
   * consumer's concern); the "must declare a backend" concern is
   * `denyLocalBackend`'s job. Fires on a declared backend whose `encrypt`
   * is not literally true (including `local`, which has no encrypt concept).
   * An `encrypt` that is itself a var ref degrades to could-not-evaluate.
   * Looks at the root only: Terraform ignores a backend in a module it calls.
   * Zero-arg; use with `.allResources()`.
   */
  requireEncryptedBackend(): this {
    this._conditions.push({ kind: 'requireEncryptedBackend' })
    return this
  }

  /**
   * Forbid a `local` backend (or no backend — Terraform defaults to local).
   * Local state is unencrypted, unshared, and unlocked — a catastrophic
   * leak / corruption risk for any team. Use to enforce remote state. Looks at
   * the root only: Terraform ignores a backend in a module it calls. Zero-arg.
   */
  denyLocalBackend(): this {
    this._conditions.push({ kind: 'denyLocalBackend' })
    return this
  }

  /**
   * Flag a `connection {}` block (used by `file`/`remote-exec` provisioners)
   * that hardcodes a secret — a `private_key`/`password`/`token`/`credential`
   * literal string (not a `${ref}`). The safe pattern is a reference (Secrets
   * Manager / SSM Parameter Store) or a file read at runtime. Zero-arg
   * (built-in secret-name pattern); scans the `connection.*` nested-block
   * attributes the parser flattens.
   */
  denyPlaintextConnectionSecret(): this {
    this._conditions.push({ kind: 'denyPlaintextConnectionSecret' })
    return this
  }

  /**
   * Flag a REGISTRY module (`source = "terraform-aws-modules/vpc/aws"`) whose
   * `version` constraint is floating (bare, `>=`) or absent — `terraform init`
   * would pull a different revision on each run (supply-chain drift). `=`
   * (exact) and `~>` (pessimistic) pass. Local modules (`./`/`../`) carry no
   * version and are never flagged. Zero-arg; use with `.allResources()`.
   */
  denyFloatingModuleVersion(): this {
    this._conditions.push({ kind: 'denyFloatingModuleVersion' })
    return this
  }

  /**
   * Flag a resource whose provider region is NOT in the approved list — a
   * GDPR/LGPD data-residency control (e.g. personal data must stay in EU
   * regions). Pass region strings (e.g. `'eu-west-1'`, `'europe-west1'`). A
   * resource whose region is unknown (no provider block declaring a region)
   * degrades to could-not-evaluate — never a false pass. Use with
   * `.allResources()` or `.resource(...)`.
   */
  denyNonApprovedRegion(...regions: (string & {})[]): this {
    this._conditions.push({ kind: 'denyNonApprovedRegion', regions })
    return this
  }

  /**
   * Require at least one resource of `type` to exist anywhere in the
   * scanned project — a project-level presence check (CIS AWS 1.20 "ensure
   * Access Analyzer is enabled" is the canonical case: an
   * `aws_accessanalyzer_analyzer` must be declared). NOT a per-resource
   * check; it runs once in the PROJECT pass. Violations carry a synthetic
   * `<project>:0` location (absence has no resource to pin to). Use with
   * `.allResources()`; the rule's filters (`.environment()`, `.region()`,
   * `.providerAlias()`, `.unlessTrue()`) are ignored for this condition. Combine freely with
   * per-resource conditions on the same rule (each is evaluated in its own
   * pass). Pass a data-source type to require a data source instead.
   */
  requireResource(type: AnyResource): this {
    this._conditions.push({ kind: 'requireResource', type })
    return this
  }

  /** v2 graph layer (doc 10): deny if this resource can reach a resource of
   *  `targetType` through any chain of references (bidirectional BFS).
   *  The "no DB in a public subnet" rule = `.denyIfReachable(AwsResource.InternetGateway)`.
   *  `direction` defaults to 'both' (forward + reverse traversal). */
  denyIfReachable(
    targetType: AnyResource,
    direction?: 'forward' | 'reverse' | 'both',
  ): this {
    this._conditions.push({ kind: 'denyIfReachable', targetType, direction })
    return this
  }

  /** v2 graph layer (doc 10): deny if this resource shares a `sharedType`
   *  (e.g. a security group) with a resource of `otherType` (e.g. a public
   *  load balancer). Lateral-movement prevention — isolates trust boundaries. */
  denyIfSharedWith(sharedType: AnyResource, otherType: AnyResource): this {
    this._conditions.push({ kind: 'denyIfSharedWith', sharedType, otherType })
    return this
  }

  /** v2 graph layer (doc 10): deny if this resource can reach a `targetType`
   *  whose `attr` is in `values`. Combines traversal + attribute check.
   *  E.g. `.denyIfReachableAttr(KmsKey, EnableKeyRotation, 'false')` = "must
   *  not use a KMS key with `enable_key_rotation = false`." A key that leaves the
   *  attribute out passes. */
  denyIfReachableAttr(
    targetType: AnyResource,
    attr: AnyAttribute,
    ...values: (string | number)[]
  ): this {
    this._conditions.push({
      kind: 'denyIfReachableAttr',
      targetType,
      attr,
      values,
      direction: 'both',
    })
    return this
  }

  onViolation(effect: Effect): this {
    this._effect = effect
    return this
  }

  /**
   * What to do about a resource that pluvian cannot evaluate this rule on, such
   * as one whose ports come from a variable without a value. Without it, that is
   * reported and changes nothing. `Block` fails the check, `RequireApproval` asks
   * for approval. It stays a could-not-evaluate finding, so an ignore comment
   * waives it.
   *
   * It does not count a module that pluvian cannot read, nor a resource that a
   * filter (`.environment()`, `.region()`, `.providerAlias()`, `.unlessTrue()`)
   * leaves out: no rule is evaluated there. It does count a resource of which it
   * is not known whether a filter leaves it out (its region is not known, say),
   * where the rule would not hold on it.
   */
  onCouldNotEvaluate(effect: UnknownEffect): this {
    this._onCouldNotEvaluate = effect
    return this
  }

  approvers(...names: Approver[]): this {
    this._approvers = names
    return this
  }

  message(msg: string): this {
    this._message = msg
    return this
  }

  rationale(text: string): this {
    this._rationale = text
    return this
  }

  /**
   * The last condition before it cannot be evaluated when its attribute is
   * left out (or `null`), for `reason` — a provider default that changed
   * across provider versions, say. Without it, left out is a violation. That
   * condition must be `.mustEqual()`, `.mustBeOneOf()`, `.mustBeAtLeast()`
   * or `.mustBeAtMost()`; a value that is set is judged as before.
   */
  couldNotEvaluateWhenLeftOut(reason: string): this {
    const at = this._conditions.length - 1
    const last = this._conditions[at]
    if (last === undefined || !isLeftOutCondition(last))
      this._problems.push(MISPLACED_LEFT_OUT)
    // A spec without types may pass nothing: a problem, not a crash.
    else if (typeof reason !== 'string' || reason.trim() === '')
      this._problems.push('.couldNotEvaluateWhenLeftOut() needs a reason')
    else if (last.leftOutReason !== undefined)
      this._problems.push(
        '.couldNotEvaluateWhenLeftOut() is given twice for one condition',
      )
    else this._conditions[at] = { ...last, leftOutReason: reason }
    return this
  }

  validate(index: number): Result<Rule, RuleValidationError[]> {
    const STABLE_ID_RE = /^[a-z][a-z0-9-]*$/
    const authorId = typeof this._id === 'string' ? this._id : undefined
    const ruleId =
      authorId && STABLE_ID_RE.test(authorId) ? authorId : undefined
    const problems: RuleValidationError[] = []
    const fail = (problem: string) =>
      problems.push({ ruleIndex: index, ruleId, problem })
    // An editor checks again in the same process, and a rule from a file that
    // Node keeps (`loaderFor`) is the same object then: the spec makes the same
    // calls on it, which are no second ones. A problem found before stays.
    this._called = []

    const hasTarget =
      this._target &&
      (this._target.kind === 'all' || this._target.types.length > 0)
    if (!this._message) fail('missing .message()')
    if (!hasTarget) fail('missing .resource() or .allResources()')
    if (this._conditions.length === 0) fail('no conditions')
    for (const problem of this._problems) fail(problem)

    // Validate author-chosen ID format if set.
    if (authorId && !ruleId)
      fail(`.id() must match [a-z][a-z0-9-]* (got "${authorId}")`)

    if (problems.length > 0) return err(problems)

    return ok({
      id: authorId ?? `rule-${index + 1}`,
      target: this._target!,
      environment: this._environment,
      providerAlias: this._providerAlias,
      regions: this._regions,
      unlessTrue: this._unlessTrue,
      conditions: this._conditions,
      effect: this._effect,
      onCouldNotEvaluate: this._onCouldNotEvaluate,
      message: this._message!,
      rationale: this._rationale,
      approvers: this._approvers.length > 0 ? this._approvers : undefined,
    })
  }
}

export const rule = (): RuleBuilder => new RuleBuilder()

/** What a spec may change in a rule of a pack: how it is reported. */
const CHANGEABLE: readonly Method[] = [
  'onViolation',
  'onCouldNotEvaluate',
  'id',
  'message',
  'rationale',
]

/**
 * Marks the rules of a pack that pluvian ships, and gives them back. What the
 * pack itself called does not count against the spec: it may give each of
 * `CHANGEABLE` once more, as in `cisAws.map((r) => r.onViolation(Effect.Warn))`.
 */
export const pack = <const T extends readonly RuleBuilder[]>(rules: T): T => {
  for (const r of rules)
    r['_called'] = r['_called'].filter((name) => !CHANGEABLE.includes(name))
  return rules
}
