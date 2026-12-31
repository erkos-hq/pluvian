import { AnyResource } from '../vocabulary'
import type { Shown } from './shown'

/**
 * pluvian's own resource model. The engine only ever sees this — never the
 * parser's raw output (doc 06). Unresolvable expressions are explicit,
 * which is what feeds the `couldNotEvaluate` outcome.
 */

/** A scalar HCL literal — the value types that can appear as a sole
 *  attribute value or as a list element. Arrays of scalars are list-valued
 *  attributes (`NormalizedResource.lists`); maps appear in `tags`/`labels`
 *  (`TagsInfo`) or inside parsed policies. */
export type Scalar = string | number | boolean

export type NormalizedValue =
  // A scalar literal OR a list literal resolved from a function call
  // (`toset(...)` / `concat(...)` / `flatten(...)`). List literals are routed
  // to `NormalizedResource.lists` by `collect` (never `attributes`) so the
  // engine's scalar-attribute evaluators never see an array where they expect
  // a scalar — the widening is plumbing for list-yielding expressions, not a
  // general "attributes may hold arrays" change.
  | { readonly kind: 'literal'; readonly value: Scalar | readonly Scalar[] }
  | {
      readonly kind: 'unresolved'
      readonly expr: string
      /**
       * Shown not to be written in the `.tf` files (`unwritten.ts`): a
       * resource or data reference, a variable with no value, or built only
       * from those. Set on resource attributes; `denyLiteral` passes only these.
       */
      readonly notWritten?: true
      /**
       * The call of the module gave its text, in full or in part: the names in it
       * can be those of a module that called this one. Set on resource
       * attributes, and on a whole block (`NestedBlock.unread`).
       */
      readonly given?: true
      /**
       * It may be that there is no value: the element that a `dynamic` block is
       * made of has none, and it is not known whether its type has a default. Or it
       * stands for a whole block (`NestedBlock.unread`). Set on resource attributes.
       */
      readonly mayBeLeftOut?: true
      /** Why it is not known, as a finding says it (`why-unknown.ts`). Not for
       *  every value: the parts of a policy have none. */
      readonly because?: string
    }

export interface IngressRule {
  readonly fromPort: NormalizedValue
  readonly toPort: NormalizedValue
  readonly cidrBlocks: readonly NormalizedValue[]
  /** All traffic (`-1`, `all`) opens every port, whatever the ports say. One
   *  that is not known is here for AWS only (`withProtocol`). */
  readonly protocol?: NormalizedValue
  /** A network ACL entry's number: the lowest that matches the traffic decides. */
  readonly ruleNumber?: NormalizedValue
  /** It is not known whether there is such a rule, or whether it is an opening. */
  readonly maybe?: true
}

/**
 * Tags are either statically knowable (a literal map, so we know which
 * keys are present) or unresolved (e.g. `tags = var.tags` / `merge(...)`),
 * which must degrade to "could not evaluate" rather than a false verdict.
 */
export type TagsInfo =
  // Every key is known (a literal map, or a reference resolved to one).
  | { readonly kind: 'resolved'; readonly keys: string[] }
  // These keys are known-present, but the set may be incomplete — e.g.
  // `merge(<literal>, var.tags)`, where var.tags could add more. Presence is
  // provable; absence is not, so a missing required tag => could-not-evaluate.
  // `unknownPrefixes`, when present: every key not listed starts with one of
  // them (`{ "kubernetes.io/cluster/${var.name}" = … }`), so a tag that
  // starts with none of them is provably absent.
  | {
      readonly kind: 'partial'
      readonly keys: string[]
      readonly unknownPrefixes?: readonly string[]
      readonly because?: string
    }
  | { readonly kind: 'unresolved'; readonly because?: string }

/** A value that is not known, with the text of its expression. */
export type Unresolved = Extract<NormalizedValue, { kind: 'unresolved' }>

/** A text in an IAM policy. One that is not known has its own text in `expr`. */
export type PolicyText = string | Unresolved

/**
 * One IAM policy statement: of a literal JSON document, of a `jsonencode(...)`,
 * or of a `data "aws_iam_policy_document"`. Only one of the last can have parts
 * that are not known.
 */
export interface PolicyStatement {
  /** In a list of documents, one with the same `sid` as an earlier one replaces it. */
  readonly sid?: PolicyText
  readonly effect: PolicyText
  readonly actions: PolicyText[]
  readonly resources: PolicyText[]
  /**
   * `NotAction` entries — an Allow with NotAction is an over-broad grant. A text
   * is there, whatever it says: `${var.a}` is one. For one that is not known it is
   * also not known whether it is there.
   */
  readonly notActions: PolicyText[]
  /**
   * `Principal` entries — all string values from the Principal field,
   * flattened (a bare `"*"` → `["*"]`; `{ "AWS": "*" }` → `["*"]`;
   * `{ "AWS": ["arn:...", "*"] }` → `["arn:...", "*"]`). Empty `[]` when
   * absent. Used by `denyPublicPrincipal` to flag `Principal: "*"` in
   * Allow statements (public access).
   */
  readonly principals: PolicyText[]
  /**
   * `NotPrincipal` entries, flattened as `principals` are. AWS means them for
   * `Deny`, but takes them with `Allow` too, which then lets in every principal
   * not in the list, anonymous users too. A `*` here is everyone. One that AWS
   * may read otherwise, such as a `*` of another type, or a field with no one
   * in it, is not known.
   */
  readonly notPrincipals: PolicyText[]
  /** `Condition` block, keyed by operator then key. Empty `{}` when absent. */
  readonly conditions: Record<string, Record<string, PolicyText[]>>
  /** It has a condition whose operator or key is not known. */
  readonly unknownConditions?: true
  /** It is not known whether there is such a statement, or how many there are. */
  readonly maybe?: true
}

/**
 * An IAM `policy` argument: parsed when it is a literal JSON document
 * (heredoc / inline string), a `jsonencode(<HCL literal>)` expression or a
 * `data "aws_iam_policy_document"`; `unresolved` when it is a
 * `jsonencode(var.x)` / `local.x` / a bare variable, or malformed — which must
 * degrade to "could not evaluate" rather than a guess.
 */
export type PolicyInfo =
  | { readonly kind: 'parsed'; readonly statements: PolicyStatement[] }
  | { readonly kind: 'unresolved' }

/**
 * A child that a block of a resource makes, as a resource of `childType` that
 * names the resource in its `via` would: an `inline_policy` of an
 * `aws_iam_role` is the inline policy that an `aws_iam_role_policy` makes.
 */
export interface OwnChild {
  readonly childType: string
  readonly via: string
  readonly block: string
  /**
   * Why every such block may make none, if every one may not: a `dynamic` one
   * whose `for_each` is not known, an argument that may be `null` or `""`.
   */
  readonly maybe?: string
}

/** A list-valued attribute (array of scalars), for `listContains`/`listMustInclude`. */
export type ListInfo =
  | { readonly kind: 'resolved'; readonly items: NormalizedValue[] }
  | { readonly kind: 'unresolved' }

/** What an argument of a block has: one value, or a list. */
export type ArgumentValue =
  NormalizedValue | Extract<ListInfo, { kind: 'resolved' }>

/**
 * What is in a block, or in the resource itself, with the blocks in it as they are
 * nested: which value is of which block (`hcl/content.ts`).
 */
export interface BlockContent {
  /** Its arguments, by name. One that is left out is not here. */
  readonly values: ReadonlyMap<string, ArgumentValue>
  /** The blocks in it, by name: written ones first, then those of `dynamic` ones. */
  readonly blocks: ReadonlyMap<string, readonly NestedBlock[]>
}

export interface NestedBlock extends BlockContent {
  /** A `dynamic` block makes it. */
  readonly made?: true
  /** It may not be there: the `for_each` that is not known. */
  readonly maybe?: Unresolved
  /** Nothing in it is known: it is this value, in a list of blocks. */
  readonly unread?: Unresolved
}

/** One ECS container environment variable (from `container_definitions`). */
export interface EnvVar {
  readonly name: string
  /** The raw value string (may contain `${...}` if it's a reference). */
  readonly value: string
  /** true = a plaintext literal (potential secret); false = a `${...}` reference. */
  readonly isLiteral: boolean
}

/** One ECS container (from a parsed literal-JSON or jsonencode `container_definitions`). */
export interface ContainerDef {
  readonly name: string
  readonly privileged: boolean
  /** true if `privileged` was an interpolated (unresolved) value — the engine
   *  degrades to could-not-evaluate for `denyPrivilegedContainers` in that case. */
  readonly privilegedUnresolved?: boolean
  /** Environment variables (for `denyPlaintextEnvSecrets`). Empty if none. */
  readonly environment: EnvVar[]
}

export type ContainerInfo =
  | { readonly kind: 'parsed'; readonly containers: ContainerDef[] }
  | { readonly kind: 'unresolved' }

/**
 * Environment variables extracted from a serverless function's env-var MAP
 * (not the ECS `container_definitions` JSON — that lives in `containers`).
 * Sources: aws_lambda_function `environment.variables`, Azure Functions
 * `app_settings`, GCP Cloud Run Functions `service_config.environment_variables`.
 * Same EnvVar shape (name/value/isLiteral) so `denyPlaintextEnvSecrets` scans
 * both `containers` and `envVars` with one code path. `unresolved` when the
 * whole map is a `var.x` / `local.x` reference the engine cannot expand.
 */
export type EnvVarsInfo =
  | { readonly kind: 'parsed'; readonly vars: EnvVar[] }
  | { readonly kind: 'unresolved' }

export interface NormalizedResource {
  readonly type: AnyResource
  readonly name: string
  readonly file: string
  readonly line: number
  /**
   * The provider alias the resource is pinned to (`provider = aws.dr` → "dr"),
   * or undefined for the default provider. A rule can scope by alias with
   * `.providerAlias(X)` (e.g. govern only resources in the dr account/region).
   * The alias is the discriminator — pluvian does not map alias→region (the
   * alias itself is the org's handle for "which account/region provider").
   */
  readonly providerAlias?: string
  /**
   * The provider's region for this resource: that of the `provider {}` block
   * of the resource's own provider (`aws`, `google`) with the resource's
   * alias, or of the default one. Used for GDPR/LGPD data-residency rules
   * (`.region(...)` scoping + `denyNonApprovedRegion`). A reference is worked
   * out as any value is, and is `unresolved` where it has no value in the
   * project. Absent when no such block declares a region. In both cases the
   * region is not known, which those rules report as could-not-evaluate.
   */
  readonly providerRegion?: NormalizedValue
  /**
   * The `for_each` element key when this resource is one of several expanded
   * instances (e.g. `for_each = toset(["dev","prd"])` → two instances with
   * instanceKey "dev" / "prd"). Absent for a plain single-instance resource
   * and for an element that is not known, of an UNRESOLVABLE for_each or
   * beside others (followed once, no key). Used only for
   * DISPLAY (the violation `resource` field shows `type.name[key]`); the
   * association index and `address()` use the BASE `type.name` so a child
   * referencing `aws_s3_bucket.x.id` matches regardless of which instance
   * (the static tool cannot disambiguate instances — that is honest).
   */
  readonly instanceKey?: string
  /** Its `count` or `for_each`, or this element of it, is not known, so there may be
   *  none of it. */
  readonly maybeNone?: true
  readonly ingress: IngressRule[]
  /** What a network ACL's `deny` entries close to ingress. */
  readonly denied?: IngressRule[]
  /** Egress rules (security groups). Optional — absent means none. */
  readonly egress?: IngressRule[]
  readonly tags: TagsInfo
  /** Scalar attributes (nested blocks flattened to dotted keys), but for one that
   *  more than one block has (`lists`). */
  readonly attributes: Record<string, NormalizedValue>
  /** List-valued attributes (arrays of scalars), by dotted key. Of a key that more
   *  than one block has, the values of all of them. */
  readonly lists?: Record<string, ListInfo>
  /** The same as they are nested, for the rules that ask each block. Only where a
   *  block is there more than once, or may not be there. */
  readonly nested?: BlockContent
  /**
   * Whom a GCP binding, policy or access control list lets in, and with which
   * role, by the names an `_iam_member` has for them (`member`, `role`). An
   * access control list spells its members in its own way (`engine/entities.ts`).
   */
  readonly grants?: Readonly<Record<string, readonly NormalizedValue[]>>
  /** Both as they are written in the `.tf` files, for the rules on hardcoded
   *  secrets: without the values of `.tfvars` files (`without-files.ts`), and
   *  with what is in a `dynamic` block that an expression, such as
   *  `var.on ? [1] : []`, switches off. Only where the root has such files, or the
   *  resource such a block. */
  readonly writtenInFiles?: Pick<NormalizedResource, 'attributes' | 'lists'>
  /** Dotted paths of every nested block declared (even empty ones), for
   *  `mustHaveBlock` / `denyBlockPresence`. */
  readonly blocks?: string[]
  /** Dotted paths of nested blocks whose presence is CONDITIONALLY unknown —
   *  a `dynamic "<name>" { for_each = … }` whose `for_each` cannot be
   *  statically resolved (e.g. `var.x ? [1] : []`, for an `x` with no value),
   *  and each block in one.
   *  The block MAY or may not be created at apply time, so `mustHaveBlock` /
   *  `denyBlockPresence` degrade to could-not-evaluate rather than a definite
   *  verdict. Distinct from `blocks` (definite presence) and absence (no
   *  entry in either list). */
  readonly conditionalBlocks?: string[]
  /** Dotted paths of `dynamic` blocks that are known to make no block, each with
   *  why (`var.on is false`): what a violation says of a block that a rule asks
   *  for. Another block with the same path can be there all the same. */
  readonly notMade?: ReadonlyMap<string, string>
  /**
   * What says which environment the resource is in, used for rule scoping
   * (`.environment(X)`): the environment that `pluvian.json` gives the root,
   * else the value of the `environment` tag (the key in any letter case, also
   * through a reference or a `merge`) among the provider's `default_tags` (an Auto
   * Scaling group has none of them) and
   * the tags of the resource, which replace those. The text is as written
   * (`Prod`): the evaluator reads the name. `unresolved` where the tag is
   * there with a value that is not known, and where the tags of the resource
   * are not known, so that it may be there; absent where there is no such tag.
   */
  readonly environment?: NormalizedValue
  /** Parsed IAM `policy` document, if the resource has one. */
  readonly policy?: PolicyInfo
  /**
   * What its own blocks make that a resource of another type would make
   * (`OwnChild`), for `mustHaveAssociated` / `denyIfAssociated`.
   */
  readonly ownChildren?: readonly OwnChild[]
  /** Parsed ECS `container_definitions`, if the resource has them. */
  readonly containers?: ContainerInfo
  /** Parsed serverless env-var map (Lambda/Azure Functions/Cloud Run Functions),
   *  for `denyPlaintextEnvSecrets`. */
  readonly envVars?: EnvVarsInfo
  /**
   * Provisioner types declared on the resource (the `"x"` in
   * `provisioner "x" {}`), e.g. `['local-exec', 'remote-exec']`. Empty/absent
   * when the resource declares no provisioners. Used by `denyProvisioner` to
   * flag arbitrary-command execution (a supply-chain / exfiltration surface).
   */
  readonly provisioners?: string[]
}

/**
 * A normalized Terraform `output` block. Outputs are a separate surface from
 * resources — a `denyInsensitiveSecretOutput` rule governs them (an output
 * referencing a secret-bearing attribute without `sensitive = true` leaks it
 * in state / CI logs). `sensitive` is a literal `true`/`false` (or absent →
 * false), or `'unresolved'` when the flag is a var/local the tool can't
 * statically resolve (degrades to could-not-evaluate, not a guess).
 */
export interface NormalizedOutput {
  readonly name: string
  readonly file: string
  readonly line: number
  /** The output's `value` expression (a literal or an unresolved ref). */
  readonly value: NormalizedValue
  /** The attributes of resources that the value shows. */
  readonly shows: readonly Shown[]
  /** `sensitive = true|false` (false when absent), or 'unresolved' for a var. */
  readonly sensitive: boolean | 'unresolved'
}

/**
 * A normalized named-value binding: either a `variable` block (has a
 * `sensitive` flag) or a `locals` entry. A separate surface from resources
 * (like outputs) — `denyInsensitiveVariable` governs variables whose name
 * looks like a secret but lack `sensitive = true`, and
 * `denyPlaintextLocalSecret` flags a `local` whose secret-shaped name holds a
 * plaintext literal (not a reference). Both reuse the engine's shared
 * secret-name detector.
 */
export interface NormalizedBinding {
  readonly kind: 'variable' | 'local'
  readonly name: string
  readonly file: string
  readonly line: number
  /** variable: `sensitive = true|false` (absent → false), or `'unresolved'`
   *  when the flag is a var ref. local: always false (no sensitive flag). */
  readonly sensitive: boolean | 'unresolved'
  /** variable: `ephemeral = true` (Terraform 1.10+) — never written to state
   *  or plan files. Absent otherwise. */
  readonly ephemeral?: true
  /** true when the value is a plaintext literal (a scalar, not a `${ref}`).
   *  For `denyPlaintextLocalSecret` — a referenced secret is the safe pattern. */
  readonly isLiteral: boolean
  /** variable: the raw `type` constraint (e.g. `'${bool}'`, `'${number}'`,
   *  `'${string}'`, `'${list(string)}'`), or undefined when no type is
   *  declared. Used by `denyInsensitiveVariable` to skip `bool`/`number`
   *  variables (a boolean/numeric config flag is definitionally not a
   *  secret value). local: always undefined. */
  readonly type?: string
}

/** The `backend "<type>" {}` block of a `terraform` block: where the state is
 *  stored. */
export interface NormalizedBackend {
  /** Backend type (`s3`, `gcs`, `azurerm`, `local`, `remote`, …). */
  readonly type: string
  /** `encrypt = true` (e.g. S3) → true; absent → false; a var ref → 'unresolved'.
   *  undefined when the backend type has no `encrypt` concept (e.g. `local`). */
  readonly encrypted?: boolean | 'unresolved'
  /** A dynamodb_table (state locking) declared? Absent → false. */
  readonly locked: boolean
}

/**
 * One `terraform {}` block — `required_version` (the TF engine constraint),
 * `required_providers` (per-provider version constraints), and the `backend`
 * (state storage).
 */
export interface NormalizedTerraformBlock {
  /** `null` when an override file sets it to no version (`= null`), which takes
   *  the version of the other files away. */
  readonly requiredVersion?: string | null
  /** Undefined when the block has no `required_providers`. */
  readonly requiredProviders?: readonly {
    readonly name: string
    /** The provider it stands for: see `providerSource`. */
    readonly source: string
    /** Undefined when the entry gives none. */
    readonly version?: string
  }[]
  /** Terraform accepts one in a whole module; all are kept, so that none hides
   *  another. */
  readonly backends: readonly NormalizedBackend[]
  readonly file: string
  readonly line: number
  /** It is in an override file: what it says replaces what the others say. */
  readonly override: boolean
}

/**
 * The provider a `required_providers` entry stands for, in one form: Terraform
 * reads `aws`, `hashicorp/aws`, the full address and no source at all as the
 * same one. Empty for a source that is no text, which Terraform refuses.
 */
export function providerSource(name: string, source: unknown = name): string {
  if (typeof source !== 'string') return ''
  const short = source.toLowerCase().replace(/^registry\.terraform\.io\//, '')
  return short.includes('/') ? short : `hashicorp/${short}`
}

/**
 * The `terraform {}` blocks of one directory: a root, or one call of a followed
 * module. Terraform reads them as one, so a rule asks what any of them says. A
 * separate surface from resources; `requireExactTerraformVersion` and
 * `denyFloatingProviderVersion` govern version pinning, and
 * `requireEncryptedBackend` / `denyLocalBackend` govern state storage (an
 * unencrypted / local backend leaks state — catastrophic).
 */
export interface NormalizedTerraformSettings {
  /** In the order of the files. Without a backend in any, Terraform keeps the
   *  state in a local file: `denyLocalBackend` flags it. */
  readonly blocks: readonly NormalizedTerraformBlock[]
  /** The providers its resources, data sources and the like are of, by the name
   *  they have in the directory. One that is only in `requiredProviders` is not
   *  in here. */
  readonly providers: ReadonlySet<string>
  /** A module with no instances (`count = 0`). No rule looks at what it says,
   *  but Terraform installs its providers all the same. */
  readonly off?: boolean
  /** The first block's, or the directory when there is no block. */
  readonly file: string
  readonly line: number
}

/**
 * A root's settings and those of the modules it calls: one configuration for
 * Terraform, which checks the versions of all of them and uses the backend of
 * the root only.
 */
export interface NormalizedRootSettings extends NormalizedTerraformSettings {
  /** At any depth: one for each call of a module that is read, also of one
   *  without a `terraform` block. Of those that are off, one per directory. */
  readonly modules: readonly NormalizedTerraformSettings[]
}

/**
 * A normalized `module {}` CALL (not the followed module's resources) — the
 * call-site metadata: label, source, version constraint, and whether the
 * source is a registry module (non-local). A separate surface;
 * `denyFloatingModuleVersion` governs registry modules' version constraints
 * (a floating/absent `version` lets `terraform init` pull a different module
 * revision → supply-chain drift). Local modules (`./`/`../`) carry no version
 * and are never flagged.
 */
export interface NormalizedModuleCall {
  readonly label: string
  readonly source: string
  /** `version = "~> 5.0"` constraint, or undefined when not declared. */
  readonly version?: string
  /** true when the source is a registry module (not a local `./`/`../` path). */
  readonly registry: boolean
  readonly file: string
  readonly line: number
}

export const address = (r: NormalizedResource): string => `${r.type}.${r.name}`

/**
 * Display address — the base `type.name` plus the `for_each` instance key in
 * brackets when present (`aws_s3_bucket.x[prd]`). Used in violation /
 * could-not-evaluate output so a user can tell instances apart. Association
 * logic uses `address()` (base only) since a child ref cannot name a specific
 * instance statically.
 */
export const displayAddress = (r: NormalizedResource): string =>
  r.instanceKey !== undefined ? `${address(r)}[${r.instanceKey}]` : address(r)

/**
 * The tag/map field a resource uses to carry its taxonomy: GCP resources
 * expose `labels`; AWS and Azure use `tags`. Used by tagsOf/environmentOf so
 * a GCP resource's labels feed `mustHaveTags` and environment scoping the same
 * way an AWS `tags` map does, and by the evaluator for the word in a finding
 * (`label` or `tag`).
 */
export const tagField = (type: string): string =>
  type.startsWith('google_') ? 'labels' : 'tags'
