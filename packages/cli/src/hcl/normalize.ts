import {
  AwsAttribute,
  AwsResource,
  AzureResource,
  GcpResource,
  IamMember,
  DataResource,
  AnyResource,
} from '../vocabulary'
import {
  NormalizedResource,
  IngressRule,
  NormalizedValue,
  Scalar,
  TagsInfo,
  PolicyInfo,
  PolicyStatement,
  PolicyText,
  Unresolved,
  ArgumentValue,
  ContainerInfo,
  ContainerDef,
  EnvVar,
  EnvVarsInfo,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedTerraformBlock,
  NormalizedTerraformSettings,
  NormalizedBackend,
  OwnChild,
  providerSource,
  tagField,
} from './model'
import { Content, Found } from './content'
import {
  MEMO,
  NEVER_KNOWN,
  RESERVED_UNKNOWN_VARIABLE,
  DECLARED,
  ROOT_SCOPE,
  isUnwritten,
} from './unwritten'
import {
  argumentGiven,
  CONTENT_GIVEN,
  ELEMENT_FROM_OUTSIDE,
  ELEMENT_GIVEN,
  GivenTexts,
  holdsExpression,
  isGivenContent,
  readsGiven,
  readsOutside,
} from './outside'
import { toBool, toNumber } from './scalar'
import {
  comparesUnlike,
  declareVariables,
  isSameAsText,
  isOnlyLeftOut,
  isWrittenOut,
  leavesOut,
  mayHaveDefaults,
} from './variables'
import {
  setWrittenIn,
  withoutEmptyTexts,
  withReferences,
} from './with-references'
import { derived, withoutFiles } from './without-files'
import {
  agreed,
  Later,
  now,
  unworkedKey,
  WITHOUT_GIVEN,
  withoutGiven,
} from './without-given'
import { codeMask, CodeMask } from './code-mask'
import {
  canBe,
  conditionalIn,
  expressionIn,
  hasSign,
  inBrackets,
  inParentheses,
  matchBracket,
  mayHaveConditional,
  partOf,
  partsOf,
  quotedText,
} from './expression'
import { lineFinder, LineFinder } from './block-lines'
import { objectKeys, templateKeyPrefix } from './object-keys'
import { firstNameIn, RESOURCE } from './resources-named'
import { INSTANCES, shownIn, type Shown } from './shown'
import {
  GIVEN_BY_CALL,
  joinReasons,
  MAX_TEXT,
  NAMES,
  NOT_ALL_READ,
  nothingSaid,
  SAID,
  saidIn,
  sayCondition,
  whyOfText,
  whyUnknown,
} from './why-unknown'

/** hcl2json emits `{ resource: { type: { name: [block, ...] } } }`. */
export interface Hcl2JsonRoot {
  resource?: Record<string, Record<string, unknown[]>>
  variable?: Record<string, unknown[]>
  locals?: unknown[]
  /** `module "x" { source = …, <inputs> }` → `{ x: [{ source, … }] }`. */
  module?: Record<string, unknown[]>
  /** `provider "aws" { default_tags { tags = … } }` → `{ aws: [{ … }] }`. */
  provider?: Record<string, unknown[]>
  /** `output "x" { value = …, sensitive = … }` → `{ x: [{ value, sensitive }] }`. */
  output?: Record<string, unknown[]>
  /** `data "aws_ami" "x" {}` → `{ aws_ami: { x: [{ … }] } }` (same shape as
   *  `resource`, under the `data` key). Normalized with type `data.<t>`. */
  data?: Record<string, Record<string, unknown[]>>
  /** `check "x" { data "http" "y" {} }` → `{ x: [{ data: { http: { y: … } } }] }`. */
  check?: Record<string, unknown>
  /** `terraform { required_version = …; required_providers { … } }` →
   *  `[{ required_version, required_providers: [{ <name>: { source, version } }] }]`. */
  terraform?: unknown[]
}

/** Resolved `var.*` / `local.*` values, keyed by reference, raw form. */
export type Scope = Map<string, unknown>

/**
 * Provider-level tag defaults (AWS `default_tags` / GCP `default_labels` /
 * Azure `default_tags`) that every resource inherits at apply time. pluvian
 * threads these so a `mustHaveTags` rule does not flag a resource whose
 * required tag is supplied by the provider rather than the resource block.
 *  - `tagKeys`: keys guaranteed present on every resource under the provider
 *    (used by `tagsOf` to upgrade an `unresolved` resource-tag map to
 *    `partial`, and to add proven-present keys to a `resolved`/`partial` set).
 *  - `tagValues`: the value of each such key as written, a reference too
 *    (used by `environmentOf` so `.environment(X)` scoping works when the
 *    `environment` tag lives on the provider, not the resource). Worked out
 *    already (`WorkedOut`) where the provider block has a `for_each`.
 *  - `readInParts`: there only where the default tags of a configuration
 *    are not known as a whole, such as a `merge(...)`, which is never
 *    worked out as one map here, a conditional, a reference without a
 *    value, or tags that a `dynamic` block makes. They can hold the
 *    tag that names the environment. So this is what they say of the
 *    environment, by the name of their provider configuration (`aws`,
 *    `aws.west`), as the regions are kept (`ProviderRegionMap`): a map like
 *    that is read as the tags of a resource are (`environmentIn`), and the tags
 *    are a part that is not read where a `dynamic` block makes them, or
 *    where two blocks of the configuration have default tags.
 *    `environmentOf` goes by it, in place of `tagValues`, for a resource of
 *    that configuration and for no other.
 * Threaded through `followModules` so a child module with no provider block
 * of its own inherits the root's defaults (matches Terraform provider
 * inheritance); a child's own provider defaults merge in, with the child's
 * value winning on key conflicts.
 */
export interface ProviderDefaults {
  readonly tagKeys: string[]
  readonly tagValues: Record<string, unknown>
  readonly readInParts?: ReadonlyMap<string, TagsRead>
}

/**
 * The region of each provider configuration of a directory, by the name that
 * Terraform gives it: `aws` for the default one, `aws.eu` for an alias. So a
 * Google resource does not get the region of the AWS provider. Used to resolve
 * a resource's `providerRegion` for GDPR/LGPD residency rules — a resource
 * pinned to `provider = aws.eu` gets the region of the `aws.eu` provider
 * block. A region that is a reference is followed to its value, and is not
 * known if it has none. Threaded through `followModules` so child modules
 * inherit the root's region map (a child with no provider block uses the
 * parent's regions).
 */
export type ProviderRegionMap = Map<string, NormalizedValue>

/** The name of a provider configuration: `aws`, or `aws.eu` under an alias. */
const configurationName = (provider: string, alias?: string): string =>
  alias ? `${provider}.${alias}` : provider

const KNOWN_TYPES = new Set<string>([
  ...Object.values(AwsResource),
  ...Object.values(AzureResource),
  ...Object.values(GcpResource),
  ...Object.values(DataResource),
])

/**
 * Terraform built-in / utility provider resources with no security surface
 * (ROADMAP item 4). `random_password` / `random_string` / `random_id` /
 * `random_uuid` / `random_shuffle` / `random_pet` / `random_integer` /
 * `random_bytes` — the `random` provider's primitives. Also `terraform_data`
 * (the built-in resource-as-data wrapper). These are silently skipped: NOT
 * governed (no rules apply) and NOT surfaced as ungoverned (no coverage gap
 * to report — they're plumbing, not infrastructure). Adding any future
 * utility resource is a one-line append here.
 */
const UTILITY_TYPES = new Set<string>([
  'random_password',
  'random_string',
  'random_id',
  'random_uuid',
  'random_shuffle',
  'random_pet',
  'random_integer',
  'random_bytes',
  'terraform_data',
  'null_resource',
  'time_sleep',
  'tls_private_key',
  'tls_self_signed_cert',
  'tls_locally_signed_cert',
  'tls_certificate',
  // `local_file` (writes files locally — no security surface) and
  // `data.cloudinit_config` (cloud-init config generation — a utility data
  // source). Dogfood round 3: 145 combined on the EKS module.
  // Dogfood round 10: `data.archive_file` (zips a dir/file at build time for
  // Lambda/ECS artifacts — pure build utility, no security surface).
  'local_file',
  'cloudinit_config',
  'archive_file',
  // Dogfood round 4: data sources + docker provider types with no security
  // surface (ARN parsing, external-provider queries, container builds).
  'aws_arn',
  'external',
  'docker_image',
  'docker_registry_image',
  // Dogfood round 8: Kubernetes provider resources (Helm, kubectl, native
  // K8s) — not infrastructure Terraform; pluvian governs cloud IaC, not K8s
  // manifests. Also terraform_remote_state (reads remote state — utility).
  'helm_release',
  'kubectl_manifest',
  'kubernetes_config_map',
  'kubernetes_config_map_v1',
  'kubernetes_namespace',
  'kubernetes_namespace_v1',
  'kubernetes_secret',
  'kubernetes_secret_v1',
  'kubernetes_service',
  'kubernetes_service_v1',
  'kubernetes_service_account',
  'kubernetes_service_account_v1',
  'kubernetes_role',
  'kubernetes_role_v1',
  'kubernetes_role_binding',
  'kubernetes_role_binding_v1',
  'kubernetes_cluster_role',
  'kubernetes_cluster_role_binding',
  'kubernetes_network_policy',
  'kubernetes_network_policy_v1',
  'kubernetes_manifest',
  'kubernetes_pod',
  'kubernetes_pod_v1',
  'kubernetes_daemonset',
  'kubernetes_daemonset_v1',
  'kubernetes_deployment',
  'kubernetes_deployment_v1',
  'kubernetes_statefulset',
  'kubernetes_statefulset_v1',
  'kubernetes_job',
  'kubernetes_job_v1',
  'kubernetes_cron_job',
  'kubernetes_cron_job_v1',
  'kubernetes_persistent_volume',
  'kubernetes_persistent_volume_v1',
  'kubernetes_persistent_volume_claim',
  'kubernetes_persistent_volume_claim_v1',
  'kubernetes_storage_class',
  'kubernetes_storage_class_v1',
  'kubernetes_ingress',
  'kubernetes_ingress_v1',
  'kubernetes_endpoints',
  'kubernetes_endpoints_v1',
  'kubernetes_limit_range',
  'kubernetes_limit_range_v1',
  'kubernetes_resource_quota',
  'kubernetes_resource_quota_v1',
  'kubernetes_horizontal_pod_autoscaler',
  'kubernetes_horizontal_pod_autoscaler_v2',
  'kubernetes_validating_webhook_configuration',
  'kubernetes_validating_webhook_configuration_v1',
  'kubernetes_mutating_webhook_configuration',
  'kubernetes_mutating_webhook_configuration_v1',
  'kubernetes_config_map_data',
  'kubernetes_config_map_v1_data',
  'terraform_remote_state',
])

const isInterpolated = (s: string): boolean => s.includes('${')

const asObject = (o: unknown): Record<string, unknown> =>
  o && typeof o === 'object' ? (o as Record<string, unknown>) : {}

/** Whether the first name in a text is one that has no value in a scope: of a
 *  resource, of a module, `path.module`. It says nothing of the rest of the text: for
 *  what a value is, see `resourcesNamed`. */
const startsOutsideScope = (text: string): boolean => {
  const first = firstNameIn(text)
  return first !== undefined && !/^(?:var|local|data)$/.test(first.of)
}

/** The texts of the lists and maps that were asked for: many blocks can have the same. */
const texts = new WeakMap<object, string>()

function textOf(raw: unknown): string {
  // What an element of a `dynamic` leaves out is `undefined`: it has no text.
  if (typeof raw !== 'object' || raw === null) return JSON.stringify(raw) ?? ''
  const text = texts.get(raw) ?? JSON.stringify(raw)
  texts.set(raw, text)
  return text
}

function toValue(raw: unknown): NormalizedValue {
  if (typeof raw === 'string' && isInterpolated(raw))
    return { kind: 'unresolved', expr: raw }
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'boolean'
  )
    return { kind: 'literal', value: raw }
  return { kind: 'unresolved', expr: textOf(raw) }
}

// A value that is *exactly* one `var.x` / `local.y` / `each.value` /
// `each.key` / `count.index` reference — the only forms we resolve. Compound
// interpolations (`"a-${var.x}"`) stay unresolved. `each.*` is set on the
// module scope by `followModules` when expanding a module `for_each`
// (doc 08 tranche 5); `count.index` is set on the per-instance scope by the
// resource `count = N` expansion.
const SOLE_REF =
  /^\$\{(var|local)\.([A-Za-z0-9_-]+)\}$|^\$\{each\.([A-Za-z0-9_-]+)\}$|^\$\{count\.index\}$/

/**
 * A sole `each.value.<field>` reference — field access on a `for_each`
 * OBJECT element (ROADMAP #9). SOLE_REF matches only `each.value` /
 * `each.key` exactly (the field-access form has a dotted suffix the
 * `[A-Za-z0-9_-]+` class rejects). Handled in `resolveValue` by extracting
 * the named field from the `each.value` scope entry (the element object).
 */
const EACH_VALUE_FIELD = /^\$\{each\.value\.([A-Za-z0-9_-]+)\}$/

/** Build the scope key from a SOLE_REF match (`var.x`, `local.y`, `each.v`,
 *  or `count.index`). */
const soleRefKey = (m: RegExpMatchArray): string => {
  if (m[1]) return `${m[1]}.${m[2]}`
  if (m[3]) return `each.${m[3]}`
  return 'count.index' // the third alternative matched
}

/**
 * Parse a scalar HCL literal (quoted string / boolean / number) from a bare
 * expression string. Returns the JS value, or undefined for anything else
 * (refs, compound exprs, null, objects, arrays). Used by the conservative
 * ternary evaluator — only literal operands are ever evaluated (never guessed).
 */
function parseHclScalar(s: string): string | number | boolean | undefined {
  const t = s.trim()
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null') return undefined
  const text = quotedText(t)
  // An escape or a `${…}` stands for another text than the one written.
  if (text !== undefined) return /\\|[$%]\{/.test(text) ? undefined : text
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  return undefined
}

/**
 * The right side of a comparison, if it is known: a text, a number or a bool, or
 * a text that is one reference. No conditional is followed, as on the left side.
 */
function comparedWith(
  operand: string,
  scope: Scope,
  depth: number,
): Scalar | undefined {
  const text = quotedText(operand.trim())
  if (text === undefined || !SOLE_REF.test(text)) return parseHclScalar(operand)
  const value = toValue(resolveRaw(text, scope, depth))
  return value.kind === 'literal' ? (value.value as Scalar) : undefined
}

/**
 * Whether it is known if two values are equal. `3` and `"3"` can be one: the
 * other branch of a conditional makes a text of a number, and so does the `type`
 * of a list, and pluvian does not follow that (ROADMAP). Nor does it work out a
 * text with a `%{if …}` in it, which the parser also makes of a conditional. A
 * large whole number has lost digits by now.
 */
const comparable = (a: Scalar | readonly Scalar[], b: Scalar): boolean =>
  typeof a === typeof b &&
  ![a, b].some(
    (v) =>
      /[$%]\{/.test(String(v)) ||
      (typeof v === 'number' && Math.abs(v) > Number.MAX_SAFE_INTEGER),
  )

/** Without one of these a text has one form only, and long ones are common. */
const NOT_ASCII = /[^\0-\x7f]/

/** Terraform writes a text in one form: an accent can be a letter of its own. */
const isSame = (a: Scalar | readonly Scalar[], b: Scalar): boolean =>
  a === b ||
  (typeof a === 'string' &&
    typeof b === 'string' &&
    NOT_ASCII.test(a + b) &&
    a.normalize() === b.normalize())

/**
 * Whether a condition holds, or undefined when pluvian cannot say. It reads a
 * switch (`var.on`, or a local with a condition in it), a comparison
 * `<var|local>.x (==|!=) <scalar>`, and these joined by `&&`, `||`, `!` and
 * parentheses. A part that is not known only counts where it decides.
 *
 * Two values that are not `comparable` are taken as they are written, or as the
 * type of their variable makes them (`variables.ts`), unless `strict`. The parts
 * of a condition are read strictly. If only the types of two values differ, and
 * that of the variable is not certain (`comparesUnlike`), it is not known.
 *
 * `seen` has the answer for each name: one that is asked for many times, in a
 * local that is itself asked for many times, is worked out once.
 */
function settleCondition(
  condition: CodeMask,
  scope: Scope,
  depth: number,
  strict = true,
  seen = new Map<string, boolean | undefined>(),
): boolean | undefined {
  if (depth <= 0) return undefined
  // A local can hold a conditional, which is no condition.
  if (hasSign(condition, '?')) return undefined
  const { code, mask } = condition
  // `||` binds less than `&&`.
  for (const [sign, decides] of [
    ['||', true],
    ['&&', false],
  ] as const) {
    const parts = partsOf(condition, sign)
    if (parts.length === 1) continue
    const answers = parts.map((part) =>
      settleCondition(part, scope, depth, true, seen),
    )
    if (answers.includes(decides)) return decides
    return answers.includes(undefined) ? undefined : !decides
  }
  const within = (from: number, to?: number) =>
    settleCondition(partOf(condition, from, to), scope, depth - 1, true, seen)
  if (inParentheses(mask)) return within(1, -1)

  const compared = /^((?:var|local)\.[\w-]+)\s*([!=]=)\s*(.+)$/.exec(code)
  if (compared) {
    const right = comparedWith(compared[3]!, scope, depth - 1)
    const raw = resolveRaw(`\${${compared[1]}}`, scope, depth - 1)
    if (right === undefined || raw === undefined) return undefined
    const left = toValue(raw)
    if (left.kind !== 'literal') return undefined
    if (strict && !comparable(left.value, right)) return undefined
    if (isSameAsText(left.value, right) && comparesUnlike(code, scope))
      return undefined
    return isSame(left.value, right) === (compared[2] === '==')
  }

  // `!` binds more than `==`: it is about one name, or about parentheses.
  const name = /^(?:var|local)\.[\w-]+$/
  const not = /^!\s*/.exec(mask)?.[0].length
  if (not !== undefined) {
    if (!name.test(code.slice(not)) && !inParentheses(mask.slice(not)))
      return undefined
    const answer = within(not)
    return answer === undefined ? undefined : !answer
  }

  // Numbers, and texts that `toBool` does not know, are no switch in Terraform.
  // In a module, this can be what the caller wrote, with a name that the module
  // has too. A text of the module must not decide it (`isWrittenOut`).
  if (!name.test(code)) return undefined
  const asked = `${depth} ${code}`
  if (seen.has(asked)) return seen.get(asked)
  // Not that of a variable: it is the caller's, who has other variables.
  const written = code.startsWith('local.') && writtenIn(code, scope)
  const known = resolveRaw(`\${${code}}`, scope, depth - 1)
  const value =
    known === undefined && written
      ? settleCondition(written, scope, depth - 1, strict, seen)
      : scope.has(ROOT_SCOPE) || isWrittenOut(code, scope)
        ? toBool(known)
        : known
  const answer = typeof value === 'boolean' ? value : undefined
  seen.set(asked, answer)
  return answer
}

/** The expression a local or a variable holds, if it holds one. */
const writtenIn = (name: string, scope: Scope): CodeMask | undefined =>
  expressionIn(String(scope.get(name)))

/** Whether a condition is a switch or one comparison, here or in its local. */
function isSingle(condition: CodeMask, scope: Scope, depth: number): boolean {
  if (depth <= 0 || /^[!(]/.test(condition.mask)) return false
  if (hasSign(condition, '&&') || hasSign(condition, '||')) return false
  const written = writtenIn(condition.code, scope)
  return written === undefined || isSingle(written, scope, depth - 1)
}

/**
 * Whether only single conditions (`isSingle`) lead to what a conditional gives,
 * here and in those that it gives, taking values as they are written. Not if the
 * first branch is another conditional. What is not given does not matter.
 */
function isPlain(e: CodeMask, scope: Scope, depth: number): boolean {
  if (depth <= 0) return false
  const parts = conditionalIn(e)
  if (parts) {
    if (!isSingle(parts.condition, scope, depth) || hasSign(parts.yes, '?'))
      return false
    const answer = asWritten(parts.condition, scope, depth)
    const given = answer ? parts.yes : parts.no
    return answer !== undefined && isPlain(given, scope, depth - 1)
  }
  const written = writtenIn(referenceIn(e), scope)
  return written === undefined || isPlain(written, scope, depth - 1)
}

/**
 * Whether a single condition holds, taking values as they are written. A variable
 * of a module can hold a comparison of the caller: it is read with the variables
 * of the module (ROADMAP), but only here, where nothing else is asked.
 */
function asWritten(
  condition: CodeMask,
  scope: Scope,
  depth: number,
): boolean | undefined {
  const { code } = condition
  const passed = /^var\.[\w-]+$/.test(code) && writtenIn(code, scope)
  if (!passed) return settleCondition(condition, scope, depth, false)
  // A text is no switch then: it is that of another variable (`isWrittenOut`).
  return typeof resolveRaw(`\${${passed.code}}`, scope) === 'string'
    ? undefined
    : settleCondition(passed, scope, depth - 1, false)
}

/** An expression, or `var.n` for `"${var.n}"`, which is the same. */
const referenceIn = ({ code }: CodeMask): string =>
  expressionIn(quotedText(code) ?? '')?.code ?? code

/**
 * Whether a conditional can give a text in one of its branches. Yes when that is
 * not known, so that no answer depends on how much `depth` is left.
 */
function canBeText(e: CodeMask, scope: Scope, depth: number): boolean {
  if (depth <= 0) return true
  const { code, mask } = e
  if (inParentheses(mask)) return canBeText(partOf(e, 1, -1), scope, depth - 1)
  const branches = conditionalIn(e)
  if (branches)
    return [branches.yes, branches.no].some((branch) =>
      canBeText(branch, scope, depth - 1),
    )
  const scalar = code === 'null' ? null : parseHclScalar(code)
  if (scalar !== undefined) return typeof scalar === 'string'
  const name = referenceIn(e)
  const written = name.startsWith('local.') && writtenIn(name, scope)
  if (written) return canBeText(written, scope, depth - 1)
  const known = resolveRaw(`\${${name}}`, scope, depth - 1)
  return known === undefined || typeof known === 'string'
}

/**
 * CONSERVATIVE ternary evaluator (#16). Evaluates ONLY a conditional whose
 * condition `settleCondition` can settle, and whose branches are scalar literals:
 * `${var.env == "prod" ? true : false}`. Branches may also be sole refs that
 * resolve through scope (`${local.is_prod ? 30 : var.retention}` where
 * `var.retention` has a default) — the chosen branch is resolved via
 * `resolveValue`, so ref chains, nested ternaries, and comparison locals
 * all resolve. Compound branch expressions (function calls, arithmetic)
 * stay unresolved. Returns the chosen branch as a literal — or, when a plain
 * true/false written in the files (`outside.ts`) chose a branch that is a
 * resource reference, that branch unresolved, so an association
 * links through it (2.5.0 dogfood review, fix 6). Returns
 * undefined for ANYTHING else (non-ternary exprs, unresolvable refs) so the
 * caller falls through to the honest unresolved path — never a guess, never a
 * false verdict.
 */
function tryEvalTernary(
  raw: string,
  scope: Scope,
  depth: number,
  asked: boolean,
): NormalizedValue | undefined {
  if (depth <= 0 || !raw.includes('?')) return undefined
  const read = expressionIn(raw)
  const parts = read && conditionalIn(read)
  if (!read || !parts) return undefined
  const cond = parts.condition.code
  // One comparison, or a switch, takes values as they are written (ROADMAP), but
  // not if a condition with more in it has a say in what this gives.
  const strict = asked || !isPlain(read, scope, depth)
  const answer = strict
    ? settleCondition(parts.condition, scope, depth)
    : asWritten(parts.condition, scope, depth)
  if (answer === undefined) return undefined
  // Beside a text, Terraform makes a text of a number: see `comparable`.
  const known = (value: Scalar | readonly Scalar[]) =>
    !strict || typeof value === 'string' || !canBeText(read, scope, depth)
      ? ({ kind: 'literal', value } as const)
      : undefined
  const chosen = (answer ? parts.yes : parts.no).code
  // Whether a plain true/false value written in the files chose the branch
  // (not a comparison, nothing that may be set from outside the files — a
  // root variable's default, here or passed into a module: `outside.ts`):
  // only then may a branch that is a resource reference stand for the whole
  // conditional.
  const ref = `\${${cond}}`
  const chosenByWrittenBool =
    typeof resolveRaw(ref, scope, depth - 1) === 'boolean' &&
    !readsOutside(ref, scope)
  const chosenScalar = parseHclScalar(chosen)
  if (chosenScalar !== undefined) return known(chosenScalar)
  // Branch is a sole ref (var.x / local.y / each.z) or a text with one in it,
  // not a scalar. Resolve it through scope — the same path resolveValue uses for
  // bare refs. Compound expressions (var.x * 2, function calls) stay
  // unresolved (conservative — never a guess).
  const branch = quotedText(chosen) ?? `\${${chosen}}`
  const branchValue = resolveValue(branch, scope, depth - 1, strict)
  if (branchValue.kind === 'literal') return known(branchValue.value)
  // A branch that is a resource reference: an association links
  // through it, as Terraform does. A comparison stays
  // undecided — `==`/`!=` here do not follow every type conversion that
  // Terraform applies (`comparable`; 2.5.0 dogfood review, fix 6).
  if (
    chosenByWrittenBool &&
    branchValue.kind === 'unresolved' &&
    startsOutsideScope(branchValue.expr)
  )
    return branchValue
  return undefined
}

/**
 * CONSERVATIVE string-concatenation evaluator (ROADMAP #5). Handles the
 * `prefix${sole_ref}suffix` form — exactly one `${...}` interpolation that
 * is a sole `var.x` / `local.y` / `each.*` reference, surrounded by bare
 * literal text (no nested interpolations, no escapes). The reference must
 * resolve through scope to a literal; the result is the concatenated
 * literal string. Returns undefined for ANYTHING else — multiple
 * interpolations, compound inner expressions (ternaries, function calls),
 * resource-attribute refs (no scope entry), or unresolvable refs — so the
 * caller falls through to the honest unresolved path. Never a guess.
 */
function tryEvalConcat(
  raw: string,
  scope: Scope,
  depth: number,
  strict: boolean,
): NormalizedValue | undefined {
  if (depth <= 0) return undefined
  const firstOpen = raw.indexOf('${')
  const firstClose = firstOpen === -1 ? -1 : raw.indexOf('}', firstOpen)
  if (firstOpen === -1 || firstClose === -1) return undefined
  // Reject multiple interpolations — conservative (the common pattern is
  // single-interp; multi-interp concat order/segment count is ambiguous).
  if (raw.indexOf('${', firstClose + 1) !== -1) return undefined
  const inner = raw.slice(firstOpen + 2, firstClose).trim()
  // Resolve the inner expression through `resolveValue` (handles sole refs,
  // `each.value.<field>`, and conservative ternaries — any single-interp
  // inner that resolves to a SCALAR literal). A pure `${ref}` never reaches
  // here; SOLE_REF/EACH_VALUE_FIELD handle it earlier in resolveValue. An
  // array-literal inner (a list-yielding function call like `concat(...)` —
  // the whole `${fn(...)}` has one interpolation) must NOT be string-coerced
  // (String(['a','b']) = 'a,b' is a false value); fall through so
  // tryEvalFunctionCall handles it instead.
  const sole = '$' + '{' + inner + '}'
  if (sole === raw) return undefined // nothing around it: the caller had it
  const innerValue = resolveValue(sole, scope, depth - 1, strict)
  if (innerValue.kind !== 'literal' || Array.isArray(innerValue.value))
    return undefined
  const prefix = raw.slice(0, firstOpen)
  const suffix = raw.slice(firstClose + 1)
  return {
    kind: 'literal',
    value: `${prefix}${String(innerValue.value)}${suffix}`,
  }
}

/**
 * Whether what an element gives can be a conditional of the module's caller, who
 * has other variables. It cannot be seen whose it is. A root has no caller.
 */
const canBeCallers = (given: unknown, scope: Scope): boolean =>
  mayHaveConditional(String(given)) && !scope.has(ROOT_SCOPE)

/**
 * What a value is in `scope`, or that it is not known. `strict` says not known
 * in two more cases, where pluvian otherwise goes by what is written (ROADMAP):
 * a conditional of the caller, which a module would decide with its own variables
 * of the same names, and one that compares two values that are not `comparable`.
 */
function resolveValue(
  raw: unknown,
  scope: Scope,
  depth = 8,
  strict = false,
): NormalizedValue {
  if (typeof raw === 'string') {
    // each.value.<field> — field access on a for_each OBJECT element
    // (ROADMAP #9). SOLE_REF matches only `each.value`/`each.key` exactly;
    // the dotted-field form is handled here by extracting the named field
    // from the `each.value` scope entry (set by for_each expansion). A
    // for_each over SCALARS has a non-object each.value → field access
    // degrades to unresolved (honest — a scalar has no fields).
    const ef = EACH_VALUE_FIELD.exec(raw)
    if (ef) {
      if (depth <= 0) return { kind: 'unresolved', expr: raw }
      const eachVal = scope.get('each.value')
      if (
        eachVal !== null &&
        eachVal !== undefined &&
        typeof eachVal === 'object' &&
        !Array.isArray(eachVal)
      ) {
        // Own fields only: `each.value.constructor` is not a field.
        const fieldVal = Object.hasOwn(eachVal, ef[1]!)
          ? (eachVal as Record<string, unknown>)[ef[1]!]
          : undefined
        if (fieldVal !== undefined)
          return strict && canBeCallers(fieldVal, scope)
            ? toValue(fieldVal)
            : resolveValue(fieldVal, scope, depth - 1, strict)
      }
      return { kind: 'unresolved', expr: raw }
    }
    const m = SOLE_REF.exec(raw)
    if (m) {
      const key = soleRefKey(m)
      if (depth <= 0 || !scope.has(key))
        return { kind: 'unresolved', expr: raw }
      const held = scope.get(key)
      // Only the caller of a module can give a variable a text with a `${…}`.
      const callers =
        m[1] === 'var'
          ? isInterpolated(String(held))
          : m[1] === undefined && canBeCallers(held, scope)
      return strict && callers
        ? toValue(held)
        : resolveValue(held, scope, depth - 1, strict)
    }
    // Conservative ternary eval (#16) — only the safe strict-equality form;
    // anything else returns undefined and falls through to unresolved.
    const ternary = tryEvalTernary(raw, scope, depth, strict)
    if (ternary !== undefined) return ternary
    // Conservative string-concat eval (ROADMAP #5) — `prefix${sole_ref}suffix`
    // where the sole var/local/each ref resolves to a literal. Multi-
    // interpolation strings and compound inner exprs stay unresolved.
    const concat = tryEvalConcat(raw, scope, depth, strict)
    if (concat !== undefined) return concat
    // Function-call eval (ROADMAP "compound caller inputs") — `toset`/`tolist`/
    // `concat`/`flatten` over resolvable list arguments. Returns a literal
    // array; any non-list / unresolvable / unknown-function arg returns
    // undefined so the caller falls through to unresolved (never a guess).
    const fn = tryEvalFunctionCall(raw, scope, depth)
    if (fn !== undefined) return fn
  }
  return toValue(raw)
}

/** What `raw` is, and why it is not known if it is not (`why-unknown.ts`). */
function explained(
  raw: unknown,
  scope: Scope,
  value: NormalizedValue,
): NormalizedValue {
  if (value.kind === 'literal') return value
  const because = whyUnknown(raw, scope)
  return because === undefined ? value : { ...value, because }
}

/** A value that a finding can be about: `resolveValue`, `explained`. */
const valueOf = (raw: unknown, scope: Scope): NormalizedValue =>
  explained(raw, scope, resolveValue(raw, scope))

/**
 * The value that says which environment or region a resource is in. Where it
 * reads a text that the call of this module gave (`readsGiven`), the names in
 * that text are the caller's, and `valueOf` looks them up here, where a
 * variable of the same name can make a name of it that is not the caller's. A
 * rule that goes by the name would then be applied, or left out, by a name
 * that pluvian made up. So such a value is what it is without what was given
 * (`withoutGiven`): known where the part that it reads is one that the caller
 * worked out, so that it is the same value there, and not known where it is
 * not. A directive is not worked out at all, so its text says nothing.
 * (Exported for direct unit testing.)
 */
export function scopingValueOf(raw: unknown, scope: Scope): NormalizedValue {
  const value = valueOf(raw, scope)
  // What is not known anyway keeps its own reason.
  if (value.kind !== 'literal' || typeof raw !== 'string') return value
  if (!/[$%]\{/.test(raw) || !readsGiven(raw, scope)) return value
  const without = raw.includes('%{')
    ? undefined
    : resolveValue(raw, withoutGiven(scope))
  // The same value both ways. No input is known that gives another one
  // there: where one does, pluvian does not choose between the two.
  return without?.kind === 'literal' &&
    JSON.stringify(without.value) === JSON.stringify(value.value)
    ? value
    : { kind: 'unresolved', expr: raw, because: GIVEN_BY_CALL }
}

/**
 * Resolve a list of raw cidr/source-range or port values to `NormalizedValue[]`,
 * spreading any list-yielding result (a whole-list ref or a `concat`/`toset`/
 * `flatten` function call) into individual entries. Each raw entry may be a
 * scalar cidr, a sole ref to a list of cidrs, or a function-call string that
 * resolves to a list; resolveListExpr flattens the list-yielding cases, then
 * each element is re-resolved via `resolveValue` so inner refs (a list whose
 * own elements are refs) are followed. Used by every ingress extraction site
 * so `cidr_blocks = concat(var.pub, var.priv)` produces one NormalizedValue
 * per cidr (not a single array-valued literal), and for the lists of an
 * `aws_iam_policy_document` and of a GCP grant (`textsIn`).
 */
function resolveCidrList(
  raws: unknown[],
  scope: Scope,
  strict = false,
): NormalizedValue[] {
  const out: NormalizedValue[] = []
  for (const raw of raws) {
    let list = typeof raw === 'string' ? resolveListExpr(raw, scope) : undefined
    if (!list) {
      const value = resolveValue(raw, scope, undefined, strict)
      // A call behind a reference (`local.admin`, `admin = concat(…)`) is one
      // value that holds the whole list: no rule would find an address in it.
      list = listIn(value)
      if (!list) {
        out.push(explained(raw, scope, value))
        continue
      }
    }
    for (const c of list) {
      // What the list holds may be written by the caller of the module.
      const value =
        strict && canBeCallers(c, scope)
          ? toValue(c)
          : resolveValue(c, scope, undefined, strict)
      // `flatten(local.lists)`: an entry can be a list again. Not known. Only
      // in a root is it certain that the list is written there. An entry that
      // is a list or a map has no name: then that of the whole.
      out.push(
        listIn(value)
          ? explained(raw, scope, { kind: 'unresolved', expr: String(raw) })
          : explained(
              scope.has(ROOT_SCOPE) && typeof c === 'string' ? c : raw,
              scope,
              value,
            ),
      )
    }
  }
  return out
}

/** The list that one value holds, if it holds one. */
const listIn = (v: NormalizedValue): readonly Scalar[] | undefined =>
  v.kind === 'literal' && Array.isArray(v.value) ? v.value : undefined

/** The start of a function call: its name, then `(`. */
const CALL_START = /^([a-z_][a-z0-9_]*)\s*\(/

/**
 * CONSERVATIVE function-call evaluator — closes the ROADMAP "compound caller
 * inputs" gap for the four list-yielding Terraform built-ins that AI-generated
 * Terraform reaches for most: `toset`/`tolist` (identity-on-list, the `for_each
 * = toset([...])` pattern), `concat` (N lists → one), and `flatten`
 * (a list of lists → one). hcl2json represents every
 * function call as a `'${fname(...)}'` string; this evaluator extracts the
 * args, resolves each to a list (literal array / sole ref to a list default /
 * nested function call), and returns the combined list as a `literal` array
 * NormalizedValue. Returns `undefined` for ANY non-list operand, unknown
 * function, unresolvable ref, or structural mismatch — so the caller degrades
 * honestly to `unresolved` (could-not-evaluate) rather than guessing. Map-
 * yielding functions (`merge`) are handled separately by the tag path
 * (`resolveMergeMap`); they are not list-yielding and have no scalar-attribute
 * consumer, so they deliberately return undefined here.
 *
 * Discipline (matches tryEvalTernary/tryEvalConcat): one evaluator per
 * function, each total-or-undefined, never a false verdict. Adding a function
 * = one case in the switch.
 */
function tryEvalFunctionCall(
  raw: string,
  scope: Scope,
  depth: number,
): NormalizedValue | undefined {
  if (depth <= 0) return undefined
  let s = raw.trim()
  // hcl2json wraps function calls in `${...}`; accept both wrapped and bare.
  if (s.startsWith('${') && s.endsWith('}')) s = s.slice(2, -1).trim()
  const m = CALL_START.exec(s)
  if (!m || m[1] === undefined) return undefined
  const fname = m[1]
  const args = callArgs(s, fname)
  if (args === null) return undefined
  switch (fname) {
    case 'toset':
    case 'tolist': {
      // Identity-on-list: toset/tolist only assert uniqueness/ordering at
      // apply time; statically the element list is unchanged. Operate on
      // scalars — a nested list/object element is a Terraform type error,
      // so degrade honestly rather than guess.
      if (args.length !== 1) return undefined
      const arr = resolveListArg(args[0]!, scope, depth - 1)
      if (arr === undefined) return undefined
      if (arr.some((el) => el !== null && typeof el === 'object'))
        return undefined
      return { kind: 'literal', value: arr as readonly Scalar[] }
    }
    case 'concat': {
      // N list args → one concatenated list. Any non-list arg degrades.
      // Nested-array elements are preserved (concat does not flatten —
      // `concat([[1]], [2])` = `[[1], 2]`, matching Terraform semantics).
      const out: Scalar[] = []
      for (const a of args) {
        const arr = resolveListArg(a, scope, depth - 1)
        if (arr === undefined) return undefined
        for (const el of arr) out.push(el as Scalar)
      }
      return { kind: 'literal', value: out }
    }
    case 'flatten': {
      // As in Terraform, a list in a list is spread too, down to a depth no one
      // writes. An item that is a reference stays one, and may be a list again.
      if (args.length !== 1) return undefined
      const out = resolveListArg(args[0]!, scope, depth - 1)?.flat(100)
      if (!out || out.some((el) => el !== null && typeof el === 'object'))
        return undefined
      return { kind: 'literal', value: out as Scalar[] }
    }
    default:
      // Unknown / map-yielding function — no static list semantics; degrade.
      return undefined
  }
}

/**
 * Resolve a single function-argument expression to its raw JS value, or
 * undefined. An arg may be: a nested function call (`concat(...)` → recurse),
 * an array literal (`[var.a, var.b]` → resolve each element, following refs),
 * an object literal (`{ K = V }` → parseHclValue), a sole `var`/`local`
 * reference (→ resolveRaw to its default), or a scalar literal. Any compound
 * expression, unknown shape, or unresolvable ref returns undefined — so the
 * caller degrades honestly. Elements inside an array literal are resolved
 * recursively (so `flatten([var.a, var.b])` works when both vars have list
 * defaults), and nested arrays are preserved (flatten spreads them; toset/
 * concat reject them as wrong-type args at the call site).
 */
function resolveArgValue(
  arg: string,
  scope: Scope,
  depth: number,
): unknown | undefined {
  const s = arg.trim()
  if (s.length === 0 || depth <= 0) return undefined
  // Nested function call — recurse via the evaluator.
  if (CALL_START.test(s)) {
    const v = tryEvalFunctionCall(s, scope, depth - 1)
    if (v?.kind === 'literal') return v.value
    return undefined
  }
  // Array literal — split the body and resolve each element independently
  // (parseHclValue alone rejects ref elements; we want them followed).
  if (s[0] === '[') {
    return resolveArrayLiteral(s, scope, depth)
  }
  // Object literal — parse structurally (refs inside values are acceptable;
  // the consumer — merge — only needs the key set / literal values).
  if (s[0] === '{') {
    const parsed = parseHclValue(s)
    return parsed === UNRESOLVED ? undefined : parsed
  }
  // Sole var/local ref — resolveRaw follows the chain to its default.
  const ref = ARG_REF.exec(s)
  if (ref && ref[1] !== undefined && ref[2] !== undefined) {
    return resolveRaw('$' + '{' + ref[1] + '.' + ref[2] + '}', scope, depth - 1)
  }
  // Scalar literal (quoted string / number / boolean / null). A text with a
  // `${…}` in it is kept as it is written: who reads the list resolves it. No
  // one resolves a `%{if …}`.
  const text = quotedText(s)
  if (text === undefined) return parseHclScalar(s)
  if (text.includes('%{')) return undefined
  return text.includes('${') ? text : literalText(s)
}

/**
 * Resolve an HCL array-literal string (`[a, b, ...]`) to a JS array, following
 * refs and nested function calls inside. Each element is resolved via
 * `resolveArgValue`; if ANY element is unresolvable the whole array degrades
 * to undefined (honest — a partial array would be a guess). Not so in a scope
 * without what the call gave (`without-given.ts`): there such an element is
 * the unknown, in its place, and no rule reads that array. Nested arrays are
 * preserved as-is (flatten spreads them; other functions reject them). Used
 * by `resolveArgValue` for array-literal arguments like `flatten([var.a, var.b])`.
 */
function resolveArrayLiteral(
  s: string,
  scope: Scope,
  depth: number,
): unknown[] | undefined {
  const close = matchBracket(s, 0)
  if (close === -1) return undefined
  const body = s.slice(1, close)
  const out: unknown[] = []
  for (const el of splitTopLevelEntries(body)) {
    if (el.trim().length === 0) continue
    const resolved = resolveArgValue(el, scope, depth - 1)
    if (resolved === undefined) {
      if (!scope.has(WITHOUT_GIVEN)) return undefined
      // In a scope without what the call gave, an item that is not known is
      // the unknown in its place, as a text that is not worked out is in a
      // list that a variable holds: the items beside it are read.
      out.push(NEVER_KNOWN)
      continue
    }
    out.push(resolved)
  }
  return out
}

/**
 * Resolve a single function-argument expression to a flat list of values, or
 * undefined. Wraps `resolveArgValue` and requires the result to be an array
 * (the element shape — scalar or nested list — is preserved for the caller to
 * validate: toset/concat want scalars, flatten wants possibly-nested lists).
 * Non-list args (objects, scalars, undefined) return undefined.
 */
function resolveListArg(
  arg: string,
  scope: Scope,
  depth: number,
): readonly unknown[] | undefined {
  const v = resolveArgValue(arg, scope, depth)
  return Array.isArray(v) ? v : undefined
}

/**
 * Resolve ANY list-valued expression to a flat JS array of scalars, or
 * undefined when it cannot be statically determined. The single entry point
 * for list-yielding expressions across the normalizer: `for_each`/`count`
 * expansion, `dynamic` block iteration, and list-attribute harvesting. Handles
 * three shapes: a literal array passed directly by hcl2json, a sole `var`/
 * `local` reference resolving to a list default, and a `toset`/`tolist`/
 * `concat`/`flatten` function call. Everything else (unresolvable ref,
 * non-list value, unknown function, compound expression) returns undefined —
 * which the caller degrades to could-not-evaluate or "follow once" honestly,
 * never a silent false expansion. (Exported for direct unit testing.)
 */
export function resolveListExpr(
  raw: unknown,
  scope: Scope,
  depth = 8,
): readonly Scalar[] | undefined {
  if (Array.isArray(raw)) return raw as Scalar[]
  if (typeof raw !== 'string') return undefined
  // Sole ref to a list default (e.g. for_each = var.envs).
  const sole = resolveRaw(raw, scope, depth)
  if (Array.isArray(sole)) return sole as Scalar[]
  // Function call (toset/tolist/concat/flatten).
  const fn = tryEvalFunctionCall(raw, scope, depth)
  if (fn?.kind === 'literal' && Array.isArray(fn.value)) return fn.value
  return undefined
}

export { RESERVED_UNKNOWN_VARIABLE }

/** Add the address of each block of `{ <type>: { <name>: … } }`, and to `instances`
 *  that of each with a `for_each` or a `count`. */
function addAddresses(
  to: Set<string>,
  prefix: string,
  byType: unknown,
  instances?: Map<string, 'key' | 'index'>,
): void {
  for (const [type, byName] of Object.entries(asObject(byType)))
    for (const [name, blocks] of Object.entries(asObject(byName))) {
      const address = `${prefix}${type}.${name}`
      to.add(address)
      for (const block of Array.isArray(blocks) ? blocks : [blocks]) {
        const { for_each, count } = asObject(block)
        if (for_each !== undefined) instances?.set(address, 'key')
        else if (count !== undefined) instances?.set(address, 'index')
      }
    }
}

/**
 * Collect `variable` defaults and `locals` from all parsed files, in the order
 * that Terraform reads them in (override files last), and which resources and
 * data sources the module declares (`unwritten.ts`).
 */
export function buildScope(roots: readonly Hcl2JsonRoot[]): Scope {
  const scope: Scope = new Map()
  // Shared by the copies made per instance, never copied entry by entry.
  scope.set(MEMO, new Map())
  scope.set(SAID, nothingSaid())
  const declarations = new Set<string>()
  scope.set(DECLARED, declarations)
  const names = new Set<string>()
  scope.set(NAMES, names)
  const instances = new Map<string, 'key' | 'index'>()
  scope.set(INSTANCES, instances)
  declareVariables(scope, roots)
  for (const root of roots) {
    addAddresses(declarations, '', root.resource, instances)
    addAddresses(declarations, 'data.', root.data, instances)
    for (const name of Object.keys(root.module ?? {}))
      names.add(`module.${name}`)
    for (const blocks of Object.values(asObject(root.check)))
      for (const check of Array.isArray(blocks) ? blocks : [])
        addAddresses(names, 'data.', asObject(check).data)
    for (const name of Object.keys(root.variable ?? {}))
      if (name !== RESERVED_UNKNOWN_VARIABLE) names.add(`var.${name}`)
    if (Array.isArray(root.locals)) {
      for (const block of root.locals) {
        for (const [k, v] of Object.entries(asObject(block)))
          scope.set(`local.${k}`, v)
      }
    }
  }
  return scope
}

/** Whether the default tags of a provider are labels: GCP (google). */
const hasLabels = (provName: string): boolean => provName === 'google'

/** The name of the block of default tags in a provider block. */
const defaultsBlock = (provName: string): string =>
  hasLabels(provName) ? 'default_labels' : 'default_tags'

/**
 * The block of default tags that a provider block has, accounting for
 * provider naming: AWS and Azure write `default_tags { tags = … }`; GCP
 * (google) uses `default_labels { labels = … }`. hcl2json emits the nested
 * block as an array of one object. Undefined where the provider block has
 * none; the raw map is under `tags` (`labels`), where the block gives one.
 */
function providerTagBlock(
  provName: string,
  block: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const dt = block[defaultsBlock(provName)]
  if (dt === undefined) return undefined
  // hcl2json wraps a nested block as `[ { … } ]`.
  return Array.isArray(dt) ? asObject(dt[0]) : asObject(dt)
}

/**
 * Collect provider default_tags/default_labels across all parsed files in a
 * directory. Each provider's tag map is resolved through `scope`: a literal
 * map yields its keys; a sole `var.x`/`local.y` reference is followed to its
 * literal. A map that is UNRESOLVABLE as a whole (no default, a function
 * call such as `merge(...)`, a compound expression) gives no key: its keys
 * are not statically proven present, so claiming them could hide a real
 * violation. A key of a map that is read is kept with its value as written,
 * or worked out, in a block with a `for_each`.
 * Multiple provider blocks contribute additively (presence is union). A map
 * that is not known as a whole is read part by part for the environment, and
 * kept by the name of its configuration (`readInParts`). Default tags that a
 * `dynamic` block makes are not read (`madeByDynamic`). Where two blocks of
 * one name have a block of default tags and one of them has such a map, or a
 * `dynamic` one, the tags of that name are not read (`twoBlocks`). Returns
 * undefined when no provider declares default tags that give a key or such
 * a reading.
 */
export function providerDefaults(
  roots: Hcl2JsonRoot[],
  scope: Scope,
): ProviderDefaults | undefined {
  const keys = new Set<string>()
  const values: Record<string, unknown> = {}
  // By the name of a configuration: its map that is not known as a whole
  // (none where a `dynamic` block makes the default tags), and how many of
  // its blocks have a block of default tags.
  const parts = new Map<string, { map?: string; provName: string }>()
  const written = new Map<string, number>()
  for (const root of roots) {
    for (const [provName, blocks] of Object.entries(root.provider ?? {})) {
      for (const b of Array.isArray(blocks) ? blocks : []) {
        const block = asObject(b)
        const defaults = providerTagBlock(provName, block)
        const made =
          asObject(block.dynamic)[defaultsBlock(provName)] !== undefined
        if (defaults === undefined && !made) continue
        const name = blockName(provName, block)
        written.set(name, (written.get(name) ?? 0) + 1)
        if (made) parts.set(name, { provName })
        const map = defaults?.[hasLabels(provName) ? 'labels' : 'tags']
        const resolved = typeof map === 'string' ? resolveRaw(map, scope) : map
        if (
          !resolved ||
          typeof resolved !== 'object' ||
          Array.isArray(resolved)
        ) {
          if (typeof map === 'string' && !made)
            parts.set(name, { map, provName })
          continue
        }
        for (const [k, v] of Object.entries(
          resolved as Record<string, unknown>,
        )) {
          keys.add(k)
          // In a block with `for_each` (OpenTofu) `each.key` is that of the
          // block, not that of the resource which has the tag.
          values[k] =
            block.for_each === undefined
              ? v
              : new WorkedOut(scopingValueOf(v, scope))
        }
      }
    }
  }
  const inParts = new Map<string, TagsRead>()
  for (const [name, { map, provName }] of parts)
    inParts.set(
      name,
      written.get(name) !== 1
        ? twoBlocks(provName)
        : map === undefined
          ? madeByDynamic(provName)
          : tagsInParts(map, scope),
    )
  return defaultsOf([...keys], values, inParts)
}

/** The name of the configuration that a provider block writes. */
const blockName = (provider: string, block: Record<string, unknown>): string =>
  configurationName(
    provider,
    typeof block.alias === 'string' ? block.alias : undefined,
  )

/**
 * The names of the provider configurations that the blocks of a folder
 * write, with tags or without: `aws`, `aws.west`. A module that has a block
 * of a name has its own configuration of that name, not the caller's
 * (`mergeProviderDefaults`).
 */
export function providerBlocks(roots: Hcl2JsonRoot[]): string[] {
  const names = new Set<string>()
  for (const root of roots)
    for (const [provider, blocks] of Object.entries(root.provider ?? {}))
      for (const b of Array.isArray(blocks) ? blocks : [])
        names.add(blockName(provider, asObject(b)))
  return [...names]
}

/** Provider defaults, or none where they have no key and no reading. */
const defaultsOf = (
  tagKeys: string[],
  tagValues: Record<string, unknown>,
  inParts: ReadonlyMap<string, TagsRead>,
): ProviderDefaults | undefined =>
  tagKeys.length === 0 && inParts.size === 0
    ? undefined
    : { tagKeys, tagValues, ...(inParts.size > 0 && { readInParts: inParts }) }

/**
 * What a map of provider tags that is not known as a whole says of the
 * environment, with the reason for a part of it that is not read. The value
 * of a tag is worked out here, with the names of the provider block
 * (`WorkedOut`).
 */
function tagsInParts(map: string, scope: Scope): TagsRead {
  const read = environmentIn(map, scope, MAX_DEPTH)
  const worked = <T extends NamedTag>(tag: T | undefined): T | undefined =>
    tag === undefined || tag.raw instanceof NotRead
      ? tag
      : { ...tag, raw: new WorkedOut(scopingValueOf(tag.raw, scope)) }
  const whyUnread =
    read.unread && read.whyUnread === undefined
      ? whyTagsUnknown(map, scope)
      : read.whyUnread
  return {
    ...read,
    exact: worked(read.exact),
    other: worked(read.other),
    ...(whyUnread !== undefined && { whyUnread }),
  }
}

/**
 * What the tags of a resource's provider say of the environment: those of
 * its own configuration (the one its `provider` names, or the default one of
 * its type's provider) where that configuration has a reading of its own
 * (`readInParts`), and else the tags that pluvian knows as a whole.
 */
function providerTagsRead(
  pd: ProviderDefaults,
  type: string,
  block: Record<string, unknown> | undefined,
): TagsRead {
  const name = providerWritten(block) ?? providerNameForType(type)
  const inParts = name === undefined ? undefined : pd.readInParts?.get(name)
  return inParts ?? namedInMap(pd.tagValues)
}

/**
 * Merge an inherited ProviderDefaults chain (from enclosing module calls)
 * with a child dir's own provider defaults. Keys UNION (both levels guarantee
 * presence); on a key conflict the CHILD's value wins (a child provider
 * config overrides the inherited one).
 * `own` (`providerBlocks`): the configurations that the child has a block
 * for. A reading in parts is kept by configuration, so the child has the
 * parent's but for those names, and its own. Returns the child if no parent;
 * the parent itself if there is no child and none of its readings is taken
 * away; and undefined where nothing is left.
 */
export function mergeProviderDefaults(
  parent: ProviderDefaults | undefined,
  child: ProviderDefaults | undefined,
  own: readonly string[] = [],
): ProviderDefaults | undefined {
  if (!parent) return child
  if (!child && !own.some((name) => parent.readInParts?.has(name)))
    return parent
  const inParts = new Map(parent.readInParts)
  for (const name of own) inParts.delete(name)
  for (const [name, read] of child?.readInParts ?? []) inParts.set(name, read)
  const keys = new Set([...parent.tagKeys, ...(child?.tagKeys ?? [])])
  const values: Record<string, unknown> = { ...parent.tagValues }
  for (const k of child?.tagKeys ?? []) values[k] = child?.tagValues[k]
  return defaultsOf([...keys], values, inParts)
}

/**
 * The provider defaults of a module with what the call gives it
 * (`providers = { aws.replica = aws.west }`): a configuration that the call
 * gives has the reading in parts of that configuration of the caller
 * (`callers`), or none where the caller has none for it. As
 * `givenProviderRegions` does for the regions.
 */
export function givenProviderDefaults(
  pd: ProviderDefaults | undefined,
  callers: ProviderDefaults | undefined,
  providers: unknown,
): ProviderDefaults | undefined {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers))
    return pd
  const inParts = new Map(pd?.readInParts)
  for (const [name, given] of Object.entries(providers)) {
    if (typeof given !== 'string') continue
    const read = callers?.readInParts?.get(given)
    if (read === undefined) inParts.delete(name)
    else inParts.set(name, read)
  }
  return defaultsOf(pd?.tagKeys ?? [], pd?.tagValues ?? {}, inParts)
}

/**
 * The region of each provider configuration in the parsed files
 * (`ProviderRegionMap`). hcl2json emits
 * `provider: { aws: [{ region, alias? }, ...] }` — multiple blocks per
 * provider type (one per alias). A block that gives no region, or `null`, has
 * no entry. `scope` gives a reference its value. Returns an empty map if no
 * regions found.
 */
export function providerRegions(
  roots: Hcl2JsonRoot[],
  scope: Scope = new Map(),
): ProviderRegionMap {
  const map: ProviderRegionMap = new Map()
  for (const root of roots) {
    for (const [provider, blocks] of Object.entries(root.provider ?? {})) {
      for (const b of Array.isArray(blocks) ? blocks : []) {
        const obj = asObject(b)
        if (obj.region === undefined || obj.region === null) continue
        const name = configurationName(
          provider,
          typeof obj.alias === 'string' ? obj.alias : undefined,
        )
        // First-write wins (Terraform errors on duplicate provider configs);
        // don't overwrite an existing region from an earlier file.
        if (!map.has(name)) map.set(name, scopingValueOf(obj.region, scope))
      }
    }
  }
  return map
}

/**
 * Merge an inherited region map (parent) with a child's own (child). The
 * child's configurations override the parent's of the same name; the parent's
 * default one is kept unless the child also declares a default. Used by
 * `followModules` to thread the root's region map into child modules.
 */
export function mergeProviderRegions(
  parent: ProviderRegionMap | undefined,
  child: ProviderRegionMap | undefined,
): ProviderRegionMap {
  const out: ProviderRegionMap = new Map(parent ?? [])
  if (child) {
    for (const [name, region] of child) out.set(name, region)
  }
  return out
}

/**
 * The regions of a module's provider configurations, by the names that the
 * module has for them: `regions` (those it inherits and those of its own
 * blocks), and for each one that the call gives it
 * (`providers = { aws.replica = aws.west }`) the region of that configuration
 * of the caller (`callers`). One that the call gives and that has no region
 * there has none.
 */
export function givenProviderRegions(
  regions: ProviderRegionMap,
  callers: ProviderRegionMap | undefined,
  providers: unknown,
): ProviderRegionMap {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers))
    return regions
  const out: ProviderRegionMap = new Map(regions)
  for (const [name, given] of Object.entries(providers)) {
    if (typeof given !== 'string') continue
    const region = callers?.get(given)
    if (region === undefined) out.delete(name)
    else out.set(name, region)
  }
  return out
}

/**
 * The values in these arguments of a block: the sources or ports of a firewall
 * rule, say, or the actions of a policy statement. One that is left out, or `null`
 * there, has none. One that is there and `undefined` is not known (`RuleBlock`).
 */
const valuesIn = (
  o: Record<string, unknown>,
  names: readonly string[],
  scope: Scope,
  strict = false,
): NormalizedValue[] =>
  resolveCidrList(
    names.flatMap((name) => {
      const raw = o[name]
      if (!Object.hasOwn(o, name) || raw === null) return []
      // hcl2json gives an array for a list literal, and a string for anything
      // else (`var.allowed`, `concat(...)`), which `resolveCidrList` spreads.
      return Array.isArray(raw) ? (raw as unknown[]) : [raw]
    }),
    scope,
    strict,
  )

const strictly = (raw: unknown, scope: Scope): NormalizedValue =>
  explained(raw, scope, resolveValue(raw, scope, undefined, true))

/** The protocol of a rule, in the argument `name`, if that is there. */
const protocolIn = (
  o: Record<string, unknown>,
  name: string,
  scope: Scope,
): Pick<IngressRule, 'protocol'> =>
  Object.hasOwn(o, name) ? { protocol: strictly(o[name], scope) } : {}

/**
 * The protocols without ports, by name and by number: ICMP, for ping, and those
 * of a tunnel or a VPN. Not every one there is: another is read by its ports,
 * and so is a typo.
 */
const NO_PORTS = new Set(
  'icmp 1 icmpv6 ipv6-icmp 58 gre 47 esp 50 ah 51 ipip 4 94'.split(' '),
)

/**
 * Without the rules for a protocol that has no ports, which open none: where
 * others have a port, they have a type and a code of ICMP, or every port.
 */
const withPorts = (rules: IngressRule[]): IngressRule[] =>
  rules.filter(
    ({ protocol }) =>
      protocol?.kind !== 'literal' ||
      !NO_PORTS.has(String(protocol.value).toLowerCase()),
  )

/** One `ingress` or `egress` block, or an `aws_security_group_rule`. */
const mapIngressObj = (
  o: Record<string, unknown>,
  scope: Scope,
): IngressRule => ({
  fromPort: valueOf(o.from_port, scope),
  toPort: valueOf(o.to_port, scope),
  cidrBlocks: valuesIn(o, ['cidr_blocks', 'ipv6_cidr_blocks'], scope),
  ...protocolIn(o, 'protocol', scope),
})

/** What `mapIngressObj` reads of a rule of a security group. */
const SECURITY_GROUP_RULE: Reader = {
  strict: (key) => key === 'protocol',
  fields: [
    'from_port',
    'to_port',
    'protocol',
    'cidr_blocks',
    'ipv6_cidr_blocks',
  ],
}

/** The `ingress` or `egress` blocks of a security group. */
const groupRules = (
  type: string,
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): IngressRule[] =>
  listedBlocks(type, block, name, scope, SECURITY_GROUP_RULE).map((b) =>
    isUnknownBlock(b)
      ? unknownRule(b)
      : {
          ...mapIngressObj(b.content, scope),
          ...(b.maybe && { maybe: true as const }),
        },
  )

/**
 * AWS wants a source in every network ACL entry, and in every rule that is a
 * resource. So do Azure and GCP in every rule. One that sets none of `names` is a
 * part of a rule, in an override file, or a reference to one (`ingress =
 * [local.deny]`): it is not known.
 */
const withSource = (
  rule: IngressRule,
  block: Record<string, unknown>,
  names: readonly string[],
): IngressRule =>
  names.some((name) => Object.hasOwn(block, name) && block[name] !== null)
    ? rule
    : { ...rule, cidrBlocks: [{ kind: 'unresolved', expr: names[0]! }] }

/**
 * The value an expression resolves to in `scope`, when the resolver can
 * settle it to a literal (sole refs, `each.value.<field>`, single-interp
 * concatenation, the conservative ternary, modelled function calls);
 * `undefined` otherwise. Used where a caller's expression must be evaluated
 * in the CALLER's scope before the child reads it (`call-args.ts`).
 */
export function resolveLiteral(
  raw: unknown,
  scope: Scope,
): Scalar | readonly Scalar[] | undefined {
  const v = resolveValue(raw, scope)
  return v.kind === 'literal' ? v.value : undefined
}

/** A copy of `scope` without `each.*` — for a block whose own element is unknown. */
const withoutIteration = (scope: Scope): Scope => {
  const out = new Map(scope)
  out.delete('each.key')
  out.delete('each.value')
  return out
}

/** Follow a sole var/local/each reference to its raw resolved value. */
export function resolveRaw(
  raw: unknown,
  scope: Scope,
  depth = 8,
): unknown | undefined {
  if (typeof raw === 'string') {
    const m = SOLE_REF.exec(raw)
    if (m) {
      const key = soleRefKey(m)
      if (depth > 0 && scope.has(key))
        return resolveRaw(scope.get(key), scope, depth - 1)
      return undefined
    }
    if (isInterpolated(raw)) return undefined // compound expr / function call
  }
  return raw
}

/**
 * Resolve a `count` against scope to decide if a resource/module is disabled.
 * A literal 0 (or a var/local that resolves to it) → disabled, no instances;
 * pluvian skips it silently (no skip note — it is correct, not a gap). Any
 * compound expression (`var.x ? 0 : 1`) does not resolve → false → follow once
 * honestly. Shared by resource-level (`normalize`) and module-level
 * (`followModules`) count handling.
 */
export const countIsZero = (count: unknown, scope: Scope): boolean => {
  const resolved = typeof count === 'string' ? resolveRaw(count, scope) : count
  return toNumber(resolved) === 0
}

/**
 * Whether a `for_each` collection resolves to EMPTY → zero instances → skip
 * silently (same intent-not-gap rationale as `count = 0`). Returns false for:
 *  - no `for_each` (undefined) — a normal single-instance resource.
 *  - an UNRESOLVABLE for_each (a var with no default, an unknown function,
 *    a compound expression) — follow once honestly, matching module-level
 *    behavior; the engine degrades dependent checks to could-not-evaluate.
 *  List-yielding function calls (`toset`/`tolist`/`concat`/`flatten`) ARE
 *  resolved — so `for_each = toset([])` now correctly skips (was previously
 *  treated as unresolvable and followed once; the ROADMAP "compound caller
 *  inputs" closure).
 */
export function forEachIsEmpty(forEach: unknown, scope: Scope): boolean {
  if (forEach === undefined) return false
  // Literal object map → empty when it has no keys.
  if (forEach && typeof forEach === 'object' && !Array.isArray(forEach))
    return Object.keys(forEach as Record<string, unknown>).length === 0
  // Literal array → empty when length 0.
  if (Array.isArray(forEach)) return forEach.length === 0
  // A string expression — resolve via the unified list resolver (handles
  // sole refs to lists AND toset/tolist/concat/flatten function calls).
  if (typeof forEach === 'string') {
    const list = resolveListExpr(forEach, scope)
    if (list !== undefined) return list.length === 0
    // Map-yielding sole ref (for_each over a map — each.key is the map key).
    const resolved = resolveRaw(forEach, scope)
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved))
      return Object.keys(resolved as Record<string, unknown>).length === 0
    return false // unresolvable → follow once
  }
  return false
}

/** A single `for_each` element to expand a module/resource block over. */
export interface ForEachElement {
  /** Stringified element key — list index, set element, or map key. */
  readonly key: string
  /** Raw element value (threaded into the scope as `each.value`). */
  readonly value: unknown
  /**
   * `true` for the single iteration that has NO concrete key: no `for_each`,
   * or an unresolvable one. It is what decides whether a module instance's
   * trace carries a `[key]` tag — never the key text, so a real map key `""`
   * or `"?"` is still a distinct, tagged instance.
   */
  readonly unkeyed?: true
}

/** An element that is none: no `for_each`, or one that is not worked out. */
export const UNKNOWN_ELEMENT: ForEachElement = {
  key: '?',
  value: undefined,
  unkeyed: true,
}

/**
 * Resolve a `for_each` to the per-element expansion. Shared by module-level
 * (`followModules`) and resource-level (`normalize`) for_each handling.
 * Returns:
 *  - `null`  → no `for_each`: one iteration, no `each.*` bindings.
 *  - `[]`    → `for_each = toset([])` / empty literal — no instances (silent).
 *  - `[{…}]` → one entry per element; `each.value` / `each.key` get threaded.
 *  - `[{key: '?', unkeyed: true}]` → unresolvable; follow once honestly
 *    without `each.*` (the engine degrades dependent checks to
 *    could-not-evaluate). Distinguishable from a real one-element set (even
 *    one whose key is `"?"`) by the `unkeyed` flag — never by the key text.
 *
 * List-yielding function calls (`toset`/`tolist`/`concat`/`flatten`) are
 * resolved via `resolveListExpr` — so `for_each = toset(["dev","prd"])` now
 * expands to two real instances (was: one honest follow, the ROADMAP
 * "compound caller inputs" limitation, now closed).
 */
export function expandForEach(
  forEach: unknown,
  scope: Scope,
): ForEachElement[] | null {
  if (forEach === undefined) return null
  // Literal object map — hcl2json yields a plain object.
  if (forEach && typeof forEach === 'object' && !Array.isArray(forEach)) {
    return Object.entries(forEach as Record<string, unknown>).map(
      ([key, value]) => ({ key, value }),
    )
  }
  // Literal array / a var-resolved list — treated like `toset(...)`:
  // each.key = each.value = the element (Terraform's for_each-over-set rule).
  if (Array.isArray(forEach)) {
    return forEach.map((value) => ({ key: String(value), value }))
  }
  // A string expression — resolve via the unified list resolver (handles
  // sole refs to lists AND toset/tolist/concat/flatten function calls), then
  // fall back to map-yielding sole refs (for_each over a map).
  if (typeof forEach === 'string') {
    const list = resolveListExpr(forEach, scope)
    if (list) {
      return list.map((value) => ({ key: String(value), value }))
    }
    const resolved = resolveRaw(forEach, scope)
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
      return Object.entries(resolved as Record<string, unknown>).map(
        ([key, value]) => ({ key, value }),
      )
    }
    // Unresolvable (no default, unknown function, compound expression) →
    // follow once honestly, no `each.*` bindings.
    return [UNKNOWN_ELEMENT]
  }
  return [UNKNOWN_ELEMENT]
}

/**
 * For an element of a `for_each`, the one with its key in `scope`, which has
 * other values. If there is none, it is not known.
 */
export function elementIn(
  forEach: unknown,
  scope: Scope | undefined,
): (el: ForEachElement) => ForEachElement {
  const elements = new Map(
    ((scope && expandForEach(forEach, scope)) ?? []).map((e) => [e.key, e]),
  )
  return (el) => (!el.unkeyed && elements.get(el.key)) || UNKNOWN_ELEMENT
}

/**
 * For an element of a `for_each` in `scope`, the one in `without`: the scope
 * without what the call gave (`without-given.ts`), which has other values. A
 * key alone does not say which element it is there: one that the module in
 * between worked out with a name of its own can have the key of an element
 * that is written beside it. So it is the element in the same place, where
 * that has the same key and `scope` has the key once. A key of a map that was
 * given is there as the key that is never worked out (`unworkedKey`), and a
 * map with two keys that are one key then is not there at all. If there is
 * none, it is not known.
 */
export function elementWithout(
  forEach: unknown,
  scope: Scope,
  without: Scope,
): (el: ForEachElement) => ForEachElement {
  const here = expandForEach(forEach, scope) ?? []
  const there = expandForEach(forEach, without) ?? []
  const times = new Map<string, number>()
  for (const { key } of here) times.set(key, (times.get(key) ?? 0) + 1)
  const elements = new Map<string, ForEachElement>()
  here.forEach(({ key }, at) => {
    const other = there[at]
    if (other === undefined || times.get(key) !== 1) return
    if (other.key === key || other.key === unworkedKey(key))
      elements.set(key, other)
  })
  // One that has no key is no element, in either scope.
  return (el) => (!el.unkeyed && elements.get(el.key)) || UNKNOWN_ELEMENT
}

/** A resource, or an instance of one, and nothing more. */
const WHOLE_RESOURCE = new RegExp(
  String.raw`^\$\{${RESOURCE}(?:\[[^[\]{}]*\])?\}$`,
  'u',
)

/** Substitute `<iterator>.value[.field]` references with the element value. */
function substituteValue(v: unknown, iterator: string, el: unknown): unknown {
  if (typeof v === 'string') {
    const it = escapeRegExp(iterator)
    const field = new RegExp(
      `^\\$\\{${it}\\.value\\.([A-Za-z0-9_-]+)\\}$`,
    ).exec(v)
    if (field) {
      const name = field[1] as string
      // `for_each = [aws_x.y]`: the element is a reference, or another text of
      // which the field is not known.
      if (typeof el === 'string' && isInterpolated(el))
        return WHOLE_RESOURCE.test(el) ? `${el.slice(0, -1)}.${name}}` : v
      // Own fields only: `<iterator>.value.constructor` is not a field.
      const obj = asObject(el)
      return Object.hasOwn(obj, name) ? obj[name] : undefined
    }
    if (v === `\${${iterator}.value}`) return el
    return v
  }
  // Not in a block in the block, which can be a `dynamic` one with an iterator of
  // the same name. Those are in a list; a map is an argument.
  if (Array.isArray(v))
    return v.map((x) => (isBlock(x) ? x : substituteValue(x, iterator, el)))
  return isBlock(v) ? substituteIterator(v, iterator, el) : v
}

/** The elements of the `for_each` of a `dynamic` block. */
function elementsIn(
  forEach: unknown,
  scope: Scope,
): readonly unknown[] | undefined {
  const all = resolveRaw(forEach, scope)
  return all !== null && typeof all === 'object' && !isOnlyLeftOut(all, scope)
    ? inOrder(all)
    : undefined
}

/** The items of a list, or those of a map by its keys, as Terraform takes them. */
const inOrder = (all: object): readonly unknown[] =>
  Array.isArray(all)
    ? all
    : Object.entries(all)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, item]) => item as unknown)

const substituteIterator = (
  content: Record<string, unknown>,
  iterator: string,
  el: unknown,
): Record<string, unknown> =>
  // fromEntries defines own properties: a `__proto__` key stays a key.
  Object.fromEntries(
    Object.entries(content).map(([k, v]) => [
      k,
      substituteValue(v, iterator, el),
    ]),
  )

/**
 * The elements of `from`, where a condition or a function chooses them. An expression of
 * the module's caller can have names that a module on the way has too, and would be
 * worked out with those (ROADMAP: "Compound module-call arguments in the caller's
 * scope"). So what the call gives is known here only where it is the same without such
 * expressions (`withoutGiven`), and what the module makes of one, in a local, is not.
 */
function chosenElements(
  from: unknown,
  scope: Scope,
): readonly unknown[] | undefined {
  const found = elementsGiven(from, scope)
  if (!readsGiven(from, scope)) return found
  const others = elementsGiven(from, withoutGiven(scope))
  const known = agreed(found, others, (text) => readsGiven(text, scope))
  // Not where there is none, or another number of them: a list that a function of the root
  // gives, say, and a module in between hands on.
  return Array.isArray(known) ? known : undefined
}

/** The elements of `from`, as far as they are written: what a name gives is a reference
 *  (`withReferences`), and an empty text is no secret (`withoutEmptyTexts`). */
function writtenElements(
  from: unknown,
  scope: Scope,
): readonly unknown[] | undefined {
  const found = elementsGiven(from, scope)
  const written = found && elementsGiven(from, withReferences(scope))
  const known = agreed(found, written, () => false)
  return Array.isArray(known) ? known.map(withoutEmptyTexts) : undefined
}

/**
 * Whether there is an expression of the module's caller in it that is worked out with the
 * names of the module (`chosenElements`). A reference to a resource, say, is not.
 */
function isMadeUp(written: unknown, scope: Scope): boolean {
  if (written !== null && typeof written === 'object')
    return Object.values(written).some((x) => isMadeUp(x, scope))
  if (typeof written !== 'string' || !readsGiven(written, scope)) return false
  return (resolveListExpr(written, scope) ?? [written]).some(
    (item) => resolveValue(item, scope).kind === 'literal',
  )
}

/**
 * `substituteIterator` for one of the `chosenElements`. A list in which the block itself
 * writes what reads such an expression of the caller stays as it is written: what the
 * element gives beside it is not known then, so the list says no more than it did.
 */
function chosenContent(
  written: Record<string, unknown>,
  iterator: string,
  el: unknown,
  scope: Scope,
): Record<string, unknown> {
  const content = substituteIterator(written, iterator, el)
  for (const [key, was] of Object.entries(written)) {
    const given = content[key]
    if (Array.isArray(given) && given.some((x) => readsGiven(x, scope)))
      content[key] = was
  }
  return content
}

/** A list or a map with nothing in it. */
const NO_ITEM = /^(?:\[\s*\]|\{\s*\})$/

/** What a branch converts to a list, a set or a map, or the branch itself. */
const unconverted = (branch: string): string =>
  /^to(?:list|set|map)\(([^]*)\)$/.exec(branch)?.[1]?.trim() ?? branch

/**
 * Whether a branch is a list or a map that is written with something in it, or a
 * set of one, and nothing more. Not a `for`, which may give none.
 */
function notEmpty(branch: string): boolean {
  const list = unconverted(branch)
  return (
    /^[[{]\s*(?!for\s)[^\s\]}]/.test(list) &&
    matchBracket(list, 0) === list.length - 1
  )
}

/** `var.x != null` or `length(var.x) > 0`, for a variable or a local. */
const HAS_VALUE =
  /^(?:((?:var|local)\.[\w-]+)\s*([!=]=)\s*null|length\(((?:var|local)\.[\w-]+)\)\s*(>|[!=]=)\s*0)$/

/** What an answer about a condition goes by. `read`: what is read, as it is read.
 *  `certain`: the same, but not where the type of a value, or a file that is not read,
 *  can make something else of it. */
type Sureness = 'certain' | 'read'

/** Whether a condition holds, if that is known. */
function holds(
  condition: CodeMask,
  scope: Scope,
  sure: Sureness,
): boolean | undefined {
  const asked = HAS_VALUE.exec(condition.code)
  if (!asked)
    return sure === 'certain' && comparesUnlike(condition.code, scope)
      ? undefined
      : settleCondition(condition, scope, 8)
  const [, value, valueSign, list, listSign] = asked
  const known = resolveRaw(`\${${value ?? list}}`, scope)
  // A `null` is not known: the variable can have a default in its place.
  if (known === undefined || known === null) return undefined
  if (value) return valueSign === '!='
  if (typeof known !== 'object') return undefined
  if (isOnlyLeftOut(known, scope)) return undefined
  return Object.keys(known).length > 0 === (listSign !== '==')
}

/** What a `for_each` gives: the branch, if it is a conditional, and what is known of
 *  each condition that leads to it (`var.on is false`). */
interface Chosen {
  readonly branch: CodeMask
  readonly because: readonly string[]
}

/** How many conditionals and parentheses, one in the other, are looked into. */
const DEEPEST_CHOICE = 32

/** What a `for_each` gives, if each condition that leads to it is known. */
function chosenIn(
  forEach: unknown,
  scope: Scope,
  sure: Sureness,
): Chosen | undefined {
  const because: string[] = []
  let read = typeof forEach === 'string' ? expressionIn(forEach) : undefined
  // What goes on for longer is left as a conditional, of which nothing is known.
  for (let depth = 0; read && depth < DEEPEST_CHOICE; depth++) {
    if (inParentheses(read.mask)) {
      read = partOf(read, 1, -1)
      continue
    }
    const parts = conditionalIn(read)
    if (!parts) break
    const answer = holds(parts.condition, scope, sure)
    if (answer === undefined) return undefined
    because.push(sayCondition(parts.condition.code, answer, scope))
    read = answer ? parts.yes : parts.no
  }
  return read && { branch: read, because }
}

/** Whether a `for_each` gives something, and why if it does not. */
type Gives =
  | { readonly some: true; /** The branch. */ readonly from: string }
  | { readonly some: false; readonly why: string }

const EMPTY = 'its for_each is empty'

/** The longest reason that has each condition in it. */
const LONGEST_REASON = 200

/**
 * Whether a `for_each` that is an expression gives something, if that is known. It is
 * not where an expression of the module's caller decides it, which would be worked out
 * with the names of a module on the way (`chosenElements`). What is only `read` is left
 * as it is: a port, or a statement of a policy, that is open by it is reported.
 */
function givesSome(
  forEach: unknown,
  scope: Scope,
  sure: Sureness = 'certain',
): Gives | undefined {
  const gives = givesByNames(forEach, scope, sure)
  if (!gives || sure === 'read' || !readsGiven(forEach, scope)) return gives
  return givesByNames(forEach, withoutGiven(scope), sure) && gives
}

function givesByNames(
  forEach: unknown,
  scope: Scope,
  sure: Sureness,
): Gives | undefined {
  if (sure === 'certain' && scope.has(NOT_ALL_READ)) return undefined
  const chosen = chosenIn(forEach, scope, sure)
  if (!chosen) return undefined
  const { branch, because } = chosen
  const from = `\${${branch.code}}`
  // In `mask`, there is nothing inside a quoted text.
  if (notEmpty(branch.mask)) return { some: true, from }
  if (NO_ITEM.test(unconverted(branch.mask))) {
    const why = because.join(' and ') || EMPTY
    return {
      some: false,
      why:
        why.length > LONGEST_REASON
          ? 'the conditions of its for_each give none'
          : why,
    }
  }
  const known = collectionOf(from, scope)
  if (known === null || typeof known !== 'object') return undefined
  return Object.keys(known).length > 0
    ? { some: true, from }
    : { some: false, why: EMPTY }
}

/**
 * Whether a `for_each` that is an expression, such as `<condition> ? [1] : []`,
 * gives something by what is read: a port that is open by that is reported. If not,
 * it may give none, or be known to give none.
 */
const hasElement = (forEach: unknown, scope: Scope): boolean =>
  givesSome(forEach, scope, 'read')?.some === true

/** A list or a map that is written in an expression, as a branch of a conditional
 *  is, and nothing more: not `[[]][0]`. */
function collectionWritten(forEach: unknown): string | undefined {
  if (typeof forEach !== 'string' || !/^\$\{\s*[[{]/.test(forEach))
    return undefined
  const e = expressionIn(forEach)
  return e && inBrackets(e.mask) ? e.code : undefined
}

/** What a `for_each` goes over, if that is known. */
function collectionOf(forEach: unknown, scope: Scope): unknown {
  const written = collectionWritten(forEach)
  if (written !== undefined) return resolveArgValue(written, scope, 8)
  const list = resolveListExpr(forEach, scope)
  // What `flatten` leaves can be a reference to a list. That can be empty, and is
  // no element then.
  const left = (item: unknown) => {
    const known = resolveRaw(item, scope)
    return known === undefined || Array.isArray(known)
  }
  if (/\bflatten\b/.test(String(forEach)) && list?.some(left)) return undefined
  const known = list ?? resolveRaw(forEach, scope)
  return isOnlyLeftOut(known, scope) ? undefined : known
}

/** The items that a `for_each` goes over, also where a function gives them. */
function elementsGiven(
  forEach: unknown,
  scope: Scope,
): readonly unknown[] | undefined {
  const all = collectionOf(forEach, scope)
  return all !== null && typeof all === 'object' ? inOrder(all) : undefined
}

/** Whether a `for_each` goes over an object that can have more than is seen of it: an
 *  `optional(…)` attribute that its value leaves out. Not a map that is written here. */
const mayGiveMore = (forEach: unknown, scope: Scope): boolean =>
  leavesOut(collectionOf(forEach, scope), scope)

/**
 * One block of a kind that can be there many times (`ingress`, `allow`, the
 * `statement` of a policy), written or made by a `dynamic` one.
 */
interface RuleBlock {
  /**
   * What is not known in an element of a `dynamic` block, or of a list given as
   * one value, is `undefined` here: a field it gives as `null`, or leaves out,
   * for which the type of its variable can have a default (`unsettled`,
   * `Reader.fields`); and what may be a conditional of a module's caller (see
   * `resolveValue`), for the arguments that are `strict` or if a function gives
   * the list.
   */
  readonly content: Record<string, unknown>
  /** It is not known how many of these there are: there may be none. */
  readonly maybe: boolean
  /** There is one by what is read, but not for certain (`Sureness`). It counts
   *  where it opens something, not where it closes it (`mayNotClose`). */
  readonly read?: true
}

/** Whether a block that closes something, such as a `deny`, may not be there. */
const mayNotClose = ({ maybe, read }: RuleBlock): boolean => maybe || !!read

/**
 * The blocks of a list given as one value that pluvian does not know
 * (`ingress = var.rules`, `listedBlocks`), or one of them: nothing of them is
 * known. `unknown` is that value, with why.
 */
interface UnknownBlock {
  readonly unknown: NormalizedValue
  /** There may be none. */
  readonly maybe: boolean
}

type ListedBlock = RuleBlock | UnknownBlock

const isUnknownBlock = (b: ListedBlock): b is UnknownBlock => 'unknown' in b

/**
 * The lists of blocks that Terraform also takes as one value, by type:
 * `ingress = var.rules` in place of `ingress { … }`. Only these are read so
 * (`listedBlocks`, `withRoutes`). Elsewhere such a name can be no list of
 * blocks: the `egress` of an `aws_network_acl_rule` says which way it goes.
 */
const LISTS_AS_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map<
  string,
  ReadonlySet<string>
>([
  [AwsResource.SecurityGroup, new Set(['ingress', 'egress'])],
  [AwsResource.DefaultSecurityGroup, new Set(['ingress', 'egress'])],
  [AwsResource.NetworkAcl, new Set(['ingress'])],
  [AwsResource.DefaultNetworkAcl, new Set(['ingress'])],
  [AzureResource.NetworkSecurityGroup, new Set(['security_rule'])],
  [AwsResource.RouteTable, new Set(['route'])],
  [AwsResource.DefaultRouteTable, new Set(['route'])],
])

const takesValue = (type: string, name: string): boolean =>
  LISTS_AS_VALUES.get(type)?.has(name) ?? false

/** How a reader reads the blocks of a list (`listedBlocks`). */
interface Reader {
  /** The arguments in which a conditional of a module's caller is not known. */
  readonly strict: (argument: string) => boolean
  /** The arguments it reads: one that an element leaves out is not known. */
  readonly fields: readonly string[]
}

/**
 * Whether a value that an element gives is not known in its block: a `null`,
 * for which the type of a variable can have a default, or what may be a
 * conditional of a module's caller, if that counts (`strict`).
 */
const unsettled = (value: unknown, strict: boolean, scope: Scope): boolean =>
  value === null || (strict && canBeCallers(value, scope))

/**
 * The `<name> { ... }` blocks (name is 'ingress' or 'allow', say), and those of
 * `dynamic "<name>" { content { ... } }` (`dynamicBlocks`).
 */
function ruleBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
  strict: (argument: string) => boolean,
): RuleBlock[] {
  const raw = block[name]
  return [
    ...(Array.isArray(raw) ? raw : []).map((o): RuleBlock => ({
      content: asObject(o),
      maybe: false,
    })),
    ...dynamicBlocks(block, name, scope, strict),
  ]
}

/**
 * The blocks of `dynamic "<name>" { content { ... } }`. When the `for_each`
 * collection resolves (via scope) to a concrete list/map of literals, the block
 * is EXPANDED — one per element, with `<iterator>.value` references substituted
 * — so it yields a definite verdict. When the collection cannot be resolved (a
 * var without default, a function that is not modelled, `each.*`), the
 * content is kept as-is, once, as a `maybe` unless `hasElement`. So it is beside
 * the others if there can be one more (`mayGiveMore`). It is kept as-is too where a
 * condition chooses the collection and the block itself writes what `isMadeUp`: beside
 * what an element gives, that would decide something new. Not for a secret (`forSecrets`):
 * it is one whatever is beside it, if it is written (`writtenElements`). If it is known to
 * give nothing (`givesSome`), there is no block.
 */
function dynamicBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
  strict: (argument: string) => boolean,
  forSecrets = false,
): RuleBlock[] {
  const out: RuleBlock[] = []
  const dyn = asObject(block.dynamic)[name]
  for (const d of Array.isArray(dyn) ? dyn : []) {
    const dobj = asObject(d)
    const gives = givesSome(dobj.for_each, scope)
    if (gives?.some === false) continue
    const contents = Array.isArray(dobj.content) ? dobj.content : []
    const iterator = typeof dobj.iterator === 'string' ? dobj.iterator : name
    const from = gives?.some ? gives.from : dobj.for_each
    const byFunction = typeof resolveRaw(dobj.for_each, scope) !== 'object'
    // By a condition: the for_each itself gives no list that is known.
    const isChosen = gives && !elementsGiven(dobj.for_each, scope)
    const elements = (
      forSecrets ? writtenElements : isChosen ? chosenElements : elementsGiven
    )(from, scope)
    const maybe = !gives && !hasElement(dobj.for_each, scope)
    const isThere = { maybe, ...(!maybe && !gives && { read: true as const }) }

    for (const written of contents.map(asObject)) {
      const isLeft = isChosen && !forSecrets && isMadeUp(written, scope)
      const own = isLeft ? undefined : elements
      if (!own) out.push({ content: written, ...isThere })
      for (const el of own ?? []) {
        const content = substituteIterator(written, iterator, el)
        for (const key of Object.keys(content)) {
          if (content[key] === written[key]) continue
          const isStrict = !isChosen && (strict(key) || byFunction)
          if (unsettled(content[key], isStrict, scope)) content[key] = undefined
        }
        out.push({ content, maybe: false })
      }
      if (own && mayGiveMore(from, scope))
        out.push({ content: written, maybe: true })
    }
  }
  return out
}

/**
 * `ruleBlocks`, for a list that Terraform also takes as one value
 * (`LISTS_AS_VALUES`): `ingress = var.rules`, or a list with a value in it
 * (`[local.one]`). What is written in the list is read as written blocks, and
 * an element of a known value is read as that of a `dynamic` block: a field it
 * leaves out is not known, as the type of a variable can give it a default
 * (`optional(string, "-1")`). What is not known is an `UnknownBlock`, and a value
 * that is known to give nothing (`givesSome`) is no block.
 */
function listedBlocks(
  type: string,
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
  reader: Reader,
): ListedBlock[] {
  if (!takesValue(type, name))
    return ruleBlocks(block, name, scope, reader.strict)
  return [
    ...blocksOfValue(block[name], scope, reader),
    ...dynamicBlocks(block, name, scope, reader.strict),
  ]
}

const isBlock = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** What a list of blocks given as one value holds, if that is known
 *  (`LISTS_AS_VALUES`). */
const listGiven = (raw: unknown, scope: Scope): unknown =>
  givesSome(raw, scope)?.some === false ? [] : collectionOf(raw, scope)

/** The blocks of a list given as one value, or written (`listedBlocks`). */
function blocksOfValue(
  raw: unknown,
  scope: Scope,
  reader: Reader,
): ListedBlock[] {
  if (Array.isArray(raw))
    return raw.map((item) =>
      typeof item === 'string'
        ? blockOfItem(item, scope, reader)
        : { content: asObject(item), maybe: false },
    )
  if (typeof raw !== 'string') return []
  const list = listGiven(raw, scope)
  if (!Array.isArray(list))
    return [unknownBlock(raw, scope, { maybe: !hasElement(raw, scope) })]
  // As in `dynamicBlocks`: what a function gives keeps the caller's text.
  const byFunction = typeof resolveRaw(raw, scope) !== 'object'
  const strict = (key: string) => reader.strict(key) || byFunction
  return list.map((el) =>
    typeof el === 'string'
      ? blockOfItem(el, scope, reader)
      : isBlock(el)
        ? fromElement(el, scope, { ...reader, strict })
        : unknownBlock(raw, scope, { maybe: true }),
  )
}

/** One block that is a value in a list (`[local.one]`). */
function blockOfItem(raw: string, scope: Scope, reader: Reader): ListedBlock {
  const known = resolveRaw(raw, scope)
  return isBlock(known)
    ? fromElement(known, scope, reader)
    : unknownBlock(raw, scope, { maybe: false })
}

/**
 * The block that an element holds, as `dynamicBlocks` reads the content of a
 * `dynamic` one: what it gives that is `unsettled`, and a field that the reader
 * reads and it leaves out, are not known.
 */
function fromElement(
  el: Record<string, unknown>,
  scope: Scope,
  reader: Reader,
): RuleBlock {
  // fromEntries defines own properties: a `__proto__` key stays a key.
  const content = Object.fromEntries([
    ...reader.fields
      .filter((field) => !Object.hasOwn(el, field))
      .map((field) => [field, undefined]),
    ...Object.entries(el).map(([key, value]) => [
      key,
      unsettled(value, reader.strict(key), scope) ? undefined : value,
    ]),
  ])
  return { content, maybe: false }
}

const unknownBlock = (
  raw: string,
  scope: Scope,
  { maybe }: Pick<UnknownBlock, 'maybe'>,
): UnknownBlock => ({ unknown: unknownValue(raw, scope), maybe })

/**
 * A list of blocks, or one of them, that is not known, with why. One that is
 * known is no list of blocks (a map, a text): nothing says that it is not known.
 */
function unknownValue(raw: string, scope: Scope): NormalizedValue {
  const known = resolveRaw(raw, scope)
  if (known !== undefined && known !== null)
    return { kind: 'unresolved', expr: raw }
  const value = resolveValue(raw, scope)
  return explained(
    raw,
    scope,
    value.kind === 'unresolved' ? value : { kind: 'unresolved', expr: raw },
  )
}

/** The same for a value that is no text either, of which nothing can be said. */
const notKnown = (raw: unknown, scope: Scope): Unresolved => {
  const value = typeof raw === 'string' ? unknownValue(raw, scope) : undefined
  return value?.kind === 'unresolved' ? value : { kind: 'unresolved', expr: '' }
}

/** A rule of a list that is not known: its ports and source are that value. */
const unknownRule = ({ unknown, maybe }: UnknownBlock): IngressRule => ({
  fromPort: unknown,
  toPort: unknown,
  cidrBlocks: [unknown],
  ...(maybe && { maybe: true as const }),
})

/** A standalone `aws_vpc_security_group_*_rule` is itself one rule. */
const ruleResource = (
  block: Record<string, unknown>,
  scope: Scope,
): IngressRule[] => [
  withSource(
    {
      fromPort: valueOf(block.from_port, scope),
      toPort: valueOf(block.to_port, scope),
      cidrBlocks: valuesIn(block, ['cidr_ipv4', 'cidr_ipv6'], scope),
      ...protocolIn(block, 'ip_protocol', scope),
    },
    block,
    [
      'cidr_ipv4',
      'cidr_ipv6',
      'prefix_list_id',
      'referenced_security_group_id',
    ],
  ),
]

const ACL_SOURCES = ['cidr_block', 'ipv6_cidr_block']

/** What `naclIngress` reads of an entry of a network ACL, all strictly. */
const ACL_ENTRY: Reader = {
  strict: () => true,
  fields: [
    'rule_no',
    'action',
    'from_port',
    'to_port',
    'protocol',
    ...ACL_SOURCES,
  ],
}

/**
 * The ingress entries of a network ACL that allow, or those that deny: the
 * `ingress` blocks of `aws_network_acl` / `aws_default_network_acl`, or an
 * `aws_network_acl_rule`, which is one entry and has a default of ingress. An
 * entry whose action is not known is in both, as `maybe`. All is read strictly:
 * a `deny` that is not there would hide an open port.
 */
function naclIngress(
  type: string,
  block: Record<string, unknown>,
  scope: Scope,
  action: 'allow' | 'deny',
): IngressRule[] {
  const entry = (
    o: Record<string, unknown>,
    maybe: boolean,
    mayNotDeny = maybe,
  ): IngressRule[] => {
    const verb = strictly(o.action ?? o.rule_action, scope)
    if (verb.kind === 'literal') {
      // In the blocks of an ACL the provider takes it in any case.
      const denies = String(verb.value).toLowerCase() === 'deny'
      if (denies !== (action === 'deny')) return []
    }
    const rule: IngressRule = {
      fromPort: strictly(o.from_port, scope),
      toPort: strictly(o.to_port, scope),
      cidrBlocks: valuesIn(o, ACL_SOURCES, scope, true),
      ...protocolIn(o, 'protocol', scope),
      ruleNumber: strictly(o.rule_no ?? o.rule_number, scope),
      ...((verb.kind === 'unresolved' ||
        (action === 'deny' ? mayNotDeny : maybe)) && { maybe: true as const }),
    }
    return [withSource(rule, o, ACL_SOURCES)]
  }
  if (type !== AwsResource.NetworkAclRule)
    return listedBlocks(type, block, 'ingress', scope, ACL_ENTRY).flatMap(
      (b): IngressRule[] =>
        // Its action is not known either: it is in both, as `maybe`.
        isUnknownBlock(b)
          ? [{ ...unknownRule({ ...b, maybe: true }), ruleNumber: b.unknown }]
          : entry(b.content, b.maybe, mayNotClose(b)),
    )
  const egress = strictly(block.egress ?? false, scope)
  return egress.kind === 'literal' && String(egress.value) === 'true'
    ? []
    : entry(block, egress.kind === 'unresolved')
}

const isNacl = (type: string): boolean =>
  type === AwsResource.NetworkAclRule ||
  type === AwsResource.NetworkAcl ||
  type === AwsResource.DefaultNetworkAcl

// Azure "any source" sentinels, normalized to the CIDR that the cloud-neutral
// `denyIngress` takes for every address. `*`, `any`, `internet` and `0.0.0.0/0`
// mean any source. `/0` and `0.0.0.0` are taken for it too, as other scanners
// do. Neither is a network in CIDR form. `0.0.0.0` as one address is one that
// no host has, so no team needs a rule that allows it.
const AZURE_ANY_SOURCE = new Set([
  '*',
  'internet',
  'any',
  '0.0.0.0/0',
  '/0',
  '0.0.0.0',
])

/** Parse a port spec ("22", "*", "80-90") to a pair (Azure + GCP share this). */
function parsePortRange(r: string): { from: number; to: number } | undefined {
  if (r === '*') return { from: 0, to: 65535 }
  const dash = r.split('-')
  if (dash.length === 2) {
    const a = Number(dash[0])
    const b = Number(dash[1])
    if (Number.isFinite(a) && Number.isFinite(b)) return { from: a, to: b }
    return undefined
  }
  const n = Number(r)
  return Number.isFinite(n) ? { from: n, to: n } : undefined
}

/** The ports of an Azure or GCP rule. `without` is for one that names none. */
const portsOf = (
  specs: NormalizedValue[],
  without: NormalizedValue,
): Pick<IngressRule, 'fromPort' | 'toPort'>[] =>
  (specs.length > 0 ? specs : [without]).map((spec) => {
    const pair =
      spec.kind === 'literal' ? parsePortRange(String(spec.value)) : undefined
    return pair
      ? {
          fromPort: { kind: 'literal', value: pair.from },
          toPort: { kind: 'literal', value: pair.to },
        }
      : { fromPort: spec, toPort: spec }
  })

/**
 * The `<name> { ... }` blocks of Azure or GCP as rules, with `read` for one of
 * them, or the list given as one value where Terraform takes one
 * (`listedBlocks`, with `reader`). All is read strictly: any part of a
 * rule can make it no opening. The rule of a list that is not known is a
 * `maybe`: whether it allows, and which way, is not known either.
 */
const rulesIn = (
  type: string,
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
  read: (o: Record<string, unknown>) => IngressRule[],
  reader: Reader = { strict: () => true, fields: [] },
): IngressRule[] =>
  listedBlocks(type, block, name, scope, reader).flatMap((b) =>
    isUnknownBlock(b)
      ? [unknownRule({ ...b, maybe: true })]
      : read(b.content).map((r) => (b.maybe ? { ...r, maybe: true } : r)),
  )

/**
 * A rule of Azure or GCP with the protocol in `o`. One that is not known may
 * have no ports, if the rule is for every port. It is not stored as not known:
 * that would mean it may be all traffic, as in AWS, whatever the ports say.
 */
function withProtocol(
  rule: IngressRule,
  o: Record<string, unknown>,
  scope: Scope,
): IngressRule {
  const { protocol } = protocolIn(o, 'protocol', scope)
  if (protocol?.kind === 'literal') return { ...rule, protocol }
  const isPort = (v: NormalizedValue, port: number): boolean =>
    v.kind === 'literal' && v.value === port
  return protocol && isPort(rule.fromPort, 0) && isPort(rule.toPort, 65535)
    ? { ...rule, maybe: true }
    : rule
}

const AZURE_PORTS = ['destination_port_ranges', 'destination_port_range']
const AZURE_SOURCES = ['source_address_prefixes', 'source_address_prefix']

/** What `azureRuleToIngress` reads of a rule that can open a port, strictly. */
const AZURE_RULE: Reader = {
  strict: () => true,
  fields: ['direction', 'access', 'protocol', ...AZURE_PORTS, ...AZURE_SOURCES],
}

/**
 * Map one Azure NSG rule to the cloud-neutral ingress model. Only
 * `Inbound` + `Allow` rules are ingress, and one that may be something else is a
 * `maybe`; a `*`/`Internet` source becomes `0.0.0.0/0` so the shared
 * `denyIngress` condition works unchanged.
 */
function azureRuleToIngress(
  o: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  const says = (name: string, value: string): boolean | undefined => {
    const v = strictly(o[name], scope)
    return v.kind === 'literal'
      ? String(v.value).toLowerCase() === value
      : undefined
  }
  const opens = [says('direction', 'inbound'), says('access', 'allow')]
  if (opens.includes(false)) return []

  const cidrBlocks = valuesIn(o, AZURE_SOURCES, scope, true).map(
    (v): NormalizedValue =>
      v.kind === 'literal' &&
      AZURE_ANY_SOURCE.has(String(v.value).toLowerCase())
        ? { kind: 'literal', value: '0.0.0.0/0' }
        : v,
  )
  // Azure wants a port: without one, this is a part of a rule (`withSource`).
  return portsOf(valuesIn(o, AZURE_PORTS, scope, true), {
    kind: 'unresolved',
    expr: AZURE_PORTS[0]!,
  }).map((p) => ({
    ...withSource(withProtocol({ ...p, cidrBlocks }, o, scope), o, [
      ...AZURE_SOURCES,
      'source_application_security_group_ids',
    ]),
    ...(opens.includes(undefined) && { maybe: true as const }),
  }))
}

const GCP_SOURCES = ['source_ranges', 'source_tags', 'source_service_accounts']

/**
 * Map a `google_compute_firewall` to the cloud-neutral ingress model. Only
 * INGRESS direction (the default) counts; each `allow { protocol, ports }`
 * block becomes ingress rules over `source_ranges`. An allow block with no
 * ports means every port (0–65535).
 */
function gcpFirewallToIngress(
  block: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  // One that is not known is for ingress: only that can have `source_ranges`.
  const direction = strictly(block.direction, scope)
  if (direction.kind === 'literal' && direction.value !== 'INGRESS') return []

  const cidrBlocks = valuesIn(block, ['source_ranges'], scope, true)
  return rulesIn(GcpResource.ComputeFirewall, block, 'allow', scope, (o) =>
    portsOf(valuesIn(o, ['ports'], scope, true), {
      kind: 'literal',
      value: '*',
    }).map((p) =>
      withSource(
        withProtocol({ ...p, cidrBlocks }, o, scope),
        block,
        GCP_SOURCES,
      ),
    ),
  )
}

function ingressFor(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): IngressRule[] {
  if (!block) return []
  if (type === AwsResource.VpcSecurityGroupIngressRule)
    return ruleResource(block, scope)
  if (type === AwsResource.SecurityGroupRule) {
    // The legacy standalone rule handles BOTH ingress and egress via
    // `type = "ingress" | "egress"`. Only map ingress rules (egress is
    // outbound — a separate surface, not covered by denyIngress).
    const t = resolveValue(block.type, scope)
    if (t.kind === 'literal' && t.value === 'egress') return []
    // Its arguments are those of an inline `ingress {}` block.
    const only = withSource(mapIngressObj(block, scope), block, [
      'cidr_blocks',
      'ipv6_cidr_blocks',
      'prefix_list_ids',
      'self',
      'source_security_group_id',
    ])
    return [t.kind === 'unresolved' ? { ...only, maybe: true } : only]
  }
  if (isNacl(type)) return naclIngress(type, block, scope, 'allow')
  if (type === AzureResource.NetworkSecurityRule)
    return azureRuleToIngress(block, scope)
  if (type === AzureResource.NetworkSecurityGroup)
    return rulesIn(
      type,
      block,
      'security_rule',
      scope,
      (o) => azureRuleToIngress(o, scope),
      AZURE_RULE,
    )
  if (type === GcpResource.ComputeFirewall)
    return gcpFirewallToIngress(block, scope)
  return groupRules(type, block, 'ingress', scope)
}

function egressFor(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): IngressRule[] {
  if (!block) return []
  // The modern decomposed egress-rule resource (same field shape as the
  // ingress rule: cidr_ipv4/cidr_ipv6/from_port/to_port).
  if (type === AwsResource.VpcSecurityGroupEgressRule)
    return ruleResource(block, scope)
  return groupRules(type, block, 'egress', scope)
}

// A whole argument that is exactly one `var.x` / `local.y` ref (optionally
// `${…}`-wrapped). Only such TOP-LEVEL merge args contribute tag keys — refs
// inside an object literal's *values* (e.g. `Ou = var.ou`) must not count.
const ARG_REF = /^\$?\{?\s*(var|local)\.([A-Za-z0-9_-]+)\s*\}?$/

/**
 * The arguments of `fname( … )` when that call is the whole value, or null.
 * Read on the code mask (`code-mask.ts`), so a parenthesis or a comma in a
 * string, a template, a heredoc or a comment is text, not part of the call;
 * each argument comes back with its comments blanked. Text after the call
 * (an index, more of a template, an operator) changes what the value is, so
 * the call alone is not it: null. Null too when the text cannot be read
 * whole (an unterminated string or comment) or its brackets do not balance.
 * `fname` is a lowercase identifier, as `CALL_START` reads one; any other
 * name gets null. Used by the function-call evaluator
 * (`tryEvalFunctionCall`) and by `resolveMergeMap`.
 */
function callArgs(value: string, fname: string): string[] | null {
  // A fixed pattern, then the name compared: no regular expression is built
  // from the text being read.
  const m = CALL_START.exec(value)
  if (m?.[1] !== fname) return null
  const read = codeMask(value)
  if (read === null) return null
  const args: string[] = []
  let depth = 0
  let from = m[0].length
  for (let i = from; i < read.mask.length; i++) {
    const c = read.mask[i]
    if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ',' && depth === 0) {
      args.push(read.code.slice(from, i))
      from = i + 1
    } else if (c === ')' || c === '}' || c === ']') {
      if (depth > 0) {
        depth--
        continue
      }
      if (c !== ')' || read.mask.slice(i + 1).trim() !== '') return null
      args.push(read.code.slice(from, i))
      return args.map((a) => a.trim()).filter((a) => a.length > 0)
    }
  }
  return null
}

/**
 * A merged map, and what is known of its keys: `complete` when every key is
 * in `map`. When not, `unknownPrefixes`, if present, bounds the others: each
 * starts with one of them (a template key, `"kubernetes.io/cluster/${…}"`);
 * absent, a key not in `map` can be anything. Never present and empty.
 */
export interface MergeResult {
  map: Record<string, unknown>
  complete: boolean
  unknownPrefixes?: string[]
}

/**
 * `map` with the keys an object did not let pluvian read (`objectKeys`'s
 * `unknown`): complete when there are none; bounded when every one starts
 * with known text.
 */
function withUnknownKeys(
  map: Record<string, unknown>,
  unknown: readonly string[],
): MergeResult {
  if (unknown.length === 0) return { map, complete: true }
  return unknown.every((p) => p.length > 0)
    ? { map, complete: false, unknownPrefixes: [...new Set(unknown)] }
    : { map, complete: false }
}

/**
 * Resolve ONE `merge(...)` argument to a partial map result, or null.
 * Shared by `resolveMergeMap`. An arg may be: an object literal (`{ K = V }`),
 * a sole `var`/`local` reference, or a nested function call (merge or other).
 * An object literal's keys are read at its own level (`objectKeys`), so text
 * in a string, a heredoc or a nested object is not a key; its values are the
 * literal ones when parseHclValue reads them all, and unknown (undefined)
 * otherwise — a ref-valued key like `{ Ou = var.ou }` still proves Ou is
 * present, the partial-key semantic tags rely on. Returns `{map, complete}`:
 * `complete` is true only when the arg is fully knowable (merge only adds
 * keys, so an incomplete arg means the merged set could grow): an object
 * with a key pluvian cannot read (`(var.k) = …`, `"${var.k}" = …`) is not.
 */
function resolveMergeArg(
  arg: string,
  scope: Scope,
  depth: number,
): MergeResult | null {
  const s = arg.trim()
  if (s.length === 0) return { map: {}, complete: true }
  // Object literal — the keys come from `objectKeys`, which reads them at
  // the object's own level; ref values make a VALUE unknowable (stored
  // undefined), not the key's presence. Text after the object (an index, an
  // operator) makes the argument something else: nothing known.
  if (s[0] === '{') {
    const read = objectKeys(s)
    if (read === null) return { map: {}, complete: false }
    const parsed = parseHclValue(s)
    const values =
      parsed !== UNRESOLVED &&
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    // parseHclValue names a quoted key by its text between the quotes.
    // `fromEntries` defines each key, `__proto__` included, as its own.
    const map = Object.fromEntries(
      read.keys.map(({ key, raw }) => [
        key,
        Object.hasOwn(values, raw) ? values[raw] : undefined,
      ]),
    )
    return withUnknownKeys(map, read.unknown)
  }
  // Sole var/local ref — follow to its value and recurse (handles a ref whose
  // value is itself a merge expr or another ref chain).
  const ref = ARG_REF.exec(s)
  if (ref && ref[1] !== undefined && ref[2] !== undefined) {
    const key = `${ref[1]}.${ref[2]}`
    if (!scope.has(key)) return { map: {}, complete: false }
    return resolveMergeMap(scope.get(key), scope, depth - 1)
  }
  // Nested function call — recurse for merge; other functions degrade.
  if (CALL_START.test(s)) {
    return resolveMergeMap(s, scope, depth - 1)
  }
  return { map: {}, complete: false } // opaque (scalar, compound expr)
}

/**
 * Resolve a map-valued expression to a merged map and a `complete` flag, or
 * null when it cannot be statically determined. Handles three top-level
 * shapes: a literal object map (hcl2json-direct), a sole `var`/`local`
 * reference (followed through scope, possibly to another merge expr), and a
 * `merge(...)` call (each arg resolved via `resolveMergeArg`, later args
 * overriding earlier on key conflict — Terraform's merge semantics). The
 * `complete` flag is true iff every arg is fully knowable; merge only adds
 * keys, so an incomplete arg means the result could grow → callers (tagKeys)
 * treat a missing required key as could-not-evaluate rather than a false
 * absence claim.
 *
 * This is the generalized, value-producing form of the former tag-only
 * `tagKeys` merge path (ROADMAP "compound caller inputs": only `merge()` was
 * partially handled, for tags). tagKeys now delegates and projects to keys.
 * No scalar-attribute consumer reads map values today, so the merged map is
 * forward-looking — but the resolver is reusable for any future map-valued
 * condition. (Exported for direct unit testing.)
 */
export function resolveMergeMap(
  value: unknown,
  scope: Scope,
  depth = 8,
): MergeResult | null {
  if (value === undefined) return { map: {}, complete: true }
  if (value && typeof value === 'object' && !Array.isArray(value))
    return { map: value as Record<string, unknown>, complete: true }
  if (typeof value !== 'string' || depth <= 0) return null

  // Sole var/local ref — follow the chain to its value.
  const ref = SOLE_REF.exec(value)
  if (ref && ref[1] !== undefined && ref[2] !== undefined) {
    const key = `${ref[1]}.${ref[2]}`
    return scope.has(key)
      ? resolveMergeMap(scope.get(key), scope, depth - 1)
      : null
  }

  // Only treat `merge(...)` as the TOP-LEVEL call (strip a `${…}` wrapper
  // first). merge nested inside another function is opaque → null.
  const stripped = value.replace(/^\$\{/, '').replace(/\}$/, '').trim()
  if (/^merge\s*\(/.test(stripped)) {
    const args = callArgs(stripped, 'merge')
    if (args === null) return null
    // A Map adds each key once (later wins) and keeps `__proto__` a key.
    const merged = new Map<string, unknown>()
    let complete = true
    // What every key not in `merged` starts with; null: it can be anything.
    let prefixes: Set<string> | null = new Set()
    for (const arg of args) {
      const sub = resolveMergeArg(arg, scope, depth - 1)
      if (sub === null) {
        complete = false // unresolvable — could add unknown keys
        prefixes = null
        continue
      }
      for (const [k, v] of Object.entries(sub.map)) merged.set(k, v)
      if (!sub.complete) {
        complete = false
        if (sub.unknownPrefixes === undefined) prefixes = null
        else for (const p of sub.unknownPrefixes) prefixes?.add(p)
      }
    }
    const map = Object.fromEntries(merged)
    return complete || prefixes === null
      ? { map, complete }
      : { map, complete, unknownPrefixes: [...prefixes] }
  }

  return null // not a merge, not a ref, not an object → opaque
}

/**
 * Keys known to be present on a tags value, and whether that set is
 * COMPLETE (when not, what the other keys start with, if known: see
 * `MergeResult`). Delegates to `resolveMergeMap` (the generalized merge
 * resolver) and projects to the key set. Returns `null` when nothing can be
 * determined (an unresolvable reference or an opaque expression) — which
 * becomes "could not evaluate".
 */
function tagKeys(
  value: unknown,
  scope: Scope,
  depth = 8,
): { keys: string[]; complete: boolean; unknownPrefixes?: string[] } | null {
  const m = resolveMergeMap(value, scope, depth)
  if (m === null) return null
  const keys = Object.keys(m.map)
  return m.unknownPrefixes === undefined
    ? { keys, complete: m.complete }
    : { keys, complete: m.complete, unknownPrefixes: m.unknownPrefixes }
}

/**
 * Tags: a literal map (or a `var`/`local` reference resolved to one) gives
 * a complete key set; `merge(<literal>, var.tags)` gives a PARTIAL set
 * (known-present keys, may be more); anything else is unresolved. Provider
 * `default_tags`/`default_labels` (`pd`) merge in: their keys are guaranteed
 * present on the resource, so an otherwise-`unresolved` resource-tag map
 * upgrades to `partial` (a required tag supplied by the provider now PASSES
 * instead of degrading to could-not-evaluate), and `resolved`/`partial` sets
 * gain the provider keys. Resource-level tags win on conflicts (Terraform
 * semantics) — but since `tagsOf` only tracks KEY PRESENCE, conflict resolution
 * is irrelevant here; the union of keys is correct.
 */
function tagsOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
  pd?: ProviderDefaults,
): TagsInfo {
  const raw = block?.[tagField(type)]
  const r = tagKeys(raw, scope)
  const why = () => {
    const because = whyTagsUnknown(raw, scope)
    return because === undefined ? {} : { because }
  }
  const pdKeys = pd?.tagKeys ?? []
  if (r === null) {
    // Resource tags unresolvable — but provider defaults may still supply
    // the required key(s). Upgrade to `partial` with the proven-present
    // provider keys (absence is NOT provable → honest degradation preserved).
    return pdKeys.length > 0
      ? { kind: 'partial', keys: pdKeys, ...why() }
      : { kind: 'unresolved', ...why() }
  }
  const keys = pdKeys.length > 0 ? [...new Set([...r.keys, ...pdKeys])] : r.keys
  if (r.complete) return { kind: 'resolved', keys }
  return r.unknownPrefixes === undefined
    ? { kind: 'partial', keys, ...why() }
    : { kind: 'partial', keys, unknownPrefixes: r.unknownPrefixes, ...why() }
}

/** The arguments, if a text is a `merge` and nothing more. Most are none, and can
 *  be long: those are not read. */
function mergeArgs(text: string, scope: Scope): readonly string[] | null {
  if (text.length > MAX_TEXT || !/^\s*\$\{\s*merge\b/.test(text)) return null
  const said = saidIn(scope).merged
  const had = said.get(text)
  if (had !== undefined) return had
  const args = callArgs(expressionIn(text)?.code ?? '', 'merge')
  said.set(text, args)
  return args
}

/** A longer row of locals is not followed to its end: the stack would be full. */
const MAX_ROW = 500
/** A text with more `merge` calls is not read: each is read again for the one that
 *  it is in. */
const MAX_CALLS = 20

/**
 * Whether pluvian knows every key of an argument of a `merge`: what
 * `resolveMergeArg` says in `complete`, without the maps, which can be large and
 * of which each has all of those that it is made from. Also yes where it stops
 * reading, and for a row of `merge` calls that is too long for `resolveMergeArg`:
 * then nothing is said of the argument.
 */
function keysKnown(arg: string, scope: Scope, depth = MAX_ROW): boolean {
  const said = saidIn(scope).keysKnown
  const had = said.get(arg)
  if (had !== undefined || depth === 0) return had ?? true
  said.set(arg, false) // What a local in a circle finds of itself.
  const every = (args: readonly string[] | null): boolean =>
    !!args?.every((a) => keysKnown(a, scope, depth - 1))
  const known = (): boolean => {
    if (arg[0] === '{') return objectKeys(arg)?.unknown.length === 0
    const ref = ARG_REF.exec(arg)
    if (!ref) {
      if (!arg.startsWith('merge')) return false
      if (arg.length > MAX_TEXT) return true
      if ([...arg.matchAll(/\bmerge\s*\(/g)].length > MAX_CALLS) return true
      return every(callArgs(arg, 'merge'))
    }
    const key = `${ref[1]}.${ref[2]}`
    const held = scope.get(key)
    if (typeof held === 'string') {
      const inner = /^\$\{([^{].*)\}$/s.exec(held)?.[1]?.trim()
      return every(inner ? [inner] : null)
    }
    if (held === undefined) return scope.has(key)
    return held !== null && typeof held === 'object' && !Array.isArray(held)
  }
  const answer = known()
  said.set(arg, answer)
  return answer
}

/** Why tags are not all known where a map has a key that is an expression. */
const KEY_NOT_KNOWN = 'a key that pluvian does not work out'

/**
 * Why a map of tags may have other keys than those that are known: of a `merge`,
 * what its arguments say of which not every key is known.
 */
function whyTagsUnknown(map: unknown, scope: Scope): string | undefined {
  const reasons = new Set<string>()
  // Each text once: many calls can share a local that is a `merge` itself.
  const seen = new Set<string>()
  const read = (raw: unknown, via: string, depth: number): void => {
    const answer = whyOfText(raw, scope)
    if (!answer) return
    const through = via || answer.through
    const args = depth > 0 ? mergeArgs(answer.text, scope) : null
    if (args === null) reasons.add(answer.why + through)
    for (const arg of args ?? []) {
      if (seen.has(arg)) continue
      seen.add(arg)
      if (keysKnown(arg, scope)) continue
      if (arg.startsWith('{')) reasons.add(KEY_NOT_KNOWN)
      else read(`\${${arg}}`, through, depth - 1)
    }
  }
  read(map, '', 8)
  // None: locals in a circle, or `merge` calls that are too many or too long.
  return joinReasons(reasons) ?? whyUnknown(map, scope)
}

/** A key that names the environment: `environment`, in any letter case. */
const ENVIRONMENT_KEY = /^environment$/i

/**
 * The value of a key that is there, where pluvian does not read the value:
 * with the reason, where it has one to give.
 */
class NotRead {
  constructor(readonly why?: string) {}
}
const NOT_READ = new NotRead()
const WRITTEN_TWICE = new NotRead('a map writes the tag twice')
const CALLERS_VALUE = new NotRead(GIVEN_BY_CALL)

/** The value of a tag that is worked out already, where its map is written. */
class WorkedOut {
  constructor(readonly value: NormalizedValue) {}
}

/** One tag that names the environment, as the maps read so far leave it. */
interface NamedTag {
  /** Its value as hcl2json gives one, a `WorkedOut`, or a `NotRead`. */
  readonly raw: unknown
  /** A part that pluvian cannot read comes after it, and can replace it. */
  readonly open: boolean
}

/**
 * What maps of tags say of the environment, in the order written: one map, or
 * the parts of a `merge`. A `merge` keeps keys that differ in their letter
 * case, and takes no key away. So a reading has the key `environment` itself,
 * and the key in another letter case if there is one such key. With two of
 * those, no tag counts unless `environment` itself is there
 * (`environmentSaid`): a later map can add that one, and can take neither of
 * the two away. A reading is this small, however many keys a map has.
 */
export interface TagsRead {
  /** The key `environment` itself. */
  readonly exact: NamedTag | undefined
  /** The key in another letter case, as written, where there is one such key. */
  readonly other: (NamedTag & { readonly key: string }) | undefined
  /** Two keys in another letter case, or more. */
  readonly more: boolean
  /** A part was not read: it can hold any tag. */
  readonly unread: boolean
  /** Why, where the part itself says so. */
  readonly whyUnread?: string
}

const NO_TAGS: TagsRead = {
  exact: undefined,
  other: undefined,
  more: false,
  unread: false,
}
const UNREAD: TagsRead = { ...NO_TAGS, unread: true }
/** The tags of a provider configuration that two blocks write: not read. */
const twoBlocks = (provName: string): TagsRead => ({
  ...UNREAD,
  whyUnread: `two blocks of this provider configuration write default ${
    hasLabels(provName) ? 'labels' : 'tags'
  }`,
})

/** The tags of a provider configuration that a `dynamic` block makes: not read. */
const madeByDynamic = (provName: string): TagsRead => ({
  ...UNREAD,
  whyUnread: `a dynamic block makes the default ${
    hasLabels(provName) ? 'labels' : 'tags'
  } of this provider configuration`,
})

/** Whether a reading has no tag, and no part that can hold one. */
const saysNothing = (read: TagsRead): boolean =>
  read.exact === undefined &&
  read.other === undefined &&
  !read.more &&
  !read.unread

/**
 * The tags of one map that name the environment. A key that the map writes
 * twice is not read: which one counts is HCL's to say.
 */
function namedIn(entries: readonly (readonly [string, unknown])[]): TagsRead {
  let exact: TagsRead['exact']
  let other: TagsRead['other']
  let more = false
  for (const [key, raw] of entries) {
    if (!ENVIRONMENT_KEY.test(key)) continue
    if (key === 'environment')
      exact = { raw: exact === undefined ? raw : WRITTEN_TWICE, open: false }
    else if (other === undefined) other = { key, raw, open: false }
    else if (other.key === key) other = { key, raw: WRITTEN_TWICE, open: false }
    else more = true
  }
  return { exact, other: more ? undefined : other, more, unread: false }
}

/**
 * Whether a key can name the environment, of which pluvian knows only the
 * text that it starts with (`"env${var.k}"`, and `(var.k)` with none).
 */
const canNameEnvironment = (prefix: string): boolean =>
  'environment'.startsWith(prefix.toLowerCase())

/**
 * The value of a tag in a map that the call of this module gives: not read
 * where it holds an expression, nor where it is too long a text to look.
 */
const givenValue = (raw: unknown): unknown =>
  (typeof raw === 'string' && raw.length > MAX_TEXT) || holdsExpression(raw)
    ? CALLERS_VALUE
    : raw

/**
 * The tags of a map that hcl2json gives whole. A key that is a template can
 * be the tag, unless it starts with other text; where in the map it is
 * written is not known, so it can replace a tag of the same map. `callers`:
 * the call of this module gives the map, so an expression in it has the
 * caller's names, and is not read (`environmentIn`).
 */
function namedInMap(map: object, callers = false): TagsRead {
  const read = mapsRead[callers ? 1 : 0]
  const had = read.get(map)
  if (had !== undefined) return had
  const answer = namedInWhole(map, callers)
  read.set(map, answer)
  return answer
}

/**
 * What `namedInMap` read in a map, as the map's own and as one that a call
 * gives. A map says the same wherever it is read, and many can read one: a
 * resource that names a variable at several depths of a `merge`, and each
 * instance of a module that the call gives the same map.
 */
const mapsRead: readonly [
  WeakMap<object, TagsRead>,
  WeakMap<object, TagsRead>,
] = [new WeakMap(), new WeakMap()]

function namedInWhole(map: object, callers: boolean): TagsRead {
  const entries = Object.entries(map)
  const named = namedIn(
    callers
      ? entries.map(([key, raw]) => [
          key,
          ENVIRONMENT_KEY.test(key) ? givenValue(raw) : raw,
        ])
      : entries,
  )
  const open = entries.some(([key]) => {
    const prefix = templateKeyPrefix(key)
    return prefix !== null && canNameEnvironment(prefix)
  })
  return open ? then(named, UNREAD) : named
}

/**
 * Two readings in the order written, as `merge` joins their maps: a later key
 * replaces the same key, and a later part that is not read can replace any.
 */
function then(earlier: TagsRead, later: TagsRead): TagsRead {
  if (saysNothing(later)) return earlier
  if (saysNothing(earlier)) return later
  const kept = <T extends NamedTag>(tag: T | undefined): T | undefined =>
    tag === undefined || tag.open || !later.unread
      ? tag
      : { ...tag, open: true }
  const more =
    earlier.more ||
    later.more ||
    (earlier.other !== undefined &&
      later.other !== undefined &&
      earlier.other.key !== later.other.key)
  // The reason of the later part where that one is not read: it can replace
  // a tag, where the tag replaces an earlier part. A later part read in full
  // replaces no more than it writes, so the earlier reason stays.
  const whyUnread = later.unread ? later.whyUnread : earlier.whyUnread
  return {
    exact: later.exact ?? kept(earlier.exact),
    other: more ? undefined : (later.other ?? kept(earlier.other)),
    more,
    unread: earlier.unread || later.unread,
    ...(whyUnread !== undefined && { whyUnread }),
  }
}

/** What a reading says of the environment. */
type TagEnvironment =
  | { readonly kind: 'none' }
  | { readonly kind: 'value'; readonly raw: unknown }
  | { readonly kind: 'notKnown'; readonly why?: string }

const NO_TAG: TagEnvironment = { kind: 'none' }
const NOT_KNOWN_TAG: TagEnvironment = { kind: 'notKnown' }

/**
 * The tag that names the environment among those read: `environment` itself
 * if it is there, else the one key that is it in another letter case
 * (`Environment`). Not known where two keys in another letter case name it,
 * where a part that is not read comes after the one that counts, and where
 * no tag is read and a part is not.
 *
 * A key in another letter case counts only where every part is read: a part
 * that is not read can hold `environment` itself, before the key or after
 * it, and that one would count. So `merge(var.tags, { Environment = "prod" })`
 * is not known where `var.tags` is not, and
 * `merge(var.tags, { environment = "prod" })` is production.
 */
function environmentSaid(read: TagsRead): TagEnvironment {
  if (read.exact === undefined && read.more)
    return { kind: 'notKnown', why: 'more than one tag names the environment' }
  const one = read.exact ?? read.other
  const notRead: TagEnvironment =
    read.whyUnread === undefined
      ? NOT_KNOWN_TAG
      : { kind: 'notKnown', why: read.whyUnread }
  if (one === undefined) return read.unread ? notRead : NO_TAG
  if (one.open || (read.exact === undefined && read.unread)) return notRead
  if (!(one.raw instanceof NotRead)) return { kind: 'value', raw: one.raw }
  const { why } = one.raw
  return why === undefined ? NOT_KNOWN_TAG : { kind: 'notKnown', why }
}

/**
 * How many references and calls deep a map of tags is followed. This and
 * `MAX_TEXT` bound the work for one text, as each variable and local is read
 * once for a folder (`environmentNamedBy`).
 */
const MAX_DEPTH = 8

/**
 * What one map of tags says: an object, a reference to one, or a `merge` of
 * such. `callers`: the text is the one that the call of this module gives a
 * variable. Its names are the caller's, and `scope` has the module's, so none
 * of them is followed: only what the text writes itself is read.
 */
function environmentIn(
  value: unknown,
  scope: Scope,
  depth: number,
  callers = false,
): TagsRead {
  if (value === undefined || value === null) return NO_TAGS
  if (typeof value === 'object' && !Array.isArray(value))
    return namedInMap(value, callers)
  if (typeof value !== 'string' || depth <= 0 || value.length > MAX_TEXT)
    return UNREAD
  const ref = SOLE_REF.exec(value)
  if (ref && ref[1] !== undefined && ref[2] !== undefined)
    return environmentNamedBy(`${ref[1]}.${ref[2]}`, scope, depth - 1, callers)
  const text = value.replace(/^\$\{/, '').replace(/\}$/, '').trim()
  const args = /^merge\s*\(/.test(text) ? callArgs(text, 'merge') : null
  if (args === null) return UNREAD
  return args.reduce<TagsRead>(
    (read, arg) =>
      then(read, environmentInArgument(arg, scope, depth - 1, callers)),
    NO_TAGS,
  )
}

/**
 * The value of a tag that a map in a call writes, as hcl2json gives the value
 * of one in a map by itself: a literal, the text of a template, or `${…}`
 * around an expression, for `valueOf` to work out. Not read where it has
 * names of a caller (`callers`), which `valueOf` would look up in the module.
 */
function writtenValue(text: string, callers: boolean): unknown {
  if (text.length === 0) return NOT_READ
  const literal = parseHclValue(text)
  if (literal !== UNRESOLVED) return literal
  if (callers) return CALLERS_VALUE
  return quotedText(text) ?? `\${${text}}`
}

/** One argument of a `merge`, as `resolveMergeArg` takes them. */
function environmentInArgument(
  arg: string,
  scope: Scope,
  depth: number,
  callers: boolean,
): TagsRead {
  const s = arg.trim()
  if (s.length === 0) return NO_TAGS
  if (s[0] === '{') {
    const read = objectKeys(s)
    if (read === null) return UNREAD
    const named = namedIn(
      read.keys.map(({ key, value }) => [key, writtenValue(value, callers)]),
    )
    // A key that pluvian cannot read: as in `namedInMap`.
    return read.unknown.some(canNameEnvironment) ? then(named, UNREAD) : named
  }
  const ref = ARG_REF.exec(s)
  if (ref && ref[1] !== undefined && ref[2] !== undefined)
    return environmentNamedBy(`${ref[1]}.${ref[2]}`, scope, depth, callers)
  if (CALL_START.test(s)) return environmentIn(s, scope, depth, callers)
  return UNREAD
}

/**
 * What the map says that a variable or a local holds. Read once for a folder
 * (`saidIn`): a thousand resources can share a map and add a tag of their
 * own, and the map can be a long row of `merge` calls. By the depth left and
 * the name, as a deeper reading can say more. `inCallers`: the name is in a
 * text of the caller, so it is the caller's and not read here.
 */
function environmentNamedBy(
  name: string,
  scope: Scope,
  depth: number,
  inCallers: boolean,
): TagsRead {
  if (inCallers || !scope.has(name)) return UNREAD
  const said = saidIn(scope).tagsOfName
  const key = `${depth} ${name}`
  const had = said.get(key)
  if (had !== undefined) return had
  const answer = name.startsWith('var.')
    ? environmentInVariable(name.slice('var.'.length), scope, depth)
    : environmentIn(scope.get(name), scope, depth)
  said.set(key, answer)
  return answer
}

/**
 * What the map says that a variable holds. A variable has an expression only
 * where the call of the module gives it one, as its value or in a map: a
 * default and a `.tfvars` file take none. The names in it are the caller's,
 * so it is read as the caller's text. A text is no map of tags unless it is
 * such an expression, so none is looked through here.
 *
 * Where the call gave the variable what the caller itself was given, what it
 * holds was worked out with the caller's names. Then what the variable is
 * marked with is read in its place (`argumentGiven`, `outside.ts`): the
 * argument as it is bound without what the caller was given, as the caller's
 * text. A part of it that is not read says that the call gives it.
 */
function environmentInVariable(
  name: string,
  scope: Scope,
  depth: number,
): TagsRead {
  const mark = argumentGiven(name)
  if (scope.has(mark)) {
    // Read as the caller's text, so no name in it leads to another mark.
    const read = environmentIn(now(scope.get(mark)), scope, depth, true)
    return read.unread ? { ...read, whyUnread: GIVEN_BY_CALL } : read
  }
  const value = scope.get(`var.${name}`)
  const callers = typeof value === 'string' || holdsExpression(value)
  return environmentIn(value, scope, depth, callers)
}

/** What the tags of a resource say of the environment: read once for each text of a folder. */
function tagsRead(raw: unknown, scope: Scope): TagsRead {
  if (typeof raw !== 'string') return environmentIn(raw, scope, MAX_DEPTH)
  const said = saidIn(scope).tagsOfText
  const had = said.get(raw)
  if (had !== undefined) return had
  const answer = environmentIn(raw, scope, MAX_DEPTH)
  said.set(raw, answer)
  return answer
}

/**
 * What says which environment a resource is in (for rule scoping), if
 * anything does: the `environment` tag of the resource. Its tags are those of
 * the provider (`default_tags`/`default_labels`) and then its own, which can
 * be a map, a reference to one, or a `merge` of such: a tag of the resource
 * replaces the same key of the provider, as a later map of a `merge` does.
 * The key can be in another letter case (`Environment`), and the key
 * `environment` itself counts where both are there (`environmentSaid`).
 * `environmentOverride` (a root's declared environment) is applied by the
 * caller and wins over all of this.
 * Not known (`unresolved`) where the tag is there with a value that pluvian
 * does not know, and where the tags of the resource are not known: they
 * replace the provider's, so they can name another environment.
 */
function environmentOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
  pd?: ProviderDefaults,
): NormalizedValue | undefined {
  const raw = block?.[tagField(type)]
  const own = tagsRead(raw, scope)
  const said = environmentSaid(
    // The provider's tags are a map that its resources share: read once.
    pd === undefined ? own : then(providerTagsRead(pd, type, block), own),
  )
  if (said.kind === 'value')
    return said.raw instanceof WorkedOut
      ? said.raw.value
      : scopingValueOf(said.raw, scope)
  if (said.kind === 'none') return undefined
  // The reason of the tag itself; else the part of the resource's tags that is
  // not read; else a key of a map that hcl2json gives whole (`namedInMap`),
  // the resource's or the provider's.
  const why =
    said.why ??
    (own.unread && typeof raw === 'string'
      ? whyTagsUnknown(raw, scope)
      : KEY_NOT_KNOWN)
  return {
    kind: 'unresolved',
    expr: typeof raw === 'string' ? raw : '',
    ...(why !== undefined && { because: why }),
  }
}

// Blocks handled elsewhere (ingress/egress) or as tags — not attributes.
// NOTE: `dynamic` is NOT here — it is expanded by `expandDynamicInto` inside
// `collect` (for any named block EXCEPT the ones in this set, which have
// dedicated extractors: ingress/egress → `listedBlocks`,
// tags → `tagsOf`). A `dynamic "settings" { for_each = … content { … } }`
// on an App Service / GCP resource is expanded into `settings.*` attributes
// so `mustHaveBlock`/`denyBlockPresence` and attribute rules see its content.
const NON_ATTR_BLOCKS = new Set(['ingress', 'egress', 'tags'])

// Top-level resource meta-arguments (not real attributes): `count`/`for_each`
// control instantiation, `depends_on` is a graph hint, `provider` picks a
// provider config. Excluded from attribute harvesting so they don't leak as
// pseudo-attributes on active resources. `lifecycle` is NOT here — it's a
// nested block (`lifecycle { prevent_destroy = true }`) and IS harvested as
// `lifecycle.*` so rules can target it.
const RESOURCE_META = new Set(['count', 'for_each', 'depends_on', 'provider'])

// hcl2json represents a nested block as an array of one object.
const isNestedBlock = (v: unknown): v is [Record<string, unknown>] =>
  Array.isArray(v) &&
  v.length > 0 &&
  typeof v[0] === 'object' &&
  v[0] !== null &&
  !Array.isArray(v[0])

/** What is read of a resource, in all its blocks. */
interface Extracted {
  /** What each path has, in all blocks. */
  readonly found: Found
  readonly blocks: Set<string>
  /** Dynamic blocks whose `for_each` is unresolvable, and the blocks in one:
   *  presence unknown. */
  readonly conditionalBlocks: Set<string>
  /** Dynamic blocks that are known to make none, by path, with why. */
  readonly notMade: Map<string, string>
  /** Whether to read what is in a `dynamic` block that an expression switches off
   *  too: that is written in the file all the same (`writtenInFiles`). */
  readonly all: boolean
  /** Whether there is such a block, and it was not read. */
  leftSome: boolean
  /** How much there is more than is written (`MOST_ADDED`). */
  added: number
}

/** The most that the elements of `dynamic` blocks, and the lists that functions make in
 *  any block, add to what is written in a resource, as `sizeOf` counts it. A few lists
 *  in each other give millions of blocks, and so does a long one with much in each
 *  element. The elements of a block that would go beyond it are read as one, and a list
 *  that would is not read. */
const MOST_ADDED = 50_000

/** How much is written in the content of a block: each block, argument and item of a
 *  list in it counts for one at least. */
const sizeOf = (content: unknown): number =>
  typeof content === 'object' && content !== null
    ? Object.values(content).reduce<number>((n, v) => n + sizeOf(v), 1)
    : 1

/** Where `collect` is: in the resource itself, or in a block, with its path. */
interface Place {
  readonly path: string
  readonly content: Content
  /** The block, or one round it, may not be there. */
  readonly maybe?: boolean
}

const pathIn = (at: Place, name: string): string =>
  at.path ? `${at.path}.${name}` : name

/**
 * Expand `dynamic "<name>" { for_each = … content { … } }` blocks into
 * attributes, for any named block EXCEPT ingress/egress/tags (those have
 * dedicated extractors — `listedBlocks` feeds IngressRules, `tagsOf`
 * reads the tags map; expanding them here would duplicate). When the
 * `for_each` collection resolves (via scope) to a concrete list/map of
 * literals, the content is EXPANDED — one copy per element, with
 * `<iterator>.value` references substituted — so it yields definite attribute
 * values. There is one more, of which nothing is known, if the collection can have
 * more than is seen, and only that one if they are too many (`eachElement`). When
 * the collection is UNRESOLVABLE (a var without default, a
 * function that is not modelled), the content is kept once as-is with its values
 * unresolved, correctly yielding "could not evaluate". The block path is recorded so
 * `mustHaveBlock`/`denyBlockPresence` see the (dynamically-generated) block.
 *
 * Of an expression, such as `var.on ? [1] : []`, it can be known whether it gives
 * something (`givesSome`). If it does, the block is there: one for each element of
 * what it gives (`collectionOf`), or once with its content as it is written. If it
 * does not, there is no block, and nothing in it counts, but for the rules on
 * hardcoded secrets (`all`).
 */
function expandDynamicInto(
  at: Place,
  dyn: unknown,
  scope: Scope,
  out: Extracted,
): void {
  if (!dyn || typeof dyn !== 'object' || Array.isArray(dyn)) return
  // hcl2json: `dynamic: { <name>: [ { for_each, content, iterator }, ... ] }`.
  for (const [name, entries] of Object.entries(
    dyn as Record<string, unknown>,
  )) {
    // ingress/egress/tags have dedicated extractors — skip to avoid dupes.
    if (NON_ATTR_BLOCKS.has(name)) continue
    const path = pathIn(at, name)
    for (const entry of Array.isArray(entries) ? entries : []) {
      const dobj = asObject(entry)
      const contents = Array.isArray(dobj.content) ? dobj.content : []
      if (contents.length === 0) continue
      // Whether the block is there goes by what the for_each gives:
      //  - something → it is (`blocks`);
      //  - nothing → it is not (`notMade`, with why), and it is not recorded as
      //    one: denyBlockPresence would find it;
      //  - not known → it may be (`conditionalBlocks`, so that mustHaveBlock and
      //    denyBlockPresence are could-not-evaluate).
      const own = elementsIn(dobj.for_each, scope)
      if (own?.length === 0) {
        out.notMade.set(path, EMPTY)
        continue
      }
      const gives = own ? undefined : givesSome(dobj.for_each, scope)
      if (gives?.some === false) {
        out.notMade.set(path, gives.why)
        if (!out.all) {
          out.leftSome = true
          continue
        }
      } else blocksOf(out, at.maybe || !(own || gives)).add(path)
      const iterator = typeof dobj.iterator === 'string' ? dobj.iterator : name
      const given = own
        ? { from: dobj.for_each, elementsOf: elementsIn }
        : gives?.some
          ? { from: gives.from, elementsOf: chosenElements }
          : undefined
      const made = given && eachElement(contents, iterator, given, scope, out)
      const maybe = made || gives ? undefined : notKnown(dobj.for_each, scope)
      for (const block of made ??
        contents.map((c): MadeBlock => ({ content: asObject(c), scope })))
        collect(
          {
            path,
            content: at.content.add(name, { made: true, maybe }),
            maybe: at.maybe || maybe !== undefined,
          },
          block.content,
          block.scope,
          out,
        )
    }
  }
}

/** The paths of the blocks that are there, or of those that may not be. */
const blocksOf = (out: Extracted, maybe = false): Set<string> =>
  maybe ? out.conditionalBlocks : out.blocks

/** What an element makes: the content of a block, with the scope to read it in. */
interface MadeBlock {
  readonly content: Record<string, unknown>
  readonly scope: Scope
}

/** An element without what it has as `null`: that is not known then, as a field that
 *  it leaves out (`substituteValue`). An element of an object can be `null` itself. */
const nullNotKnown = (element: unknown): unknown =>
  isBlock(element)
    ? Object.fromEntries(
        Object.entries(element).filter(([, value]) => value !== null),
      )
    : (element ?? undefined)

/**
 * A block for each element that `from` gives, or undefined if the elements are not
 * known. An element of which nothing is known, `undefined`, stands for one that may be
 * there too (`mayGiveMore`). If they would add too much (`MOST_ADDED`), one block stands
 * for all, as it is written (`TOO_MANY`). A text that the call of the module gave is
 * marked in the scope of the block (`CONTENT_GIVEN`).
 */
function eachElement(
  contents: readonly unknown[],
  iterator: string,
  { from, elementsOf }: { from: unknown; elementsOf: typeof elementsIn },
  scope: Scope,
  out: Extracted,
): readonly MadeBlock[] | undefined {
  const found = elementsOf(from, scope)
  if (!found) return undefined
  const elements = [
    ...(mayHaveDefaults(from, scope) ? found.map(nullNotKnown) : found),
    ...(mayGiveMore(from, scope) ? [undefined] : []),
  ]
  const written = sizeOf(contents)
  const left = MOST_ADDED - out.added
  const asWritten = () =>
    contents.map((c) => ({
      content: asObject(c),
      scope: withTooMany(scope, iterator),
    }))
  // Not made to be thrown away.
  if ((elements.length - 1) * (written - 1) > left) return asWritten()
  const fromCall = readsGiven(from, scope)
  const others = fromCall ? elementsOf(from, withoutGiven(scope)) : undefined
  const given = new GivenTexts()
  const inside = fromCall
    ? derived(scope, (of) => new Map(of).set(CONTENT_GIVEN, given))
    : scope
  // With another number of elements, which one is which would not be known.
  const isSame = others?.length === found.length
  const contentOf = (c: unknown, element: unknown) =>
    elementsOf === chosenElements
      ? chosenContent(asObject(c), iterator, element, scope)
      : substituteIterator(asObject(c), iterator, element)
  const made = elements.flatMap((element, at) =>
    contents.map((c): MadeBlock => {
      const content = contentOf(c, element)
      if (fromCall)
        given.add(content, isSame ? contentOf(c, others[at]) : undefined)
      return { content, scope: inside }
    }),
  )
  // An element can have more in it than the text that stands for it.
  const adds = sizeOf(made.map(({ content }) => content)) - written
  if (adds > left) return asWritten()
  out.added += adds
  return made
}

/**
 * Collect a (possibly repeated) nested block: hcl2json represents N repeated
 * `<name> {}` blocks as an array of N block objects. Each is one of its own in
 * `Place.content`. In a list of blocks that is given as an argument, a later item can
 * be no block, but `var.rule`: that is one of which nothing is known.
 */
function collectNestedBlocks(
  at: Place,
  name: string,
  blocks: readonly unknown[],
  scope: Scope,
  out: Extracted,
): void {
  for (const b of blocks)
    if (isBlock(b))
      collect(
        {
          path: pathIn(at, name),
          content: at.content.add(name),
          maybe: at.maybe,
        },
        b,
        scope,
        out,
      )
    else {
      const value = { ...notKnown(b, scope), mayBeLeftOut: true } as const
      const given = isGiven(b, value.expr, scope)
      at.content.add(name, { unread: given ? { ...value, given } : value })
    }
}

/** Whether the text of a value that is not known is one that the call of the
 *  module gave: it is not the one that is written here, and it is another one
 *  without what was given (`without-given.ts`). */
function isGiven(raw: unknown, expr: string, scope: Scope): boolean {
  if (isGivenContent(raw, scope)) return true
  if (expr === raw || !readsGiven(raw, scope)) return false
  const own = resolveValue(raw, withoutGiven(scope))
  return own.kind !== 'unresolved' || own.expr !== expr
}

/** Scope key: the block stands for each element of its `for_each`, as they are too
 *  many to be read (`eachElement`). It holds the names of the iterators, of this block
 *  and of those that it is in. */
const TOO_MANY = 'pluvian:elements:too-many'

const tooManyIn = (scope: Scope): readonly string[] =>
  (scope.get(TOO_MANY) as readonly string[] | undefined) ?? []

const withTooMany = (scope: Scope, iterator: string): Scope =>
  derived(scope, (of) =>
    new Map(of).set(TOO_MANY, [...tooManyIn(of), iterator]),
  )

/** Whether a value is of an element that is not read. */
const isNotRead = (raw: unknown, scope: Scope): boolean =>
  tooManyIn(scope).some((iterator) =>
    new RegExp(`(?<![\\w.-])${escapeRegExp(iterator)}\\.value`).test(
      String(raw),
    ),
  )

/** What is said of a field that the element does not have (`substituteValue`). */
const NO_FIELD = {
  mayBeLeftOut: true,
  because: 'pluvian knows no value for it in the for_each',
} as const

/** What is said of a value beyond the limit (`MOST_ADDED`). */
const TOO_MUCH = {
  because: 'the blocks of the resource have more in them than pluvian reads',
} as const

/** A resource attribute's value, marked when it is shown not written
 *  (`unwritten.ts`), and when the call of the module gave it. */
function attributeValue(raw: unknown, scope: Scope): NormalizedValue {
  const v = valueOf(raw, scope)
  if (v.kind !== 'unresolved') return v
  return {
    ...v,
    ...(isUnwritten(raw, scope) ? { notWritten: true } : {}),
    ...(isGiven(raw, v.expr, scope) ? { given: true } : {}),
    ...(raw === undefined ? NO_FIELD : {}),
    ...(isNotRead(raw, scope) ? { ...NO_FIELD, ...TOO_MUCH } : {}),
  }
}

/**
 * An item of the list that a function gives. A text with a `${…}` is one that the
 * function did not work out: it is worked out as one of a written list, but for a
 * text that the call of the module can have given, whose names are not those of
 * this scope (`raw` is the value that has the function). Which of the items is one
 * is not worked out.
 */
function itemValue(item: Scalar, raw: unknown, scope: Scope): NormalizedValue {
  if (typeof item !== 'string' || !isInterpolated(item))
    return { kind: 'literal', value: item }
  if (isGivenContent(raw, scope) || readsGiven(raw, scope)) {
    const given = { kind: 'unresolved', expr: item, given: true } as const
    return explained(raw, scope, given)
  }
  const value = attributeValue(item, scope)
  return listIn(value)
    ? explained(item, scope, { kind: 'unresolved', expr: item })
    : value
}

/**
 * Extract scalar attributes and list-valued attributes from a block,
 * recursing through nested blocks and flattening to dotted keys
 * (`vpc_config { public_access_cidrs = [...] }` -> list
 * `vpc_config.public_access_cidrs`; `metadata_options { http_tokens = x }`
 * -> attribute `metadata_options.http_tokens`). Maps (tags) are skipped;
 * ingress/egress are handled elsewhere; `dynamic "<name>"` blocks are
 * expanded by `expandDynamicInto` (for any name except ingress/egress/tags).
 */
function collect(
  at: Place,
  obj: Record<string, unknown>,
  scope: Scope,
  out: Extracted,
): void {
  const put = (k: string, value: ArgumentValue) => {
    at.content.values.set(k, value)
    out.found.add(pathIn(at, k), value)
  }
  // The list that a function makes is one value in the file, but each block has its own.
  // Those of the first argument at a path are free: each is a function in the file.
  const read = (raw: unknown, path: string): NormalizedValue => {
    const value = attributeValue(raw, scope)
    const more = Math.max(0, (listIn(value)?.length ?? 1) - 1)
    const adds = out.found.has(path) ? more : 0
    if (out.added + adds > MOST_ADDED)
      return { ...notKnown(raw, scope), ...TOO_MUCH }
    out.added += adds
    return value
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v === null) continue
    // `dynamic` may appear at ANY nesting depth (e.g. a `dynamic` inside a
    // `network_interface` block), so handle it before the prefix-guarded skip.
    if (k === 'dynamic') {
      expandDynamicInto(at, v, scope, out)
      continue
    }
    if (at.path === '' && (NON_ATTR_BLOCKS.has(k) || RESOURCE_META.has(k)))
      continue
    const key = pathIn(at, k)
    if (isNestedBlock(v)) {
      blocksOf(out, at.maybe).add(key) // record the block path (even if empty)
      collectNestedBlocks(at, k, v, scope, out)
    } else if (Array.isArray(v)) {
      put(k, {
        kind: 'resolved',
        // What `ignore_changes` names are attributes, and no references.
        items: v.map((x) =>
          key === 'lifecycle.ignore_changes'
            ? resolveValue(x, scope)
            : read(x, key),
        ),
      })
    } else if (typeof v !== 'object') {
      // A scalar-typed raw value (string/number/boolean). Usually resolves to
      // a scalar literal. BUT a function-call string (`'${concat(...)}'` etc.)
      // may resolve to a list literal — and that MUST route to `lists`, not
      // `attributes`, so the engine's scalar-attribute evaluators never see an
      // array where they expect a scalar (Phase 0 routing contract). An
      // unresolvable function call stays an `unresolved` NormalizedValue in
      // attributes (honest — not a known list, not a known scalar).
      const resolved = read(v, key)
      if (resolved.kind === 'literal' && Array.isArray(resolved.value)) {
        put(k, {
          kind: 'resolved',
          items: (resolved.value as readonly Scalar[]).map((x) =>
            itemValue(x, v, scope),
          ),
        })
      } else {
        put(k, resolved)
      }
    }
  }
}

type Values = ReturnType<Found['flat']>

/**
 * The attributes of a block as it is written in the `.tf` files. One that only
 * the block as it is `judged` has, with the values of `.tfvars` files, in a
 * `dynamic` block, is not known.
 */
function asInFiles(
  judged: Values,
  { attributes, lists }: Values,
): NormalizedResource['writtenInFiles'] {
  for (const key of Object.keys({ ...judged.attributes, ...judged.lists }))
    if (!Object.hasOwn(attributes, key) && !Object.hasOwn(lists, key))
      attributes[key] = { kind: 'unresolved', expr: '' }
  return { attributes, lists }
}

function extractAttrs(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
  { all }: Pick<Extracted, 'all'> = { all: false },
): Extracted & Values & { readonly content: Content } {
  const content = new Content()
  const out: Extracted = {
    found: new Found(),
    blocks: new Set(),
    conditionalBlocks: new Set(),
    notMade: new Map(),
    all,
    leftSome: false,
    added: 0,
  }
  if (block)
    collect({ path: '', content }, withRoutes(type, block, scope), scope, out)
  return { ...out, ...out.found.flat(), content }
}

/** A route that is not known, which the graph cannot follow (`graph.ts`). */
const UNKNOWN_ROUTE = { gateway_id: NEVER_KNOWN }

/**
 * A route table with `route = local.routes`, or `[local.one]`, written out as
 * the `route` blocks it holds (`LISTS_AS_VALUES`), which are read as written
 * ones are. A route that is not known is `UNKNOWN_ROUTE`. A list that is not
 * known is a `dynamic "route"` over a collection that is not known: it may hold
 * any routes, or none.
 */
function withRoutes(
  type: string,
  block: Record<string, unknown>,
  scope: Scope,
): Record<string, unknown> {
  const raw = block.route
  if (!takesValue(type, 'route') || raw === undefined || raw === null)
    return block
  const list = Array.isArray(raw) ? raw : listGiven(raw, scope)
  if (!Array.isArray(list)) {
    const dynamic = asObject(block.dynamic)
    const written = Array.isArray(dynamic.route) ? dynamic.route : []
    return {
      ...Object.fromEntries(
        Object.entries(block).filter(([k]) => k !== 'route'),
      ),
      dynamic: {
        ...dynamic,
        route: [
          ...written,
          { for_each: NEVER_KNOWN, content: [UNKNOWN_ROUTE] },
        ],
      },
    }
  }
  const routes = list.map((r) => {
    const known = typeof r === 'string' ? resolveRaw(r, scope) : r
    return isBlock(known) ? known : UNKNOWN_ROUTE
  })
  return Array.isArray(raw) && routes.every((r, i) => r === raw[i])
    ? block
    : { ...block, route: routes }
}

/**
 * The texts in a part of a JSON policy, which has no `undefined`. AWS reads a
 * `false` there as `"false"`, and a `null` as nothing.
 */
const toStrList = (v: unknown): string[] =>
  (Array.isArray(v) ? (v as unknown[]) : [v])
    .filter((x) => typeof x !== 'object')
    .map(String)

/**
 * Sentinel for an unresolvable HCL value (a `var.x`/`local.y`/`data.x`
 * reference, a function call, or any expression the literal parser cannot
 * structurally evaluate). Propagates up through `parseHclValue` so the
 * caller degrades the whole policy/containers to `kind: 'unresolved'`.
 */
const UNRESOLVED: unique symbol = Symbol('unresolved')

/**
 * Split an HCL object/array body on top-level commas AND newlines. HCL
 * object literals use either (or both) as entry separators, so a pure
 * comma splitter (like `callArgs`) would miss newline-separated
 * entries — e.g. the multi-line `jsonencode({\n  Version = ...\n  Statement
 * = ...\n})` shape that hcl2json emits. Tracks `()`/`{}`/`[]` nesting and
 * quotes so commas/newlines inside nested structures or strings do not split.
 */
function splitTopLevelEntries(inner: string): string[] {
  const entries: string[] = []
  let depth = 0
  let start = 0
  let quote: string | null = null
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (quote) {
      if (c === quote && inner[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') depth--
    else if (depth === 0 && (c === ',' || c === '\n')) {
      const entry = inner.slice(start, i).trim()
      if (entry.length > 0) entries.push(entry)
      start = i + 1
    }
  }
  const last = inner.slice(start).trim()
  if (last.length > 0) entries.push(last)
  return entries
}

/**
 * Split a `key = value` entry on the first top-level `=` (not `==`). The key
 * may be a bare identifier or a quoted string (unquoted on return). Returns
 * null if no top-level `=` is found (malformed entry).
 */
function splitKeyVal(entry: string): { key: string; val: string } | null {
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i]
    if (quote) {
      if (c === quote && entry[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') depth--
    else if (c === '=' && depth === 0 && entry[i + 1] !== '=') {
      const keyRaw = entry.slice(0, i).trim()
      const val = entry.slice(i + 1).trim()
      const kq = /^["'](.*)["']$/.exec(keyRaw)
      return { key: kq ? (kq[1] ?? keyRaw) : keyRaw, val }
    }
  }
  return null
}

/**
 * The text of an expression that is one quoted text and nothing more, with its
 * escapes read: `"\u002a"` is `*`. Undefined for any other, for one with a `${…}`
 * in it, and for the one escape that JSON does not have (`\U…`). Its callers
 * see to a `%{…}`.
 */
function literalText(expression: string): string | undefined {
  const text = quotedText(expression)
  if (text === undefined || text.includes('${')) return undefined
  // JSON has no tab of its own in a text, and HCL has.
  if (!text.includes('\\')) return text
  try {
    return JSON.parse(expression) as string
  } catch {
    return undefined
  }
}

/**
 * Parse a quoted HCL string literal (double or single quotes) leniently. Handles
 * `\"` / `\\` escapes, and keeps a `${...}` in the output string. Used by
 * `containersOf`, which needs to distinguish literal vs reference env var values
 * without degrading the whole container_definitions to could-not-evaluate.
 */
function parseHclString(s: string): string | typeof UNRESOLVED {
  const quote = s[0]
  let out = ''
  for (let i = 1; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length) {
      const next = s[i + 1]
      if (next === '"' || next === '\\' || next === "'") {
        out += next
        i++
        continue
      }
      out += c
      continue
    }
    if (c === quote) return out
    out += c
  }
  return UNRESOLVED // unterminated
}

/**
 * Recursively parse an HCL literal expression (the inner argument of
 * `jsonencode(...)`) into a JS value. Handles:
 *  - quoted strings (with escapes; interpolated strings → UNRESOLVED in
 *    non-lenient mode, kept as-is in lenient mode; one with a `%{…}` and no
 *    `${…}` is kept as a text, for its reader to see)
 *  - object literals `{ k = v, ... }` (comma or newline separated)
 *  - array literals `[ ... ]` (comma or newline separated)
 *  - booleans (`true`/`false`), `null`, numbers
 *  - bare identifiers / function calls / refs → UNRESOLVED
 * Returns UNRESOLVED if any value (at any depth) is not statically knowable,
 * so the caller degrades the whole policy/containers to could-not-evaluate
 * rather than guessing. In lenient mode, interpolated strings are kept
 * (not UNRESOLVED) so `containersOf` can extract env vars from mixed
 * literal/reference configs without degrading the whole thing. In non-lenient
 * mode, a value with more after it (`"a" == var.b ? …`) is UNRESOLVED.
 */
function parseHclValue(
  inner: string,
  lenient = false,
): unknown | typeof UNRESOLVED {
  const s = inner.trim()
  if (s.length === 0) return UNRESOLVED

  // Quoted string
  if (s[0] === '"' || s[0] === "'")
    return lenient ? parseHclString(s) : (literalText(s) ?? UNRESOLVED)

  // Object literal
  if (s[0] === '{') {
    const close = matchBracket(s, 0)
    if (close === -1 || (!lenient && close < s.length - 1)) return UNRESOLVED
    const body = s.slice(1, close)
    const all: [string, unknown][] = []
    for (const entry of splitTopLevelEntries(body)) {
      const kv = splitKeyVal(entry)
      if (!kv) return UNRESOLVED
      const v = parseHclValue(kv.val, lenient)
      if (v === UNRESOLVED) return UNRESOLVED
      all.push([kv.key, v])
    }
    // fromEntries defines own properties: a `__proto__` key stays a key.
    return Object.fromEntries(all)
  }

  // Array literal
  if (s[0] === '[') {
    const close = matchBracket(s, 0)
    if (close === -1 || (!lenient && close < s.length - 1)) return UNRESOLVED
    const body = s.slice(1, close)
    const arr: unknown[] = []
    for (const el of splitTopLevelEntries(body)) {
      const v = parseHclValue(el, lenient)
      if (v === UNRESOLVED) return UNRESOLVED
      arr.push(v)
    }
    return arr
  }

  // Booleans / null
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null') return null

  // Number
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)

  // Anything else (var.x, local.y, data.x, function calls, bare identifiers,
  // compound expressions) is not statically knowable.
  return UNRESOLVED
}

/**
 * The inner expression of a `${jsonencode(<expr>)}` string, without its comments.
 * Null if the string is not one jsonencode call and nothing more (e.g. a bare
 * `${var.x}`, `${merge(...)}`, or a conditional that starts with a call).
 */
function jsonencodeInner(raw: string): string | null {
  const { code, mask } = expressionIn(raw) ?? { code: '', mask: '' }
  const open = (/^jsonencode\s*\(/.exec(mask)?.[0].length ?? 0) - 1
  return open > 0 && matchBracket(mask, open) === mask.length - 1
    ? code.slice(open + 1, -1).trim()
    : null
}

/**
 * What a JSON policy has under this name. The AWS provider reads a name in any
 * case, and writes it as AWS wants it, when it makes a document of others.
 */
const under = (o: unknown, name: string): unknown[] => {
  // As Go does it: with `u`, the long s (U+017F) is an `s` here too.
  const inAnyCase = new RegExp(`^${name}$`, 'iu')
  return Object.entries(asObject(o)).flatMap(([key, value]) =>
    inAnyCase.test(key) ? [value] : [],
  )
}

/** Whether a name in an object is one that its expression works out, or has an escape. */
const hasUnknownName = (o: unknown): boolean =>
  Object.keys(asObject(o)).some((key) => /^\(|\\|[$%]\{/.test(key))

/** A text of a policy. The parser leaves a `%{if …}` as it is written. */
const writtenText = (text: string): PolicyText =>
  text.includes('%{') ? { kind: 'unresolved', expr: text } : text

/** One text of a JSON policy, or a list of them. */
const textsOf = (v: unknown): PolicyText[] => toStrList(v).map(writtenText)

/**
 * The values of a `Principal` field, flattened into a list (a bare `"*"` →
 * `["*"]`; `{ "AWS": "*" }` → `["*"]`; `{ "AWS": ["arn:...", "*"] }` →
 * `["arn:...", "*"]`).
 *
 * By itself, AWS takes only `*`: what it makes of any other text is not known.
 * When the provider makes a document of others (`reread`), it reads any text
 * there as `*`, whatever it says, and writes `*`.
 */
const principalsIn =
  (reread: boolean) =>
  (p: unknown): PolicyText[] =>
    typeof p === 'string'
      ? [reread || p === '*' ? '*' : NOT_KNOWN]
      : p && typeof p === 'object' && !Array.isArray(p)
        ? Object.values(p).flatMap(textsOf)
        : textsOf(p)

/** Whether a text of a policy is, or may be, `*`. */
const mayBeAll = (text: PolicyText): boolean =>
  typeof text === 'string' ? text === '*' : canBe(text.expr, '*')

/** The types of principal that AWS has, other than `AWS`. */
const OTHER_PRINCIPAL_TYPES: ReadonlySet<string> = new Set([
  'Service',
  'Federated',
  'CanonicalUser',
])

/**
 * A text of a `NotPrincipal`, of `type`, or by itself if that is undefined. A
 * `*` is everyone, and leaves no one, by itself or of `AWS`. The provider writes
 * a type as it is given: what AWS makes of a `*` of another type, or of any text
 * of a type that AWS does not have, such as `*`, or of one that is not known, is
 * not known. In JSON, a name that its expression works out is such a type.
 */
const notPrincipal = (
  type: PolicyText | undefined,
  text: PolicyText,
): PolicyText =>
  type === undefined ||
  type === 'AWS' ||
  (typeof type === 'string' &&
    OTHER_PRINCIPAL_TYPES.has(type) &&
    !mayBeAll(text))
    ? text
    : NOT_KNOWN

/**
 * The values of a `NotPrincipal` field, as `notPrincipal` takes them. One that
 * is there with no one in it is not known. A `null` is none.
 *
 * By itself, AWS takes only `*`. When the provider makes a document of others,
 * it reads any text there as `*`, whatever it says: any other is not known.
 */
const notPrincipalsIn = (p: unknown): PolicyText[] => {
  if (p === null) return []
  if (typeof p !== 'object' || Array.isArray(p)) {
    return [p === '*' ? '*' : NOT_KNOWN]
  }
  const texts = Object.entries(p).flatMap(([type, v]) =>
    textsOf(v).map((t) => notPrincipal(type, t)),
  )
  return texts.length > 0 ? texts : [NOT_KNOWN]
}

/** The `Condition` of a statement, as operator → key → values. */
function jsonConditions([condition, ...more]: unknown[]): Pick<
  PolicyStatement,
  'conditions' | 'unknownConditions'
> {
  if (more.length > 0) return { conditions: {}, unknownConditions: true }
  const operators = asObject(condition)
  const conditions = Object.fromEntries(
    Object.entries(operators).map(([operator, keys]) => [
      operator,
      Object.fromEntries(
        Object.entries(asObject(keys)).map(([k, v]) => [k, textsOf(v)]),
      ),
    ]),
  )
  return [operators, ...Object.values(operators)].some(hasUnknownName)
    ? { conditions, unknownConditions: true }
    : { conditions }
}

/**
 * One statement of a JSON policy. `reread`: the provider reads it again, as it
 * does when it makes a document of others.
 */
function jsonStatement(so: unknown, reread: boolean): PolicyStatement {
  // Of two names for one field that differ only in capital letters, the
  // provider keeps the last.
  // What AWS does with them is not known.
  const field = (name: string, read: (v: unknown) => PolicyText[]) => {
    const [value, ...more] = under(so, name)
    return more.length > 0
      ? [NOT_KNOWN]
      : value === undefined
        ? []
        : read(value)
  }
  const text = (name: string) => {
    const [first, ...more] = field(name, textsOf)
    return more.length > 0 ? NOT_KNOWN : first
  }
  return {
    sid: text('sid'),
    effect: text('effect') ?? '',
    actions: field('action', textsOf),
    resources: field('resource', textsOf),
    // An item of it is there, whatever it says.
    notActions: field('notaction', toStrList),
    principals: field('principal', principalsIn(reread)),
    notPrincipals: field('notprincipal', notPrincipalsIn),
    ...jsonConditions(under(so, 'condition')),
  }
}

/**
 * A directive as hcl2json writes it, whose expression has only names, numbers,
 * brackets and operators other than `/` and `%`: no comment, no text and no
 * directive.
 */
const PLAIN_DIRECTIVE =
  /^%\{(?:(?:if|for) [\w\s.,()[\]!=<>&|+\-*?:]*|else|end(?:if|for))\}/

/**
 * Whether each `%{if}` and `%{for}` of a JSON text ends in the same text of it.
 * One that does not can add names to the JSON, or leave some out.
 *
 * hcl2json writes the text `%{` as `%%{`. It writes a `%` of the text before a
 * directive the same way, when a `~` has taken the space between them
 * (`a% %{~ if x }`). So a `%%{if` or `%%{endif` may be a directive, or no
 * directive: not known.
 *
 * It writes a directive's expression as it is written, with its comments. So
 * each other `%{` must start a directive with nothing in it that could hold one
 * more, or the policy is not known.
 */
const hasWholeDirectives = (json: string): boolean =>
  !/%%\{~?\s*(?:end)?(?:if|for)\b/.test(json) &&
  [...json.matchAll(/(?<!%)%\{/g)].every(({ index }) =>
    PLAIN_DIRECTIVE.test(json.slice(index, json.indexOf('}', index) + 1)),
  ) &&
  (json.match(/"(?:[^"\\]|\\.)*"/g) ?? []).every(
    (text) =>
      text.split(/%\{~?\s*(?:if|for)\b/).length ===
      text.split(/%\{~?\s*end(?:if|for)\b/).length,
  )

/**
 * Whether an object of a JSON text has a name twice. `JSON.parse` keeps the last
 * one, and the provider's Go code can join the two.
 */
function hasNameTwice(json: string): boolean {
  const objects: Set<string>[] = []
  // A text, a name with its `:`, or what starts or ends an object.
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const names = objects[objects.length - 1]
      const name = JSON.parse(token.slice(0, -1)) as string
      if (names?.has(name)) return true
      names?.add(name)
    }
  }
  return false
}

/** What can be any text, or none. */
const NOT_KNOWN: Unresolved = { kind: 'unresolved', expr: '' }

/** The statements of a document that is not known: any, any number, or none. */
const ANY_STATEMENT: PolicyStatement = {
  sid: NOT_KNOWN,
  effect: NOT_KNOWN,
  actions: [NOT_KNOWN],
  resources: [NOT_KNOWN],
  notActions: [NOT_KNOWN],
  principals: [NOT_KNOWN],
  notPrincipals: [NOT_KNOWN],
  conditions: {},
  unknownConditions: true,
}

const policyText = (v: NormalizedValue): PolicyText => {
  if (v.kind === 'literal') return writtenText(String(v.value))
  // Else it is no expression: what an element of a `dynamic` leaves out, or a
  // `null` that a variable has.
  return isInterpolated(v.expr)
    ? { kind: 'unresolved', expr: v.expr }
    : NOT_KNOWN
}

/** The texts in an argument: those of a list, or the one that it is. */
const textsIn = (
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): PolicyText[] => valuesIn(block, [name], scope, true).map(policyText)

/** A text of a block that may not be there. */
const perhaps = (text: PolicyText): PolicyText =>
  typeof text === 'string' ? { kind: 'unresolved', expr: text } : text

/** The `condition` blocks of a statement, as the JSON has them. */
function documentConditions(
  statement: Record<string, unknown>,
  scope: Scope,
): Pick<PolicyStatement, 'conditions' | 'unknownConditions'> {
  const conditions = new Map<string, Map<string, PolicyText[]>>()
  let unknown = false
  for (const b of ruleBlocks(statement, 'condition', scope, () => true)) {
    const test = policyText(strictly(b.content.test, scope))
    const key = policyText(strictly(b.content.variable, scope))
    if (typeof test !== 'string' || typeof key !== 'string') {
      unknown = true
      continue
    }
    const values = textsIn(b.content, 'values', scope)
    const byKey = conditions.get(test) ?? new Map<string, PolicyText[]>()
    conditions.set(test, byKey)
    byKey.set(key, [
      ...(byKey.get(key) ?? []),
      ...(mayNotClose(b) ? values.map(perhaps) : values),
    ])
  }
  return {
    conditions: Object.fromEntries(
      [...conditions].map(([test, byKey]) => [test, Object.fromEntries(byKey)]),
    ),
    ...(unknown && { unknownConditions: true }),
  }
}

/**
 * The `not_principals` blocks of a statement, read as `notPrincipalsIn` reads
 * JSON. The provider writes the only block, if it is of the type `*` for `*`
 * alone, as a bare `*`.
 */
function documentNotPrincipals(
  statement: Record<string, unknown>,
  scope: Scope,
): PolicyText[] {
  const blocks = ruleBlocks(statement, 'not_principals', scope, () => true)
  return blocks.flatMap(({ content, maybe }) => {
    const type = Object.hasOwn(content, 'type')
      ? policyText(strictly(content.type, scope))
      : NOT_KNOWN
    // One that is an item of a written list is there, whatever it says. Only a
    // `*` matters: one that can be that is not known.
    const who = textsIn(content, 'identifiers', scope).map((t) =>
      Array.isArray(content.identifiers) &&
      !mayBeAll(t) &&
      typeof t !== 'string'
        ? t.expr
        : t,
    )
    const bare =
      blocks.length === 1 && type === '*' && who.length === 1 && who[0] === '*'
    const texts =
      who.length > 0
        ? who.map((t) => notPrincipal(bare ? undefined : type, t))
        : [NOT_KNOWN]
    return maybe ? texts.map(perhaps) : texts
  })
}

/** One `statement` block of a document. */
function documentStatement(block: RuleBlock, scope: Scope): PolicyStatement {
  const { content } = block
  const textIn = (name: string): PolicyText | undefined =>
    Object.hasOwn(content, name) && content[name] !== null
      ? policyText(strictly(content[name], scope))
      : undefined
  const notActions = textsIn(content, 'not_actions', scope)
  const effect = textIn('effect') ?? 'Allow'
  // As the rules read it: in any case.
  const opens = String(effect).toLowerCase() === 'allow'
  const mayNotBe = opens ? block.maybe : mayNotClose(block)
  return {
    sid: textIn('sid'),
    effect,
    actions: textsIn(content, 'actions', scope),
    resources: textsIn(content, 'resources', scope),
    // One that is an item of a written list is there, whatever it says.
    notActions: Array.isArray(content.not_actions)
      ? notActions.map((t) => (typeof t === 'string' ? t : t.expr))
      : notActions,
    principals: ruleBlocks(content, 'principals', scope, () => true).flatMap(
      (b) => {
        const who = textsIn(b.content, 'identifiers', scope)
        return b.maybe ? who.map(perhaps) : who
      },
    ),
    notPrincipals: documentNotPrincipals(content, scope),
    ...documentConditions(content, scope),
    ...(mayNotBe && { maybe: true as const }),
  }
}

/** More than AWS takes in a policy. A list of documents can double at each step. */
const MOST_STATEMENTS = 1_000

/**
 * The statements of one document that is made of these, as the AWS provider does
 * it: one with the `sid` of an earlier one replaces it. Undefined if they have
 * too many.
 */
function mergeStatements(
  documents: PolicyStatement[][],
): PolicyStatement[] | undefined {
  if (documents.reduce((n, d) => n + d.length, 0) > MOST_STATEMENTS)
    return undefined
  // Each `sid` in the documents after this one, and whether it is certainly there.
  const later = new Map<string, boolean>()
  let unknownLater = false
  const merged = [...documents].reverse().map((document) => {
    const sids = document.map((s) => s.sid)
    const left = document.flatMap((s, i): PolicyStatement[] => {
      const { sid } = s
      if (!sid) return [s]
      const known = typeof sid === 'string'
      // For two with one `sid` in one document, it depends on where that is from.
      const twice =
        known && (sids.indexOf(sid) < i || sids.includes(sid, i + 1))
      if (known && !twice && later.get(sid)) return []
      const mayGo =
        twice || unknownLater || (known ? later.has(sid) : later.size > 0)
      return [mayGo ? { ...s, maybe: true } : s]
    })
    for (const { sid, maybe } of document) {
      if (typeof sid === 'string') {
        if (sid) later.set(sid, later.get(sid) || !maybe)
      } else if (sid) unknownLater = true
    }
    return left
  })
  return merged.reverse().flat()
}

/**
 * A copy of a scope without the variables that have an expression. Only the caller
 * of a module can give one, and a `data.…` in it is a document of the caller.
 */
const withoutCallersText = (scope: Scope): Scope =>
  new Map(
    [...scope].filter(
      ([name, value]) => !name.startsWith('var.') || !holdsExpression(value),
    ),
  ).set(SAID, nothingSaid())

/** Whether hcl2json gives a block here, or a list with one. */
const hasBlock = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object'

/**
 * The block of a policy document as an override file changes it. `part` is the
 * name of its blocks: `statement`, or `binding` for a GCP one.
 */
function overridden(
  block: Record<string, unknown>,
  by: Record<string, unknown>,
  part: string,
): Record<string, unknown> {
  const { [part]: parts, dynamic, ...rest } = block
  const { [part]: written, dynamic: made, ...given } = by
  // Its blocks, written or made by a `dynamic` one, replace all there are. In
  // JSON, `"statement": []` is none.
  const replaces = hasBlock(written) || hasBlock(asObject(made)[part])
  return {
    ...rest,
    ...given,
    ...(replaces
      ? { [part]: written, dynamic: made }
      : { [part]: parts, dynamic }),
  }
}

/** The contents of a file, and whether it is an override file. */
export interface ConfigFile {
  readonly parsed: Hcl2JsonRoot
  readonly override: boolean
}

/**
 * Each `data` block of this type by its name, as the override files change it,
 * and the names written twice, which Terraform has an error for, if not in an
 * override file. `files` has the override files last.
 */
function writtenDocuments(
  files: readonly ConfigFile[],
  type: string,
  part: string,
): { written: Map<string, Record<string, unknown>>; twice: Set<string> } {
  const written = new Map<string, Record<string, unknown>>()
  const twice = new Set<string>()
  for (const { parsed, override } of files)
    for (const [name, blocks] of Object.entries(parsed.data?.[type] ?? {}))
      for (const block of blocks.map(asObject)) {
        const before = written.get(name)
        if (before && !override) twice.add(name)
        written.set(name, before ? overridden(before, block, part) : block)
      }
  return { written, twice }
}

/**
 * The policy of a `data "aws_iam_policy_document"`, as Terraform makes it.
 * `documentsIn` gives the documents that an argument of it names.
 */
function policyFromDocument(
  block: Record<string, unknown>,
  outer: Scope,
  documentsIn: (argument: string) => PolicyStatement[][],
): PolicyInfo {
  // The elements of its own `for_each` are not those of a module call around it.
  const scope = block.for_each === undefined ? outer : withoutIteration(outer)
  const statements = mergeStatements([
    ...documentsIn('source_json'),
    ...documentsIn('source_policy_documents'),
    ruleBlocks(block, 'statement', scope, () => true).map((b) =>
      documentStatement(b, scope),
    ),
    ...documentsIn('override_policy_documents'),
    ...documentsIn('override_json'),
  ])
  return statements ? { kind: 'parsed', statements } : { kind: 'unresolved' }
}

/**
 * A sole `${data.aws_iam_policy_document.<name>.json}` reference — the
 * idiomatic Terraform pattern for composing an IAM policy from a data
 * source. Captured so `policyFromText` can resolve it through the cross-file
 * `dataPolicies` index built by `buildDataPolicies`.
 *
 * Or one to an instance of a document with `count` or `for_each`, as
 * `<name>[0]` or `<name>[each.key]`. Each is the document as
 * `buildDataPolicies` makes it, where what an instance makes of `count.index`
 * or `each.*` is not known. `[*]` is a list of them, perhaps of none, and HCL
 * keeps any spaces or comment around its `*`: an index with a `*` in it is
 * not read.
 */
const DATA_POLICY_REF =
  /^\$\{data\.aws_iam_policy_document\.([A-Za-z0-9_-]+)(?:\[[^\]*]+\])?\.(?:minified_)?json\}$/

/**
 * A sole `${module.<label>.<output>}` reference — a policy JSON a followed
 * child module exposes via an `output`. Resolved through the
 * `moduleOutputPolicies` index built by `followModules` (keyed
 * `<label>.<output>` → PolicyInfo).
 */
const MODULE_POLICY_REF = /^\$\{module\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\}$/

/** More documents in a row, each made of the next, than anyone writes. */
const MOST_DOCUMENTS = 100

/**
 * Build the cross-file index of `data.aws_iam_policy_document` policies:
 * data-source name → its `PolicyInfo`. Built once per directory (data sources
 * are module-local) and threaded into `normalize` so a consuming resource's
 * `policy = data.aws_iam_policy_document.x.json` resolves to its statements.
 * `files` has the override files last. `moduleOutputPolicies` are those of the
 * modules that the directory calls: a document can be made of one.
 */
export function buildDataPolicies(
  files: readonly ConfigFile[],
  scope: Scope,
  moduleOutputPolicies?: Map<string, PolicyInfo>,
): Map<string, PolicyInfo> {
  const { written, twice } = writtenDocuments(
    files,
    'aws_iam_policy_document',
    'statement',
  )
  const idx = new Map<string, PolicyInfo>()
  if (written.size === 0) return idx
  const own = withoutCallersText(scope)
  let reading = 0
  const documentOf = (name: string): PolicyInfo | undefined => {
    const block = written.get(name)
    if (!block || idx.has(name) || reading > MOST_DOCUMENTS)
      return idx.get(name)
    if (twice.has(name)) {
      idx.set(name, { kind: 'unresolved' })
      return idx.get(name)
    }
    // One that is made of itself, which Terraform has an error for, ends at the
    // limit: not known.
    reading++
    const policy = policyFromDocument(block, scope, (argument) =>
      textsIn(block, argument, own)
        .filter((text) => text !== '')
        .map((t) => (typeof t === 'string' ? t : t.expr))
        .map((text) =>
          policyFromText(text, documentOf, moduleOutputPolicies, true),
        )
        .map((p) => (p.kind === 'parsed' ? p.statements : [ANY_STATEMENT])),
    )
    reading--
    idx.set(name, policy)
    return policy
  }
  for (const name of written.keys()) documentOf(name)
  return idx
}

/**
 * Build the cross-level index of `<moduleLabel>.<outputName>` → parsed
 * `PolicyInfo`, for a followed child module's `output`s whose value is a policy
 * (`policyFromText`): one of its documents, JSON, or an output of a module that it
 * calls. Lets a PARENT resource's `policy = module.<label>.<output>` resolve to
 * the child's policy. Built per direct module call in `followModules`.
 */
export function buildModuleOutputPolicies(
  files: readonly ConfigFile[],
  childDataPolicies: Map<string, PolicyInfo>,
  label: string,
  /** Index of `<grandchildLabel>.<output>` → PolicyInfo for the child's OWN
   *  followed sub-modules (built by the recursive `followModules` call BEFORE
   *  this). Lets a passthrough output (`output x = module.inner.y`) resolve
   *  transitively — the child re-exports a nested module's policy. */
  grandchildPolicies?: Map<string, PolicyInfo>,
): Map<string, PolicyInfo> {
  const idx = new Map<string, PolicyInfo>()
  const seen = new Set<string>()
  const twice = new Set<string>()
  for (const { parsed, override } of files)
    for (const [name, blocks] of Object.entries(parsed.output ?? {}))
      for (const block of blocks.map(asObject)) {
        const key = `${label}.${name}`
        // Terraform has an error for one written twice, not in an override file.
        if (seen.has(key) && !override) twice.add(key)
        seen.add(key)
        // An override file comes last, and replaces the value if it has one.
        if (!Object.hasOwn(block, 'value')) continue
        // One that is not a text is no policy.
        const policy: PolicyInfo =
          typeof block.value === 'string'
            ? policyFromText(
                block.value,
                (document) => childDataPolicies.get(document),
                grandchildPolicies,
              )
            : { kind: 'unresolved' }
        if (policy.kind === 'parsed') idx.set(key, policy)
        else idx.delete(key)
      }
  for (const key of twice) idx.delete(key)
  return idx
}

/**
 * The JSON object that a text is: written out (a heredoc, an inline string), or
 * a `jsonencode(<HCL literal>)`. Undefined for any other, as a `var.x`, and for
 * `null`, a number or a list, which are no policy.
 */
function objectFromText(raw: string): object | undefined {
  let doc: unknown
  if (raw.includes('${')) {
    const inner = jsonencodeInner(raw)
    doc = inner === null ? UNRESOLVED : parseHclValue(inner)
  } else {
    if (!hasWholeDirectives(raw)) return undefined
    try {
      doc = JSON.parse(raw)
    } catch {
      return undefined
    }
    if (hasNameTwice(raw)) return undefined
  }
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : undefined
}

/**
 * The policy that a text is. A literal JSON document (heredoc/inline string) OR
 * a `jsonencode(<HCL literal>)` expression is parsed into statements. So is a
 * reference to a `data "aws_iam_policy_document"` of the same module, or to an
 * output of a module that it calls. Anything else (`var.x`, `local.x`,
 * `jsonencode(var.x)`, malformed input) is `unresolved` (=> "could not evaluate").
 * `reread`: the provider reads the JSON again, as it does when it makes a
 * document of others. It does not reach a document or a module's output that
 * the text names: each is read once, by itself, and kept.
 */
function policyFromText(
  raw: string,
  documentOf: (name: string) => PolicyInfo | undefined,
  moduleOutputPolicies?: Map<string, PolicyInfo>,
  reread = false,
): PolicyInfo {
  const document = DATA_POLICY_REF.exec(raw)
  if (document) return documentOf(document[1]!) ?? { kind: 'unresolved' }
  const output = MODULE_POLICY_REF.exec(raw)
  if (output)
    return (
      moduleOutputPolicies?.get(`${output[1]!}.${output[2]!}`) ?? {
        kind: 'unresolved',
      }
    )

  const doc = objectFromText(raw)
  if (!doc) return { kind: 'unresolved' }
  const [list, ...more] = under(doc, 'statement')
  if (more.length > 0) return { kind: 'unresolved' }
  // One statement, a list of them, or none.
  const statements: unknown[] = [list ?? []].flat()
  return [doc, ...statements].some(hasUnknownName)
    ? { kind: 'unresolved' }
    : {
        kind: 'parsed',
        statements: statements.map((s) => jsonStatement(s, reread)),
      }
}

/** Whom a GCP policy lets in, and with which role. */
export type Grants = Readonly<Record<'member' | 'role', PolicyText[]>>

const UNKNOWN_GRANTS: Grants = { member: [NOT_KNOWN], role: [NOT_KNOWN] }

/**
 * What bindings grant. Each says who all the members of its role are, so one
 * with none gives the role to no one: it takes it away.
 */
const grantsOfBindings = (
  bindings: readonly { members: PolicyText[]; role: PolicyText[] }[],
): Grants => ({
  member: bindings.flatMap((b) => b.members),
  role: bindings.flatMap((b) => (b.members.length > 0 ? b.role : [])),
})

/**
 * The texts in an argument of a grant. Each is the whole of a member, a role or
 * a list's name, or not known: whoever reads one goes by the text around its
 * `${…}`, and for what is no text (a list in a list, a map) that is JSON.
 *
 * As `textsIn`, and it reads the list that an element of a `for_each` has too
 * (`each.value.members`). In a module, that list may be of the caller, who has
 * other variables: a `${…}` in it stays as it is written.
 */
function grantTexts(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): PolicyText[] {
  const field = EACH_VALUE_FIELD.exec(String(block[name]))?.[1]
  const held = field && asObject(scope.get('each.value'))[field]
  const texts = Array.isArray(held)
    ? held.map((item) =>
        policyText(
          scope.has(ROOT_SCOPE) ? strictly(item, scope) : toValue(item),
        ),
      )
    : textsIn(block, name, scope)
  return texts.map((text) =>
    typeof text !== 'string' && /^[[{]/.test(text.expr) ? NOT_KNOWN : text,
  )
}

/** The same for an argument that has to be there: not known if it is not. */
const textsGiven = (
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): PolicyText[] =>
  Object.hasOwn(block, name) && block[name] !== null
    ? grantTexts(block, name, scope)
    : [NOT_KNOWN]

/**
 * The cross-file index of `data "google_iam_policy"` documents, as
 * `buildDataPolicies` is of those of AWS: the name of each → what it grants.
 */
export function buildGcpPolicies(
  files: readonly ConfigFile[],
  outer: Scope,
): Map<string, Grants> {
  const { written, twice } = writtenDocuments(
    files,
    'google_iam_policy',
    'binding',
  )
  const grantsIn = (block: Record<string, unknown>): Grants => {
    // The elements of its own `for_each` are not those of a module call around it.
    const scope = block.for_each === undefined ? outer : withoutIteration(outer)
    return grantsOfBindings(
      ruleBlocks(block, 'binding', scope, () => true).map(
        ({ content, maybe }) => {
          const texts = (name: string) => {
            const given = textsGiven(content, name, scope)
            return maybe ? given.map(perhaps) : given
          }
          return { members: texts('members'), role: texts('role') }
        },
      ),
    )
  }
  return new Map(
    [...written].map(([name, block]) => [
      name,
      twice.has(name) ? UNKNOWN_GRANTS : grantsIn(block),
    ]),
  )
}

/** A reference to a `data "google_iam_policy"`, or to an instance of one. */
const GCP_POLICY_REF =
  /^\$\{data\.google_iam_policy\.([A-Za-z0-9_-]+)(?:\[[^\]*]+\])?\.policy_data\}$/

const isListOfObjects = (v: unknown): v is object[] =>
  Array.isArray(v) &&
  v.every((o) => !!o && typeof o === 'object' && !Array.isArray(o))

/** What a `policy_data` grants: a document's, or that of JSON. */
function gcpPolicyGrants(
  raw: unknown,
  documents: Map<string, Grants> | undefined,
): Grants {
  if (typeof raw !== 'string') return UNKNOWN_GRANTS
  const name = GCP_POLICY_REF.exec(raw)?.[1]
  if (name) return documents?.get(name) ?? UNKNOWN_GRANTS
  const policy = objectFromText(raw)
  const [bindings = [], ...more] = under(policy, 'bindings')
  // Of two names that differ only in capital letters, it is not known which counts.
  if (!policy || more.length > 0 || !isListOfObjects(bindings))
    return UNKNOWN_GRANTS
  if ([policy, ...bindings].some(hasUnknownName)) return UNKNOWN_GRANTS
  return grantsOfBindings(
    bindings.map((binding) => {
      const texts = (name: string) => {
        const [value, ...others] = under(binding, name)
        const given: unknown[] = [value ?? []].flat()
        return others.length > 0 || given.some((v) => typeof v === 'object')
          ? [NOT_KNOWN]
          : textsOf(given)
      }
      return { members: texts('members'), role: texts('role') }
    }),
  )
}

/** Which of the public members each canned list of Cloud Storage lets in. */
const CANNED_ACL = new Map<string, readonly PolicyText[]>([
  ['', []], // as if it was left out
  ['private', []],
  ['projectPrivate', []],
  ['bucketOwnerRead', []],
  ['bucketOwnerFullControl', []],
  ['authenticatedRead', [IamMember.AllAuthenticatedUsers]],
  ['publicRead', [IamMember.AllUsers]],
  ['publicReadWrite', [IamMember.AllUsers]],
])

/** The entity of a `ROLE:entity` text. */
function entityIn(pair: PolicyText): PolicyText {
  if (typeof pair === 'string') return pair.slice(pair.indexOf(':') + 1)
  // Only a `:` outside of a `${…}` is known to be that one.
  const after = /^[^:$%{}]*:([^]*)$/.exec(pair.expr)?.[1]
  if (after !== undefined) return { kind: 'unresolved', expr: after }
  return /\}:([^:$%{}]*)$/.exec(pair.expr)?.[1] ?? NOT_KNOWN
}

/**
 * What a GCP resource grants (`NormalizedResource.grants`), if it is one that
 * says it in other words than an `_iam_member` does.
 */
function grantsOf(
  type: string,
  block: Record<string, unknown>,
  scope: Scope,
  documents: Map<string, Grants> | undefined,
): Partial<Grants> | undefined {
  const entities = () => grantTexts(block, 'role_entity', scope).map(entityIn)
  const canned = (name: string) =>
    grantTexts(block, name, scope).flatMap((acl): readonly PolicyText[] =>
      // The text of one that is not known is part of its name, not of a member.
      typeof acl === 'string'
        ? (CANNED_ACL.get(acl) ?? [NOT_KNOWN])
        : [NOT_KNOWN],
    )
  switch (type) {
    case GcpResource.StorageBucketIamBinding:
    case GcpResource.ProjectIamBinding:
      return grantsOfBindings([
        {
          members: textsGiven(block, 'members', scope),
          role: textsGiven(block, 'role', scope),
        },
      ])
    case GcpResource.StorageBucketIamPolicy:
    case GcpResource.ProjectIamPolicy:
      return gcpPolicyGrants(block.policy_data, documents)
    case GcpResource.StorageBucketAccessControl:
      return { member: textsGiven(block, 'entity', scope) }
    case GcpResource.StorageBucketAcl:
      return {
        member: [
          ...entities(),
          ...canned('predefined_acl'),
          ...canned('default_acl'),
        ],
      }
    case GcpResource.StorageDefaultObjectAcl:
      return { member: entities() }
    default:
      return undefined
  }
}

const textValue = (text: PolicyText): NormalizedValue =>
  typeof text === 'string' ? { kind: 'literal', value: text } : text

/** A policy that is there, and not known. */
const UNKNOWN_POLICY: PolicyInfo = { kind: 'unresolved' }

/**
 * Whether a conditional may give `null` or `""` (`empty`): a branch it may take
 * may, the one its condition gives if that is known. A branch that is the value
 * it tests against `null` is that value where the test lets it through: `null`
 * in `var.x != null ? … : var.x`, and in `var.x != null ? var.x : …` not `null`,
 * but it may still be `""`.
 */
function conditionalMayBeEmpty(
  { condition, yes, no }: { condition: CodeMask; yes: CodeMask; no: CodeMask },
  scope: Scope,
  empty: (code: string) => boolean,
): boolean {
  const known = holds(condition, scope, 'read')
  if (known !== undefined) return empty((known ? yes : no).code)
  const [, tested, sign] = HAS_VALUE.exec(condition.code) ?? []
  return [yes, no].some((branch) => {
    if (!tested || branch.code !== tested) return empty(branch.code)
    if ((branch === no) === (sign === '!=')) return true
    return resolveRaw(`\${${tested}}`, scope) !== null && empty(branch.code)
  })
}

/** The functions that give one of what they are given, as it is. */
const GIVES_WHAT_IT_IS_GIVEN = new Set([
  'try',
  'tostring',
  'sensitive',
  'nonsensitive',
])

/**
 * Whether a value may be `null` or `""`, as far as can be seen: either itself,
 * a reference to one, a branch of a conditional, a `lookup` or `one` that may
 * give one, or a `try` or the like that is given one. Another function, such as
 * `jsonencode`, is taken to give neither, whatever is in it: `format("%s", "")`
 * gives `""`, which is not seen. A `null` from somewhere may be a default in its
 * place (`nullable = false`, `optional()`): it is not known either.
 */
function mayBeEmpty(raw: unknown, scope: Scope, depth = 8): boolean {
  if (raw === null || raw === undefined || raw === '') return true
  if (typeof raw !== 'string' || depth === 0) return false
  const ref = SOLE_REF.exec(raw)
  if (ref) {
    const key = soleRefKey(ref)
    return scope.has(key) && mayBeEmpty(scope.get(key), scope, depth - 1)
  }
  let e = expressionIn(raw)
  while (e && inParentheses(e.mask)) e = partOf(e, 1, e.mask.length - 1)
  if (!e) return false
  if (e.code === 'null' || e.code === '""') return true
  const again = (code: string) => mayBeEmpty(`\${${code}}`, scope, depth - 1)
  const parts = conditionalIn(e)
  if (parts) return conditionalMayBeEmpty(parts, scope, again)
  const fn = CALL_START.exec(e.code)?.[1]
  const args = fn ? callArgs(e.code, fn) : null
  if (!fn || !args) return false
  if (fn === 'one') return true
  // What `lookup` finds is not seen, as `var.x.name` is not.
  if (fn === 'lookup') return args.slice(2).some(again)
  return GIVES_WHAT_IT_IS_GIVEN.has(fn) && args.some(again)
}

/**
 * Whether an argument of an `inline_policy` block has a value: the provider
 * makes no inline policy of a block whose `name` or `policy` is not there,
 * `null` or `""` (`inline_policy {}` says the role has none). `undefined` is not
 * known (`mayBeEmpty`). So is a `null` that an element of a `dynamic` block
 * gives, as written: `ruleBlocks` makes it `undefined`, as one left out.
 */
function hasValue(
  content: Record<string, unknown>,
  name: string,
  scope: Scope,
): boolean | undefined {
  if (!Object.hasOwn(content, name) || content[name] === null) return false
  let value: unknown = content[name]
  for (let depth = 0; depth < 8 && typeof value === 'string'; depth++) {
    const ref = SOLE_REF.exec(value)
    const key = ref && soleRefKey(ref)
    if (!key || !scope.has(key)) break
    value = scope.get(key)
  }
  if (value === '') return false
  return mayBeEmpty(value, scope) ? undefined : true
}

/** Why an `inline_policy` block may make no inline policy. */
const FOR_EACH_NOT_KNOWN =
  'the for_each of the dynamic block that makes it is not known'
const MAY_BE_NULL =
  'its name or policy may be null or "", which the provider skips'

/** An `inline_policy` block, and why it may make no inline policy, if it may. */
interface InlinePolicy {
  readonly content: Record<string, unknown>
  readonly unsure?: string
}

/** The `inline_policy` blocks of a role that make an inline policy, or may. */
const inlinePolicies = (
  block: Record<string, unknown>,
  scope: Scope,
): InlinePolicy[] =>
  ruleBlocks(block, 'inline_policy', scope, () => true).flatMap(
    ({ content, maybe }) => {
      const has = ['name', 'policy'].map((name) =>
        hasValue(content, name, scope),
      )
      if (has.includes(false)) return []
      const unsure = maybe
        ? FOR_EACH_NOT_KNOWN
        : has.includes(undefined)
          ? MAY_BE_NULL
          : undefined
      return [{ content, ...(unsure && { unsure }) }]
    },
  )

/**
 * What the blocks of a resource make that a resource of another type would
 * (`OwnChild`): of a role, the inline policies of its `inline_policy` blocks.
 */
function ownChildrenOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): OwnChild[] | undefined {
  if (type !== AwsResource.IamRole || !block) return undefined
  const policies = inlinePolicies(block, scope)
  if (policies.length === 0) return undefined
  // Each reason once, if every block may make none.
  const unsure = new Set(policies.map(({ unsure }) => unsure))
  return [
    {
      childType: AwsResource.IamRolePolicy,
      via: AwsAttribute.Role,
      block: 'inline_policy',
      ...(!unsure.has(undefined) && { maybe: [...unsure].join('; ') }),
    },
  ]
}

/**
 * The policies of a role as one: its trust policy (`assume_role_policy`) and
 * each of its `inline_policy` blocks, written or made by a `dynamic` one. A rule
 * asks of each statement, so one list of them all is enough. One that is not
 * known may be any statement; one of a block that may not be there may not be.
 */
function rolePolicy(
  block: Record<string, unknown>,
  scope: Scope,
  read: (text: unknown) => PolicyInfo | undefined,
): PolicyInfo | undefined {
  const policies = [
    { policy: read(block.assume_role_policy), maybe: false },
    ...inlinePolicies(block, scope).map(({ content, unsure }) => ({
      policy: read(content.policy) ?? UNKNOWN_POLICY,
      maybe: unsure !== undefined,
    })),
  ].flatMap(({ policy, maybe }) => (policy ? [{ policy, maybe }] : []))
  const [only, ...more] = policies
  // One that is sure to be there is kept as it is: one that is not known still
  // says that the policy is not.
  if (!only || (more.length === 0 && !only.maybe)) return only?.policy
  return {
    kind: 'parsed',
    statements: policies.flatMap(({ policy, maybe }) =>
      policy.kind === 'parsed'
        ? policy.statements.map((s) => (maybe ? { ...s, maybe: true } : s))
        : [ANY_STATEMENT],
    ),
  }
}

/**
 * The argument with the IAM policy of a resource, where it is not `policy`, as
 * the provider's documentation of each has it. Not an argument of another
 * grammar, such as the `policy_document` of an
 * `aws_cloudwatch_log_account_policy`, or one that is no grant, such as the
 * `content` of an `aws_organizations_policy`. (A `policy` of another grammar,
 * as an `aws_opensearchserverless_access_policy` has, is still read as one.)
 */
const POLICY_ARGUMENT: ReadonlyMap<string, string> = new Map([
  [AwsResource.OpensearchDomain, 'access_policies'],
  [AwsResource.OpensearchDomainPolicy, 'access_policies'],
  [AwsResource.CloudwatchLogDestinationPolicy, 'access_policy'],
  [AwsResource.CloudwatchLogResourcePolicy, 'policy_document'],
  [AwsResource.CodeartifactDomainPermissionsPolicy, 'policy_document'],
  [AwsResource.CodeartifactRepositoryPermissionsPolicy, 'policy_document'],
])

/**
 * The policy of a block: what its `policy` is (or its argument of another name,
 * `POLICY_ARGUMENT`), those of a role, or, for a document, the block.
 */
function policyOf(
  type: string,
  name: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
  dataPolicies?: Map<string, PolicyInfo>,
  moduleOutputPolicies?: Map<string, PolicyInfo>,
): PolicyInfo | undefined {
  const documentOf = (document: string) => dataPolicies?.get(document)
  const read = (text: unknown) =>
    typeof text === 'string'
      ? policyFromText(text, documentOf, moduleOutputPolicies)
      : undefined
  if (type === 'aws_iam_role')
    return block ? rolePolicy(block, scope, read) : undefined
  if (type !== 'data.aws_iam_policy_document')
    return read(block?.[POLICY_ARGUMENT.get(type) ?? 'policy'])
  const document = documentOf(name)
  // One without a statement is not about anything.
  return document?.kind === 'parsed' && document.statements.length === 0
    ? undefined
    : document
}

/**
 * Parse ECS `container_definitions`. A literal-JSON array OR a
 * `jsonencode(<HCL array literal>)` expression is parsed into containers;
 * a `jsonencode(var.x)` / bare variable, or malformed input, is `unresolved`.
 *
 * Uses **lenient** parsing for `jsonencode(...)`: interpolated strings
 * (`${var.x}`) are kept as-is rather than degrading the whole document to
 * `unresolved`. This lets `denyPlaintextEnvSecrets` detect hardcoded secrets
 * in mixed configs (some env vars literal, some referenced). The
 * `privileged` field tracks whether it was interpolated (`privilegedUnresolved`)
 * so `denyPrivilegedContainers` can still degrade to could-not-evaluate.
 */
function containersOf(
  block: Record<string, unknown> | undefined,
): ContainerInfo | undefined {
  const raw = block?.container_definitions
  if (typeof raw !== 'string') return undefined

  let doc: unknown
  // Try literal JSON first (handles heredocs with ${...} inside string values,
  // which are valid JSON). Fall back to jsonencode with lenient parsing.
  try {
    doc = JSON.parse(raw)
  } catch {
    if (isInterpolated(raw)) {
      const inner = jsonencodeInner(raw)
      if (inner === null) return { kind: 'unresolved' }
      const parsed = parseHclValue(inner, true) // lenient — keep ${...}
      if (parsed === UNRESOLVED) return { kind: 'unresolved' }
      doc = parsed
    } else {
      return { kind: 'unresolved' }
    }
  }

  const arr = Array.isArray(doc) ? doc : []
  const containers = arr.map((c): ContainerDef => {
    const co = asObject(c)
    const priv = co.privileged
    // `privileged` should be boolean true/false. If it's a string (interpolated
    // in lenient mode), mark privilegedUnresolved so denyPrivilegedContainers
    // degrades to could-not-evaluate rather than treating it as false.
    const privUnresolved = typeof priv === 'string' && isInterpolated(priv)
    // Extract environment variables, marking each as literal or reference.
    const envRaw = co.environment
    const environment: EnvVar[] = Array.isArray(envRaw)
      ? envRaw.map((e) => {
          const eo = asObject(e)
          const name = typeof eo.name === 'string' ? eo.name : ''
          const value = typeof eo.value === 'string' ? eo.value : ''
          return { name, value, isLiteral: !isInterpolated(value) }
        })
      : []
    return {
      name: typeof co.name === 'string' ? co.name : '',
      privileged: priv === true,
      privilegedUnresolved: privUnresolved,
      environment,
    }
  })
  return { kind: 'parsed', containers }
}

/**
 * What is in each block of a name, for the rules on hardcoded secrets: what is
 * written in each, also in a `dynamic` one that makes none, and what its elements
 * give by the `.tf` files alone (`without-files.ts`).
 */
function writtenBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): readonly Record<string, unknown>[] {
  const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
  const inFiles = withoutFiles(scope) ?? scope
  return [
    ...listOf(block[name]),
    ...listOf(asObject(block.dynamic)[name]).flatMap((d) =>
      listOf(asObject(d).content),
    ),
    ...dynamicBlocks(block, name, inFiles, () => false, true).map(
      (b) => b.content,
    ),
  ].map(asObject)
}

/** true if a raw env-var value string is a `${...}` reference, not a literal. */
const envVarIsLiteral = (raw: unknown): boolean | undefined => {
  if (typeof raw === 'string') return !isInterpolated(raw)
  if (typeof raw === 'number' || typeof raw === 'boolean') return true
  return undefined // object/array/null — not a scalar env var; skip it
}

/**
 * Extract a serverless function's env-var map into EnvVar[] (for
 * `denyPlaintextEnvSecrets`). Returns undefined when the resource type has no
 * env-var map (rule passes), `unresolved` when the map is an unresolvable ref,
 * or `parsed` with the extracted vars. Map locations are per resource type:
 *  - aws_lambda_function: environment.variables
 *  - azurerm_*_function_app: app_settings
 *  - google_cloudfunctions2_function: service_config.environment_variables
 * A block of these can be there more than once, or be a `dynamic` one: the
 * variables of all of them count.
 */
function envVarsOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): EnvVarsInfo | undefined {
  let at: readonly [map: string, inBlock?: string] | undefined
  if (type === AwsResource.LambdaFunction) at = ['variables', 'environment']
  else if (
    type === AzureResource.LinuxFunctionApp ||
    type === AzureResource.WindowsFunctionApp ||
    type === AzureResource.FunctionApp
  )
    at = ['app_settings']
  else if (type === GcpResource.Cloudfunctions2Function)
    at = ['environment_variables', 'service_config']
  if (!at || !block) return undefined
  const [map, inBlock] = at

  // A whole-map reference (e.g. `app_settings = var.settings`) appears as an
  // interpolated string at the top-level segment, not a literal map.
  const top = block[inBlock ?? map]
  if (typeof top === 'string' && isInterpolated(top))
    return { kind: 'unresolved' }

  const blocks = inBlock ? writtenBlocks(block, inBlock, scope) : [block]
  const maps = blocks.map((b) => b[map]).filter(isBlock)
  if (maps.length === 0) return undefined // no env-var map declared → rule passes
  const vars: EnvVar[] = []
  for (const [name, raw] of maps.flatMap((m) => Object.entries(m))) {
    const isLit = envVarIsLiteral(raw)
    if (isLit === undefined) continue // non-scalar value; skip
    // Resolve through scope so a `var.x` that bottoms out at a literal still
    // counts as a literal (matches ECS container env-var resolution).
    const resolved = resolveValue(raw, scope)
    const value =
      resolved.kind === 'literal'
        ? String(resolved.value)
        : (raw?.toString() ?? '')
    vars.push({ name, value, isLiteral: isLit })
  }
  return { kind: 'parsed', vars }
}

/**
 * Provisioner types declared on a resource (hcl2json shape:
 * `provisioner: { "local-exec": [{ … }], "remote-exec": [{ … }] }` — a map of
 * name → array-of-block-objects, like `dynamic`). Returns the declared type
 * names, sorted for stable output; empty array when none. `collect` drops
 * `provisioner` (it's an object, not a nested-block array), so this is the
 * sole extraction path.
 */
function provisionersOf(block: Record<string, unknown> | undefined): string[] {
  const p = block?.provisioner
  if (!p || typeof p !== 'object' || Array.isArray(p)) return []
  return Object.keys(p as Record<string, unknown>).sort()
}

const escapeRegExp = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The provider alias a resource is pinned to (`provider = aws.dr` → "dr"), or
 * undefined for the default provider, a bare `aws`: what is after the dot.
 */
function providerAliasOf(
  block: Record<string, unknown> | undefined,
): string | undefined {
  const s = providerWritten(block)
  if (s === undefined) return undefined
  const dot = s.indexOf('.')
  return dot === -1 ? undefined : s.slice(dot + 1)
}

/**
 * What a resource's `provider` says: `aws.dr`, `google-beta`. None if it has
 * none. The names are in one form since parsing (`provider-names.ts`).
 */
function providerWritten(
  block: Record<string, unknown> | undefined,
): string | undefined {
  const p = block?.provider
  return typeof p === 'string' ? p : undefined
}

/**
 * The Terraform provider NAME a resource type belongs to (the prefix before
 * the first `_`): `aws_*` / `data.aws_*` → "aws", `google_*` → "google",
 * `azurerm_*` → "azurerm". Used to apply a module-call `providers` map
 * remap to a child resource on the DEFAULT provider (no explicit `provider`
 * arg) — `providers = { aws = aws.dr }` means the child's default `aws`
 * resources run under the parent's `aws.dr` alias.
 */
const providerNameForType = (type: string): string | undefined => {
  const t = type.startsWith('data.') ? type.slice(5) : type
  if (t.startsWith('aws_')) return 'aws'
  if (t.startsWith('google_')) return 'google'
  if (t.startsWith('azurerm_')) return 'azurerm'
  return undefined
}

/**
 * Build ONE NormalizedResource from a single resource block. Shared by the
 * no-for_each path (one call) and the for_each-expansion path (one call per
 * element, with `each.*` threaded into a per-instance scope and `instanceKey`
 * set so violations distinguish instances). `scope` is the resolution scope
 * for this instance (the caller's scope, or a per-instance copy with
 * `each.key`/`each.value` set).
 */
function normalizeOne(
  type: string,
  name: string,
  block: Record<string, unknown> | undefined,
  file: string,
  line: number,
  scope: Scope,
  environmentOverride: string | undefined,
  pd: ProviderDefaults | undefined,
  instanceKey?: string,
  providerAlias?: string,
  providerRegion?: NormalizedValue,
  dataPolicies?: Map<string, PolicyInfo>,
  moduleOutputPolicies?: Map<string, PolicyInfo>,
  gcpPolicies?: Map<string, Grants>,
): NormalizedResource {
  const extracted = extractAttrs(type, block, scope)
  const grants = block && grantsOf(type, block, scope, gcpPolicies)
  // The scope to read the block in once more, as it is written in the files.
  const inFiles =
    withoutFiles(scope) ?? (extracted.leftSome ? scope : undefined)
  return {
    type: type as AnyResource,
    name,
    file,
    line,
    instanceKey,
    providerAlias,
    providerRegion,
    ingress: withPorts(ingressFor(type, block, scope)),
    denied:
      block && isNacl(type)
        ? naclIngress(type, block, scope, 'deny')
        : undefined,
    egress: withPorts(egressFor(type, block, scope)),
    tags: tagsOf(type, block, scope, pd),
    attributes: extracted.attributes,
    lists: extracted.lists,
    ...(grants && {
      grants: Object.fromEntries(
        Object.entries(grants).map(([name, texts]) => [
          name,
          texts.map(textValue),
        ]),
      ),
    }),
    ...(inFiles && {
      writtenInFiles: asInFiles(
        extracted,
        extractAttrs(type, block, inFiles, { all: true }),
      ),
    }),
    ...(!extracted.content.isPlain && { nested: extracted.content }),
    blocks: [...extracted.blocks],
    conditionalBlocks:
      extracted.conditionalBlocks.size > 0
        ? [...extracted.conditionalBlocks]
        : undefined,
    ...(extracted.notMade.size > 0 && { notMade: extracted.notMade }),
    policy: policyOf(
      type,
      name,
      block,
      scope,
      dataPolicies,
      moduleOutputPolicies,
    ),
    ownChildren: ownChildrenOf(type, block, scope),
    containers: containersOf(block),
    envVars: envVarsOf(type, block, scope),
    provisioners: provisionersOf(block),
    // Precedence: a root's declared environment wins over the tags of the
    // resource and of the provider (`environmentOf`).
    environment:
      environmentOverride !== undefined
        ? { kind: 'literal', value: environmentOverride }
        : environmentOf(type, block, scope, pd),
  }
}

/**
 * Adapter boundary (doc 06): parser output -> pluvian's own model.
 * The engine never sees `Hcl2JsonRoot`. `scope` resolves var/local refs.
 * `pd` (provider default_tags/default_labels) is threaded from `parseTf`/
 * `followModules` so a resource inherits its provider's tag defaults.
 *
 * Resource `for_each` (resolvable literal map/list, or a var resolving to
 * one) is EXPANDED per element — one NormalizedResource per instance, with
 * `each.key`/`each.value` threaded into a per-instance scope (so `each.*`
 * refs in attributes resolve to the element) and `instanceKey` set so
 * violations distinguish instances (`type.name[key]`). An UNRESOLVABLE
 * for_each (`toset(...)`, a var with no default) is followed once honestly
 * with no `each.*` bindings (dependent checks degrade to could-not-evaluate),
 * matching module-level for_each handling. `count = 0` / an empty for_each
 * collection yields zero instances (skipped silently — no false violation).
 */
export function normalize(
  parsed: Hcl2JsonRoot,
  file: string,
  source: string | LineFinder,
  scope: Scope = new Map(),
  environmentOverride?: string,
  pd?: ProviderDefaults,
  /** A module-call `providers = { aws = aws.dr }` remap, mapping a CHILD
   *  provider name → the PARENT alias. Applied to a child resource on the
   *  DEFAULT provider (no explicit `provider` arg): its inferred provider
   *  name is looked up here when `providerAliasOf(block)` is undefined.
   *  Undefined at the root (root resources aren't remapped). */
  providerAliasRemap?: Map<string, string>,
  /** The region of each provider configuration (from `provider {}` blocks).
   *  Used to resolve a resource's `providerRegion` for GDPR/LGPD residency
   *  rules. Threaded through `followModules` so child modules inherit the
   *  root's region map. */
  regionMap?: ProviderRegionMap,
  /** Cross-file index of `data.aws_iam_policy_document.<name>` → parsed
   *  PolicyInfo (built by `buildDataPolicies`). Lets a consuming resource's
   *  `policy = data.aws_iam_policy_document.x.json` resolve to the data
   *  source's parsed statements. Scoped per-directory (data sources are
   *  module-local in Terraform), mirroring `scope`/`pd`/`regionMap`. */
  dataPolicies?: Map<string, PolicyInfo>,
  /** Cross-level index of `<moduleLabel>.<outputName>` → parsed PolicyInfo,
   *  for child-module `output`s whose value is a policy: a document, or JSON.
   *  Lets a PARENT resource's `policy = module.m.policy_json` resolve to the
   *  child's parsed statements. Built by `followModules` (direct-child outputs
   *  only). */
  moduleOutputPolicies?: Map<string, PolicyInfo>,
  /** What each `data.google_iam_policy.<name>` of the directory grants
   *  (`buildGcpPolicies`), for the resources that use one. */
  gcpPolicies?: Map<string, Grants>,
): NormalizedResource[] {
  const out: NormalizedResource[] = []
  const lineOf = lineFinder(source)
  const byType = parsed.resource ?? {}

  // Resolve a resource's provider alias: explicit `provider = aws.x` wins;
  // else, if a module-call remap covers the resource's inferred provider
  // name, the child default runs under that parent alias.
  const aliasFor = (
    type: string,
    block: Record<string, unknown> | undefined,
  ) => {
    const explicit = providerAliasOf(block)
    if (explicit !== undefined) return explicit
    if (!providerAliasRemap) return undefined
    const provName = providerNameForType(type)
    return provName ? providerAliasRemap.get(provName) : undefined
  }

  // The region of a resource's provider configuration (`ProviderRegionMap`):
  // the one its `provider` names, or the default one of its type's provider.
  // The map has the names of this folder, with what the call of the module
  // gives it (`givenProviderRegions`). Undefined if that configuration gives
  // no region — degrades honestly.
  const regionFor = (
    type: string,
    block: Record<string, unknown> | undefined,
  ): NormalizedValue | undefined => {
    const name = providerWritten(block) ?? providerNameForType(type)
    return name === undefined ? undefined : regionMap?.get(name)
  }

  for (const [type, byName] of Object.entries(byType)) {
    if (!KNOWN_TYPES.has(type)) continue
    for (const [name, blocks] of Object.entries(byName)) {
      const block = (Array.isArray(blocks) ? blocks[0] : blocks) as
        Record<string, unknown> | undefined
      // count = 0 (literal, or a var resolving to it) disables the resource —
      // there are no instances to evaluate; skip silently (no could-not-eval
      // gap, same rationale as module-level count=0 in followModules).
      if (block?.count !== undefined && countIsZero(block.count, scope))
        continue
      // for_each resolving to an EMPTY collection (literal [], {}, or a var
      // defaulting to one) → zero instances → skip silently. An UNRESOLVABLE
      // for_each (toset(...)/no-default var) is followed once honestly —
      // matching module behavior; dependent checks degrade to could-not-eval.
      if (
        block?.for_each !== undefined &&
        forEachIsEmpty(block.for_each, scope)
      )
        continue

      // No for_each → check count = N expansion (ROADMAP #8), else single.
      if (block?.for_each === undefined) {
        const countRaw = block?.count
        if (countRaw !== undefined) {
          // Resolve count: a number, a text with one, or a var/local ref
          // (`count = var.n`). count = 0 was already skipped above, so a
          // resolved count > 0 expands.
          const countVal = toNumber(resolveRaw(countRaw, scope))
          if (typeof countVal === 'number' && countVal > 0) {
            for (let i = 0; i < countVal; i++) {
              // Per-instance scope: copy so count.index is isolated (do NOT
              // mutate the shared scope). instanceKey = the index string.
              const instScope = derived(scope, (from) =>
                new Map(from).set('count.index', i),
              )
              out.push(
                normalizeOne(
                  type,
                  name,
                  block,
                  file,
                  lineOf('resource', [type, name]),
                  instScope,
                  environmentOverride,
                  pd,
                  String(i),
                  aliasFor(type, block),
                  regionFor(type, block),
                  dataPolicies,
                  moduleOutputPolicies,
                  gcpPolicies,
                ),
              )
            }
            continue
          }
          // count unresolvable (var.x ?: N, a compound expr) → fall through
          // to a single instance, honestly (count.index refs degrade to CNE).
        }
        const one = normalizeOne(
          type,
          name,
          block,
          file,
          lineOf('resource', [type, name]),
          scope,
          environmentOverride,
          pd,
          undefined,
          aliasFor(type, block),
          regionFor(type, block),
          dataPolicies,
          moduleOutputPolicies,
          gcpPolicies,
        )
        out.push(countRaw === undefined ? one : { ...one, maybeNone: true })
        continue
      }

      // for_each present and non-empty → expand per element. `expandForEach`
      // never returns null here (for_each !== undefined) and never returns []
      // (forEachIsEmpty already returned for empty), so the array is non-empty.
      const elements = expandForEach(block.for_each, scope) ?? []
      // This block's `each.*` reads from outside when its `for_each` does
      // (`outside.ts`), judged once in the enclosing scope — where `each.*`
      // is still the module call's element, if any.
      const fromOutside = readsOutside(block.for_each, scope)
      // And a text that the call of this module gave, the same way. Then an
      // element is marked with the one in its place without what was given
      // (`elementWithout`; the scope is the one of `without-given.ts`), for
      // later: a part of it that the caller worked out is read, beside one
      // that it did not.
      const given = readsGiven(block.for_each, scope)
      const written = elementIn(block.for_each, withoutFiles(scope))
      const elementsThere = (there: (scope: Scope) => Scope) => {
        const made = new Map<Scope, Later<typeof written>>()
        return (from: Scope): Later<typeof written> => {
          const later =
            made.get(from) ??
            new Later(() => elementWithout(block.for_each, from, there(from)))
          made.set(from, later)
          return later
        }
      }
      const withoutIn = elementsThere(withoutGiven)
      const referencesIn = elementsThere(withReferences)
      for (const el of elements) {
        // Per-instance scope: copy the caller's scope so each.* bindings are
        // isolated to this instance (do NOT mutate the shared scope).
        // An UNRESOLVABLE for_each (`unkeyed`) → follow once with no each.*
        // and no instanceKey (one instance, honest). The binding is REMOVED,
        // not just left unset: inside a for_each'd module the scope carries
        // the module call's element, and this block's `each.*` is its own
        // (unknown) element, never the call's (E1). Decided by the marker,
        // never the key text — a real key `""` or `"?"` is still an element.
        const instScope = derived(scope, (from) => {
          const element = from === scope ? el : written(el)
          const { key, value, unkeyed } = element
          const own = withoutIteration(from)
          if (!unkeyed) own.set('each.value', value).set('each.key', key)
          const without = given && withoutIn(from)
          setWrittenIn(own, {
            scope: from,
            element: () => referencesIn(from).value(element),
          })
          // An unknown element is no written one either.
          return own
            .set(ELEMENT_FROM_OUTSIDE, unkeyed || fromOutside)
            .set(
              ELEMENT_GIVEN,
              without && new Later(() => without.value(element)),
            )
        })
        const instanceKey = el.unkeyed ? undefined : el.key
        const one = normalizeOne(
          type,
          name,
          block,
          file,
          lineOf('resource', [type, name]),
          instScope,
          environmentOverride,
          pd,
          instanceKey,
          aliasFor(type, block),
          regionFor(type, block),
          dataPolicies,
          moduleOutputPolicies,
          gcpPolicies,
        )
        out.push(el.unkeyed ? { ...one, maybeNone: true } : one)
      }
    }
  }

  // Data sources (`data "aws_ami" "x" {}`) — normalized as resources with
  // type `data.<t>` so the existing conditions govern them (e.g. an `aws_ami`
  // data source must declare `owners`). hcl2json shape mirrors `resource`.
  // No count/for_each expansion (data sources are single-instance queries);
  // no provider-alias scoping (a data source uses the provider of the module
  // it lives in — governed via the resource-side alias, not here).
  const byDataType = parsed.data ?? {}
  for (const [type, byName] of Object.entries(byDataType)) {
    const dataType = `data.${type}`
    if (!KNOWN_TYPES.has(dataType)) continue
    for (const [name, blocks] of Object.entries(byName)) {
      const block = (Array.isArray(blocks) ? blocks[0] : blocks) as
        Record<string, unknown> | undefined
      // Not expanded — but a data source with its own `for_each` has its own
      // (here unknown) `each.*`, never the enclosing module call's element.
      const dataScope =
        block?.for_each !== undefined ? derived(scope, withoutIteration) : scope
      out.push(
        normalizeOne(
          dataType,
          name,
          block,
          file,
          lineOf('data', [type, name]),
          dataScope,
          environmentOverride,
          pd,
          undefined,
          aliasFor(dataType, block),
          regionFor(dataType, block),
          dataPolicies,
          moduleOutputPolicies,
          gcpPolicies,
        ),
      )
    }
  }

  return out
}

/**
 * Normalize top-level `output` blocks. hcl2json: `output: { <name>: [{ value,
 * sensitive? }] }`. `value` is kept as a NormalizedValue (a literal or an
 * unresolved ref), and `shows` says which attributes of resources it shows
 * (`outputShows`), which the secret rule reads. `sensitive` is a
 * literal `true`/`false` (absent → false), or `'unresolved'` when it is a
 * var/local ref. Outputs are a separate surface from resources; the engine's
 * `denyInsensitiveSecretOutput` pass governs them.
 */
/**
 * Collect resources whose type is NOT in the closed vocabulary (`KNOWN_TYPES`)
 * — pluvian parsed them but cannot govern them. Surfaced as informational
 * telemetry so users know what's NOT covered (a silent skip is worse than an
 * honest gap). Returns `{type, name, file, line}` for each ungoverned
 * resource (data sources included). Does NOT normalize — just scans + filters.
 */
export function collectUngoverned(
  parsed: Hcl2JsonRoot,
  file: string,
  source: string | LineFinder,
): { type: string; name: string; file: string; line: number }[] {
  const out: { type: string; name: string; file: string; line: number }[] = []
  const lineOf = lineFinder(source)
  for (const [type, byName] of Object.entries(parsed.resource ?? {})) {
    if (KNOWN_TYPES.has(type)) continue
    // Utility types (random_*, terraform_data) have no security surface —
    // NOT a coverage gap to surface, just plumbing. Silently skipped per
    // ROADMAP #4 (a visible tag-noise report would be worse than silent).
    if (UTILITY_TYPES.has(type)) continue
    for (const name of Object.keys(byName)) {
      out.push({ type, name, file, line: lineOf('resource', [type, name]) })
    }
  }
  for (const [type, byName] of Object.entries(parsed.data ?? {})) {
    const dataType = `data.${type}`
    if (KNOWN_TYPES.has(dataType)) continue
    if (UTILITY_TYPES.has(type)) continue
    for (const name of Object.keys(byName)) {
      out.push({
        type: dataType,
        name,
        file,
        line: lineOf('data', [type, name]),
      })
    }
  }
  return out
}

/** What the value of an output shows: what it is where that is worked out, such as
 *  the branch of a conditional, and otherwise all that it is made of. */
function outputShows(
  raw: unknown,
  value: NormalizedValue,
  scope: Scope,
): readonly Shown[] {
  // What a function gives can have a text in it that is not worked out.
  if (value.kind === 'literal')
    return Array.isArray(value.value) ? shownIn(value.value, scope) : []
  // The names in a text that the call of the module gave are the caller's.
  return isGiven(raw, value.expr, scope)
    ? shownIn(value.expr)
    : shownIn(value.expr, scope)
}

export function normalizeOutputs(
  parsed: Hcl2JsonRoot,
  file: string,
  source: string | LineFinder,
  scope: Scope,
): NormalizedOutput[] {
  const out: NormalizedOutput[] = []
  const lineOf = lineFinder(source)
  for (const [name, blocks] of Object.entries(parsed.output ?? {})) {
    const block = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
    // Resolve through scope so a sole var/local ref to a secret bottoms out
    // at the resource-ref expr; `outputShows` then reads what is left, with
    // the locals and variables that it still names.
    const value = resolveValue(block.value, scope)
    // bool literal → true/false; a ref → unresolved; absent → false.
    let sensitive: boolean | 'unresolved' = false
    if (block.sensitive === true || block.sensitive === false) {
      sensitive = block.sensitive
    } else if (block.sensitive !== undefined) {
      // A ref or compound expr — cannot statically resolve the flag.
      sensitive = 'unresolved'
    }
    out.push({
      name,
      file,
      line: lineOf('output', [name]),
      value,
      shows: outputShows(block.value, value, scope),
      sensitive,
    })
  }
  return out
}

/** Whether a raw value is a plaintext scalar literal (not a `${ref}` nor a
 *  compound/object/array) — used to flag a local holding a hardcoded secret. */
function isScalarLiteral(v: unknown): boolean {
  if (typeof v === 'string') return !isInterpolated(v)
  return typeof v === 'number' || typeof v === 'boolean'
}

/**
 * Normalize the named-value bindings: `variable` blocks (carrying a
 * `sensitive` flag) and `locals` entries. A separate surface from resources
 * (like outputs) — `denyInsensitiveVariable` and `denyPlaintextLocalSecret`
 * govern them in the bindings eval pass. `sensitive` is a literal
 * true/false (absent → false) or `"unresolved"` (a var ref); `isLiteral` marks
 * a plaintext scalar value (the leak vector for locals secrets).
 */
export function normalizeBindings(
  parsed: Hcl2JsonRoot,
  file: string,
  source: string | LineFinder,
): NormalizedBinding[] {
  const out: NormalizedBinding[] = []
  const lineOf = lineFinder(source)
  for (const [name, blocks] of Object.entries(parsed.variable ?? {})) {
    const block = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
    let sensitive: boolean | 'unresolved' = false
    if (block.sensitive === true || block.sensitive === false) {
      sensitive = block.sensitive
    } else if (block.sensitive !== undefined) {
      sensitive = 'unresolved'
    }
    out.push({
      kind: 'variable',
      name,
      file,
      line: lineOf('variable', [name]),
      sensitive,
      ...(block.ephemeral === true ? { ephemeral: true as const } : {}),
      isLiteral: isScalarLiteral(block.default),
      type: typeof block.type === 'string' ? block.type : undefined,
    })
  }
  if (Array.isArray(parsed.locals)) {
    for (const [nth, block] of parsed.locals.entries()) {
      for (const [name, value] of Object.entries(asObject(block))) {
        out.push({
          kind: 'local',
          name,
          file,
          line: lineOf('locals', [], nth),
          sensitive: false,
          isLiteral: isScalarLiteral(value),
        })
      }
    }
  }
  return out
}

/** The backends of a `terraform` block. hcl2json gives
 *  `backend: { <type>: [{ …attrs }] }`. */
function backendsOf(backend: unknown): NormalizedBackend[] {
  if (!backend || typeof backend !== 'object' || Array.isArray(backend))
    return []
  return Object.entries(backend).flatMap(([type, entries]) =>
    (Array.isArray(entries) ? entries : [undefined]).map((entry) => {
      const cfg = asObject(entry)
      let encrypted: boolean | 'unresolved' | undefined = undefined
      if (cfg.encrypt === true || cfg.encrypt === false) {
        encrypted = cfg.encrypt
      } else if (cfg.encrypt !== undefined) {
        encrypted = 'unresolved'
      }
      return {
        type,
        encrypted,
        locked:
          typeof cfg.dynamodb_table === 'string' ||
          typeof cfg.lock_table === 'string' ||
          cfg.use_lockfile === true,
      }
    }),
  )
}

/** A parsed file of a directory, under the name its findings carry. */
export interface SettingsFile {
  readonly parsed: Hcl2JsonRoot
  readonly file: string
  readonly lineOf: LineFinder
  readonly override: boolean
}

/**
 * Normalize the `terraform {}` blocks of a directory: `required_version` (the
 * TF engine constraint string), `required_providers` (per-provider
 * `{ name, source, version }` constraints) and the backend. A separate surface;
 * version-pinning and state rules govern it. Returns one entry for all the
 * blocks together, as Terraform reads them. `directory` has the providers it
 * uses, and its place for when there is no such block.
 */
export function normalizeSettings(
  files: readonly SettingsFile[],
  directory: Pick<NormalizedTerraformSettings, 'providers' | 'file' | 'line'>,
): NormalizedTerraformSettings {
  const blocks = files.flatMap(terraformBlocks)
  const { file, line } = blocks[0] ?? directory
  return { blocks, providers: directory.providers, file, line }
}

/** A `required_version` set to something that is no version string. In an
 *  override file that is `null`: it replaces the version of the other files.
 *  Elsewhere it is as good as absent. */
function versionOf(
  value: unknown,
  override: boolean,
): string | null | undefined {
  if (typeof value === 'string' && value) return value
  return override && value !== undefined ? null : undefined
}

function terraformBlocks({
  parsed,
  file,
  lineOf,
  override,
}: SettingsFile): NormalizedTerraformBlock[] {
  if (!Array.isArray(parsed.terraform)) return []
  return parsed.terraform.map((entry, n) => {
    const block = asObject(entry)
    const providers = block.required_providers
    return {
      requiredVersion: versionOf(block.required_version, override),
      requiredProviders: Array.isArray(providers)
        ? providers.flatMap((list) =>
            Object.entries(asObject(list)).map(([name, spec]) => {
              const { source, version } = asObject(spec)
              return {
                name,
                source: providerSource(name, source),
                version: typeof version === 'string' ? version : undefined,
              }
            }),
          )
        : undefined,
      backends: backendsOf(block.backend),
      file,
      line: lineOf('terraform', [], n),
      override,
    }
  })
}
