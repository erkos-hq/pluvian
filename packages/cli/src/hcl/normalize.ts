import {
  AwsResource,
  AzureResource,
  GcpResource,
  DataResource,
  AnyResource,
} from '../vocabulary'
import {
  NormalizedResource,
  IngressRule,
  NormalizedValue,
  ResolvedRef,
  Scalar,
  TagsInfo,
  PolicyInfo,
  ListInfo,
  ContainerInfo,
  ContainerDef,
  EnvVar,
  EnvVarsInfo,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedTerraformBlock,
  NormalizedTerraformSettings,
  NormalizedBackend,
  providerSource,
} from './model'
import {
  MEMO,
  RESERVED_UNKNOWN_VARIABLE,
  DECLARED,
  isUnwritten,
} from './unwritten'
import { ELEMENT_FROM_OUTSIDE, readsOutside } from './outside'
import { codeMask } from './code-mask'
import { lineFinder, LineFinder } from './block-lines'
import { objectKeys } from './object-keys'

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
 *  - `tagValues`: the literal value for each such key (used by
 *    `environmentOf` so `.environment(X)` scoping works when the
 *    `environment` tag lives on the provider, not the resource).
 * Keys whose value is an unresolvable reference are OMITTED (not statically
 * proven present). Threaded through `followModules` so a child module with no
 * provider block of its own inherits the root's defaults (matches Terraform
 * provider inheritance); a child's own provider defaults merge in, with the
 * child's value winning on key conflicts.
 */
export interface ProviderDefaults {
  readonly tagKeys: string[]
  readonly tagValues: Record<string, unknown>
}

/**
 * A map of provider alias → region string, built from `provider {}` blocks in
 * a directory. The default (no-alias) provider is keyed `""`. Used to resolve
 * a resource's `providerRegion` for GDPR/LGPD residency rules — a resource
 * pinned to `provider = aws.eu` gets the region of the `aws.eu` provider
 * block. Threaded through `followModules` so child modules inherit the root's
 * region map (a child with no provider block uses the parent's regions).
 */
export type ProviderRegionMap = Map<string, string>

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

/**
 * A resource reference at the bottom of a var/local chain, e.g.
 * `${aws_s3_bucket.main.id}` → { type: 'aws_s3_bucket', name: 'main' }.
 * Captured at normalize time so the engine's association index can link
 * a child to its parent through `local`/`var` indirection without
 * needing scope access at evaluate time.
 *
 * It is the FIRST `${type.name` in the text, wherever it is: an expression
 * that only starts with a resource reference — `"${aws_s3_bucket.b.id}-x"`,
 * a conditional `${aws_x.a.n != "" ? aws_x.a.n : aws_x.b.n}` — is read as
 * that one reference, and the others in it are not seen (ROADMAP, "A
 * conditional that starts with a resource reference is read as a link").
 * Undefined for a literal, a function call, or text whose first reference
 * is a `var`/`local`/`data` one.
 */
const RESOURCE_REF_AT_BOTTOM = /\$\{\s*([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)/
const refAtBottom = (raw: unknown): ResolvedRef | undefined => {
  if (typeof raw !== 'string') return undefined
  const m = RESOURCE_REF_AT_BOTTOM.exec(raw)
  if (!m || m[1] === undefined || m[2] === undefined) return undefined
  const prefix = m[1]
  // `var.`/`local.`/`data.` would indicate the chain didn't actually
  // bottom out at a resource ref — leave those for further resolution.
  if (prefix === 'var' || prefix === 'local' || prefix === 'data')
    return undefined
  return { type: prefix, name: m[2] }
}

function toValue(raw: unknown): NormalizedValue {
  if (typeof raw === 'string' && isInterpolated(raw))
    return { kind: 'unresolved', expr: raw, resolvedRef: refAtBottom(raw) }
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'boolean'
  )
    return { kind: 'literal', value: raw }
  return { kind: 'unresolved', expr: JSON.stringify(raw) }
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
 * Resolve a raw value against the scope. A sole `var`/`local`/`each`
 * reference is followed (through chains, depth-bounded) to its literal; a
 * reference with no known value, or any non-sole-reference expression,
 * stays unresolved — which correctly yields "could not evaluate".
 */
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
  const q = t[0]
  if (q === '"' || q === "'") {
    // Minimal: accept a simple quoted string (no embedded quotes for safety).
    if (t.length >= 2 && t[t.length - 1] === q) return t.slice(1, -1)
    return undefined
  }
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  return undefined
}

/** Index of `ch` in `s` at brace/paren/bracket/quote depth 0, or -1. */
function topLevelIndex(s: string, ch: string): number {
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote && s[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '(' || c === '{' || c === '[') {
      depth++
    } else if (c === ')' || c === '}' || c === ']') {
      depth--
    } else if (c === ch && depth === 0) {
      return i
    }
  }
  return -1
}

/**
 * CONSERVATIVE comparison evaluator — the no-ternary form
 * `${<var|local>.x (==|!=) <scalar>}`. Returns the boolean result, or
 * undefined for anything else (compound conditions, non-scalar operands,
 * unresolvable refs, ternaries). Used by `tryEvalTernary` to resolve a
 * bare-ref condition whose scope entry IS a comparison interpolation
 * (`local.is_prod = var.env == "prd"`), the pattern ROADMAP item 3 calls out.
 */
function tryEvalComparison(
  raw: string,
  scope: Scope,
  depth: number,
): boolean | undefined {
  if (!isInterpolated(raw) || depth <= 0) return undefined
  let s = raw.trim()
  if (s.startsWith('${') && s.endsWith('}')) s = s.slice(2, -1).trim()
  // A ternary is not a comparison — let tryEvalTernary handle it.
  if (topLevelIndex(s, '?') !== -1) return undefined
  const cm = /^(var|local)\.([A-Za-z0-9_-]+)\s*(==|!=)\s*(.+)$/.exec(s)
  if (!cm) return undefined
  const refKey = `${cm[1]}.${cm[2]}`
  const condScalar = parseHclScalar(cm[4]!)
  if (condScalar === undefined) return undefined
  const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
  if (refRaw === undefined) return undefined
  const refLit = toValue(refRaw)
  if (refLit.kind !== 'literal') return undefined
  return cm[3] === '=='
    ? refLit.value === condScalar
    : refLit.value !== condScalar
}

/**
 * CONSERVATIVE ternary evaluator (#16). Evaluates ONLY the safe form
 * `${<var|local>.x (==|!=) <scalar> ? <scalar> : <scalar>}` — a strict-equality
 * ternary whose ref resolves (via scope) to a literal and whose branches are
 * both scalar literals — OR the bare-ref form `${<ref> ? <scalar> : <scalar>}`
 * where <ref> resolves to a boolean literal (directly, or through a local
 * whose value is itself a conservative comparison interpolation — ROADMAP #3:
 * `local.is_prod = var.env == "prd"`). Branches may also be sole refs that
 * resolve through scope (`${local.is_prod ? 30 : var.retention}` where
 * `var.retention` has a default) — the chosen branch is resolved via
 * `resolveValue`, so ref chains, nested ternaries, and comparison locals
 * all resolve. Compound branch expressions (function calls, arithmetic)
 * stay unresolved. Returns the chosen branch as a literal — or, when a plain
 * true/false written in the files (`outside.ts`) chose a branch that is a
 * resource reference, that branch unresolved with its `resolvedRef`, so the
 * association index links through it (2.5.0 dogfood review, fix 6). Returns
 * undefined for ANYTHING else (compound conditions, non-ternary exprs,
 * unresolvable refs) so the caller falls through to the honest unresolved
 * path — never a guess, never a false verdict.
 */
function tryEvalTernary(
  raw: string,
  scope: Scope,
  depth: number,
): NormalizedValue | undefined {
  if (!isInterpolated(raw) || depth <= 0) return undefined
  let s = raw.trim()
  if (s.startsWith('${') && s.endsWith('}')) s = s.slice(2, -1).trim()
  const qIdx = topLevelIndex(s, '?')
  if (qIdx === -1) return undefined
  const cond = s.slice(0, qIdx).trim()
  const rest = s.slice(qIdx + 1)
  const cIdx = topLevelIndex(rest, ':')
  if (cIdx === -1) return undefined
  const trueB = rest.slice(0, cIdx).trim()
  const falseB = rest.slice(cIdx + 1).trim()
  // Condition form 1: <ref> (==|!=) <scalar>  (inline compare — the original #16 path).
  const cm = /^(var|local)\.([A-Za-z0-9_-]+)\s*(==|!=)\s*(.+)$/.exec(cond)
  let chosen: string | undefined
  // Whether a plain true/false value written in the files chose the branch
  // (not a comparison, nothing that may be set from outside the files — a
  // root variable's default, here or passed into a module: `outside.ts`):
  // only then may a branch that is a resource reference stand for the whole
  // conditional.
  let chosenByWrittenBool = false
  if (cm) {
    const refKey = `${cm[1]}.${cm[2]}`
    const condScalar = parseHclScalar(cm[4]!)
    if (condScalar === undefined) return undefined
    const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
    if (refRaw === undefined) return undefined
    const refLit = toValue(refRaw)
    if (refLit.kind !== 'literal') return undefined
    const eq = refLit.value === condScalar
    chosen = (cm[3] === '==' ? eq : !eq) ? trueB : falseB
  } else {
    // Condition form 2: bare <ref> — must resolve to a boolean (directly or
    // via a comparison stored in a local; ROADMAP item 3). Non-boolean literals
    // (strings/numbers) are NOT truthy in Terraform — refuse to guess.
    const bm = /^(var|local)\.([A-Za-z0-9_-]+)$/.exec(cond)
    if (!bm) return undefined
    const refKey = `${bm[1]}.${bm[2]}`
    let bool: boolean | undefined
    // (a) scope entry is a raw interpolation string → try evaluating it as a
    //     comparison (local.is_prod = "${var.env == \"prd\"}").
    const scopeRaw = scope.get(refKey)
    if (typeof scopeRaw === 'string' && isInterpolated(scopeRaw)) {
      bool = tryEvalComparison(scopeRaw, scope, depth - 1)
    }
    // (b) fall back to resolveRaw → boolean literal (local.is_prod = true).
    if (bool === undefined) {
      const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
      if (refRaw === undefined) return undefined
      const refLit = toValue(refRaw)
      if (refLit.kind !== 'literal' || typeof refLit.value !== 'boolean')
        return undefined
      bool = refLit.value
      chosenByWrittenBool = !readsOutside(`\${${refKey}}`, scope)
    }
    chosen = bool ? trueB : falseB
  }
  const chosenScalar = parseHclScalar(chosen)
  if (chosenScalar !== undefined) {
    return { kind: 'literal', value: chosenScalar }
  }
  // Branch is a sole ref (var.x / local.y / each.z), not a scalar.
  // Resolve it through scope — the same path resolveValue uses for bare
  // refs. Compound expressions (var.x * 2, function calls) stay
  // unresolved (conservative — never a guess).
  const branchValue = resolveValue('$' + '{' + chosen + '}', scope, depth - 1)
  if (branchValue.kind === 'literal') return branchValue
  // A branch that is a resource reference: the association index links
  // through it (`resolvedRef`), as Terraform does. A comparison stays
  // undecided — `==`/`!=` here compare values as written, without the type
  // conversions Terraform applies (2.5.0 dogfood review, fix 6).
  if (
    chosenByWrittenBool &&
    branchValue.kind === 'unresolved' &&
    branchValue.resolvedRef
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
  const innerValue = resolveValue('$' + '{' + inner + '}', scope, depth - 1)
  if (innerValue.kind !== 'literal' || Array.isArray(innerValue.value))
    return undefined
  const prefix = raw.slice(0, firstOpen)
  const suffix = raw.slice(firstClose + 1)
  return {
    kind: 'literal',
    value: `${prefix}${String(innerValue.value)}${suffix}`,
  }
}

function resolveValue(raw: unknown, scope: Scope, depth = 8): NormalizedValue {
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
          return resolveValue(fieldVal, scope, depth - 1)
      }
      return { kind: 'unresolved', expr: raw }
    }
    const m = SOLE_REF.exec(raw)
    if (m) {
      const key = soleRefKey(m)
      if (depth > 0 && scope.has(key))
        return resolveValue(scope.get(key), scope, depth - 1)
      return { kind: 'unresolved', expr: raw }
    }
    // Conservative ternary eval (#16) — only the safe strict-equality form;
    // anything else returns undefined and falls through to unresolved.
    const ternary = tryEvalTernary(raw, scope, depth)
    if (ternary !== undefined) return ternary
    // Conservative string-concat eval (ROADMAP #5) — `prefix${sole_ref}suffix`
    // where the sole var/local/each ref resolves to a literal. Multi-
    // interpolation strings and compound inner exprs stay unresolved.
    const concat = tryEvalConcat(raw, scope, depth)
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

/**
 * Resolve a list of raw cidr/source-range values to `NormalizedValue[]`,
 * spreading any list-yielding result (a whole-list ref or a `concat`/`toset`/
 * `flatten` function call) into individual entries. Each raw entry may be a
 * scalar cidr, a sole ref to a list of cidrs, or a function-call string that
 * resolves to a list; resolveListExpr flattens the list-yielding cases, then
 * each element is re-resolved via `resolveValue` so inner refs (a list whose
 * own elements are refs) are followed. Used by every ingress extraction site
 * so `cidr_blocks = concat(var.pub, var.priv)` produces one NormalizedValue
 * per cidr (not a single array-valued literal).
 */
function resolveCidrList(raws: unknown[], scope: Scope): NormalizedValue[] {
  const out: NormalizedValue[] = []
  for (const raw of raws) {
    let list = typeof raw === 'string' ? resolveListExpr(raw, scope) : undefined
    if (!list) {
      const value = resolveValue(raw, scope)
      // A call behind a reference (`local.admin`, `admin = concat(…)`) is one
      // value that holds the whole list: no rule would find an address in it.
      list = listIn(value)
      if (!list) {
        out.push(value)
        continue
      }
    }
    for (const c of list) {
      const value = resolveValue(c, scope)
      // `flatten(local.lists)`: an entry can be a list again. Not known.
      out.push(
        listIn(value) ? { kind: 'unresolved', expr: String(raw) } : value,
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
 * (single-level flatten of a list-of-lists). hcl2json represents every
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
      // Single-level flatten: each element that is itself a list is spread;
      // scalar elements are kept. (Terraform's `flatten` is recursive, but a
      // single level covers the common `[var.a, var.b]` shape; deeper
      // nesting degrades honestly — never a guess at structure.)
      if (args.length !== 1) return undefined
      const arr = resolveListArg(args[0]!, scope, depth - 1)
      if (arr === undefined) return undefined
      const out: Scalar[] = []
      for (const el of arr) {
        if (Array.isArray(el)) out.push(...(el as readonly Scalar[]))
        else if (el !== null && typeof el === 'object') return undefined
        else out.push(el as Scalar)
      }
      return { kind: 'literal', value: out }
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
  // Scalar literal (quoted string / number / boolean / null).
  return parseHclScalar(s)
}

/**
 * Resolve an HCL array-literal string (`[a, b, ...]`) to a JS array, following
 * refs and nested function calls inside. Each element is resolved via
 * `resolveArgValue`; if ANY element is unresolvable the whole array degrades
 * to undefined (honest — a partial array would be a guess). Nested arrays are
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
    if (resolved === undefined) return undefined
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

/**
 * Collect `variable` defaults and `locals` from all parsed files, and which
 * resources and data sources the module declares (`unwritten.ts`).
 */
export function buildScope(roots: Hcl2JsonRoot[]): Scope {
  const scope: Scope = new Map()
  // Both shared by the copies made per instance, never copied entry by entry.
  scope.set(MEMO, new Map())
  const declarations = new Set<string>()
  scope.set(DECLARED, declarations)
  for (const root of roots) {
    for (const [kind, prefix] of [
      ['resource', ''],
      ['data', 'data.'],
    ] as const)
      for (const [type, byName] of Object.entries(asObject(root[kind])))
        for (const name of Object.keys(asObject(byName)))
          declarations.add(`${prefix}${type}.${name}`)
    for (const [name, blocks] of Object.entries(root.variable ?? {})) {
      if (name === RESERVED_UNKNOWN_VARIABLE) continue
      const b = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
      if ('default' in b) scope.set(`var.${name}`, b.default)
    }
    if (Array.isArray(root.locals)) {
      for (const block of root.locals) {
        for (const [k, v] of Object.entries(asObject(block)))
          scope.set(`local.${k}`, v)
      }
    }
  }
  return scope
}

/**
 * The tag/label map a provider block carries, accounting for provider naming:
 * AWS and Azure nest it under `default_tags { tags = … }`; GCP (google) uses
 * `default_labels { labels = … }`. hcl2json emits the nested block as an
 * array of one object. Returns the raw map (object | undefined).
 */
function providerTagMap(
  provName: string,
  block: Record<string, unknown>,
): unknown {
  const nested = provName === 'google' ? 'default_labels' : 'default_tags'
  const inner = provName === 'google' ? 'labels' : 'tags'
  const dt = block[nested]
  // hcl2json wraps a nested block as `[ { … } ]`.
  const dtObj = Array.isArray(dt) ? asObject(dt[0]) : asObject(dt)
  return dtObj[inner]
}

/**
 * Collect provider default_tags/default_labels across all parsed files in a
 * directory. Each provider's tag map is resolved through `scope`: a literal
 * map yields its keys; a sole `var.x`/`local.y` reference is followed to its
 * literal. Keys whose value is UNRESOLVABLE (no default, a function call, a
 * compound expression) are OMITTED — they are not statically proven present,
 * so claiming them could hide a real violation. Multiple provider blocks
 * contribute additively (presence is union). Returns undefined when no
 * provider declares any resolvable default tags.
 */
export function providerDefaults(
  roots: Hcl2JsonRoot[],
  scope: Scope,
): ProviderDefaults | undefined {
  const keys = new Set<string>()
  const values: Record<string, unknown> = {}
  for (const root of roots) {
    for (const [provName, blocks] of Object.entries(root.provider ?? {})) {
      for (const b of Array.isArray(blocks) ? blocks : []) {
        const map = providerTagMap(provName, asObject(b))
        const resolved = typeof map === 'string' ? resolveRaw(map, scope) : map
        if (
          !resolved ||
          typeof resolved !== 'object' ||
          Array.isArray(resolved)
        )
          continue
        for (const [k, v] of Object.entries(
          resolved as Record<string, unknown>,
        )) {
          keys.add(k)
          values[k] = v
        }
      }
    }
  }
  if (keys.size === 0) return undefined
  return { tagKeys: [...keys], tagValues: values }
}

/**
 * Merge an inherited ProviderDefaults chain (from enclosing module calls)
 * with a child dir's own provider defaults. Keys UNION (both levels guarantee
 * presence); on a key conflict the CHILD's value wins (a child provider
 * config overrides the inherited one). Returns the child if no parent, the
 * parent if no child, or undefined if neither declares defaults.
 */
export function mergeProviderDefaults(
  parent: ProviderDefaults | undefined,
  child: ProviderDefaults | undefined,
): ProviderDefaults | undefined {
  if (!parent) return child
  if (!child) return parent
  const keys = new Set([...parent.tagKeys, ...child.tagKeys])
  const values: Record<string, unknown> = { ...parent.tagValues }
  for (const k of child.tagKeys) values[k] = child.tagValues[k]
  return { tagKeys: [...keys], tagValues: values }
}

/**
 * Build a provider alias → region map from all `provider {}` blocks in the
 * parsed files. The default (no-alias) provider is keyed `""`. hcl2json emits
 * `provider: { aws: [{ region, alias? }, ...] }` — multiple blocks per
 * provider type (one per alias). Returns an empty map if no regions found.
 */
export function providerRegions(roots: Hcl2JsonRoot[]): ProviderRegionMap {
  const map: ProviderRegionMap = new Map()
  for (const root of roots) {
    for (const [, blocks] of Object.entries(root.provider ?? {})) {
      for (const b of Array.isArray(blocks) ? blocks : []) {
        const obj = asObject(b)
        const region = typeof obj.region === 'string' ? obj.region : undefined
        if (region === undefined) continue
        const alias = typeof obj.alias === 'string' ? obj.alias : ''
        // First-write wins (Terraform errors on duplicate provider configs);
        // don't overwrite an existing alias→region from an earlier file.
        if (!map.has(alias)) map.set(alias, region)
      }
    }
  }
  return map
}

/**
 * Merge an inherited region map (parent) with a child's own (child). Child's
 * aliases override parent's on conflict; parent's default (`""`) is kept
 * unless the child also declares a default. Used by `followModules` to thread
 * the root's region map into child modules.
 */
export function mergeProviderRegions(
  parent: ProviderRegionMap | undefined,
  child: ProviderRegionMap | undefined,
): ProviderRegionMap {
  const out: ProviderRegionMap = new Map(parent ?? [])
  if (child) {
    for (const [alias, region] of child) out.set(alias, region)
  }
  return out
}

/**
 * One `ingress` or `egress` block. `written` is the same block before the
 * element of a `dynamic` was put in.
 */
function mapIngressObj(
  o: unknown,
  scope: Scope,
  written: unknown = o,
): IngressRule {
  const oo = asObject(o)
  const sources = ['cidr_blocks', 'ipv6_cidr_blocks'].flatMap((name) => {
    // Only a `null` written here is "not set". For one that comes from a
    // variable or an element Terraform may take a default, which can be open.
    const own = asObject(written)[name]
    if (own === undefined || own === null) return []
    // hcl2json gives an array for a list literal, and a string for anything
    // else (`var.allowed`, `concat(...)`), which `resolveCidrList` spreads.
    const raw = oo[name]
    return Array.isArray(raw) ? (raw as unknown[]) : [raw]
  })
  return {
    fromPort: resolveValue(oo.from_port, scope),
    toPort: resolveValue(oo.to_port, scope),
    cidrBlocks: resolveCidrList(sources, scope),
  }
}

/** Inline `<name> { ... }` blocks (name is 'ingress' or 'egress'). */
function inlineBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): IngressRule[] {
  const raw = block[name]
  return Array.isArray(raw) ? raw.map((i) => mapIngressObj(i, scope)) : []
}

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
  return resolved === 0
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
    return [{ key: '?', value: undefined, unkeyed: true }]
  }
  return [{ key: '?', value: undefined, unkeyed: true }]
}

/** Substitute `<iterator>.value[.field]` references with the element value. */
function substituteValue(v: unknown, iterator: string, el: unknown): unknown {
  if (typeof v === 'string') {
    const it = escapeRegExp(iterator)
    const field = new RegExp(
      `^\\$\\{${it}\\.value\\.([A-Za-z0-9_-]+)\\}$`,
    ).exec(v)
    if (field) {
      // Own fields only: `<iterator>.value.constructor` is not a field.
      const obj = asObject(el)
      const name = field[1] as string
      return Object.hasOwn(obj, name) ? obj[name] : undefined
    }
    if (v === `\${${iterator}.value}`) return el
    return v
  }
  if (Array.isArray(v)) return v.map((x) => substituteValue(x, iterator, el))
  return v
}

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
 * `dynamic "ingress" { content { ... } }` blocks. When the `for_each`
 * collection resolves (via scope) to a concrete list/map of literals, the
 * block is EXPANDED — one ingress per element, with `<iterator>.value`
 * references substituted — so it yields a definite verdict. When the
 * collection cannot be resolved (a var without default, a `toset(...)` or
 * other function call, `each.*`), the content is kept as-is with its
 * values unresolved, correctly yielding "could not evaluate".
 */
function dynamicBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): IngressRule[] {
  const dyn = block.dynamic
  if (!dyn || typeof dyn !== 'object') return []
  const ing = (dyn as Record<string, unknown>)[name]
  if (!Array.isArray(ing)) return []

  const out: IngressRule[] = []
  for (const d of ing) {
    const dobj = asObject(d)
    const contents = Array.isArray(dobj.content) ? dobj.content : []
    const iterator = typeof dobj.iterator === 'string' ? dobj.iterator : name
    const collection = resolveRaw(dobj.for_each, scope)
    const elements = Array.isArray(collection)
      ? collection
      : collection && typeof collection === 'object'
        ? Object.values(collection)
        : undefined

    if (elements) {
      for (const el of elements)
        for (const c of contents)
          out.push(
            mapIngressObj(
              substituteIterator(asObject(c), iterator, el),
              scope,
              c,
            ),
          )
    } else {
      for (const c of contents) out.push(mapIngressObj(c, scope))
    }
  }
  return out
}

/** A standalone `aws_vpc_security_group_ingress_rule` is itself one rule. */
function ruleResourceIngress(
  block: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  const cidrs: unknown[] = []
  if (block.cidr_ipv4 !== undefined) cidrs.push(block.cidr_ipv4)
  if (block.cidr_ipv6 !== undefined) cidrs.push(block.cidr_ipv6)
  return [
    {
      fromPort: resolveValue(block.from_port, scope),
      toPort: resolveValue(block.to_port, scope),
      cidrBlocks: resolveCidrList(cidrs, scope),
    },
  ]
}

/**
 * Map a NACL rule entry to an `IngressRule` (shared by the standalone
 * `aws_network_acl_rule` resource and the inline `ingress {}` blocks on
 * `aws_network_acl` / `aws_default_network_acl`). Direction filtering is
 * done by the caller (standalone checks `egress`; inline is already inside
 * an `ingress {}` block). Filters out a literal `deny` action — a deny rule
 * is restrictive, not an opening. An absent/unresolved action includes the
 * rule honestly (might be `allow`). Handles both `action` (inline block
 * field) and `rule_action` (standalone resource field) names, and both
 * `cidr_block` + `ipv6_cidr_block` sources.
 */
function naclEntryToIngress(
  o: Record<string, unknown>,
  scope: Scope,
): IngressRule | null {
  const actionRaw = o.action ?? o.rule_action
  if (actionRaw !== undefined) {
    const a = resolveValue(actionRaw, scope)
    if (a.kind === 'literal' && a.value === 'deny') return null
  }
  const cidrs: unknown[] = []
  if (o.cidr_block !== undefined) cidrs.push(o.cidr_block)
  if (o.ipv6_cidr_block !== undefined) cidrs.push(o.ipv6_cidr_block)
  return {
    fromPort: resolveValue(o.from_port, scope),
    toPort: resolveValue(o.to_port, scope),
    cidrBlocks: resolveCidrList(cidrs, scope),
  }
}

/**
 * Map a standalone `aws_network_acl_rule` resource to ingress. Only INGRESS
 * + ALLOW rules are openings: a literal `egress = true` is outbound (skip);
 * a literal `rule_action = "deny"` is restrictive (skip). An absent or
 * unresolved `egress`/`rule_action` includes the rule honestly (the AWS
 * provider defaults `egress` to false, so absent = ingress).
 */
function naclRuleToIngress(
  block: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  const egress = resolveValue(block.egress, scope)
  if (egress.kind === 'literal' && egress.value === true) return []
  const entry = naclEntryToIngress(block, scope)
  return entry ? [entry] : []
}

/**
 * Map the inline `ingress {}` blocks on an `aws_network_acl` /
 * `aws_default_network_acl` to ingress. Direction is implied by the block
 * name (only `ingress {}` blocks are read here); each entry is still
 * filtered on `action = "allow"` via the shared `naclEntryToIngress`.
 */
function naclInlineIngress(
  block: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  const entries = Array.isArray(block.ingress) ? block.ingress : []
  const out: IngressRule[] = []
  for (const e of entries) {
    const entry = naclEntryToIngress(asObject(e), scope)
    if (entry) out.push(entry)
  }
  return out
}

/** A literal (non-interpolated) string, or undefined. */
const litStr = (v: unknown): string | undefined =>
  typeof v === 'string' && !isInterpolated(v) ? v : undefined

// Azure "any source" sentinels — all mean the public internet. Normalized
// to the CIDR the cloud-neutral `denyIngress` already recognizes.
const AZURE_ANY_SOURCE = new Set(['*', 'Internet', '0.0.0.0/0'])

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

/**
 * Map one Azure NSG rule to the cloud-neutral ingress model. Only
 * `Inbound` + `Allow` rules are ingress; a `*`/`Internet` source becomes
 * `0.0.0.0/0` so the shared `denyIngress` condition works unchanged.
 */
function azureRuleToIngress(
  o: Record<string, unknown>,
  scope: Scope,
): IngressRule[] {
  if (litStr(o.direction) !== 'Inbound' || litStr(o.access) !== 'Allow')
    return []

  const srcRaw = o.source_address_prefixes ?? o.source_address_prefix
  const sources = (Array.isArray(srcRaw) ? srcRaw : [srcRaw]).filter(
    (s) => s !== undefined,
  )
  const cidrBlocks = sources.map((s): NormalizedValue => {
    const v = resolveValue(s, scope)
    return v.kind === 'literal' &&
      typeof v.value === 'string' &&
      AZURE_ANY_SOURCE.has(v.value)
      ? { kind: 'literal', value: '0.0.0.0/0' }
      : v
  })

  const portRaw = o.destination_port_ranges ?? o.destination_port_range
  const ports = Array.isArray(portRaw) ? portRaw : [portRaw]
  return ports.map((p): IngressRule => {
    const s = litStr(p)
    const pair = s !== undefined ? parsePortRange(s) : undefined
    if (pair)
      return {
        fromPort: { kind: 'literal', value: pair.from },
        toPort: { kind: 'literal', value: pair.to },
        cidrBlocks,
      }
    const un = resolveValue(p, scope)
    return { fromPort: un, toPort: un, cidrBlocks }
  })
}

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
  const direction = litStr(block.direction) ?? 'INGRESS'
  if (direction !== 'INGRESS') return []

  const srcRaw = Array.isArray(block.source_ranges) ? block.source_ranges : []
  const cidrBlocks = resolveCidrList(srcRaw, scope)

  const allows = Array.isArray(block.allow) ? block.allow : []
  const out: IngressRule[] = []
  for (const a of allows) {
    const ao = asObject(a)
    const ports = Array.isArray(ao.ports) ? ao.ports : []
    if (ports.length === 0) {
      out.push({
        fromPort: { kind: 'literal', value: 0 },
        toPort: { kind: 'literal', value: 65535 },
        cidrBlocks,
      })
      continue
    }
    for (const p of ports) {
      const s = litStr(p)
      const pair = s !== undefined ? parsePortRange(s) : undefined
      if (pair)
        out.push({
          fromPort: { kind: 'literal', value: pair.from },
          toPort: { kind: 'literal', value: pair.to },
          cidrBlocks,
        })
      else {
        const un = resolveValue(p, scope)
        out.push({ fromPort: un, toPort: un, cidrBlocks })
      }
    }
  }
  return out
}

function ingressFor(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): IngressRule[] {
  if (!block) return []
  if (type === AwsResource.VpcSecurityGroupIngressRule)
    return ruleResourceIngress(block, scope)
  if (type === AwsResource.SecurityGroupRule) {
    // The legacy standalone rule handles BOTH ingress and egress via
    // `type = "ingress" | "egress"`. Only map ingress rules (egress is
    // outbound — a separate surface, not covered by denyIngress).
    const t = resolveValue(block.type, scope)
    if (t.kind === 'literal' && t.value === 'egress') return []
    // Field names differ from the modern rule: `cidr_blocks` /
    // `ipv6_cidr_blocks` (lists), not `cidr_ipv4` / `cidr_ipv6` (scalars).
    const cidrs: unknown[] = []
    if (Array.isArray(block.cidr_blocks)) cidrs.push(...block.cidr_blocks)
    if (Array.isArray(block.ipv6_cidr_blocks))
      cidrs.push(...block.ipv6_cidr_blocks)
    return [
      {
        fromPort: resolveValue(block.from_port, scope),
        toPort: resolveValue(block.to_port, scope),
        cidrBlocks: resolveCidrList(cidrs, scope),
      },
    ]
  }
  if (type === AwsResource.NetworkAclRule)
    return naclRuleToIngress(block, scope)
  if (type === AwsResource.NetworkAcl || type === AwsResource.DefaultNetworkAcl)
    return naclInlineIngress(block, scope)
  if (type === AzureResource.NetworkSecurityRule)
    return azureRuleToIngress(block, scope)
  if (type === AzureResource.NetworkSecurityGroup) {
    const rules = Array.isArray(block.security_rule) ? block.security_rule : []
    return rules.flatMap((r) => azureRuleToIngress(asObject(r), scope))
  }
  if (type === GcpResource.ComputeFirewall)
    return gcpFirewallToIngress(block, scope)
  return [
    ...inlineBlocks(block, 'ingress', scope),
    ...dynamicBlocks(block, 'ingress', scope),
  ]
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
    return ruleResourceIngress(block, scope)
  return [
    ...inlineBlocks(block, 'egress', scope),
    ...dynamicBlocks(block, 'egress', scope),
  ]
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
 * The tag/map field a resource uses to carry its taxonomy: GCP resources
 * expose `labels`; AWS and Azure use `tags`. Used by tagsOf/environmentOf so
 * a GCP resource's labels feed `mustHaveTags` and environment scoping the same
 * way an AWS `tags` map does.
 */
const tagField = (type: string): string =>
  type.startsWith('google_') ? 'labels' : 'tags'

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
  const r = tagKeys(block?.[tagField(type)], scope)
  const pdKeys = pd?.tagKeys ?? []
  if (r === null) {
    // Resource tags unresolvable — but provider defaults may still supply
    // the required key(s). Upgrade to `partial` with the proven-present
    // provider keys (absence is NOT provable → honest degradation preserved).
    return pdKeys.length > 0
      ? { kind: 'partial', keys: pdKeys }
      : { kind: 'unresolved' }
  }
  const keys = pdKeys.length > 0 ? [...new Set([...r.keys, ...pdKeys])] : r.keys
  if (r.complete) return { kind: 'resolved', keys }
  return r.unknownPrefixes === undefined
    ? { kind: 'partial', keys }
    : { kind: 'partial', keys, unknownPrefixes: r.unknownPrefixes }
}

/**
 * Resolved value of the `environment` tag (for rule scoping), if present.
 * Precedence: the resource's own `environment` tag wins; otherwise fall back
 * to the provider `default_tags`/`default_labels` value for `environment`
 * (a resource with no tags but a provider-level `environment = "prod"` is
 * still scoping-correct). `environmentOverride` (a root's declared
 * environment) is applied by the caller and wins over both.
 */
function environmentOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
  pd?: ProviderDefaults,
): NormalizedValue | undefined {
  const t = block?.[tagField(type)]
  if (t && typeof t === 'object' && !Array.isArray(t)) {
    const env = (t as Record<string, unknown>).environment
    if (env !== undefined) return resolveValue(env, scope)
  }
  // Fall back to the provider default for `environment`, if any.
  const pdEnv = pd?.tagValues.environment
  return pdEnv === undefined ? undefined : resolveValue(pdEnv, scope)
}

// Blocks handled elsewhere (ingress/egress) or as tags — not attributes.
// Blocks handled elsewhere (ingress/egress) or as tags — not attributes.
// NOTE: `dynamic` is NOT here — it is expanded by `expandDynamicInto` inside
// `collect` (for any named block EXCEPT the ones in this set, which have
// dedicated extractors: ingress/egress → `dynamicBlocks`/`inlineBlocks`,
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

interface Extracted {
  attributes: Record<string, NormalizedValue>
  lists: Record<string, ListInfo>
  blocks: string[]
  /** Dynamic blocks whose `for_each` is unresolvable — presence unknown. */
  conditionalBlocks: string[]
}

/**
 * Expand `dynamic "<name>" { for_each = … content { … } }` blocks into
 * attributes, for any named block EXCEPT ingress/egress/tags (those have
 * dedicated extractors — `dynamicBlocks` produces IngressRules, `tagsOf`
 * reads the tags map; expanding them here would duplicate). When the
 * `for_each` collection resolves (via scope) to a concrete list/map of
 * literals, the content is EXPANDED — one copy per element, with
 * `<iterator>.value` references substituted — so it yields definite attribute
 * values. When the collection is UNRESOLVABLE (a var without default, a
 * `toset(...)`/function call), the content is kept once as-is with its values
 * unresolved, correctly yielding "could not evaluate" (matching the
 * ingress/egress dynamic-block behavior). The block path is recorded so
 * `mustHaveBlock`/`denyBlockPresence` see the (dynamically-generated) block.
 */
function expandDynamicInto(
  prefix: string,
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
    const blockPrefix = prefix ? `${prefix}.${name}` : name
    for (const entry of Array.isArray(entries) ? entries : []) {
      const dobj = asObject(entry)
      const contents = Array.isArray(dobj.content) ? dobj.content : []
      if (contents.length === 0) continue
      const iterator = typeof dobj.iterator === 'string' ? dobj.iterator : name
      const collection = resolveRaw(dobj.for_each, scope)
      const elements = Array.isArray(collection)
        ? collection
        : collection && typeof collection === 'object'
          ? Object.values(collection)
          : undefined
      // Block-presence semantics depend on whether the for_each resolves:
      //  - non-empty  → block IS created (record in `blocks` — definite).
      //  - empty `[]` → block is NOT created (do NOT record — definite absence;
      //    was a false-positive source for denyBlockPresence when recorded).
      //  - unresolvable → block MAY be created (record in `conditionalBlocks`
      //    so mustHaveBlock/denyBlockPresence degrade to could-not-evaluate).
      if (elements && elements.length > 0) {
        out.blocks.push(blockPrefix)
        for (const el of elements)
          for (const c of contents)
            collect(
              blockPrefix,
              substituteIterator(asObject(c), iterator, el),
              scope,
              out,
            )
      } else if (elements) {
        // elements is [] → empty resolved collection → block absent. Do nothing.
      } else {
        // Unresolvable for_each → block presence unknown.
        out.conditionalBlocks.push(blockPrefix)
        for (const c of contents) collect(blockPrefix, asObject(c), scope, out)
      }
    }
  }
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
/**
 * Collect a (possibly repeated) nested block: hcl2json represents N repeated
 * `<name> {}` blocks as an array of N block objects. Every block is collected
 * — a key that appears in only ONE block stays a scalar attribute (backward-
 * compatible with single-block rules), while a key that recurs across multiple
 * blocks is aggregated into `lists` so no block's value is lost (the BigQuery
 * multi-`access{}` case: a public grant in a later block was previously
 * dropped when the flattener took only v[0]).
 */
function collectNestedBlocks(
  key: string,
  blocks: readonly Record<string, unknown>[],
  scope: Scope,
  out: Extracted,
): void {
  if (blocks.length === 1) {
    collect(key, blocks[0]!, scope, out)
    return
  }
  // Multi-block: collect each into a temp, then merge. A key seen in multiple
  // temps → lists (aggregated, order preserved); a key in one temp → scalar.
  const temps: Extracted[] = blocks.map((b) => {
    const t: Extracted = {
      attributes: {},
      lists: {},
      blocks: [],
      conditionalBlocks: [],
    }
    collect(key, b, scope, t)
    return t
  })
  const occurrences = new Map<string, NormalizedValue[]>()
  for (const t of temps) {
    for (const [k, v] of Object.entries(t.attributes)) {
      const arr = occurrences.get(k)
      if (arr) arr.push(v)
      else occurrences.set(k, [v])
    }
  }
  for (const [k, arr] of occurrences) {
    if (arr.length === 1) out.attributes[k] = arr[0]!
    else out.lists[k] = { kind: 'resolved', items: arr }
  }
  // Lists/blocks inside repeated blocks are rare; last-wins / dedupe is fine.
  for (const t of temps) {
    for (const [k, l] of Object.entries(t.lists)) out.lists[k] = l
    for (const b of t.blocks) if (!out.blocks.includes(b)) out.blocks.push(b)
  }
}

/** A resource attribute's value, marked when it is shown not written (`unwritten.ts`). */
function attributeValue(raw: unknown, scope: Scope): NormalizedValue {
  const v = resolveValue(raw, scope)
  return v.kind === 'unresolved' && isUnwritten(raw, scope)
    ? { ...v, notWritten: true }
    : v
}

function collect(
  prefix: string,
  obj: Record<string, unknown>,
  scope: Scope,
  out: Extracted,
): void {
  for (const [k, v] of Object.entries(obj)) {
    if (v === null) continue
    // `dynamic` may appear at ANY nesting depth (e.g. a `dynamic` inside a
    // `network_interface` block), so handle it before the prefix-guarded skip.
    if (k === 'dynamic') {
      expandDynamicInto(prefix, v, scope, out)
      continue
    }
    if (prefix === '' && (NON_ATTR_BLOCKS.has(k) || RESOURCE_META.has(k)))
      continue
    const key = prefix ? `${prefix}.${k}` : k
    if (isNestedBlock(v)) {
      out.blocks.push(key) // record the block path (even if empty)
      collectNestedBlocks(key, v, scope, out)
    } else if (Array.isArray(v)) {
      out.lists[key] = {
        kind: 'resolved',
        items: v.map((x) => attributeValue(x, scope)),
      }
    } else if (typeof v !== 'object') {
      // A scalar-typed raw value (string/number/boolean). Usually resolves to
      // a scalar literal. BUT a function-call string (`'${concat(...)}'` etc.)
      // may resolve to a list literal — and that MUST route to `lists`, not
      // `attributes`, so the engine's scalar-attribute evaluators never see an
      // array where they expect a scalar (Phase 0 routing contract). An
      // unresolvable function call stays an `unresolved` NormalizedValue in
      // attributes (honest — not a known list, not a known scalar).
      const resolved = attributeValue(v, scope)
      if (resolved.kind === 'literal' && Array.isArray(resolved.value)) {
        out.lists[key] = {
          kind: 'resolved',
          items: (resolved.value as readonly Scalar[]).map((x) => ({
            kind: 'literal',
            value: x,
          })),
        }
      } else {
        out.attributes[key] = resolved
      }
    }
  }
}

function extractAttrs(
  block: Record<string, unknown> | undefined,
  scope: Scope,
): Extracted {
  const out: Extracted = {
    attributes: {},
    lists: {},
    blocks: [],
    conditionalBlocks: [],
  }
  if (block) collect('', block, scope, out)
  return out
}

const toStrList = (v: unknown): string[] => {
  if (typeof v === 'string') return [v]
  if (Array.isArray(v))
    return v.filter((x): x is string => typeof x === 'string')
  return []
}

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
 * Find the matching closing bracket for an opening `{`/`[`/`(` at position
 * `open`, tracking nesting and quotes. Returns the index of the matching
 * close, or -1 if unbalanced.
 */
function matchBracket(s: string, open: number): number {
  const openCh = s[open]
  const closeCh = openCh === '{' ? '}' : openCh === '[' ? ']' : ')'
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote && s[i - 1] !== '\\') quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === openCh) depth++
    else if (c === closeCh) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Parse a quoted HCL string literal (double or single quotes). Handles `\"`
 * / `\\` escapes. If the string contains a `${...}` interpolation:
 *  - non-lenient (default): returns UNRESOLVED (the value is not statically
 *    knowable — used by `policyOf` where exact values matter, e.g. `Action: "*"`).
 *  - lenient: keeps the `${...}` in the output string (used by `containersOf`
 *    where we need to distinguish literal vs reference env var values without
 *    degrading the whole container_definitions to could-not-evaluate).
 */
function parseHclString(
  s: string,
  lenient = false,
): string | typeof UNRESOLVED {
  const quote = s[0]
  if (quote !== '"' && quote !== "'") return UNRESOLVED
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
    if (c === '$' && s[i + 1] === '{') {
      if (!lenient) return UNRESOLVED
      // In lenient mode, keep ${...} in the string so the caller can
      // detect it via isInterpolated() and treat it as a reference.
    }
    out += c
  }
  return UNRESOLVED // unterminated
}

/**
 * Recursively parse an HCL literal expression (the inner argument of
 * `jsonencode(...)`) into a JS value. Handles:
 *  - quoted strings (with escapes; interpolated strings → UNRESOLVED in
 *    non-lenient mode, kept as-is in lenient mode)
 *  - object literals `{ k = v, ... }` (comma or newline separated)
 *  - array literals `[ ... ]` (comma or newline separated)
 *  - booleans (`true`/`false`), `null`, numbers
 *  - bare identifiers / function calls / refs → UNRESOLVED
 * Returns UNRESOLVED if any value (at any depth) is not statically knowable,
 * so the caller degrades the whole policy/containers to could-not-evaluate
 * rather than guessing. In lenient mode, interpolated strings are kept
 * (not UNRESOLVED) so `containersOf` can extract env vars from mixed
 * literal/reference configs without degrading the whole thing.
 */
function parseHclValue(
  inner: string,
  lenient = false,
): unknown | typeof UNRESOLVED {
  const s = inner.trim()
  if (s.length === 0) return UNRESOLVED

  // Quoted string
  if (s[0] === '"' || s[0] === "'") {
    const v = parseHclString(s, lenient)
    return v === UNRESOLVED ? UNRESOLVED : v
  }

  // Object literal
  if (s[0] === '{') {
    const close = matchBracket(s, 0)
    if (close === -1) return UNRESOLVED
    const body = s.slice(1, close)
    const obj: Record<string, unknown> = {}
    for (const entry of splitTopLevelEntries(body)) {
      const kv = splitKeyVal(entry)
      if (!kv) return UNRESOLVED
      const v = parseHclValue(kv.val, lenient)
      if (v === UNRESOLVED) return UNRESOLVED
      obj[kv.key] = v
    }
    return obj
  }

  // Array literal
  if (s[0] === '[') {
    const close = matchBracket(s, 0)
    if (close === -1) return UNRESOLVED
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
 * Extract the inner HCL expression from a `${jsonencode(<expr>)}` string.
 * Returns null if the string is not a jsonencode call (e.g. a bare `${var.x}`
 * or `${merge(...)}`). Handles multi-line input (hcl2json preserves newlines
 * inside the `${...}` wrapper) by matching balanced `()` after stripping the
 * outer `${...}` wrapper.
 */
function jsonencodeInner(raw: string): string | null {
  // Strip the ${...} wrapper if present (hcl2json wraps function calls).
  const stripped = raw.replace(/^\$\{/, '').replace(/\}$/, '')
  const m = /^jsonencode\s*\(/.exec(stripped)
  if (!m) return null
  let depth = 0
  const start = m[0].length
  for (let i = start; i < stripped.length; i++) {
    const c = stripped[i]
    if (c === '(') depth++
    else if (c === ')') {
      if (depth === 0) return stripped.slice(start, i).trim()
      depth--
    }
  }
  return null
}

/**
 * Extract the `Principal` field from a parsed statement — all string values
 * flattened into a list (a bare `"*"` → `["*"]`; `{ "AWS": "*" }` → `["*"]`;
 * `{ "AWS": ["arn:...", "*"] }` → `["arn:...", "*"]`). Empty `[]` when absent.
 */
function principalOf(so: Record<string, unknown>): string[] {
  const p = so.Principal
  if (typeof p === 'string') return [p]
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    const out: string[] = []
    for (const v of Object.values(p as Record<string, unknown>))
      out.push(...toStrList(v))
    return out
  }
  return []
}

/** Extract a `Condition` block from a parsed statement object. */
function conditionsOf(
  so: Record<string, unknown>,
): Record<string, Record<string, string[]>> {
  const cond = so.Condition
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return {}
  const out: Record<string, Record<string, string[]>> = {}
  for (const [op, val] of Object.entries(cond as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const opMap: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>))
      opMap[k] = toStrList(v)
    out[op] = opMap
  }
  return out
}

/**
 * Map a `data "aws_iam_policy_document" "x" {}` block's `statement {}`
 * nested blocks into a `PolicyInfo`. hcl2json emits `statement` as an array
 * of objects whose field names differ from the JSON-policy form
 * (`effect`/`actions`/`resources`/`not_actions`/`principals`/`condition`
 * — lowercase, snake_case) and whose `principals`/`condition` shapes are
 * the Terraform data-source form (`{ type, identifiers }` and
 * `{ test, variable, values }` respectively), not the JSON form. Returns
 * undefined when there are no statement blocks (so a non-policy resource
 * is unaffected).
 */
function policyFromStatements(
  block: Record<string, unknown> | undefined,
): PolicyInfo | undefined {
  const stmts = block?.statement
  if (!Array.isArray(stmts) || stmts.length === 0) return undefined
  const statements = stmts.map((s) => {
    const so = asObject(s)
    // Principals: the data-source form is `principals { type = "AWS";
    // identifiers = [...] }` (a nested block). hcl2json wraps it as
    // `[{ type, identifiers }]`; flatten identifiers across all entries.
    const principals: string[] = []
    const pRaw = so.principals
    if (Array.isArray(pRaw)) {
      for (const entry of pRaw) {
        const eo = asObject(entry)
        principals.push(...toStrList(eo.identifiers))
      }
    }
    // Condition: the data-source form is `condition { test = "IpAddress";
    // variable = "aws:SourceIp"; values = [...] }` (a nested block) —
    // reshape to the JSON-form operator→key→[values] the engine expects.
    const conditions: Record<string, Record<string, string[]>> = {}
    const cRaw = so.condition
    if (Array.isArray(cRaw)) {
      for (const entry of cRaw) {
        const eo = asObject(entry)
        const op = typeof eo.test === 'string' ? eo.test : ''
        const variable = typeof eo.variable === 'string' ? eo.variable : ''
        const values = toStrList(eo.values)
        if (op && variable) {
          const opMap = conditions[op] ?? {}
          opMap[variable] = values
          conditions[op] = opMap
        }
      }
    }
    return {
      effect: typeof so.effect === 'string' ? so.effect : '',
      actions: toStrList(so.actions),
      resources: toStrList(so.resources),
      notActions: toStrList(so.not_actions),
      principals,
      conditions,
    }
  })
  return { kind: 'parsed', statements }
}

/**
 * A sole `${data.aws_iam_policy_document.<name>.json}` reference — the
 * idiomatic Terraform pattern for composing an IAM policy from a data
 * source. Captured so `policyOf` can resolve it through the cross-file
 * `dataPolicies` index built by `buildDataPolicies`.
 */
const DATA_POLICY_REF =
  /^\$\{data\.aws_iam_policy_document\.([A-Za-z0-9_-]+)\.json\}$/

/**
 * A sole `${module.<label>.<output>}` reference — a policy JSON a followed
 * child module exposes via an `output`. Resolved through the
 * `moduleOutputPolicies` index built by `followModules` (keyed
 * `<label>.<output>` → PolicyInfo).
 */
const MODULE_POLICY_REF = /^\$\{module\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\}$/

/**
 * Build the cross-file index of `data.aws_iam_policy_document` policies:
 * data-source name → parsed `PolicyInfo`. Built once per directory (mirrors
 * `buildScope` / `providerDefaults` / `providerRegions`) and threaded into
 * `normalize` so a consuming resource's `policy = data.aws_iam_policy_document
 * .x.json` resolves to the data source's parsed statements at normalize
 * time. Data sources whose statements cannot be parsed are omitted (the
 * consuming ref then degrades to unresolved → could-not-evaluate).
 */
export function buildDataPolicies(
  roots: Hcl2JsonRoot[],
): Map<string, PolicyInfo> {
  const idx = new Map<string, PolicyInfo>()
  for (const root of roots) {
    const byName = root.data?.aws_iam_policy_document
    if (!byName) continue
    for (const [name, blocks] of Object.entries(byName)) {
      const block = (Array.isArray(blocks) ? blocks[0] : blocks) as
        Record<string, unknown> | undefined
      const p = policyFromStatements(block)
      if (p?.kind === 'parsed') idx.set(name, p)
    }
  }
  return idx
}

/**
 * Build the cross-level index of `<moduleLabel>.<outputName>` → parsed
 * `PolicyInfo`, for a followed child module's `output`s whose value is a sole
 * `data.aws_iam_policy_document.<name>.json` reference. Lets a PARENT
 * resource's `policy = module.<label>.<output>` resolve to the child's
 * composed policy. Built per direct module call in `followModules` (the
 * child's own `childDataPolicies` index resolves the data-source ref).
 *
 * Scope: DIRECT child outputs only. A passthrough output
 * (`output x = module.inner.y`) does NOT resolve here (would need nested
 * reordering) — it degrades to unresolved → could-not-evaluate, honestly.
 */
export function buildModuleOutputPolicies(
  roots: Hcl2JsonRoot[],
  childDataPolicies: Map<string, PolicyInfo>,
  label: string,
  /** Index of `<grandchildLabel>.<output>` → PolicyInfo for the child's OWN
   *  followed sub-modules (built by the recursive `followModules` call BEFORE
   *  this). Lets a passthrough output (`output x = module.inner.y`) resolve
   *  transitively — the child re-exports a nested module's policy. */
  grandchildPolicies?: Map<string, PolicyInfo>,
): Map<string, PolicyInfo> {
  const idx = new Map<string, PolicyInfo>()
  for (const root of roots) {
    const outs = root.output
    if (!outs) continue
    for (const [outName, blocks] of Object.entries(outs)) {
      const block = (Array.isArray(blocks) ? blocks[0] : blocks) as
        Record<string, unknown> | undefined
      const value = block?.value
      if (typeof value !== 'string') continue
      // Base case: the output IS a data-source policy ref.
      const dm = DATA_POLICY_REF.exec(value)
      if (dm) {
        const dp = childDataPolicies.get(dm[1]!)
        if (dp?.kind === 'parsed') idx.set(`${label}.${outName}`, dp)
        continue
      }
      // Recursive case: a passthrough — the output re-exports a NESTED
      // module's policy output (`output x = module.inner.y`).
      if (grandchildPolicies) {
        const mm = MODULE_POLICY_REF.exec(value)
        if (mm) {
          const gp = grandchildPolicies.get(`${mm[1]!}.${mm[2]!}`)
          if (gp) idx.set(`${label}.${outName}`, gp)
        }
      }
    }
  }
  return idx
}

/**
 * Parse an IAM `policy` argument. A literal JSON document (heredoc/inline
 * string) OR a `jsonencode(<HCL literal>)` expression is parsed into
 * statements; a `jsonencode(var.x)` / `local.x` / bare variable, or malformed
 * input, is `unresolved` (=> "could not evaluate"). A
 * `data.aws_iam_policy_document.<name>.json` reference resolves through the
 * cross-file `dataPolicies` index (built by `buildDataPolicies`). For a
 * `data.aws_iam_policy_document` block itself, the `statement {}` nested
 * blocks are parsed via `policyFromStatements` (the data-source form).
 */
function policyOf(
  block: Record<string, unknown> | undefined,
  dataPolicies?: Map<string, PolicyInfo>,
  moduleOutputPolicies?: Map<string, PolicyInfo>,
): PolicyInfo | undefined {
  const raw = block?.policy
  if (typeof raw !== 'string') {
    // No inline `policy = …` attr — fall back to the data-source
    // `statement {}` form (only present on data.aws_iam_policy_document).
    return policyFromStatements(block)
  }

  // A data-source ref (`policy = data.aws_iam_policy_document.x.json`) —
  // resolve through the cross-file index when available.
  if (dataPolicies && isInterpolated(raw)) {
    const m = DATA_POLICY_REF.exec(raw)
    if (m) {
      const dp = dataPolicies.get(m[1]!)
      if (dp) return dp
      // Ref to a data source not in the index (absent, or its statements
      // did not parse) — honestly unresolved.
      return { kind: 'unresolved' }
    }
  }

  // A module-output ref (`policy = module.m.policy_json`) — resolve through
  // the moduleOutputPolicies index when available. Only DIRECT child outputs
  // resolve (a passthrough `module.outer` re-exporting `module.inner`'s output
  // degrades to unresolved — honest, documented gap).
  if (moduleOutputPolicies && isInterpolated(raw)) {
    const mm = MODULE_POLICY_REF.exec(raw)
    if (mm) {
      const mp = moduleOutputPolicies.get(`${mm[1]!}.${mm[2]!}`)
      if (mp) return mp
      return { kind: 'unresolved' }
    }
  }

  let doc: unknown
  if (isInterpolated(raw)) {
    // Try jsonencode(<HCL literal>); fall back to unresolved for var/local/other.
    const inner = jsonencodeInner(raw)
    if (inner === null) return { kind: 'unresolved' }
    const parsed = parseHclValue(inner)
    if (parsed === UNRESOLVED) return { kind: 'unresolved' }
    doc = parsed
  } else {
    // Literal JSON (heredoc / inline string).
    try {
      doc = JSON.parse(raw)
    } catch {
      return { kind: 'unresolved' }
    }
  }

  const stmtRaw = asObject(doc).Statement
  const list = Array.isArray(stmtRaw) ? stmtRaw : stmtRaw ? [stmtRaw] : []
  const statements = list.map((s) => {
    const so = asObject(s)
    return {
      effect: typeof so.Effect === 'string' ? so.Effect : '',
      actions: toStrList(so.Action),
      resources: toStrList(so.Resource),
      notActions: toStrList(so.NotAction),
      principals: principalOf(so),
      conditions: conditionsOf(so),
    }
  })
  return { kind: 'parsed', statements }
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
 * The map object at a dotted path inside a block, or null if absent / not a
 * literal map. Handles two hcl2json shapes: a top-level map attribute
 * (`app_settings = { ... }` → `{ app_settings: {KEY:...} }`, object) and a
 * nested-block-then-map path (`environment { variables = {...} }` →
 * `{ environment: [{ variables: {KEY:...} }] }`, array[1] of object). A
 * whole-map reference (`= var.x`) shows up as an interpolated string and is
 * NOT a literal map → the caller treats it as unresolved.
 */
function mapAt(
  block: Record<string, unknown>,
  path: string[],
): Record<string, unknown> | null {
  let cur: unknown = block
  for (const seg of path) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      const obj = cur as Record<string, unknown>
      const v = obj[seg]
      // Nested block: array of one object — descend into it.
      if (isNestedBlock(v)) cur = v[0]
      else cur = v
    } else return null
  }
  if (cur && typeof cur === 'object' && !Array.isArray(cur))
    return cur as Record<string, unknown>
  return null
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
 */
function envVarsOf(
  type: string,
  block: Record<string, unknown> | undefined,
  scope: Scope,
): EnvVarsInfo | undefined {
  let path: string[] | null = null
  if (type === AwsResource.LambdaFunction) path = ['environment', 'variables']
  else if (
    type === AzureResource.LinuxFunctionApp ||
    type === AzureResource.WindowsFunctionApp ||
    type === AzureResource.FunctionApp
  )
    path = ['app_settings']
  else if (type === GcpResource.Cloudfunctions2Function)
    path = ['service_config', 'environment_variables']
  if (!path || !block) return undefined

  // A whole-map reference (e.g. `app_settings = var.settings`) appears as an
  // interpolated string at the top-level segment, not a literal map.
  const top = block[path[0]!]
  if (typeof top === 'string' && isInterpolated(top))
    return { kind: 'unresolved' }

  const map = mapAt(block, path)
  if (map === null) return undefined // no env-var map declared → rule passes
  const vars: EnvVar[] = []
  for (const [name, raw] of Object.entries(map)) {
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
 * undefined for the default provider. hcl2json emits the value as
 * `${aws.dr}` (interpolated) — strip the wrapper and take the segment after
 * the dot. A bare `aws` (no dot) is the default provider → undefined.
 */
function providerAliasOf(
  block: Record<string, unknown> | undefined,
): string | undefined {
  const p = block?.provider
  if (typeof p !== 'string') return undefined
  const s = p.replace(/^\$\{|\}$/g, '').trim()
  const dot = s.indexOf('.')
  return dot === -1 ? undefined : s.slice(dot + 1)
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
): NormalizedResource {
  const extracted = extractAttrs(block, scope)
  return {
    type: type as AnyResource,
    name,
    file,
    line,
    instanceKey,
    providerAlias,
    providerRegion,
    ingress: ingressFor(type, block, scope),
    egress: egressFor(type, block, scope),
    tags: tagsOf(type, block, scope, pd),
    attributes: extracted.attributes,
    lists: extracted.lists,
    blocks: extracted.blocks,
    conditionalBlocks: extracted.conditionalBlocks.length
      ? extracted.conditionalBlocks
      : undefined,
    policy: policyOf(block, dataPolicies, moduleOutputPolicies),
    containers: containersOf(block),
    envVars: envVarsOf(type, block, scope),
    provisioners: provisionersOf(block),
    // Precedence: a root's declared environment wins over the resource's
    // own tag, which wins over the provider default (environmentOf).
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
  /** A map of provider alias → region string (from `provider {}` blocks).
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
   *  for child-module `output`s whose value bottoms out at a
   *  `data.aws_iam_policy_document.<name>.json`. Lets a PARENT resource's
   *  `policy = module.m.policy_json` resolve to the child's parsed statements.
   *  Built by `followModules` (direct-child outputs only). */
  moduleOutputPolicies?: Map<string, PolicyInfo>,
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

  // Resolve a resource's provider region from its alias (or the default
  // provider if no explicit alias) using the region map. Returns a
  // NormalizedValue: a literal region string, or undefined if no region
  // is declared (the provider block has no `region` — degrades honestly).
  const regionFor = (
    alias: string | undefined,
  ): NormalizedValue | undefined => {
    if (!regionMap || regionMap.size === 0) return undefined
    const region = regionMap.get(alias ?? '')
    return region !== undefined ? { kind: 'literal', value: region } : undefined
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
          // Resolve count: a literal number (`count = 3`) directly; a
          // var/local ref (`count = var.n`) via resolveRaw. count = 0 was
          // already skipped above, so a resolved count > 0 expands.
          const countVal =
            typeof countRaw === 'number'
              ? countRaw
              : resolveRaw(countRaw, scope)
          if (typeof countVal === 'number' && countVal > 0) {
            for (let i = 0; i < countVal; i++) {
              // Per-instance scope: copy so count.index is isolated (do NOT
              // mutate the shared scope). instanceKey = the index string.
              const instScope = new Map(scope)
              instScope.set('count.index', i)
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
                  regionFor(aliasFor(type, block)),
                  dataPolicies,
                  moduleOutputPolicies,
                ),
              )
            }
            continue
          }
          // count unresolvable (var.x ?: N, a compound expr) → fall through
          // to a single instance, honestly (count.index refs degrade to CNE).
        }
        out.push(
          normalizeOne(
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
            regionFor(aliasFor(type, block)),
            dataPolicies,
            moduleOutputPolicies,
          ),
        )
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
      for (const el of elements) {
        // Per-instance scope: copy the caller's scope so each.* bindings are
        // isolated to this instance (do NOT mutate the shared scope).
        // An UNRESOLVABLE for_each (`unkeyed`) → follow once with no each.*
        // and no instanceKey (one instance, honest). The binding is REMOVED,
        // not just left unset: inside a for_each'd module the scope carries
        // the module call's element, and this block's `each.*` is its own
        // (unknown) element, never the call's (E1). Decided by the marker,
        // never the key text — a real key `""` or `"?"` is still an element.
        const instScope = el.unkeyed ? withoutIteration(scope) : new Map(scope)
        if (!el.unkeyed) {
          instScope.set('each.value', el.value)
          instScope.set('each.key', el.key)
        }
        // An unknown element is no written one either.
        instScope.set(ELEMENT_FROM_OUTSIDE, el.unkeyed || fromOutside)
        const instanceKey = el.unkeyed ? undefined : el.key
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
            instanceKey,
            aliasFor(type, block),
            regionFor(aliasFor(type, block)),
            dataPolicies,
            moduleOutputPolicies,
          ),
        )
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
        block?.for_each !== undefined ? withoutIteration(scope) : scope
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
          regionFor(aliasFor(dataType, block)),
          dataPolicies,
          moduleOutputPolicies,
        ),
      )
    }
  }

  return out
}

/**
 * Normalize top-level `output` blocks. hcl2json: `output: { <name>: [{ value,
 * sensitive? }] }`. `value` is kept as a NormalizedValue (a literal or an
 * unresolved ref, expr preserved for secret-attr matching). `sensitive` is a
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
    // at the resource-ref expr (the engine's secret matcher sees the real
    // attr, not the indirection). Compound / resource refs keep their expr.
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
