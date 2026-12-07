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
  Candidates,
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
  NormalizedTerraformSettings,
  NormalizedBackend,
} from './model'
import {
  constantInCaller,
  importsOf,
  markOwnIteration,
  originIn,
  provenanceOf,
  writtenByCall,
  type Provenance,
} from './imports'
import {
  asTemplateText,
  bracketAt,
  codeMask,
  expressionTokens,
  interpolates,
  isTextHeredoc,
  literalText,
  quotedString,
  quotedTemplate,
  interpolationBodies,
  readOnce,
  readTemplate,
  referenceTokens,
  unreadTemplate,
  wholeInterpolation,
  type Tokens,
} from './template'
import {
  boolOfText,
  decimalText,
  isDecimalText,
  looksNumeric,
  literalNumber,
  numberOfText,
  printsAsTerraform,
  sameDecimal,
} from './scalar'
import { keptIn, treeAt, typeTree, type Step, type TypeTree } from './type-tree'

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

/**
 * Whether a raw string holds a live `${…}` — a reference or expression, not a
 * hardcoded value (an escaped `$${` is text). NOT whether it is a value: a
 * `%{…}` directive has no `${` and is not one either. Where a string is taken
 * AS a value, use `literalText` (template.ts) instead.
 */
const isInterpolated = interpolates

const asObject = (o: unknown): Record<string, unknown> =>
  o && typeof o === 'object' ? (o as Record<string, unknown>) : {}

// A live `${` only: `$${…}` is read as the escape (template.ts — hcl2json
// also renders the rare `${"$"}${…}` that way).
const RESOURCE_REF_AT_BOTTOM =
  /(?<!\$)\$\{\s*([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)/
/** The legacy index right after a ref's name: `aws_s3_bucket.data.0.id` (a digit is never an attribute; spaces may surround the dot). */
const LEGACY_INDEX = /\s*\.\s*(\d+)(?![A-Za-z0-9_-])/y
/**
 * A legacy splat and the path it applies to each element: `.*.id` in
 * `aws_s3_bucket.b.*.id[0]`, `.*.nic.0.id` — a `.N` in it indexes each
 * element, not the list (7c quality gate round 16).
 */
const LEGACY_SPLAT =
  /\.\s*\*(?:\s*\.\s*(?:[A-Za-z_][A-Za-z0-9_-]*|\d+(?![A-Za-z0-9_-])))*/y

/**
 * The resource reference of a value: the first live `${` that is directly
 * followed by `type.name` — written directly or reached through a
 * `var`/`local` chain — e.g. `${aws_s3_bucket.main.id}` →
 * { type: 'aws_s3_bucket', name: 'main' }, with the instance its index names
 * (P2) and, for a ref passed in through a module call, the instance that
 * wrote it (n4). Captured at normalize time so the association index and the
 * graph can link a child to its parent without scope access at evaluate time.
 * An earlier `${` that names no `type.name` (a function call, a literal) is
 * skipped: `"${lower("X")}${aws_s3_bucket.b.id}"` → `aws_s3_bucket.b`.
 * `undefined` when the first `${` that does is a `var.`/`local.`/`data.` ref
 * (`"${var.p}-${aws_s3_bucket.b.id}"`), or there is none. Other `type.name`
 * prefixes (`each.`, `module.`, `path.`) come back too and simply name no
 * resource. A directive or a bare conditional never gets here (`toValue`:
 * `candidates`). `provenance` is who wrote `raw` (`imports.ts`): a ref the
 * call passed in names the caller's resource (n4).
 */
const refAtBottom = (
  raw: unknown,
  scope: Scope | undefined,
  depth: number,
  provenance: Provenance,
): ResolvedRef | undefined => {
  if (typeof raw !== 'string') return undefined
  const m = RESOURCE_REF_AT_BOTTOM.exec(raw)
  if (!m || m[1] === undefined || m[2] === undefined) return undefined
  const prefix = m[1]
  // `var.`/`local.`/`data.` would indicate the chain didn't actually
  // bottom out at a resource ref — leave those for further resolution.
  if (prefix === 'var' || prefix === 'local' || prefix === 'data')
    return undefined
  const address = `${prefix}.${m[2]}`
  const origin = originOf(scope, address, provenance)
  const ref: ResolvedRef =
    origin === undefined
      ? { type: prefix, name: m[2] }
      : { type: prefix, name: m[2], origin }
  const index = indexAfter(raw, m.index + m[0].length)
  // A passed-in ref's index was written in the caller: a name in it is the
  // caller's, so only a literal index counts here (no scope → null).
  const instance =
    index === undefined
      ? undefined
      : index === null
        ? null
        : instanceNamed(
            index,
            origin === undefined ? scope : undefined,
            depth,
            address,
          )
  return instance === undefined ? ref : { ...ref, instance }
}

/** Where a ref to `address` lives, given who wrote its text (n4). */
const originOf = (
  scope: Scope | undefined,
  address: string,
  provenance: Provenance,
) => {
  const table = importsOf(scope)
  return table && originIn(table, address, provenance)
}

/**
 * The index right after a ref's name: `[…]` (spaces allowed before it) or the
 * legacy `.0`; `null` for a `[` whose `]` cannot be found (an index that
 * cannot be read names some instance, never every one). After a legacy splat
 * and its attributes, the first index applies to the list the splat makes:
 * `b.*.id[0]` is `b[0].id` (7c gates round 15).
 */
function indexAfter(raw: string, pos: number): string | null | undefined {
  let at = skipSpaces(raw, pos)
  LEGACY_SPLAT.lastIndex = at
  const legacy = LEGACY_SPLAT.exec(raw)
  if (legacy) at = skipSpaces(raw, LEGACY_SPLAT.lastIndex)
  const bracketed = bracketAt(raw, at)
  if (bracketed !== undefined) return bracketed
  if (raw[at] === '[') return null
  LEGACY_INDEX.lastIndex = pos
  return LEGACY_INDEX.exec(raw)?.[1]
}

const skipSpaces = (raw: string, pos: number): number => {
  let at = pos
  while (at < raw.length && /\s/.test(raw[at] as string)) at++
  return at
}

/** Set on an unexpanded `for_each` instance's scope: its `IterationOver`. */
const EACH_OVER_KEY = '\0eachOver'
/** Set by `buildScope`: each resource address → its `for_each`, as written. */
const FOR_EACH_KEY = '\0forEach'

/**
 * An unexpanded `for_each` instance's iteration, read once: `iteratesKeysOf`
 * runs for every indexed ref (7c security gate round 4: re-reading a long
 * `for_each` per ref was quadratic).
 */
interface IterationOver {
  /** The expression of a `for_each` that is one interpolation (`aws_iam_user.this`). */
  readonly target: string | undefined
  /** The `for_each` as written, as JSON. */
  readonly text: string
  /** What `iteratesKeysOf` found, per address. */
  readonly iterates: Map<string, boolean>
}

const iterationOver = (forEach: unknown): IterationOver => ({
  target:
    typeof forEach === 'string'
      ? wholeInterpolation(forEach)?.trim()
      : undefined,
  text: JSON.stringify(forEach) ?? '',
  iterates: new Map(),
})

const overOf = (scope: Scope): IterationOver | undefined => {
  const v = scope.get(EACH_OVER_KEY)
  return v !== null && typeof v === 'object' && 'iterates' in v
    ? (v as IterationOver)
    : undefined
}

/**
 * Whether this unexpanded `for_each` instance iterates the keys of `address`
 * (gate round 3): its `for_each` is that resource (`for_each =
 * aws_iam_user.this`), or the very `for_each` that resource has — one
 * instance per instance of it, so `[each.key]` names each in turn.
 */
function iteratesKeysOf(scope: Scope, address: string): boolean {
  const over = overOf(scope)
  if (over === undefined) return false
  const known = over.iterates.get(address)
  if (known !== undefined) return known
  const table = scope.get(FOR_EACH_KEY)
  const theirs = table instanceof Map ? table.get(address) : undefined
  const result =
    over.target === address ||
    (theirs !== undefined && JSON.stringify(theirs) === over.text)
  over.iterates.set(address, result)
  return result
}

/**
 * Who wrote the elements of a resource's own `for_each`: the module, for a
 * collection written in its block; for one reached through `var`/`local`/
 * `each` refs alone, whoever wrote the last one's value (the call, for a
 * variable it bound); otherwise — a function over several sources — not
 * tracked (7c quality gate round 4, a6).
 */
export function elementsWrittenBy(forEach: unknown, scope: Scope): Provenance {
  if (forEach !== null && typeof forEach === 'object') return 'own'
  const from: { provenance: Provenance } = { provenance: 'unknown' }
  const held = resolveRaw(forEach, scope, 8, from)
  return held !== null && typeof held === 'object' ? from.provenance : 'unknown'
}

/**
 * Who wrote each value of a block (`imports.ts`): the module, for its own
 * block; per value in `dynamic` content (`substituted`). One writer for a
 * whole `dynamic` instance read the module's own text in it, that read the
 * same as the call's, as the call's (7c gates round 25).
 */
type Writer = (raw: unknown) => Provenance

/** A block the module wrote itself. */
const OWN_TEXT: Writer = () => 'own'

const writtenBy =
  (p: Provenance): Writer =>
  () =>
    p

/** `each.key` as an index, bare or as the quoted template `"${each.key}"`. */
const isEachKey = (t: string): boolean => {
  if (t === 'each.key') return true
  const q = t[0] === '"' ? plainQuoted(t) : undefined
  return q !== undefined && wholeInterpolation(q)?.trim() === 'each.key'
}

/**
 * The instance key an index names (P2): a literal (`"a"`, `0`), or what it
 * resolves to in this instance's scope (`each.key`, `count.index`, a var, a
 * quoted template such as `"${each.key}"`); `null` when it does not resolve
 * (or there is no scope to read it in); `undefined` for the splat `[*]`
 * (every instance), and for `[each.key]` in a child that iterates the
 * parent's keys (`iteratesKeysOf`). Depth-bounded like the rest of the
 * resolver: an index may hold an indexed ref of its own.
 */
function instanceNamed(
  index: string,
  scope: Scope | undefined,
  depth: number,
  address: string,
): string | null | undefined {
  const t = index.trim()
  if (t === '*') return undefined
  const lit = parseHclScalar(t)
  if (lit !== undefined) return String(lit)
  if (scope === undefined || depth <= 0) return null
  if (isEachKey(t) && iteratesKeysOf(scope, address)) return undefined
  // A quoted template is read as one; any other expression is evaluated.
  const quoted = t[0] === '"' ? plainQuoted(t) : '$' + '{' + t + '}'
  if (quoted === undefined) return null
  const v = resolveValue(quoted, scope, depth - 1)
  return v.kind === 'literal' && !Array.isArray(v.value)
    ? String(v.value)
    : null
}

/** A resource type is `provider_kind`: `var`, `local`, `data`, `each`, `module` … have no `_`. */
const isResourceType = (t: string): boolean => t.includes('_')
/** A resource ref as a whole operand: `aws_iam_user.a.name`, `aws_s3_bucket.b["k"].id`. */
const OPERAND_REF =
  /^([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)(?:\[[^\]]*\]|\.[A-Za-z0-9_-]+)*$/

/** Collects the candidate refs of one value, with their origins (n4). */
function candidateSet(scope: Scope | undefined, provenance: Provenance) {
  const refs = new Map<string, ResolvedRef>()
  return {
    refs,
    add(type: string, name: string): void {
      if (!isResourceType(type)) return
      const address = `${type}.${name}`
      const origin = originOf(scope, address, provenance)
      refs.set(
        address,
        origin === undefined ? { type, name } : { type, name, origin },
      )
    },
  }
}

/**
 * The resources a `%{…}` directive names anywhere in its sequences — one
 * branch or another, unknown which (P1). Always open: its other text and
 * conditions are not resolved. `undefined` when it names none.
 */
function directiveCandidates(
  raw: string,
  scope: Scope | undefined,
  provenance: Provenance,
): Candidates | undefined {
  const c = candidateSet(scope, provenance)
  for (const [type, name] of referenceTokens(raw)) c.add(type, name)
  return c.refs.size === 0
    ? undefined
    : { refs: [...c.refs.values()], open: true }
}

/**
 * Where the `:` that ends a conditional's true branch is in `rest` (the text
 * after its `?`), or -1: the first top-level `:` not taken by a conditional
 * nested in that branch (`c1 ? c2 ? x : y : z` — its true branch is
 * `c2 ? x : y`).
 */
function branchColon(rest: string): number {
  let nested = 0
  for (const [i, c] of topLevelChars(rest, '?:')) {
    if (c === '?') nested++
    else if (nested === 0) return i
    else nested--
  }
  return -1
}

/**
 * Each of `chars` in `s` at bracket depth 0, in its code (`codeMask`: not in
 * a quoted string, a comment or a heredoc), in one pass.
 */
function* topLevelChars(
  s: string,
  chars: string,
): Generator<readonly [number, string]> {
  const code = codeMask(s)
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    const c = code[i] as string
    if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') depth--
    else if (depth === 0 && chars.includes(c)) yield [i, c]
  }
}

/** Whether a string is only blanks (`codeMask` blanks what is not code). */
const isBlank = (s: string): boolean => s.trim() === ''

/**
 * The expression inside balanced outer parentheses (`((a))` → `a`), without
 * the blanks and comments around it — read in one pass over its code.
 */
function unwrapped(e: string): string {
  return unwraps(e)
}

const unwraps = readOnce((e) => {
  const code = codeMask(e)
  const closer = new Map<number, number>()
  const open: number[] = []
  for (let i = 0; i < code.length; i++)
    if (code[i] === '(') open.push(i)
    else if (code[i] === ')') {
      const at = open.pop()
      if (at !== undefined) closer.set(at, i)
    }
  let from = 0
  let to = code.length - 1
  for (;;) {
    while (from <= to && isBlank(code[from] as string)) from++
    while (to > from && isBlank(code[to] as string)) to--
    if (code[from] !== '(' || closer.get(from) !== to)
      return e.slice(from, to + 1)
    from++
    to--
  }
})

/** The items of a list literal (`[a, b]`); `undefined` for anything else, a `for` too. */
function listItems(t: string): string[] | undefined {
  const content = bracketAt(codeMask(t), 0)
  if (content === undefined || content.length !== t.length - 2) return undefined
  const body = t.slice(1, -1)
  if (/^\s*for\s/.test(body)) return undefined
  const items: string[] = []
  let start = 0
  for (const [i] of topLevelChars(body, ',')) {
    items.push(body.slice(start, i))
    start = i + 1
  }
  items.push(body.slice(start))
  return items.filter((item) => !isBlank(codeMask(item)))
}

/**
 * The operands a bare conditional (`c ? a : b`, nested too) selects among.
 * An operand that is a resource ref is a candidate; a literal — a heredoc of
 * text too (7c security gate round 6), and a quoted string of text with
 * escapes or of a directive splicing nothing in (round 17) — names nothing;
 * `"${x}"` is read as `x`;
 * one in parentheses or a list literal is read inside; anything else (a
 * `var`, a function call) makes it open — and the resources it names
 * anywhere (`one([aws_s3_bucket.b.id])`) are candidates too (gate round 3).
 * Without its `:` it is open likewise; past the nesting limit it is unread
 * (`operandCandidates`). A resource read only in the condition is no
 * candidate. `undefined` for an
 * expression that is not a conditional.
 */
function conditionalCandidates(
  expr: string,
  scope: Scope | undefined,
  provenance: Provenance,
  depth: number,
  readable: boolean,
): Candidates | undefined {
  const shape = conditionalShape(expr)
  return shape === undefined
    ? undefined
    : candidatesOf(shape, scope, provenance, depth, readable)
}

/**
 * The call's text, with what the caller read it may be (`ImportTable.constant`):
 * a constant, where a branch names one there (7c security gate round 24).
 */
const callerConstant = (
  c: Candidates | undefined,
  marked: boolean,
): Candidates | undefined =>
  c === undefined || !marked || c.constant === true
    ? c
    : { ...c, constant: true }

/**
 * Whether the call's text read here may be a constant: what the caller read
 * of it (`ImportTable.constant`) — and, where who wrote it is not tracked
 * (`unknown`: a collection a function built, `dynamic` content holding both
 * the element's text and the same text of the module's), what the module
 * reads of it too. Text that reads the same may be the module's own: read
 * as the call's alone, a hardcoded password the module wrote passed (7c
 * gates round 25). Never a value: either reading may be the wrong one.
 */
function callTextConstant(
  scope: Scope,
  raw: string,
  provenance: Provenance,
  depth: number,
): boolean {
  if (constantInCaller(scope, raw)) return true
  if (provenance !== 'unknown') return false
  const own = resolveValue(raw, scope, depth, 'own')
  return own.kind === 'literal' || own.candidates?.constant === true
}

/** What may be a constant and names nothing pluvian can follow. */
const MAYBE_CANDIDATES: Candidates = { refs: [], open: true, constant: true }

const conditionalShape = readOnce((expr): OperandShape | undefined => {
  const top = unwrapped(expr)
  return topLevelIndex(top, '?') === -1
    ? undefined
    : operandShape(top, OPERAND_DEPTH)
})

/** A conditional operand's type, of those `branchType` tells. */
type BranchType = 'string' | 'number' | 'bool' | 'null'

/** How deep `branchType` reads: nested conditionals, aliases, sole interpolations. */
const TYPE_DEPTH = 16

/**
 * Set by `buildScope`: work on a scope's own text and declarations, done
 * once (7c gates round 24 — redone for every instance, a long conditional
 * made `count = 3000` 500× slower than `main`). An instance's copy of the
 * scope shares it: the copy adds `count.index` and `each.*`, which what is
 * remembered reads by name, never by value. A scope is written only while
 * it is built, before it is read (`call-args.ts` relies on the same).
 */
const MEMO_KEY = '\0memo'

function remembered<T>(scope: Scope, key: string, work: () => T): T {
  const memo = scope.get(MEMO_KEY)
  if (!(memo instanceof Map)) return work()
  if (memo.has(key)) return memo.get(key) as T
  const out = work()
  memo.set(key, out)
  return out
}

/**
 * A conditional operand's type, as Terraform types it (7c gates rounds
 * 21–24): a heredoc, or a quoted string with any text beside its
 * interpolation — even text a strip marker removes — is text; a sole
 * interpolation is what it holds; a nested conditional is the type its
 * branches unify to (`unified`); a function is the type it returns
 * (`RETURNS`), an operator the type it gives (`operatorType`). A variable,
 * or a part of one (`var.cfg.port`, `local.m["k"]`, `var.l[0]`), is its
 * declared type — one a caller's value carries, an object's or a tuple's
 * read whole (`type-tree.ts`) — else what it holds, even a value converted
 * twice (`conditionalType` refuses that one). `undefined` where pluvian
 * cannot tell: another function, a collection, `each.value`, a part of an
 * unknown value.
 */
function branchType(
  operand: string,
  scope: Scope,
  depth = TYPE_DEPTH,
): BranchType | undefined {
  if (depth <= 0) return undefined
  return remembered(scope, `t${depth}\0${operand}`, () =>
    operandType(operand, scope, depth),
  )
}

function operandType(
  operand: string,
  scope: Scope,
  depth: number,
): BranchType | undefined {
  const t = unwrapped(operand)
  if (t.startsWith('<<')) return 'string'
  if (t === 'null') return 'null'
  if (t === 'true' || t === 'false') return 'bool'
  if (t === 'each.key') return 'string'
  if (t === 'count.index' || HCL_NUMBER.test(t)) return 'number'
  const q = quotedString(t)
  if (q !== undefined) {
    if (wholeInterpolation(q) === undefined) return 'string'
    // Its strip markers applied (`quotedTemplate`): `${~ x ~}` is x.
    const alone = quotedTemplate(q)
    const whole = alone === undefined ? undefined : wholeInterpolation(alone)
    return whole === undefined ? undefined : branchType(whole, scope, depth - 1)
  }
  const parts = conditionalParts(t)
  if (parts !== undefined)
    return unified(parts.map((p) => branchType(p, scope, depth - 1)))
  const fn = callName(t)
  if (fn !== undefined) return RETURNS.get(fn)
  const op = operatorType(t)
  if (op !== undefined) return op
  const path = pathOf(t)
  return path === undefined ? undefined : pathType(path, scope, depth - 1)
}

/** A number literal as HCL writes one (a sign is an operator). */
const HCL_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/** The type of a value a scope holds, by what it is (`branchType`). */
function heldType(
  held: unknown,
  scope: Scope,
  depth: number,
): BranchType | undefined {
  if (held === null) return 'null'
  if (typeof held === 'number') return 'number'
  if (typeof held === 'boolean') return 'bool'
  if (typeof held !== 'string' || writtenByCall(scope, held)) return undefined
  const whole = wholeInterpolation(held)
  return whole === undefined ? 'string' : branchType(whole, scope, depth)
}

/** The two branches of a conditional expression (`c ? a : b`, no `${…}`). */
function conditionalParts(t: string): [string, string] | undefined {
  const qIdx = topLevelIndex(t, '?')
  if (qIdx === -1) return undefined
  const rest = t.slice(qIdx + 1)
  const cIdx = branchColon(rest)
  if (cIdx === -1) return undefined
  return [rest.slice(0, cIdx).trim(), rest.slice(cIdx + 1).trim()]
}

/** The two branches of a conditional written alone (`${c ? a : b}`). */
function conditionalBranches(raw: unknown): [string, string] | undefined {
  const inner = typeof raw === 'string' ? wholeInterpolation(raw) : undefined
  return inner === undefined ? undefined : conditionalParts(unwrapped(inner))
}

/**
 * The type a conditional's branches unify to, as Terraform unifies them:
 * beside text, text; `null` is any type; a number beside a bool is no type
 * (Terraform refuses it). `undefined` where a branch's type is unknown and
 * none is text.
 */
function unified(
  types: ReadonlyArray<BranchType | undefined>,
): BranchType | undefined {
  if (types.includes('string')) return 'string'
  let type: BranchType = 'null'
  for (const t of types) {
    if (t === undefined) return undefined
    if (t === 'null') continue
    if (type !== 'null' && type !== t) return undefined
    type = t
  }
  return type
}

const returning = (type: BranchType, names: string) =>
  names.split(/\s+/).map((name) => [name, type] as const)

/**
 * Terraform's functions whose result has one type, whatever their
 * arguments. Not `templatefile`: a template that is one interpolation is
 * that value, of its type (7c quality gate round 24).
 */
const RETURNS: ReadonlyMap<string, BranchType> = new Map([
  ...returning(
    'number',
    `abs ceil floor index length log max min parseint pow signum sum
     tonumber`,
  ),
  ...returning(
    'string',
    `abspath base64decode base64encode base64gzip base64sha256 base64sha512
     basename bcrypt chomp cidrhost cidrnetmask cidrsubnet dirname file
     filebase64 filebase64sha256 filebase64sha512 filemd5 filesha1
     filesha256 filesha512 format formatdate indent join jsonencode lower
     md5 pathexpand plantimestamp replace sha1 sha256 sha512 strrev substr
     textdecodebase64 textencodebase64 timeadd timestamp title tostring
     trim trimprefix trimspace trimsuffix upper urlencode uuid uuidv5
     yamlencode`,
  ),
  ...returning(
    'bool',
    `alltrue anytrue can contains endswith fileexists issensitive
     startswith strcontains tobool`,
  ),
])

/** A call, its name alone or under the `core::` namespace Terraform also gives it. */
const CALL = /^(?:core::)?([a-z][a-z0-9_]*)\s*\(/

/** The function an expression is a call to, as a whole (`upper(x)`, not `upper(x) == y`). */
function callName(t: string): string | undefined {
  const m = CALL.exec(t)
  if (m === null) return undefined
  const code = codeMask(t)
  let depth = 0
  for (let i = m[0].length - 1; i < code.length; i++) {
    const c = code[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) return i === code.length - 1 ? m[1] : undefined
    }
  }
  return undefined
}

/** A name HCL reads whole: a letter or `_`, then letters, digits, `_` and `-` (`var.a-b`). */
const NAME = /[A-Za-z_][A-Za-z0-9_-]*/y
/** A number literal, its exponent's sign included (`1e-5`). */
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y

/**
 * The type an expression's operator gives it, the one that binds last: a
 * comparison or a logical operator a bool, arithmetic a number, `!` a bool.
 * Names and number literals are read whole, so a `-` in a name is part of
 * it (`var.a-b`) and any other `-` is arithmetic (`5-3`, `-1`); `.*` is a
 * splat. `undefined` with none, or beside a heredoc.
 */
function operatorType(t: string): BranchType | undefined {
  let arithmetic = false
  let depth = 0
  const code = codeMask(t)
  for (let i = 0; i < code.length; i++) {
    const c = code[i] as string
    const next = code[i + 1]
    const word = /[A-Za-z_]/.test(c) ? NAME : /\d/.test(c) ? NUMBER : undefined
    if (word !== undefined) {
      word.lastIndex = i
      word.exec(code)
      i = word.lastIndex - 1
    } else if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') depth--
    else if (depth !== 0) continue
    else if (c === '<' || c === '>') return next === '<' ? undefined : 'bool'
    else if ((c === '=' || c === '!') && next === '=') return 'bool'
    else if ((c === '&' || c === '|') && next === c) return 'bool'
    else if (c === '+' || c === '/' || c === '%' || c === '-') arithmetic = true
    else if (c === '*') arithmetic ||= code[i - 1] !== '.'
  }
  if (arithmetic) return 'number'
  return code.startsWith('!') ? 'bool' : undefined
}

/** A path: `var.x`, `local.x` or `each.value`, then its parts. */
interface Path {
  readonly root: string
  readonly steps: readonly Step[]
}

const PATH_ROOT = /^(?:(?:var|local)\.[A-Za-z0-9_-]+|each\.value)/
/** An attribute, or a constant index: `.port`, `[0]`, `["k"]`. */
const PATH_STEP =
  /\.([A-Za-z_][A-Za-z0-9_-]*)|\[\s*(?:(\d+)|"([^"\\$%]*)")\s*\]/y

/** The path an expression is, as a whole; `undefined` for anything else. */
function pathOf(t: string): Path | undefined {
  const root = PATH_ROOT.exec(t)?.[0]
  if (root === undefined) return undefined
  const steps: Step[] = []
  PATH_STEP.lastIndex = root.length
  while (PATH_STEP.lastIndex < t.length) {
    const m = PATH_STEP.exec(t)
    if (m === null) return undefined
    steps.push(
      m[1] !== undefined
        ? { field: m[1] }
        : m[2] !== undefined
          ? { index: Number(m[2]) }
          : { key: m[3] ?? '' },
    )
  }
  return { root, steps }
}

/** No declared type says: what the scope holds does (`any`, or no `type`). */
const HELD = Symbol('held')
/** A part a value does not have. */
const NONE = Symbol('none')

/**
 * The type a declaration gives a part of a value (7c gates round 24): a
 * `Declared` one carries, else its type read whole (`null`: one pluvian
 * cannot read). `HELD` where none says.
 */
function partOf(
  declared: Declared | undefined,
  tree: TypeTree | null | undefined,
  steps: readonly Step[],
): BranchType | undefined | typeof HELD {
  if (declared !== undefined) {
    let d: Declared = declared
    for (let i = 0; i < steps.length; i++) {
      if (typeof d !== 'object') return undefined
      d = d.of
    }
    return typeof d === 'string' ? d : undefined
  }
  if (tree === undefined) return HELD
  const at = tree === null ? undefined : treeAt(tree, steps)
  if (at === undefined) return undefined
  if (at.kind === 'any') return HELD
  return at.kind === 'number' || at.kind === 'string' || at.kind === 'bool'
    ? at.kind
    : undefined
}

/** The part of a value a path's steps name, or `NONE`; it only reads. */
function heldAt(value: unknown, steps: readonly Step[]): unknown {
  return steps.reduce<unknown>(
    (v, step) => (v === NONE ? NONE : partAt(v, step)),
    value,
  )
}

/** The part of `v` one step names, or `NONE`: an own field, an index in range. */
function partAt(v: unknown, step: Step): unknown {
  if ('index' in step)
    return Array.isArray(v) && step.index < v.length ? v[step.index] : NONE
  if ('item' in step) return NONE
  const k = 'field' in step ? step.field : step.key
  return v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.hasOwn(v, k)
    ? (v as Record<string, unknown>)[k]
    : NONE
}

/**
 * The type of what a variable's or a local's path names: its declared
 * part (`partOf`), else what the scope holds there. A part of a value
 * converted twice is unknown. `each.value` is the call's element: typed
 * where the call is known (`conditionalType`).
 */
function pathType(
  path: Path,
  scope: Scope,
  depth: number,
): BranchType | undefined {
  if (path.root === 'each.value') return undefined
  const key = aliasEnd(path.root, scope)
  if (path.steps.length > 0 && carriedOf(scope)?.unknown.has(key))
    return undefined
  const part = partOf(typeCarried(key, scope), treeOf(key, scope), path.steps)
  if (part !== HELD) return part
  if (!scope.has(key)) return undefined
  const held = heldAt(scope.get(key), path.steps)
  return held === NONE ? undefined : heldType(held, scope, depth)
}

/**
 * Whether a quoted string's value is written in the file outright, as
 * `denyLiteral` reads the same string written alone: its text, escapes
 * included, or a directive that splices nothing in (7c gates round 17).
 */
function writtenText(content: string): boolean {
  const t = readTemplate(content)
  return (
    t.kind === 'text' ||
    (t.kind === 'compound' && t.directive && !t.interpolates)
  )
}

/**
 * The resources one operand may name, and whether it may be anything else
 * (`operandShape`), as refs of this scope's module instance (n4).
 */
function operandCandidates(
  expr: string,
  scope: Scope | undefined,
  provenance: Provenance,
  depth: number,
): Candidates {
  return candidatesOf(operandShapes(expr), scope, provenance, depth, true)
}

/**
 * The candidates of an operand's shape in `scope`. An operand that is one
 * reference (`OperandShape.refs`) is what it holds here (`heldOperand`): a
 * value written in the file is a constant (7c security gate round 24, the
 * user's decision — read as a reference, `var.c ? local.fallback : var.pw`
 * passed `denyLiteral`). Not where it is not this scope's to read
 * (`readable` false: the call's text, whose references are the caller's —
 * `toValue` decides): there it is open, as past `depth` (`resolveValue`).
 */
function candidatesOf(
  shape: OperandShape,
  scope: Scope | undefined,
  provenance: Provenance,
  depth: number,
  readable: boolean,
): Candidates {
  const c = candidateSet(scope, provenance)
  for (const [type, name] of shape.names) c.add(type, name)
  let { open, unread, constant } = shape
  for (const ref of shape.refs) {
    const held =
      scope === undefined || !readable
        ? OPEN_OPERAND
        : heldOperand(ref, scope, depth, provenance)
    open ||= held.open
    unread ||= held.unread
    constant ||= held.constant
  }
  const refs = [...c.refs.values()]
  return {
    refs,
    open,
    ...(unread ? { unread: true as const } : {}),
    ...(constant ? { constant: true as const } : {}),
  }
}

/** What a reference operand holds, as `candidatesOf` reads it. */
interface HeldOperand {
  readonly open: boolean
  readonly unread: boolean
  readonly constant: boolean
}

const OPEN_OPERAND: HeldOperand = { open: true, unread: false, constant: false }
const WRITTEN_OPERAND: HeldOperand = {
  open: false,
  unread: false,
  constant: true,
}
const NULL_OPERAND: HeldOperand = {
  open: false,
  unread: false,
  constant: false,
}

/**
 * What the reference `ref` holds in `scope`: a value written in the file — a
 * literal, a directive splicing nothing in — is a constant; `null` is no
 * value; a value that may be a constant (a conditional with a constant
 * branch, a collection holding one) is a constant, and open; anything else
 * (no value, a resource attribute, text built from a reference) is open. A
 * `var`/`local` reads the same in every instance of a scope, and is read
 * once (`remembered`); `each.*` and `count.index` are the instance's own.
 */
function heldOperand(
  ref: string,
  scope: Scope,
  depth: number,
  provenance: Provenance,
): HeldOperand {
  const read = (): HeldOperand => {
    const sole = '$' + '{' + ref + '}'
    const v = resolveValue(sole, scope, depth - 1, provenance)
    if (v.kind === 'literal') return WRITTEN_OPERAND
    const c = v.candidates
    if (c !== undefined)
      return {
        // The resources it names are not this value's candidates: open.
        open: c.open || c.refs.length > 0,
        unread: c.unread === true,
        constant: c.constant === true,
      }
    if (v.resolvedRef !== undefined) return OPEN_OPERAND
    if (v.expr === 'null') return NULL_OPERAND
    const t = readTemplate(v.expr)
    if (t.kind === 'compound' && t.directive && !t.interpolates)
      return WRITTEN_OPERAND
    // A list or map held as written (`toValue`): what it holds may be one.
    const collection = v.expr.startsWith('[') || v.expr.startsWith('{')
    return collection && mayHoldConstant(resolveRaw(sole, scope, depth - 1))
      ? { open: true, unread: false, constant: true }
      : OPEN_OPERAND
  }
  const key = `h${depth}\0${provenance}\0${ref}`
  return ref.startsWith('var.') || ref.startsWith('local.')
    ? remembered(scope, key, read)
    : instanceRead(scope, ref, key, read)
}

/**
 * Per instance scope, what its `each.*` / `count.index` operands hold, read
 * once a depth: an element naming itself in every branch (invalid
 * Terraform, read all the same) was read again for each, 2^depth reads (7c
 * quality gate round 25: 92 s at depth 7). Kept with the value the name
 * holds, so a scope that binds another never answers from the last.
 */
const instanceReads = new WeakMap<
  Scope,
  Map<string, { readonly held: unknown; readonly out: HeldOperand }>
>()

function instanceRead(
  scope: Scope,
  ref: string,
  key: string,
  read: () => HeldOperand,
): HeldOperand {
  const held = scope.get(
    ref.startsWith('count.')
      ? 'count.index'
      : ref.startsWith('each.key')
        ? 'each.key'
        : 'each.value',
  )
  let reads = instanceReads.get(scope)
  if (reads === undefined) {
    reads = new Map()
    instanceReads.set(scope, reads)
  }
  const hit = reads.get(key)
  if (hit !== undefined && hit.held === held) return hit.out
  const out = read()
  reads.set(key, { held, out })
  return out
}

/**
 * What an operand's text names, read from the text alone: so a long one
 * every instance reads is read once (`readOnce`; 7c gates round 24).
 */
interface OperandShape {
  /** The resources it may name, in order (`type`, `name`). */
  readonly names: Tokens
  /** It may be something other than those (a `var`, a function call). */
  readonly open: boolean
  /** Part of it is past the nesting read (`operandShape`). */
  readonly unread: boolean
  /**
   * One of its operands is written in the file — a number, text, a heredoc
   * of text, a template of constants — never `null` (7c gates round 24).
   */
  readonly constant: boolean
  /**
   * The operands that are one `var`/`local`/`each`/`count.index` reference
   * (`SCOPE_OPERAND`): what they hold is read per scope (`candidatesOf`).
   */
  readonly refs: readonly string[]
}

/**
 * An operand that is one reference a scope holds: `var.x`, `local.y`,
 * `each.key`, `each.value`, `each.value.<field>`, `count.index` — the forms
 * `resolveValue` follows.
 */
const SCOPE_OPERAND =
  /^(?:(?:var|local)\.[A-Za-z0-9_-]+|each\.(?:key|value)(?:\.[A-Za-z0-9_-]+)?|count\.index)$/

/** How deep `operandShape` reads nested operands. */
const OPERAND_DEPTH = 8

const operandShapes = readOnce((expr) => operandShape(expr, OPERAND_DEPTH))

/**
 * Past `depth` an operand is not read at all: `unread` (7c round 18, found
 * verifying it: open, a nested constant passed `denyLiteral` where `main`
 * flagged it).
 */
function operandShape(expr: string, depth: number): OperandShape {
  const names: Array<readonly [string, string]> = []
  const add = (type: string, name: string): void => {
    if (isResourceType(type)) names.push([type, name])
  }
  // Each named once: a reference repeated in every branch is read once (7c
  // quality gate round 25).
  const refs = new Set<string>()
  let open = false
  let unread = false
  let constant = false
  const written = (): void => {
    constant = true
  }
  const unknown = (t: string): void => {
    open = true
    for (const [type, name] of expressionTokens(t)) add(type, name)
  }
  const unreadable = (t: string): void => {
    unread = true
    unknown(t)
  }
  const operand = (e: string, left: number): void => {
    const t = unwrapped(e)
    if (left <= 0) return unreadable(t)
    const q = topLevelIndex(t, '?')
    if (q !== -1) {
      const rest = t.slice(q + 1)
      const colon = branchColon(rest)
      if (colon === -1) return unknown(rest)
      operand(rest.slice(0, colon), left - 1)
      operand(rest.slice(colon + 1), left - 1)
      return
    }
    if (t === 'null') return
    // A number with an exponent (`1e10`) is a number written too (7c gates
    // round 24: read as open, it passed `denyLiteral`).
    if (parseHclScalar(t) !== undefined || HCL_NUMBER.test(t)) return written()
    if (isTextHeredoc(t)) return written()
    const quoted = quotedString(t)
    if (quoted !== undefined) return quotedOperand(quoted, t, left)
    if (SCOPE_OPERAND.test(t)) return void refs.add(t)
    const m = OPERAND_REF.exec(t)
    if (m && isResourceType(m[1] as string))
      return add(m[1] as string, m[2] as string)
    const items = listItems(t)
    if (items === undefined) return unknown(t)
    for (const item of items) operand(item, left - 1)
  }
  // A quoted string, read as hcl2json reads it written alone: written text
  // names nothing; `"${x}"` is `x`, as text; a template whose every splice
  // is a constant is one, as hcl2json folds it (7c gates rounds 17–18). One
  // `quotedTemplate` will not read is unread, never open (round 19: open, a
  // constant passed `denyLiteral`). Each splice is read once (round 19: read
  // twice a level, a nested operand cost 2^8 a leaf).
  const quotedOperand = (quoted: string, t: string, left: number): void => {
    if (writtenText(quoted)) return written()
    const alone = quotedTemplate(quoted)
    const whole = alone === undefined ? undefined : wholeInterpolation(alone)
    if (whole !== undefined) return operand(whole, left - 1)
    const splices = alone === undefined ? undefined : interpolationBodies(alone)
    if (splices === undefined) return unreadable(t)
    const read = splices.map((s) => operandShape(s, left - 1))
    if (read.some((r) => r.unread)) unread = true
    // A reference spliced in is not read per scope: the text is open.
    const closed = (r: OperandShape): boolean =>
      r.names.length === 0 && !r.open && r.refs.length === 0
    // Whose every splice may be a constant (`"pw-${var.c ? "a" : var.b}"`)
    // may be one; a reference spliced in makes no constant (7c gates
    // round 24).
    if (read.every((r) => r.constant || closed(r))) written()
    if (!read.every(closed)) unknown(t)
  }
  operand(expr, depth)
  return { names, open, unread, constant, refs: [...refs] }
}

/**
 * A raw value as written. `provenance` is who wrote it (`imports.ts`): it
 * decides which module instance a resource ref in it names (n4).
 */
function toValue(
  raw: unknown,
  scope?: Scope,
  depth = 8,
  provenance: Provenance = 'unknown',
): NormalizedValue {
  if (typeof raw === 'string') {
    const t = readTemplate(raw)
    if (t.kind === 'text') return { kind: 'literal', value: t.text }
    // A ref inside a directive branch may not be in the value at all, and a
    // conditional names one of its operands: no single ref (P1).
    const inDirective = t.kind === 'compound' && t.directive
    const whole =
      t.kind === 'interp' && t.prefix === '' && t.suffix === ''
        ? t.expr
        : undefined
    // The call's text names the caller's values: not read here (`imports.ts`)
    // — only whether it may be a constant (`callTextConstant`), whatever its
    // form (7c gates round 25: text splicing one passed).
    const callText =
      provenance === 'caller' ||
      (scope !== undefined && callTextHere(scope, raw, provenance))
    const found = inDirective
      ? directiveCandidates(raw, scope, provenance)
      : whole !== undefined
        ? conditionalCandidates(whole, scope, provenance, depth, !callText)
        : undefined
    // Asked only where it can change the answer (a full reading in the
    // module's own scope, for text whose writer is not tracked).
    const marked =
      callText &&
      scope !== undefined &&
      found?.constant !== true &&
      callTextConstant(scope, raw, provenance, depth)
    const candidates =
      callerConstant(found, marked) ?? (marked ? MAYBE_CANDIDATES : undefined)
    if (candidates !== undefined)
      return { kind: 'unresolved', expr: raw, candidates }
    if (inDirective) return { kind: 'unresolved', expr: raw }
    // A ref in parentheses, or beside a comment, is that ref (7c quality
    // gate round 4: `(aws_iam_user.a.name)` named nothing).
    const bare = whole === undefined ? undefined : unwrapped(whole)
    const read =
      bare === undefined || bare === whole?.trim()
        ? raw
        : '$' + '{' + bare + '}'
    return {
      kind: 'unresolved',
      expr: raw,
      resolvedRef: refAtBottom(read, scope, depth, provenance),
    }
  }
  if (typeof raw === 'number' || typeof raw === 'boolean')
    return { kind: 'literal', value: raw }
  // Always text: an `optional(...)` field left out arrives as `undefined`,
  // which `JSON.stringify` turns into no string at all (quality gate round 4).
  return { kind: 'unresolved', expr: JSON.stringify(raw) ?? 'null' }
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
  if (t[0] === '"') {
    // A string literal only when it is one plain-text string: its content may
    // be a template (`"${var.x}"`) or hold escapes this does not decode. In
    // NFC, as Terraform reads a string literal (7c quality gate round 7: the
    // source keeps the code points as written — a Kelvin sign is not `K`).
    const content = plainQuoted(t)
    return content === undefined
      ? undefined
      : literalText(content)?.normalize('NFC')
  }
  // `+ 0`: `-0` is 0, as hcl2json gives it.
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t) + 0
  return undefined
}

/**
 * The constant a comparison compares with: a scalar `parseHclScalar` reads,
 * or a number written with an exponent (`1e21`) a double holds exactly
 * (7c gates round 21).
 */
function comparedLiteral(text: string): Scalar | undefined {
  return parseHclScalar(text) ?? literalNumber(text.trim())
}

/** The content of an expression that is one quoted string without a backslash escape (not decoded here). */
function plainQuoted(expr: string): string | undefined {
  const content = quotedString(expr)
  return content === undefined || content.includes('\\') ? undefined : content
}

/**
 * Index of `ch` in `s` at bracket depth 0, in its code, or -1. HCL has no
 * `'` strings; a comment, a heredoc or a quoted template is not code (7c
 * gates round 4: `# don't` hid the `?` of a conditional).
 */
function topLevelIndex(s: string, ch: string): number {
  for (const [i] of topLevelChars(s, ch)) return i
  return -1
}

/**
 * Whether `raw` is the call's unsettled text, read here (`imports.ts`): it is
 * refused by value wherever it reached (a `var`, a `for_each` element,
 * `dynamic` content) — unless this text is the module's own (`own`): its own
 * text that reads the same is its own, evaluated in its own scope (7c quality
 * gate round 5).
 */
const callTextHere = (
  scope: Scope,
  raw: string,
  provenance: Provenance,
): boolean => provenance !== 'own' && writtenByCall(scope, raw)

/**
 * `value == literal` as Terraform's `==` reads it, converting neither side
 * (7c gates rounds 18–21). A declared type converted a value pluvian keeps
 * as written — a number it cannot write, in a `string` variable; number
 * text it cannot read exactly, in a `number` one — and the value carries
 * that type wherever it is named: a local naming it, a module variable
 * bound to it, `each.value` of a typed collection (`typeCarried`). The
 * number's text is a number's: it equals no number, and no text that is
 * not how Terraform writes one; pluvian cannot write it, so text that may
 * be it is unknown. The
 * text's number is that decimal, exactly (`sameDecimal`). A number literal
 * no double holds as written (`80.0000000000000001`) is no number to
 * compare a number with. `undefined` where pluvian cannot tell — refused
 * wherever the value was kept, a conditional beside a reference passed
 * `denyLiteral` (round 21).
 */
function equalsAsTerraform(
  ref: string,
  value: unknown,
  written: string,
  literal: unknown,
  scope: Scope,
): boolean | undefined {
  const key = aliasEnd(ref, scope)
  if (carriedOf(scope)?.unknown.has(key)) return undefined
  const type = typeCarried(key, scope)
  // Terraform writes a number one way (`decimalText`): no other text is it
  // (7c gates round 23 — `"1e21"` was refused, and passed `denyLiteral`).
  if (type === 'string' && typeof value === 'number')
    return typeof literal === 'string' &&
      isDecimalText(literal) &&
      (decimalText(literal) ?? literal) === literal &&
      Number(literal) === value
      ? undefined
      : false
  if (type === 'number' && typeof value === 'string')
    return typeof literal === 'number' ? sameDecimal(value, written) : false
  if (
    typeof value === 'number' &&
    typeof literal === 'number' &&
    literalNumber(written) === undefined
  )
    return undefined
  return value === literal
}

/**
 * The key `ref` names in the end: through each local or variable that holds
 * only another reference (`local.n = var.v`, in parentheses or not), eight
 * deep. It never follows the unknown argument (`RESERVED_UNKNOWN_VARIABLE`):
 * that names no value, and a variable bound to one keeps its own type (7c
 * gates round 23 — a `number` variable lost it).
 */
function aliasEnd(ref: string, scope: Scope): string {
  let key = ref
  for (let hops = 0; hops < 8; hops++) {
    const next = soleReference(scope.get(key))
    if (
      next === undefined ||
      next === 'each.value' ||
      (next.startsWith('var.') && isReservedVariable(next.slice(4)))
    )
      break
    key = next
  }
  return key
}

/** `null`, in parentheses or as `"${null}"` — a sole interpolation is its value. */
function isNullOperand(e: string, depth = 8): boolean {
  const t = unwrapped(e)
  if (t === 'null') return true
  const q = quotedString(t)
  const alone = q === undefined ? undefined : quotedTemplate(q)
  const whole = alone === undefined ? undefined : wholeInterpolation(alone)
  return whole !== undefined && depth > 0 && isNullOperand(whole, depth - 1)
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
  provenance: Provenance = 'unknown',
): boolean | undefined {
  // The call's text compares the CALLER's values (`imports.ts`).
  if (depth <= 0 || callTextHere(scope, raw, provenance)) return undefined
  // Only a string that is exactly one `${…}`: `${a == b}-x` is not a boolean.
  const s = wholeInterpolation(raw)?.trim()
  if (s === undefined) return undefined
  // A ternary is not a comparison — let tryEvalTernary handle it.
  if (topLevelIndex(s, '?') !== -1) return undefined
  const cm = /^(var|local)\.([A-Za-z0-9_-]+)\s*(==|!=)\s*(.+)$/.exec(s)
  if (!cm) return undefined
  const refKey = `${cm[1]}.${cm[2]}`
  const condScalar = comparedLiteral(cm[4]!)
  if (condScalar === undefined) return undefined
  const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
  if (refRaw === undefined) return undefined
  const refLit = toValue(refRaw)
  if (refLit.kind !== 'literal') return undefined
  const eq = equalsAsTerraform(
    refKey,
    refLit.value,
    cm[4] as string,
    condScalar,
    scope,
  )
  if (eq === undefined) return undefined
  return cm[3] === '==' ? eq : !eq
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
 * stay unresolved. Returns the chosen NormalizedValue, or undefined for
 * ANYTHING else (compound conditions, non-ternary exprs, unresolvable
 * refs) so the caller falls through to the honest unresolved path — never
 * a guess, never a false verdict.
 */
function tryEvalTernary(
  raw: string,
  scope: Scope,
  depth: number,
  provenance: Provenance,
): NormalizedValue | undefined {
  // The call's text chooses by the CALLER's values (`imports.ts`).
  if (depth <= 0 || callTextHere(scope, raw, provenance)) return undefined
  const conditional = conditionalOf(raw)
  if (conditional === undefined) return undefined
  const { trueB, falseB } = conditional
  // In parentheses or not, the condition is the same (7c gates round 24).
  const cond = unwrapped(conditional.cond)
  // Condition form 1: <ref> (==|!=) <scalar>  (inline compare — the original #16 path).
  const cm = /^(var|local)\.([A-Za-z0-9_-]+)\s*(==|!=)\s*(.+)$/.exec(cond)
  let chosen: string | undefined
  // Condition form 0: `true` or `false` written (7c gates round 24: never
  // read, the conditional was undecided and `denyLiteral` passed it).
  if (cond === 'true' || cond === 'false')
    chosen = cond === 'true' ? trueB : falseB
  else if (cm) {
    const refKey = `${cm[1]}.${cm[2]}`
    const condScalar = comparedLiteral(cm[4]!)
    if (condScalar === undefined) return undefined
    const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
    if (refRaw === undefined) return undefined
    const refLit = toValue(refRaw)
    if (refLit.kind !== 'literal') return undefined
    const eq = equalsAsTerraform(
      refKey,
      refLit.value,
      cm[4] as string,
      condScalar,
      scope,
    )
    if (eq === undefined) return undefined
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
      bool = tryEvalComparison(
        scopeRaw,
        scope,
        depth - 1,
        provenanceOf(scope, refKey),
      )
    }
    // (b) fall back to resolveRaw → boolean literal (local.is_prod = true).
    if (bool === undefined) {
      const refRaw = resolveRaw(`\${${refKey}}`, scope, depth - 1)
      if (refRaw === undefined) return undefined
      // Terraform converts the condition to a bool: "true"/"1" are true
      // (7c gates round 12 — a `string` variable holds `true` as "true").
      const refLit = toValue(refRaw)
      const held =
        refLit.kind !== 'literal'
          ? undefined
          : typeof refLit.value === 'string'
            ? boolOfText(refLit.value)
            : refLit.value
      if (typeof held !== 'boolean') return undefined
      bool = held
    }
    chosen = bool ? trueB : falseB
  }
  // A conditional has one type (7c gates rounds 21–23): beside a branch of
  // text, a number or bool chosen is that text — Terraform's, number text a
  // `number` variable holds too (`decimalText`). A number pluvian cannot
  // write stays the number: a literal still, its text unknown. Beside a
  // branch whose type pluvian cannot tell it stays as it is; a module
  // comparing it refuses (`carryConversion`).
  const other = chosen === trueB ? falseB : trueB
  const chosenType = branchType(chosen, scope)
  const text = chosenType === 'string' || branchType(other, scope) === 'string'
  const typed = (value: Scalar | readonly Scalar[]): NormalizedValue => ({
    kind: 'literal',
    value: !text
      ? value
      : chosenType === 'number' && typeof value === 'string'
        ? (decimalText(value) ?? value)
        : (asText(value) as Scalar | readonly Scalar[]),
  })
  // A number literal no double holds as written (`5.0000000000000001`) is
  // its text, a number's: never the double it rounds to (7c gates round 23).
  // One with an exponent a double holds exactly is that number (round 24).
  const chosenScalar = comparedLiteral(chosen)
  if (chosenScalar !== undefined)
    return typed(
      typeof chosenScalar === 'number' &&
        literalNumber(chosen.trim()) === undefined
        ? chosen.trim()
        : chosenScalar,
    )
  // `null` is what a variable holding `null` is: no value, never a constant
  // (7c gates round 18: `var.managed ? null : var.password`, the RDS module
  // idiom, read as a hardcoded password).
  if (isNullOperand(chosen)) return toValue(null)
  // Branch is a sole ref (var.x / local.y / each.z), not a scalar.
  // Resolve it through scope — the same path resolveValue uses for bare
  // refs. Compound expressions (var.x * 2, function calls) stay
  // unresolved (conservative — never a guess). A quoted template
  // (`"Prod-${local.x}"`) is read as that template, with the steps hcl2json
  // applies to it written alone — escapes decoded, strip markers applied
  // (`quotedTemplate`, which lists what it does not do): wrapped as `${"…"}`
  // it was never evaluated, and `denyLiteral` passed the conditional (7c
  // security gate round 16).
  // One `quotedTemplate` will not read is not read again as `${"…"}`: its
  // own candidates say what it is (7c gates round 19).
  const quoted = quotedString(chosen)
  const alone = quoted === undefined ? undefined : quotedTemplate(quoted)
  const branchValue =
    quoted !== undefined && alone === undefined
      ? undefined
      : resolveValue(
          alone ?? '$' + '{' + chosen + '}',
          scope,
          depth - 1,
          provenance,
        )
  if (branchValue?.kind === 'literal') return typed(branchValue.value)
  // A branch that names resources names them alone, not the other branch's
  // too (gate round 3): the value is still unknown, its parent is not.
  if (branchValue?.resolvedRef || branchValue?.candidates)
    return { ...branchValue, expr: raw }
  // Otherwise too the value is this branch's, never the other's: what it
  // names, or a constant it writes (7c gates round 17: read as the whole
  // conditional, an escaped constant or a directive made it open).
  return {
    kind: 'unresolved',
    expr: raw,
    candidates: operandCandidates(chosen, scope, provenance, depth - 1),
  }
}

/**
 * A string that is exactly one `${c ? a : b}`, as its condition and its
 * branches; `undefined` for anything else — `${c ? "a" : "b"}-${x}` is not
 * one (its value is the branch AND the text after it). A long one is read
 * once for every instance that reads it (`readOnce`; 7c gates round 24).
 */
const conditionalOf = readOnce(
  (
    raw,
  ):
    | { readonly cond: string; readonly trueB: string; readonly falseB: string }
    | undefined => {
    // In parentheses or not, it is the same conditional (7c gates round 24).
    const whole = wholeInterpolation(raw)
    if (whole === undefined) return undefined
    const s = unwrapped(whole)
    const qIdx = topLevelIndex(s, '?')
    if (qIdx === -1) return undefined
    const rest = s.slice(qIdx + 1)
    const cIdx = branchColon(rest)
    if (cIdx === -1) return undefined
    return {
      cond: s.slice(0, qIdx).trim(),
      trueB: rest.slice(0, cIdx).trim(),
      falseB: rest.slice(cIdx + 1).trim(),
    }
  },
)

/**
 * Text around one splice that may be a constant written in the file: it may
 * be one too — or is one, where the splice is one either way (`"pw-${var.c ?
 * local.a : local.b}"`). Read as a reference, `"pre-${each.value}"` over
 * keys that evaluate alike, or `"pre-${local.m}"` with `m` a conditional
 * with a constant branch, passed `denyLiteral` (7c gates round 25). The
 * resources the splice names are not the text's.
 */
function splicedCandidates(
  raw: string,
  c: Candidates | undefined,
): NormalizedValue | undefined {
  if (c?.constant !== true) return undefined
  return {
    kind: 'unresolved',
    expr: raw,
    candidates: {
      refs: [],
      open: c.open || c.refs.length > 0,
      ...(c.unread === true ? { unread: true as const } : {}),
      constant: true,
    },
  }
}

/**
 * CONSERVATIVE string-concatenation evaluator (ROADMAP #5). Handles the
 * `prefix${sole_ref}suffix` form — exactly one `${...}` interpolation that
 * is a sole `var.x` / `local.y` / `each.*` reference, surrounded by text
 * (`template.ts` reads it: escapes in that text are applied, and a second
 * interpolation or a directive is not this form). The reference must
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
  provenance: Provenance = 'unknown',
): NormalizedValue | undefined {
  if (depth <= 0 || callTextHere(scope, raw, provenance)) return undefined
  // Exactly one interpolation and no directive (template.ts); several, or a
  // directive, are not read — conservative. The text around it has its
  // escapes resolved, and the interpolation ends at its own closing brace.
  const t = readTemplate(raw)
  if (t.kind !== 'interp') return undefined
  const inner = t.expr.trim()
  // A whole `${…}` is the value `resolveValue` is reading already: handing it
  // back reads it again one level shallower, up to eight times (7c security
  // gate round 6: 8–12× slower than `main` on large expressions). That read
  // finds no scalar the caller's does not — a function call gives a list.
  if (t.prefix === '' && t.suffix === '' && inner === t.expr) return undefined
  // Resolve the inner expression through `resolveValue` (handles sole refs,
  // `each.value.<field>`, and conservative ternaries — any single-interp
  // inner that resolves to a SCALAR literal). A pure `${ref}` never reaches
  // here; SOLE_REF/EACH_VALUE_FIELD handle it earlier in resolveValue. An
  // array-literal inner (a list-yielding function call like `concat(...)` —
  // the whole `${fn(...)}` has one interpolation) must NOT be string-coerced
  // (String(['a','b']) = 'a,b' is a false value); fall through so
  // tryEvalFunctionCall handles it instead.
  const innerValue = resolveValue(
    '$' + '{' + inner + '}',
    scope,
    depth - 1,
    provenance,
  )
  if (innerValue.kind !== 'literal')
    return t.prefix === '' && t.suffix === ''
      ? undefined
      : splicedCandidates(raw, innerValue.candidates)
  if (Array.isArray(innerValue.value)) return undefined
  // A sole interpolation is its expression's value, with its type — with
  // blanks or strip markers too (7c test gate round 20: a chosen
  // `"${~ var.port ~}"` read as "22", so a module's `== 22` picked the branch
  // Terraform does not).
  if (t.prefix === '' && t.suffix === '') return innerValue
  // A constant, so a literal: a number Terraform writes otherwise (`1e21`)
  // keeps JavaScript's text, as on `main` — leaving it unknown hid it from
  // `denyLiteral` wherever it flowed on, through a module argument, a local
  // or an enclosing template (7c gates rounds 14–16, 24; ROADMAP). Number
  // text a `number` type kept as written is the text Terraform writes for
  // it (`"+5"` is `5`, 7c gates round 23), else as written (`"-0"`).
  const value = innerValue.value
  const text =
    typeof value === 'string' && branchType(inner, scope) === 'number'
      ? (decimalText(value) ?? value)
      : String(value)
  // In NFC, as Terraform's string value is: text read from source (a quoted
  // instance index, `["K${var.s}"]`) keeps its code points (7c quality gate
  // round 8).
  return {
    kind: 'literal',
    value: `${t.prefix}${text}${t.suffix}`.normalize('NFC'),
  }
}

/** A plain reference: `var.x`, `local.y`, `each.value.z`, `count.index`. */
const PLAIN_REF = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/

/**
 * A whole `${…}` whose expression is one plain reference in parentheses or
 * beside a comment, written as that reference (`${(local.u)}` →
 * `${local.u}`); `raw` otherwise. Only the reference readers see it — every
 * evaluator reads `raw` (7c quality gate round 5: `user = (local.u)` was
 * neither followed nor unknown).
 */
function asRef(raw: string): string {
  const bare = bareOf(raw)
  return bare !== undefined && PLAIN_REF.test(bare)
    ? '$' + '{' + bare + '}'
    : raw
}

/**
 * The expression of a whole `${…}` without the parentheses, comments and
 * blanks around it; `undefined` when there are none (or it is no whole
 * `${…}`).
 */
function bareOf(raw: string): string | undefined {
  const inner = wholeInterpolation(raw)
  if (inner === undefined) return undefined
  const bare = unwrapped(inner)
  return bare === inner.trim() ? undefined : bare
}

/**
 * The literal an expression is, as hcl2json writes it bare: a quoted string
 * of plain text is its content as written (a template escape stays one — the
 * template reader applies it) in NFC, a number or a boolean its value.
 * `undefined` for anything else: a template, a backslash escape (not decoded
 * here), a heredoc, `null`.
 */
function literalOf(e: string): string | number | boolean | undefined {
  if (e[0] !== '"') return parseHclScalar(e)
  const content = plainQuoted(e)
  return content !== undefined && literalText(content) !== undefined
    ? content.normalize('NFC')
    : undefined
}

/**
 * The parser's output with every value that is one reference or one literal
 * in parentheses or beside a comment written as that reference (`asRef`) or
 * literal (`literalOf`; hcl2json folds `"${"x"}"` itself), at any depth — so
 * every reader sees one form: the module-call arguments, the scope, the
 * graph and association readers alike (7c quality gate round 6: `(local.u)`
 * was read by `resolveValue` only; security gate round 6: `("hunter2")` was
 * no literal). Keys are kept; objects are rebuilt with own properties (a
 * `__proto__` key stays a key).
 */
export function canonicalValues<T>(v: T): T {
  const canonical = (x: string): unknown => {
    if (!x.startsWith('$' + '{') || !/[(#/]/.test(x)) return x
    const bare = bareOf(x)
    if (bare === undefined) return x
    if (PLAIN_REF.test(bare)) return '$' + '{' + bare + '}'
    return literalOf(bare) ?? x
  }
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return canonical(x)
    if (Array.isArray(x)) return x.map(walk)
    if (x !== null && typeof x === 'object')
      return Object.fromEntries(
        Object.entries(x as Record<string, unknown>).map(([k, y]) => [
          k,
          walk(y),
        ]),
      )
    return x
  }
  return walk(v) as T
}

/**
 * Resolve a raw value. `provenance` is who wrote it (`imports.ts`); each
 * `var`/`local`/`each` hop takes the provenance of the key it reads, so a
 * resource ref names the module instance its text was written for (n4).
 */
function resolveValue(
  raw: unknown,
  scope: Scope,
  depth = 8,
  provenance: Provenance = 'unknown',
): NormalizedValue {
  if (raw === MAYBE_CONSTANT_VALUE) return MAYBE_CONSTANT
  if (typeof raw === 'string') {
    // each.value.<field> — field access on a for_each OBJECT element
    // (ROADMAP #9). SOLE_REF matches only `each.value`/`each.key` exactly;
    // the dotted-field form is handled here by extracting the named field
    // from the `each.value` scope entry (set by for_each expansion). A
    // for_each over SCALARS has a non-object each.value → field access
    // degrades to unresolved (honest — a scalar has no fields).
    const ref = asRef(raw)
    // A ref in the call's text is the CALLER's (`imports.ts`): never this
    // module's `var`/`local`/`each` of that name — a map key the call wrote
    // reached here as `each.key` (7c quality gate round 5).
    const isRef = SOLE_REF.test(ref) || EACH_VALUE_FIELD.test(ref)
    // What the caller read of it says whether it may be a constant (a map
    // key the call wrote as `"${local.k}"`, 7c gates round 25).
    if (
      isRef &&
      (provenance === 'caller' || callTextHere(scope, raw, provenance))
    )
      return callTextConstant(scope, raw, provenance, depth)
        ? { kind: 'unresolved', expr: raw, candidates: MAYBE_CANDIDATES }
        : { kind: 'unresolved', expr: raw }
    const ef = EACH_VALUE_FIELD.exec(ref)
    if (ef) {
      if (depth <= 0) return { kind: 'unresolved', expr: raw }
      const eachVal = scope.get('each.value')
      // A part of a value that may be a constant may be one.
      if (eachVal === MAYBE_CONSTANT_VALUE) return MAYBE_CONSTANT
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
          return resolveValue(
            fieldVal,
            scope,
            depth - 1,
            provenanceOf(scope, 'each.value'),
          )
      }
      // A child iterating a resource (`for_each = aws_s3_bucket.this`):
      // `each.value.<attr>` is that attribute of each instance in turn — the
      // whole resource, as `[each.key]` is (gate round 3).
      const target = eachVal === undefined ? overOf(scope)?.target : undefined
      const parent = target === undefined ? null : OPERAND_REF.exec(target)
      if (
        parent !== null &&
        target === `${parent[1]}.${parent[2]}` &&
        isResourceType(parent[1] as string)
      )
        return {
          kind: 'unresolved',
          expr: raw,
          resolvedRef: { type: parent[1] as string, name: parent[2] as string },
        }
      return { kind: 'unresolved', expr: raw }
    }
    const m = SOLE_REF.exec(ref)
    if (m) {
      const key = soleRefKey(m)
      if (depth > 0 && scope.has(key))
        return resolveValue(
          scope.get(key),
          scope,
          depth - 1,
          provenanceOf(scope, key),
        )
      return { kind: 'unresolved', expr: raw }
    }
    // The call's text that did not settle in the caller (`call-args.ts`) is
    // not evaluated here: its `var`/`local` refs are the CALLER's, and this
    // is the module's scope (7c security gate round 3) — unresolved.
    if (provenance === 'caller') return toValue(raw, scope, depth, provenance)
    // Conservative ternary eval (#16) — only the safe strict-equality form;
    // anything else returns undefined and falls through to unresolved.
    const ternary = tryEvalTernary(raw, scope, depth, provenance)
    if (ternary !== undefined) return ternary
    // Conservative string-concat eval (ROADMAP #5) — `prefix${sole_ref}suffix`
    // where the sole var/local/each ref resolves to a literal. Multi-
    // interpolation strings and compound inner exprs stay unresolved.
    const concat = tryEvalConcat(raw, scope, depth, provenance)
    if (concat !== undefined) return concat
    // Function-call eval (ROADMAP "compound caller inputs") — `toset`/`tolist`/
    // `concat`/`flatten` over resolvable list arguments. Returns a literal
    // array; any non-list / unresolvable / unknown-function arg returns
    // undefined so the caller falls through to unresolved (never a guess).
    const fn = tryEvalFunctionCall(raw, scope, depth, 'template', provenance)
    if (fn !== undefined) return fn
  }
  // The scope resolves a ref's instance index (`data[each.key]`, P2).
  return toValue(raw, scope, depth, provenance)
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
function resolveCidrList(
  raws: unknown[],
  scope: Scope,
  writer: Writer,
): NormalizedValue[] {
  const out: NormalizedValue[] = []
  for (const raw of raws) {
    if (typeof raw === 'string') {
      const list = resolveListExpr(raw, scope)
      if (list) {
        // Items a function or a reference gave: who wrote them is not tracked.
        for (const c of list) out.push(resolveValue(c, scope))
        continue
      }
    }
    out.push(resolveValue(raw, scope, 8, writer(raw)))
  }
  return out
}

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
  form: 'template' | 'bare' = 'template',
  provenance: Provenance = 'unknown',
): NormalizedValue | undefined {
  if (depth <= 0 || callTextHere(scope, raw, provenance)) return undefined
  // hcl2json wraps an attribute's function call in `${…}`: a template is
  // read only when it is exactly that one interpolation. A function's own
  // argument (`resolveArgValue`) is a bare expression.
  const s = form === 'bare' ? raw.trim() : wholeInterpolation(raw)?.trim()
  if (s === undefined) return undefined
  const m = /^([a-z_][a-z0-9_]*)\s*\(/.exec(s)
  if (!m || m[1] === undefined) return undefined
  const fname = m[1]
  const inner = callInner(s, fname)
  if (inner === null) return undefined
  const args = splitTopLevelArgs(inner)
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
  if (/^[a-z_][a-z0-9_]*\s*\(/.test(s)) {
    const v = tryEvalFunctionCall(s, scope, depth - 1, 'bare')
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

/**
 * The variable name pluvian reserves for an unknown module argument
 * (`call-args.ts`, `UNKNOWN_ARGUMENT` = `${var.<this>}`). It is never bound in
 * any scope: a declaration of that name would give every unknown a value.
 */
export const RESERVED_UNKNOWN_VARIABLE = '__pluvian_unknown_module_argument__'

/**
 * The variable name pluvian reserves for a value it cannot know that may be
 * a constant written in the file (`MAYBE_CONSTANT_VALUE`): never bound, like
 * `RESERVED_UNKNOWN_VARIABLE` (7c security gate round 24).
 */
export const RESERVED_MAYBE_CONSTANT_VARIABLE =
  '__pluvian_unknown_may_be_constant__'

/**
 * A value pluvian cannot know that may be a constant written in the file —
 * `for_each` entries whose keys evaluate alike, one of which wrote a constant.
 * Read as an unknown everywhere, and by `denyLiteral` as could-not-evaluate
 * (`Candidates.constant`): the plain unknown reads as a reference, which
 * passes (7c security gate round 24: different constants under one key
 * passed; `main` flagged them).
 */
export const MAYBE_CONSTANT_VALUE =
  '$' + '{var.' + RESERVED_MAYBE_CONSTANT_VARIABLE + '}'

const MAYBE_CONSTANT: NormalizedValue = {
  kind: 'unresolved',
  expr: MAYBE_CONSTANT_VALUE,
  candidates: { refs: [], open: true, constant: true },
}

/** Whether `name` is a variable pluvian reserves: never bound in any scope. */
export const isReservedVariable = (name: string): boolean =>
  name === RESERVED_UNKNOWN_VARIABLE ||
  name === RESERVED_MAYBE_CONSTANT_VARIABLE

/**
 * Whether a raw value may be a constant written in the file: a number, a
 * bool, text, a directive splicing nothing in, an expression an operand of
 * which is one (`operandShape`), a value marked so — or a list or map holding
 * one. Not `null`, nor a reference, nor text built from one.
 */
export function mayHoldConstant(raw: unknown, depth = 8): boolean {
  if (typeof raw === 'number' || typeof raw === 'boolean') return true
  if (raw === null || typeof raw !== 'object')
    return typeof raw === 'string' && mayBeConstantText(raw)
  if (depth <= 0) return false
  let byDepth = heldConstants.get(raw)
  const hit = byDepth?.get(depth)
  if (hit !== undefined) return hit
  const out = (Array.isArray(raw) ? raw : Object.values(raw)).some((x) =>
    mayHoldConstant(x, depth - 1),
  )
  if (byDepth === undefined) {
    byDepth = new Map()
    heldConstants.set(raw, byDepth)
  }
  byDepth.set(depth, out)
  return out
}

/**
 * `mayHoldConstant` of each list or map, by depth: one every instance holds
 * (`for_each` elements naming one `local`) is walked once, not once an
 * instance (7c quality gate round 25: 6× `main` at 3000 instances). Nothing
 * writes a list or map once it is read.
 */
const heldConstants = new WeakMap<object, Map<number, boolean>>()

function mayBeConstantText(raw: string): boolean {
  if (raw === MAYBE_CONSTANT_VALUE) return true
  const t = readTemplate(raw)
  if (t.kind === 'text') return true
  if (t.kind === 'interp' && t.prefix === '' && t.suffix === '')
    return operandShapes(t.expr).constant
  return t.kind === 'compound' && t.directive && !t.interpolates
}

/**
 * Two values one key holds, unknown which — written by `provenance`, read in
 * `scope`: may it be a constant?
 */
const eitherOf = (
  a: unknown,
  b: unknown,
  scope: Scope,
  provenance: Provenance,
): string =>
  mayBeConstantIn(a, scope, provenance) || mayBeConstantIn(b, scope, provenance)
    ? MAYBE_CONSTANT_VALUE
    : UNKNOWN_VALUE

/**
 * Whether a value written by `provenance` may be a constant in `scope`: one
 * written in the file (`mayHoldConstant`), or one naming one — a reference
 * to a value written in the file, a conditional a branch of which names
 * one — as a conditional's branch is read (7c gates round 25: read as text
 * alone, keys that evaluate alike over `local.fallback` passed). A list or
 * map holding one.
 */
function mayBeConstantIn(
  v: unknown,
  scope: Scope,
  provenance: Provenance,
  depth = 8,
): boolean {
  if (mayHoldConstant(v)) return true
  if (typeof v === 'string') {
    const s = settledIn(v, scope, provenance)
    return s.literal !== undefined || s.mayBeConstant
  }
  return (
    v !== null &&
    typeof v === 'object' &&
    depth > 0 &&
    (Array.isArray(v) ? v : Object.values(v)).some((x) =>
      mayBeConstantIn(x, scope, provenance, depth - 1),
    )
  )
}

/**
 * The unknown a text pluvian cannot work out becomes: the one that may be a
 * constant when an operand of it is one (`var.c ? "S3cret" : x.value.pw`) —
 * never the plain unknown, which reads as a reference (7c security gate
 * round 24, the user's decision).
 */
export const unknownOf = (text: string): string =>
  mayHoldConstant(text) ? MAYBE_CONSTANT_VALUE : UNKNOWN_VALUE

/** Set by `buildScope`: each variable's declared type whose conversion pluvian applies. */
const VAR_TYPES_KEY = '\0varTypes'

/**
 * Set by `buildScope`: each variable's declared type read whole
 * (`type-tree.ts`), objects and tuples too; `null` for one pluvian cannot
 * read (7c gates round 24).
 */
const VAR_TREES_KEY = '\0varTrees'

/**
 * Set by `buildScope`, then `carryConversion`: what a key's value carries
 * that the module's own declarations do not say (7c gates rounds 21–24).
 * `kept`: a variable holding text Terraform converts that pluvian holds as
 * written — number text where its type has a number, a number pluvian
 * cannot write where it has text (`keptIn`); text built from it may be
 * written otherwise than Terraform writes it (`argumentRoute`). `types`: a
 * module variable with no type, bound to a value whose type pluvian knows —
 * a caller's declared one, the type a conditional's branches unify to —
 * holds that type's value: Terraform passes the converted value. `trees`:
 * such a variable bound to a value whose type is an object's or a tuple's.
 * `unknown`: a module variable holding a value pluvian cannot be sure
 * Terraform holds alike — kept as written and converted again to another
 * type; a value a conditional of a type pluvian cannot tell chose, which
 * Terraform may make text (`maybeText`); number text, or a number, a
 * conversion on the way may have written otherwise (`mayDiffer`). Round 20
 * recorded the values instead, and refused the same text in any variable;
 * round 23 counted any declared type as a conversion.
 */
const CARRIED_KEY = '\0carried'

interface Carried {
  readonly kept: Set<string>
  readonly types: Map<string, Declared>
  readonly trees: Map<string, TypeTree | null>
  readonly unknown: Set<string>
}

const carriedOf = (scope: Scope): Carried | undefined =>
  scope.get(CARRIED_KEY) as Carried | undefined

/** The type `var.<name>` declares, when it is a `Declared`. */
function declaredOf(scope: Scope, name: string): Declared | undefined {
  const table = scope.get(VAR_TYPES_KEY)
  return table instanceof Map
    ? (table.get(name) as Declared | undefined)
    : undefined
}

/** The declared type whose conversion `key`'s value carries: its own, or a caller's. */
function typeCarried(key: string, scope: Scope): Declared | undefined {
  const carried = carriedOf(scope)?.types.get(key)
  if (carried !== undefined || !key.startsWith('var.')) return carried
  return declaredOf(scope, key.slice(4))
}

/**
 * `key`'s type read whole: a caller's it carries, else its own. `null`:
 * declared, but not a type pluvian reads; `undefined`: no type.
 */
function treeOf(key: string, scope: Scope): TypeTree | null | undefined {
  const carried = carriedOf(scope)?.trees.get(key)
  if (carried !== undefined || !key.startsWith('var.')) return carried
  const table = scope.get(VAR_TREES_KEY)
  return table instanceof Map
    ? (table.get(key.slice(4)) as TypeTree | null | undefined)
    : undefined
}

/** A `Declared` type as a tree. */
const treeOfDeclared = (d: Declared): TypeTree =>
  typeof d === 'string'
    ? { kind: d }
    : { kind: d.map ? 'map' : 'list', of: treeOfDeclared(d.of) }

/** A `type = …` as hcl2json gives it, read whole; `null` for one pluvian cannot read. */
function typeTreeOf(raw: unknown): TypeTree | null | undefined {
  if (raw === undefined) return undefined
  const t = typeof raw === 'string' ? wholeInterpolation(raw) : undefined
  return (t === undefined ? undefined : typeTree(t)) ?? null
}

/**
 * The reference a sole interpolation is, in parentheses or not:
 * `var.<name>`, `local.<name>` or `each.value`.
 */
function soleReference(raw: unknown): string | undefined {
  const inner = typeof raw === 'string' ? wholeInterpolation(raw) : undefined
  const ref = inner === undefined ? undefined : unwrapped(inner)
  return ref !== undefined && REFERENCE.test(ref) ? ref : undefined
}

const REFERENCE = /^(?:(?:var|local)\.[A-Za-z0-9_-]+|each\.value)$/

/** `toset(<ref>)` or `tolist(<ref>)`: the collection it converts. */
const COLLECTION_OF =
  /^(?:toset|tolist)\(\s*((?:var|local)\.[A-Za-z0-9_-]+)\s*\)$/

/** The collection a `for_each` names: alone, or under `toset`/`tolist`. */
function collectionNamed(forEach: unknown): string | undefined {
  const inner =
    typeof forEach === 'string' ? wholeInterpolation(forEach) : undefined
  const named =
    inner === undefined ? undefined : COLLECTION_OF.exec(unwrapped(inner))
  return named?.[1]
}

/**
 * The variable or local a `for_each` iterates: named alone (`var.m`), or
 * under `toset`/`tolist`.
 */
function collectionRef(forEach: unknown): string | undefined {
  const alone = soleReference(forEach)
  return alone !== undefined && alone !== 'each.value'
    ? alone
    : collectionNamed(forEach)
}

/**
 * The declared type of an element of the collection a `for_each` names
 * (`key`: the element's, for an object's attributes), and of its parts.
 * `'unknown'`: a collection converted twice; `HELD`: none declared.
 */
function elementPart(
  forEach: unknown,
  scope: Scope,
  steps: readonly Step[],
  key?: string,
): BranchType | undefined | typeof HELD | 'unknown' {
  const named = collectionRef(forEach)
  if (named === undefined) return HELD
  const at = aliasEnd(named, scope)
  if (carriedOf(scope)?.unknown.has(at)) return 'unknown'
  const declared = typeCarried(at, scope)
  if (declared !== undefined)
    return typeof declared === 'object'
      ? partOf(declared.of, undefined, steps)
      : undefined
  const tree = elementTree(treeOf(at, scope), key)
  return partOf(undefined, tree, steps)
}

/** The type of a collection's element, read whole (`key`: the element's). */
function elementTree(
  tree: TypeTree | null | undefined,
  key?: string,
): TypeTree | null | undefined {
  if (tree === undefined || tree === null) return tree
  if (tree.kind === 'list' || tree.kind === 'set' || tree.kind === 'map')
    return tree.of
  if (tree.kind === 'any') return tree
  if (tree.kind === 'object' && key !== undefined)
    return tree.fields.get(key) ?? null
  return null
}

/** How `conversionOf` reads one argument's text: worked out once per scope. */
type Plan =
  | { readonly kind: 'fixed'; readonly type: Declared | 'unknown' | undefined }
  | { readonly kind: 'element'; readonly steps: readonly Step[] }
  | { readonly kind: 'branches'; readonly parts: readonly string[] }

const NO_PLAN: Plan = { kind: 'fixed', type: undefined }

/**
 * The type Terraform gives the argument `raw` (the call's text), where
 * pluvian knows it: the declared type of the value it names — through
 * aliases, a part of a declared value (`var.cfg.port`), or an element of
 * the typed collection the call's `forEach` names — or the type a
 * conditional's branches unify to (`conditionalType`; `element`: the type
 * of this call's element, and its parts), written in the call or held by
 * the local it names. `'unknown'`: a value converted twice (`Carried`).
 * `key`: the element's, which names its attribute in an object (7c
 * security gate round 24 — read with none, each element of an object had
 * no type, and every verdict came out the other way round). Read once per
 * text (7c gates round 24: per instance, 4000 instances of a long
 * conditional took over 300 s).
 */
function conversionOf(
  raw: unknown,
  scope: Scope,
  forEach: unknown,
  element?: (steps: readonly Step[]) => BranchType | undefined,
  key?: string,
): Declared | 'unknown' | undefined {
  if (typeof raw !== 'string') return undefined
  const plan = remembered(scope, 'c\0' + raw, () => planOf(raw, scope))
  if (plan.kind === 'fixed') return plan.type
  if (plan.kind === 'branches')
    return conditionalType(plan.parts, scope, element)
  const part = elementPart(forEach, scope, plan.steps, key)
  if (part === 'unknown') return part
  // A whole element of a typed collection is that collection's element
  // type, whatever it is; a part of one, a scalar's.
  const named = collectionRef(forEach)
  const declared =
    named === undefined ? undefined : typeCarried(aliasEnd(named, scope), scope)
  if (plan.steps.length === 0 && typeof declared === 'object')
    return declared.of
  return scalarOf(part)
}

const scalarOf = (part: unknown): 'number' | 'string' | 'bool' | undefined =>
  part === 'number' || part === 'string' || part === 'bool' ? part : undefined

function planOf(raw: string, scope: Scope): Plan {
  const inner = wholeInterpolation(raw)
  if (inner === undefined) return NO_PLAN
  const t = unwrapped(inner)
  const parts = conditionalParts(t)
  if (parts !== undefined)
    return parts.some((p) => pathOf(unwrapped(p))?.root === 'each.value')
      ? { kind: 'branches', parts }
      : { kind: 'fixed', type: conditionalType(parts, scope) }
  const path = pathOf(t)
  if (path === undefined) return NO_PLAN
  if (path.root === 'each.value') return { kind: 'element', steps: path.steps }
  const key = aliasEnd(path.root, scope)
  if (carriedOf(scope)?.unknown.has(key))
    return { kind: 'fixed', type: 'unknown' }
  const type = typeCarried(key, scope)
  if (path.steps.length > 0)
    return {
      kind: 'fixed',
      type: scalarOf(partOf(type, treeOf(key, scope), path.steps)),
    }
  if (type !== undefined) return { kind: 'fixed', type }
  const held = scope.get(key)
  const branches =
    typeof held === 'string' && !writtenByCall(scope, held)
      ? conditionalBranches(held)
      : undefined
  return {
    kind: 'fixed',
    type: branches === undefined ? undefined : conditionalType(branches, scope),
  }
}

/**
 * The type a conditional's branches unify to (`unified`): `'unknown'`
 * beside a value converted twice; `undefined` where pluvian cannot tell
 * it. `element`: the type of the call's `each.value`, and of its parts.
 */
function conditionalType(
  branches: readonly string[],
  scope: Scope,
  element?: (steps: readonly Step[]) => BranchType | undefined,
): Declared | 'unknown' | undefined {
  const unknown = carriedOf(scope)?.unknown
  const types: Array<BranchType | undefined> = []
  for (const b of branches) {
    const t = unwrapped(b)
    const path = pathOf(t)
    if (path?.root === 'each.value') types.push(element?.(path.steps))
    else if (REFERENCE.test(t) && unknown?.has(aliasEnd(t, scope)))
      return 'unknown'
    else types.push(branchType(t, scope))
  }
  const type = unified(types)
  return type === 'null' ? undefined : type
}

/**
 * The type of this call's `each.value`, or of a part of it: its typed
 * collection's element type, else what the element holds (`heldType`: a
 * conditional is the type its branches unify to). `undefined` with no
 * element.
 */
function elementType(
  forEach: unknown,
  el: ForEachElement | undefined,
  scope: Scope,
  steps: readonly Step[],
): BranchType | undefined {
  if (el === undefined || el.unkeyed) return undefined
  const part = elementPart(forEach, scope, steps, el.key)
  if (part === 'unknown') return undefined
  if (part !== HELD) return part
  const held = heldAt(el.value, steps)
  return held === NONE ? undefined : heldType(held, scope, TYPE_DEPTH)
}

/**
 * What the values a call names passed through on the way (7c gates rounds
 * 23–24). `typed`: a variable holding text a conversion kept as written
 * (`Carried.kept`), or one converted twice — text built from it may be
 * written otherwise than Terraform writes it. `unsure`: a conditional of a
 * type pluvian cannot tell (`conditionalType`), written there, held by a
 * local named alone, or the call's element.
 */
interface Route {
  readonly typed: boolean
  readonly unsure: boolean
}

const NO_ROUTE: Route = { typed: false, unsure: false }

/** How deep `valueRoute` reads: past it, a value may be anything. */
const ROUTE_DEPTH = 16
const DEEP: Route = { typed: true, unsure: true }

/**
 * A route `valueRoute` worked out, and how deep it read: one cut short by
 * the depth is not reused where more is left (7c security gate round 24 —
 * a long alias chain made a shallow reference read as `DEEP`).
 */
interface Read {
  readonly route: Route
  readonly depth: number
  readonly cut: boolean
}

/**
 * Each scope's routes, by value: a collection is read once, not again for
 * each instance and argument (7c gates round 22 — 33 s for 8000 instances
 * of five arguments).
 */
const routes = new WeakMap<Scope, Map<unknown, Read>>()

/** How many times a read was cut short by the depth, so far. */
let cuts = 0

const joined = (a: Route, b: Route): Route =>
  a.typed === (a.typed || b.typed) && a.unsure === (a.unsure || b.unsure)
    ? a
    : { typed: a.typed || b.typed, unsure: a.unsure || b.unsure }

/** The route of a value a scope holds: text, or a collection's items. */
function valueRoute(value: unknown, scope: Scope, depth = ROUTE_DEPTH): Route {
  if (
    value === null ||
    (typeof value !== 'string' && typeof value !== 'object')
  )
    return NO_ROUTE
  if (depth <= 0) {
    cuts++
    return DEEP
  }
  let known = routes.get(scope)
  if (known === undefined) {
    known = new Map()
    routes.set(scope, known)
  }
  const hit = known.get(value)
  if (hit !== undefined && (!hit.cut || hit.depth >= depth)) return hit.route
  // A value that names itself is invalid: it reads as naming nothing.
  known.set(value, { route: NO_ROUTE, depth: Infinity, cut: false })
  const before = cuts
  let route = NO_ROUTE
  if (typeof value === 'string') route = textRoute(value, scope, depth)
  else
    for (const item of Object.values(value)) {
      route = joined(route, valueRoute(item, scope, depth - 1))
      if (route.typed && route.unsure) break
    }
  known.set(value, { route, depth, cut: cuts !== before })
  return route
}

/** The route of text: the variables and locals it names, the conditional it is. */
function textRoute(text: string, scope: Scope, depth: number): Route {
  if (writtenByCall(scope, text)) return NO_ROUTE
  const carried = carriedOf(scope)
  const parts = conditionalBranches(text)
  const type = parts === undefined ? 'none' : conditionalType(parts, scope)
  let route: Route = {
    typed: false,
    unsure: type === undefined || type === 'unknown',
  }
  const alone = soleReference(text) ?? collectionNamed(text)
  for (const [root, name] of referenceTokens(text)) {
    const key = `${root}.${name}`
    if (root === 'var')
      route = joined(route, {
        typed:
          carried !== undefined &&
          (carried.kept.has(key) || carried.unknown.has(key)),
        unsure: false,
      })
    else if (root === 'local') {
      const held = valueRoute(scope.get(key), scope, depth - 1)
      route = joined(route, {
        typed: held.typed,
        unsure: held.unsure && key === alone,
      })
    }
  }
  return route
}

/**
 * The route of a call's argument: its text's, and for `each.*` its
 * element's. The element is unsure by its own value, not a sibling's
 * (7c quality gate round 24); it is typed by its collection's, and its key
 * only where the collection is a set or a list — a map's keys are never
 * converted.
 */
function argumentRoute(
  raw: unknown,
  scope: Scope,
  forEach: unknown,
  el: ForEachElement | undefined,
): Route {
  const route = valueRoute(raw, scope)
  if (typeof raw !== 'string') return route
  const names = elementNames(raw)
  if (names.size === 0) return route
  const collection = valueRoute(forEach, scope)
  const value = names.has('value')
  const own =
    el === undefined || el.unkeyed ? collection : valueRoute(el.value, scope)
  return joined(route, {
    typed:
      collection.typed &&
      (value || (names.has('key') && keyedByItem(forEach, scope))),
    unsure: value && own.unsure,
  })
}

/** The `each.*` an argument names (`key`, `value`), read once for its text. */
const elementNames = readOnce(
  (raw): ReadonlySet<string> =>
    new Set(
      referenceTokens(raw)
        .filter(([root]) => root === 'each')
        .map(([, name]) => name),
    ),
)

/** Whether a `for_each`'s keys are its items (a set, a list), not a map's keys. */
function keyedByItem(forEach: unknown, scope: Scope): boolean {
  if (typeof forEach !== 'string') return Array.isArray(forEach)
  const inner = wholeInterpolation(forEach)
  if (inner === undefined) return true
  if (/^(?:toset|tolist)\s*\(/.test(unwrapped(inner))) return true
  const named = collectionRef(forEach)
  if (named === undefined) return true
  const key = aliasEnd(named, scope)
  const declared = typeCarried(key, scope)
  if (typeof declared === 'object') return !declared.map
  const tree = treeOf(key, scope)
  if (tree !== undefined && tree !== null && tree.kind !== 'any')
    return tree.kind === 'list' || tree.kind === 'set'
  const held = scope.get(key)
  return held === null || typeof held !== 'object' || Array.isArray(held)
}

/**
 * Whether text a conversion on the way may have written otherwise is that
 * text to the module (`own`: its variable's type): number text pluvian
 * cannot read as Terraform writes it, where the module keeps it as it is —
 * text, or a number Terraform holds that pluvian holds as text — or a
 * number pluvian cannot write as Terraform does. Text no number spells (a
 * version, a CIDR) is never converted; a `number` module variable converts
 * it again (`declaredValue`).
 */
function mayDiffer(bound: unknown, own: Declared | undefined): boolean {
  if (typeof bound === 'number')
    return own === undefined && !printsAsTerraform(bound)
  if (typeof bound !== 'string' || !isDecimalText(bound)) return false
  if (own === 'string') return decimalText(bound) !== bound
  return own === undefined && numberOfText(bound) === undefined
}

/**
 * Whether a value a conditional of a type pluvian cannot tell chose may be
 * text to the module: a number or bool, or number text (which Terraform may
 * hold as a number), in a variable with no type to convert it.
 */
const maybeText = (bound: unknown, own: Declared | undefined): boolean =>
  own === undefined &&
  (typeof bound === 'number' ||
    typeof bound === 'boolean' ||
    (typeof bound === 'string' && isDecimalText(bound)))

const sameType = (a: Declared, b: Declared): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

/** Whether `type`'s conversion keeps any part of `value` as written. */
function keptUnder(value: unknown, type: Declared): boolean {
  let kept = false
  asDeclared(value, type, () => {
    kept = true
  })
  return kept
}

/**
 * Whether text a conditional chose is number text Terraform writes its own
 * way and pluvian cannot (`decimalText`: `-0`, `1e1000` a `number` type
 * kept): the text of a branch of a number, chosen. Text written as text is
 * that text (7c quality gate round 24 — refused whichever branch was
 * chosen).
 */
function unwritableChosen(raw: unknown, bound: unknown, scope: Scope): boolean {
  if (typeof bound !== 'string' || !isDecimalText(bound)) return false
  if (typeof raw !== 'string') return false
  // Read once per text, not per instance.
  const unwritten = remembered(scope, 'u\0' + raw, () => {
    const ref = soleReference(raw)
    const parts = conditionalBranches(
      ref === undefined ? raw : scope.get(aliasEnd(ref, scope)),
    )
    return parts?.map((b) => unwrittenAs(b, scope)) ?? []
  })
  return unwritten.includes(bound)
}

/**
 * The text a branch of a number pluvian cannot write as Terraform does
 * reads as, chosen beside text (`tryEvalTernary`): a literal is the text
 * of the number it parses to (`-0` is "0"); a `number` variable's kept
 * text is that text. `undefined` for any other branch.
 */
function unwrittenAs(branch: string, scope: Scope): string | undefined {
  const t = unwrapped(branch)
  if (HCL_NUMBER.test(t)) {
    if (decimalText(t) !== undefined) return undefined
    const n = literalNumber(t)
    return n === undefined ? t : String(asText(n))
  }
  const key = REFERENCE.test(t) ? aliasEnd(t, scope) : undefined
  const held =
    key !== undefined && typeCarried(key, scope) === 'number'
      ? scope.get(key)
      : undefined
  return typeof held === 'string' && decimalText(held) === undefined
    ? held
    : undefined
}

/**
 * The type read whole a sole reference passes, where no `Declared` says it
 * (an object's, a tuple's): the module reads its parts by it.
 */
function passedTree(
  raw: unknown,
  scope: Scope,
  forEach: unknown,
  el: ForEachElement | undefined,
): TypeTree | null | undefined {
  const inner = typeof raw === 'string' ? wholeInterpolation(raw) : undefined
  const path = inner === undefined ? undefined : pathOf(unwrapped(inner))
  if (path === undefined) return undefined
  let tree: TypeTree | null | undefined
  if (path.root === 'each.value') {
    const named = collectionRef(forEach)
    const at = named === undefined ? undefined : aliasEnd(named, scope)
    if (at === undefined || typeCarried(at, scope) !== undefined)
      return undefined
    tree = elementTree(treeOf(at, scope), el?.unkeyed ? undefined : el?.key)
  } else {
    const key = aliasEnd(path.root, scope)
    if (typeCarried(key, scope) !== undefined) return undefined
    tree = treeOf(key, scope)
  }
  if (tree === undefined || tree === null) return tree
  return treeAt(tree, path.steps) ?? null
}

/**
 * Record what a module argument carries from its caller (`Carried`): `raw`
 * is the call's text, `bound` the value the caller settled it to, `el` the
 * call's element. A value is unknown only where Terraform may hold it
 * otherwise than pluvian does: converted twice; chosen by a conditional of
 * a type pluvian cannot tell, where the module does not convert it; number
 * text a conversion on the way may have written otherwise (`mayDiffer`).
 * The route is read only for a value one of those could be (7c gates round
 * 24: read for every argument, a large collection was read again per
 * instance).
 */
export function carryConversion(
  moduleScope: Scope,
  name: string,
  raw: unknown,
  bound: unknown,
  callerScope: Scope,
  forEach: unknown,
  el?: ForEachElement,
): void {
  const carried = carriedOf(moduleScope)
  if (carried === undefined) return
  const key = `var.${name}`
  const own = declaredOf(moduleScope, name)
  const from = conversionOf(
    raw,
    callerScope,
    forEach,
    (steps) => elementType(forEach, el, callerScope, steps),
    // An unkeyed element's key is a placeholder, never an attribute's name.
    el === undefined || el.unkeyed ? undefined : el.key,
  )
  if (from === 'unknown') carried.unknown.add(key)
  else if (from === undefined) {
    const text = maybeText(bound, own)
    const differs = mayDiffer(bound, own)
    if (text || differs) {
      const route = argumentRoute(raw, callerScope, forEach, el)
      if ((route.unsure && text) || (route.typed && differs))
        carried.unknown.add(key)
    }
    const tree =
      own === undefined ? passedTree(raw, callerScope, forEach, el) : undefined
    if (tree !== undefined) carried.trees.set(key, tree)
  } else if (own === undefined) {
    if (from === 'string' && unwritableChosen(raw, bound, callerScope))
      carried.unknown.add(key)
    else {
      carried.types.set(key, from)
      // Text a conditional chose a number or bool for: that text.
      if (from === 'string') moduleScope.set(key, asText(bound))
    }
  } else if (
    !sameType(own, from) &&
    !(own === 'number' && typeof bound === 'number') &&
    keptUnder(bound, from)
  ) {
    // Number text a `string` variable converts, from a value a `number`
    // type kept as written: the text Terraform writes for that number
    // (7c gates round 22).
    const text =
      own === 'string' && typeof bound === 'string'
        ? decimalText(bound)
        : undefined
    if (text === undefined) carried.unknown.add(key)
    else moduleScope.set(key, text)
  }
  if (carried.unknown.has(key)) return
  // What it holds that a conversion kept as written (`Carried.kept`).
  const ownTree = treeOf(key, moduleScope)
  const tree =
    ownTree !== undefined
      ? ownTree
      : from !== undefined && from !== 'unknown'
        ? treeOfDeclared(from)
        : undefined
  if (tree !== undefined && keptIn(moduleScope.get(key), tree ?? undefined))
    carried.kept.add(key)
}

/**
 * A declared type whose conversion changes how a value reads (7c security
 * gate round 10): `number`, `bool`, `string`, or a list, set or map of one.
 * A `string` reads a number or bool as its text: `==` compares text with
 * text (7c quality gate round 11 — `80` held as a number never equalled
 * `"80"`).
 */
type Declared =
  | 'number'
  | 'bool'
  | 'string'
  | { readonly of: Declared; readonly map: boolean }

/** A `type = …` as hcl2json gives it (`${list(number)}`), when it is a `Declared`. */
function declaredType(raw: unknown): Declared | undefined {
  const t = typeof raw === 'string' ? wholeInterpolation(raw) : undefined
  return t === undefined ? undefined : typeNamed(t.replace(/\s+/g, ''))
}

function typeNamed(t: string): Declared | undefined {
  if (t === 'number' || t === 'bool' || t === 'string') return t
  const m = /^(list|set|map)\((.+)\)$/.exec(t)
  const of = m?.[2] === undefined ? undefined : typeNamed(m[2])
  return of === undefined ? undefined : { of, map: m?.[1] === 'map' }
}

/**
 * A number or bool as a `string` variable holds it: its text. A number
 * pluvian cannot write as Terraform does stays the number, as on `main`:
 * still a constant (`denyLiteral`), and no text for a text check to compare
 * (7c gates round 15 — unknown hid the constant).
 */
const asText = (value: unknown): unknown => {
  if (typeof value === 'boolean') return String(value)
  if (typeof value !== 'number') return value
  return printsAsTerraform(value) ? String(value) : value
}

/**
 * A value converted to its variable's declared type, as Terraform converts
 * it: `"080"` for a `number` is 80, whose key is `"80"` (7c security gate
 * round 10 — the string kept as written named no instance). A literal it
 * cannot convert is unknown (Terraform refuses it); a template is left to
 * resolve. It calls `kept` for a part it keeps as written.
 */
function asDeclared(
  value: unknown,
  type: Declared,
  kept?: () => void,
): unknown {
  if (typeof type === 'object') {
    const item = (v: unknown): unknown => asDeclared(v, type.of, kept)
    if (type.map)
      return value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, item(v)]),
          )
        : value
    return Array.isArray(value) ? value.map(item) : value
  }
  if (type === 'string') {
    const text = asText(value)
    if (typeof text === 'number') kept?.()
    return text
  }
  if (typeof value !== 'string') return value
  const text = literalText(value)
  if (text === undefined) return value
  const known = type === 'number' ? numberOfText(text) : boolOfText(text)
  if (known !== undefined) return known
  // Number text pluvian cannot read exactly (`"4111111111111111"`, `"1e21"`)
  // stays as written, as on `main`: unknown hid a constant from
  // `denyLiteral` (7c gates round 16) — so is text that only starts like a
  // number (`"0x10"`), which Terraform refuses. Any other text is unknown.
  if (type !== 'number' || !looksNumeric(text)) return UNKNOWN_VALUE
  kept?.()
  return value
}

/** A module argument as the module reads it: converted to `var.<name>`'s declared type. */
export function declaredValue(
  scope: Scope,
  name: string,
  value: unknown,
): unknown {
  const type = declaredOf(scope, name)
  return type === undefined ? value : asDeclared(value, type)
}

/** Collect `variable` defaults and `locals` from all parsed files. */
export function buildScope(roots: Hcl2JsonRoot[]): Scope {
  const scope: Scope = new Map()
  const types = new Map<string, Declared>()
  scope.set(VAR_TYPES_KEY, types)
  const trees = new Map<string, TypeTree | null>()
  scope.set(VAR_TREES_KEY, trees)
  const carried: Carried = {
    kept: new Set(),
    types: new Map(),
    trees: new Map(),
    unknown: new Set(),
  }
  scope.set(CARRIED_KEY, carried)
  scope.set(MEMO_KEY, new Map())
  // Each resource's `for_each`, as written: a child iterating the same
  // collection iterates the same keys (`iteratesKeysOf`).
  const forEach = new Map<string, unknown>()
  for (const root of roots)
    for (const [type, byName] of Object.entries(root.resource ?? {}))
      for (const [name, blocks] of Object.entries(byName ?? {})) {
        const b = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
        if (b.for_each !== undefined) forEach.set(`${type}.${name}`, b.for_each)
      }
  scope.set(FOR_EACH_KEY, forEach)
  for (const root of roots) {
    for (const [name, blocks] of Object.entries(root.variable ?? {})) {
      if (isReservedVariable(name)) continue
      const b = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
      const type = declaredType(b.type)
      if (type !== undefined) types.set(name, type)
      const tree = typeTreeOf(b.type)
      if (tree !== undefined) trees.set(name, tree)
      if ('default' in b) {
        const value =
          type === undefined ? b.default : asDeclared(b.default, type)
        scope.set(`var.${name}`, value)
        if (tree !== undefined && keptIn(value, tree ?? undefined))
          carried.kept.add(`var.${name}`)
      }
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
 * One ingress block, its values written by `writer`: the resource's own
 * text, or `dynamic` content's (7c gates round 25: read with no writer, an
 * open port the module wrote that read the same as its call's text passed).
 */
function mapIngressObj(o: unknown, scope: Scope, writer: Writer): IngressRule {
  const oo = asObject(o)
  const raw = oo.cidr_blocks
  // hcl2json gives `cidr_blocks` as an array (list literal) OR a string (a
  // whole-list ref like `var.allowed_cidrs`, or a list-yielding function call
  // like `concat(...)`/`toset(...)`). resolveCidrList handles all three shapes
  // and spreads a function-call result into individual cidr entries.
  const raws: unknown[] = Array.isArray(raw)
    ? raw
    : raw !== undefined
      ? [raw]
      : []
  return {
    fromPort: resolveValue(oo.from_port, scope, 8, writer(oo.from_port)),
    toPort: resolveValue(oo.to_port, scope, 8, writer(oo.to_port)),
    cidrBlocks: resolveCidrList(raws, scope, writer),
  }
}

/** Inline `<name> { ... }` blocks (name is 'ingress' or 'egress'). */
function inlineBlocks(
  block: Record<string, unknown>,
  name: string,
  scope: Scope,
): IngressRule[] {
  const raw = block[name]
  return Array.isArray(raw)
    ? raw.map((i) => mapIngressObj(i, scope, OWN_TEXT))
    : []
}

/**
 * The value an expression resolves to in `scope`, when the resolver can
 * settle it to a literal (sole refs, `each.value.<field>`, single-interp
 * concatenation, the conservative ternary, modelled function calls);
 * `undefined` otherwise — `settledIn`'s literal, read with no writer. The
 * engine reads through `settledIn`, with the writer; tests read this.
 */
export function resolveLiteral(
  raw: unknown,
  scope: Scope,
): Scalar | readonly Scalar[] | undefined {
  return settledIn(raw, scope).literal
}

/** What `settledIn` reads. */
export interface Settled {
  /** The literal it settles to. */
  readonly literal?: Scalar | readonly Scalar[]
  /**
   * It does not settle, and may be a constant written in the file there: a
   * conditional a branch of which is one, or names one (`Candidates.constant`).
   */
  readonly mayBeConstant: boolean
}

/**
 * `raw` in `scope`, as written by `provenance` (`imports.ts`): its literal,
 * or whether it may be a constant — what a module cannot read of the call's
 * text (7c security gate round 24, the user's decision: `call-args.ts`,
 * `ImportTable.constant`).
 */
export function settledIn(
  raw: unknown,
  scope: Scope,
  provenance: Provenance = 'unknown',
): Settled {
  const v = resolveValue(raw, scope, 8, provenance)
  return v.kind === 'literal'
    ? { literal: v.value, mayBeConstant: false }
    : {
        mayBeConstant:
          v.candidates?.constant === true || directiveOfText(v.expr),
      }
}

/**
 * A directive with no live interpolation — text whichever branch runs, as
 * `denyLiteral` reads it (`isHardcoded`) — or one pluvian cannot read to its
 * end. hcl2json writes a conditional in a template, or in a map key, so:
 * `"${var.c ? each.key : "S3cret"}"` as `%{if var.c}…%{else}S3cret%{endif}`
 * (7c gates round 26: neither was one that may be a constant, and as a
 * key it was the plain unknown at the next call — `denyLiteral` passed).
 */
function directiveOfText(expr: string): boolean {
  const t = readTemplate(expr)
  return (
    t.kind === 'compound' &&
    t.directive &&
    (!t.interpolates || t.unread === true)
  )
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
  /** Set to who wrote the value returned (`imports.ts`), when given. */
  from?: { provenance: Provenance },
): unknown | undefined {
  if (typeof raw === 'string') {
    const m = SOLE_REF.exec(raw)
    if (m) {
      const key = soleRefKey(m)
      if (depth <= 0 || !scope.has(key)) return undefined
      if (from) from.provenance = provenanceOf(scope, key)
      return resolveRaw(scope.get(key), scope, depth - 1, from)
    }
    // `each.value.<field>`: the field of this element, as `resolveValue` reads
    // it — so a list held there is a list too (7c quality gate).
    const ef = EACH_VALUE_FIELD.exec(raw)
    if (ef) {
      const el = scope.get('each.value')
      if (
        depth <= 0 ||
        el === null ||
        typeof el !== 'object' ||
        Array.isArray(el)
      )
        return undefined
      if (!Object.hasOwn(el, ef[1]!)) return undefined
      if (from) from.provenance = provenanceOf(scope, 'each.value')
      return resolveRaw(
        (el as Record<string, unknown>)[ef[1]!],
        scope,
        depth - 1,
        from,
      )
    }
    // A compound expr / function call, or a directive (its text is not its
    // value). Plain text is returned RAW, escapes and all: a caller that
    // reads it again (`toValue`) resolves them once, never twice.
    if (literalText(raw) === undefined) return undefined
  }
  return raw
}

/**
 * A `count` as Terraform reads it: a number, or text it converts to one
 * (7c gates round 12 — a `string` variable holds `0` as "0", and `count =
 * "2"` is two instances). Anything else, number text pluvian cannot read
 * exactly included, is `undefined`: the resource is followed once.
 */
function countNumber(count: unknown, scope: Scope): number | undefined {
  const resolved = typeof count === 'string' ? resolveRaw(count, scope) : count
  if (typeof resolved === 'number') return resolved
  const text = typeof resolved === 'string' ? literalText(resolved) : undefined
  if (text === undefined) return undefined
  const exact = numberOfText(text)
  if (exact !== undefined) return exact
  // Number text pluvian cannot read exactly is still past the bound when its
  // nearest double is (`"1e21"`): many instances, not unknown (7c test gate
  // round 15). Below it, it is followed once, as before.
  const near = looksNumeric(text) ? Number(text) : Number.NaN
  return near > MAX_COUNT_INSTANCES ? near : undefined
}

/**
 * The most instances a `count` expands to (7c gates round 13: unbounded,
 * `count = 1e9` hung or ran out of memory). A larger count is followed once,
 * as a count that does not resolve.
 */
export const MAX_COUNT_INSTANCES = 10_000

/**
 * Resolve a `count` against scope to decide if a resource/module is disabled.
 * A literal 0 (or a var/local that resolves to it, or the text "0") →
 * disabled, no instances; pluvian skips it silently (no skip note — it is
 * correct, not a gap). Any compound expression (`var.x ? 0 : 1`) does not
 * resolve → false → follow once honestly. Shared by resource-level
 * (`normalize`) and module-level (`followModules`) count handling.
 */
export const countIsZero = (count: unknown, scope: Scope): boolean =>
  countNumber(count, scope) === 0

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

/** A value pluvian cannot know: the reserved variable is never bound. */
const UNKNOWN_VALUE = '$' + '{var.' + RESERVED_UNKNOWN_VARIABLE + '}'

/** An iteration pluvian cannot read: followed once, with no `each.*`. */
const unknownIteration = (): ForEachElement[] => [
  { key: '?', value: undefined, unkeyed: true },
]

/**
 * A map's elements, keyed in NFC: Terraform keys every map in NFC, and
 * hcl2json gives a bare key as written (a Kelvin sign stays one), while an
 * index is read in NFC — so `{ \u212Aey = 1 }` is the instance `["Key"]`
 * (7c security gate round 8). Keys equal in NFC are one instance whose
 * value is unknown, unless both wrote the same: Terraform keeps the later
 * one, but hcl2json writes a map's keys sorted, so which came later is
 * lost (gates rounds 9–10). Its values were written by `provenance`, and
 * are read in `scope` for whether either may be a constant (`eitherOf`).
 */
function mapElements(
  map: Record<string, unknown>,
  scope: Scope,
  provenance: Provenance,
): ForEachElement[] {
  const byKey = new Map<string, unknown>()
  for (const [key, value] of Object.entries(map)) {
    const k = key.normalize('NFC')
    const seen = byKey.get(k)
    byKey.set(
      k,
      byKey.has(k) && seen !== value
        ? eitherOf(seen, value, scope, provenance)
        : value,
    )
  }
  return [...byKey].map(([key, value]) => ({ key, value }))
}

/**
 * The elements keyed by what Terraform evaluates each key to (P2): hcl2json
 * gives a key as its source text — a template (`${var.env}-logs`), a key in
 * parentheses, a template escape — which no index names. Plain text is its
 * text, escapes applied; any other key is resolved in `scope`, as written by
 * whoever wrote the collection — the call's text is never evaluated in the
 * module (`callTextHere`). `undefined` when a key does not resolve: the keys
 * are unknown, though each value may not be (7c quality and security gates
 * round 9: the shipped `iam-*-no-inline-policy` rules passed a resource
 * whose keys are prefixed with a variable). Keys that evaluate alike are one
 * instance, as Terraform makes them (gates round 10): a set's repeated
 * element (its value is its key), or map entries — whose value is unknown
 * unless they wrote the same.
 */
function evaluatedKeys(
  elements: ForEachElement[],
  provenance: Provenance,
  scope: Scope,
): ForEachElement[] | undefined {
  const out = new Map<string, ForEachElement>()
  // Keys whose every element so far is its own key (a set's): one value.
  const valueIsKey = new Set<string>()
  for (const el of elements) {
    if (el.unkeyed) return elements
    const key = evaluatedKey(el.key, provenance, scope)
    if (key === undefined) return undefined
    // A number or bool element of a set is its text (`toset([80, "80"])`).
    const isKey =
      el.value === el.key ||
      ((typeof el.value === 'number' || typeof el.value === 'boolean') &&
        String(el.value) === el.key)
    const seen = out.get(key)
    if (seen === undefined) {
      out.set(key, { ...el, key })
      if (isKey) valueIsKey.add(key)
    } else if (seen.value !== el.value) {
      const both = isKey && valueIsKey.has(key)
      if (!both) valueIsKey.delete(key)
      out.set(key, {
        key,
        value: both
          ? asTemplateText(key)
          : eitherOf(seen.value, el.value, scope, provenance),
      })
    }
  }
  return [...out.values()]
}

function evaluatedKey(
  raw: string,
  provenance: Provenance,
  scope: Scope,
): string | undefined {
  const text = literalText(raw)
  if (text !== undefined) return text.normalize('NFC')
  const v = resolveValue(raw, scope, 8, provenance)
  return v.kind === 'literal' && !Array.isArray(v.value) && v.value !== null
    ? String(v.value).normalize('NFC')
    : undefined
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
  // Written where the `for_each` is: `scope`'s own text.
  if (forEach && typeof forEach === 'object' && !Array.isArray(forEach)) {
    return mapElements(forEach as Record<string, unknown>, scope, 'own')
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
    const from: { provenance: Provenance } = { provenance: 'unknown' }
    const resolved = resolveRaw(forEach, scope, 8, from)
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
      return mapElements(
        resolved as Record<string, unknown>,
        scope,
        from.provenance,
      )
    }
    // Unresolvable (no default, unknown function, compound expression) →
    // follow once honestly, no `each.*` bindings.
    return unknownIteration()
  }
  return unknownIteration()
}

/** One `dynamic` instance's substitution, and what it writes into the content. */
interface Substitution {
  readonly iterator: string
  /** The element; `undefined`: not known. */
  readonly el: unknown
  /** What content naming the iterator that is not substituted becomes. */
  readonly settle: (text: string) => unknown
  /** The element's parts written into the content. */
  readonly inserted: unknown[]
  /** The content's own text, left as written. */
  readonly kept: Set<string>
}

/**
 * Substitute `<iterator>.value[.field]` references with the element value,
 * in nested blocks too; `el` undefined: the element is not known. A field the
 * element does not hold — an element that is no known object (a `local`
 * named in the `for_each` list), or an `optional(...)` field it left out,
 * whose type default is not read here — is unknown, never unset (7c quality
 * gate round 5); only an explicit `null` is unset. Whatever still names the
 * iterator (`<iterator>.key`, a compound expression over it) is what it
 * settles to without the element (`settledContent`): left as written,
 * `ip_configuration.value.pip` read as a resource named
 * `ip_configuration.value` — a definite edge to nothing (round 6).
 */
function substituteValue(v: unknown, s: Substitution): unknown {
  if (typeof v === 'string') {
    const it = escapeRegExp(s.iterator)
    const field = new RegExp(
      `^\\$\\{${it}\\.value\\.([A-Za-z0-9_-]+)\\}$`,
    ).exec(v)
    if (field) {
      // Own fields only: `<iterator>.value.constructor` is not a field.
      const el = s.el
      const known = el !== null && typeof el === 'object' && !Array.isArray(el)
      const name = field[1] as string
      return known && Object.hasOwn(el, name)
        ? inserted(s, (el as Record<string, unknown>)[name])
        : UNKNOWN_VALUE
    }
    if (v === '$' + '{' + s.iterator + '.value}')
      return s.el === undefined ? UNKNOWN_VALUE : inserted(s, s.el)
    if (namesIterator(v, s.iterator)) return s.settle(v)
    s.kept.add(v)
    return v
  }
  if (Array.isArray(v)) return v.map((x) => substituteValue(x, s))
  if (v !== null && typeof v === 'object')
    // fromEntries defines own properties: a `__proto__` key stays a key.
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        substituteValue(x, s),
      ]),
    )
  return v
}

const inserted = (s: Substitution, part: unknown): unknown => {
  s.inserted.push(part)
  return part
}

/** Whether a string refers to `<iterator>.*` in a live expression. */
const namesIterator = (s: string, iterator: string): boolean =>
  s.includes(iterator) && referenceTokens(s).some(([t]) => t === iterator)

/** Names a scope holds values by, which an iterator may take too. */
const SCOPE_NAMES = new Set(['each', 'count', 'var', 'local'])

/**
 * Content naming the iterator in an expression pluvian does not substitute
 * (`<iterator>.key`, a conditional over `<iterator>.value`), read where it is
 * written, the iterator unknown: its value, where it settles without it;
 * else the unknown that may be a constant where an operand is one or names
 * one — a `local`, a variable's default (7c gates round 25, the user's
 * decisions Q1 and Q2: read as text alone, `local.fallback` passed
 * `denyLiteral`). An iterator named as the scope's own names (`iterator =
 * each`) is read as text alone: the scope holds other values by them.
 */
function settledContent(
  text: string,
  iterator: string,
  scope: Scope,
  provenance: Provenance,
): unknown {
  if (SCOPE_NAMES.has(iterator)) return unknownOf(text)
  const s = settledIn(text, scope, provenance)
  const lit = s.literal
  if (lit !== undefined && !Array.isArray(lit))
    return typeof lit === 'string' ? asTemplateText(lit) : lit
  return lit !== undefined || s.mayBeConstant
    ? MAYBE_CONSTANT_VALUE
    : unknownOf(text)
}

/**
 * Every text in a list or map, at any depth: an element's part nested in
 * blocks below the `dynamic` is the element's too (7c security gate round
 * 26: looked up 8 levels down, a deeper one was the content's, and the
 * call's text was read with the module's names). Remembered per list or map
 * — nothing writes one once it is read — so a part many attributes or
 * instances insert is walked once (round 26: walked again for each, it was
 * quadratic).
 */
const textsIn = new WeakMap<object, ReadonlySet<string>>()

function textsOf(value: object): ReadonlySet<string> {
  const hit = textsIn.get(value)
  if (hit !== undefined) return hit
  const out = new Set<string>()
  const seen = new Set<object>()
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const v = stack.pop()
    if (typeof v === 'string') out.add(v)
    else if (v !== null && typeof v === 'object' && !seen.has(v)) {
      seen.add(v)
      const known = textsIn.get(v)
      if (known !== undefined) for (const t of known) out.add(t)
      // A loop, not `push(...xs)`: a long list would overflow the arguments.
      else
        for (const x of Array.isArray(v) ? v : Object.values(v)) stack.push(x)
    }
  }
  textsIn.set(value, out)
  return out
}

/** Whether an inserted part is, or holds, the text `raw`. */
const holdsText = (part: unknown, raw: string): boolean =>
  typeof part === 'string'
    ? part === raw
    : part !== null && typeof part === 'object' && textsOf(part).has(raw)

/**
 * One `dynamic` instance: its content with `el` substituted
 * (`substituteValue`; `undefined`: the element is not known), and who wrote
 * each value in it — the element's parts, `fromElement`; the content's own
 * text, `writer`. Text both wrote, when they are not one writer, is
 * either's (`unknown`). One writer for the whole instance read the module's
 * own text in it that read the same as the call's as the call's, and a
 * hardcoded password passed (7c gates round 25).
 */
function substituted(
  content: Record<string, unknown>,
  iterator: string,
  el: unknown,
  scope: Scope,
  writer: Writer,
  fromElement: Writer,
): { readonly body: Record<string, unknown>; readonly writer: Writer } {
  const s: Substitution = {
    iterator,
    el,
    settle: (text) => settledContent(text, iterator, scope, writer(text)),
    inserted: [],
    kept: new Set(),
  }
  // fromEntries defines own properties: a `__proto__` key stays a key.
  const body = Object.fromEntries(
    Object.entries(content).map(([k, v]) => [k, substituteValue(v, s)]),
  )
  if (s.inserted.length === 0) return { body, writer }
  // Each part once: many attributes may insert the same one.
  const parts = [...new Set(s.inserted)]
  return {
    body,
    writer: (raw) => {
      if (typeof raw !== 'string') return writer(raw)
      if (!parts.some((p) => holdsText(p, raw))) return writer(raw)
      const e = fromElement(raw)
      return s.kept.has(raw) && e !== writer(raw) ? 'unknown' : e
    },
  }
}

/**
 * A `dynamic` block's elements and who wrote them: a collection a reference
 * holds was written where that is (`resolveRaw`'s `from`); one written here,
 * by whoever wrote this content.
 */
function dynamicElements(
  forEach: unknown,
  scope: Scope,
  writer: Writer,
): { readonly elements: unknown[] | undefined; readonly from: Writer } {
  const from: { provenance: Provenance } = { provenance: 'unknown' }
  const collection = resolveRaw(forEach, scope, 8, from)
  return {
    elements: Array.isArray(collection)
      ? collection
      : collection && typeof collection === 'object'
        ? Object.values(collection)
        : undefined,
    from: typeof forEach === 'string' ? writtenBy(from.provenance) : writer,
  }
}

/**
 * `dynamic "ingress" { content { ... } }` blocks. When the `for_each`
 * collection resolves (via scope) to a concrete list/map of literals, the
 * block is EXPANDED — one ingress per element, with `<iterator>.value`
 * references substituted — so it yields a definite verdict. When the
 * collection cannot be resolved (a var without default, a `toset(...)` or
 * other function call, `each.*`), the content is kept as-is with its
 * values unresolved, correctly yielding "could not evaluate". The content
 * is the resource's own text; the element's parts, whoever wrote them.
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
    const { elements, from } = dynamicElements(dobj.for_each, scope, OWN_TEXT)
    for (const el of elements ?? [undefined])
      for (const c of contents) {
        const s = substituted(asObject(c), iterator, el, scope, OWN_TEXT, from)
        out.push(mapIngressObj(s.body, scope, s.writer))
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
      fromPort: resolveValue(block.from_port, scope, 8, 'own'),
      toPort: resolveValue(block.to_port, scope, 8, 'own'),
      cidrBlocks: resolveCidrList(cidrs, scope, OWN_TEXT),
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
    const a = resolveValue(actionRaw, scope, 8, 'own')
    if (a.kind === 'literal' && a.value === 'deny') return null
  }
  const cidrs: unknown[] = []
  if (o.cidr_block !== undefined) cidrs.push(o.cidr_block)
  if (o.ipv6_cidr_block !== undefined) cidrs.push(o.ipv6_cidr_block)
  return {
    fromPort: resolveValue(o.from_port, scope, 8, 'own'),
    toPort: resolveValue(o.to_port, scope, 8, 'own'),
    cidrBlocks: resolveCidrList(cidrs, scope, OWN_TEXT),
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
  const egress = resolveValue(block.egress, scope, 8, 'own')
  // The text "true"/"1" is the bool the provider reads (7c security gate
  // round 11: a `string` variable holds `true` as "true").
  const outbound =
    egress.kind === 'literal' &&
    (egress.value === true ||
      (typeof egress.value === 'string' && boolOfText(egress.value) === true))
  if (outbound) return []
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

/** A literal string (plain text, escapes resolved), or undefined. */
const litStr = (v: unknown): string | undefined =>
  typeof v === 'string' ? literalText(v) : undefined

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
  // Both are required: a rule without them is not valid Terraform.
  if (o.direction === undefined || o.access === undefined) return []
  // Resolved like any value (`each.value.access`); one that is known and not
  // inbound-allow opens nothing. Unknown (a directive, a var with no value):
  // the rule may or may not admit traffic.
  const direction = resolveValue(o.direction, scope, 8, 'own')
  const access = resolveValue(o.access, scope, 8, 'own')
  if (direction.kind === 'literal' && direction.value !== 'Inbound') return []
  if (access.kind === 'literal' && access.value !== 'Allow') return []
  const admitsUnknown =
    direction.kind !== 'literal' || access.kind !== 'literal'

  const srcRaw = o.source_address_prefixes ?? o.source_address_prefix
  const sources = (Array.isArray(srcRaw) ? srcRaw : [srcRaw]).filter(
    (s) => s !== undefined,
  )
  const cidrBlocks = sources.map((s): NormalizedValue => {
    const v = resolveValue(s, scope, 8, 'own')
    return v.kind === 'literal' &&
      typeof v.value === 'string' &&
      AZURE_ANY_SOURCE.has(v.value)
      ? { kind: 'literal', value: '0.0.0.0/0' }
      : v
  })

  const portRaw = o.destination_port_ranges ?? o.destination_port_range
  const ports = Array.isArray(portRaw) ? portRaw : [portRaw]
  return ports.map((p): IngressRule => {
    // Resolved first: `each.value.port` is a range string like any other.
    const v = resolveValue(p, scope, 8, 'own')
    const pair =
      v.kind === 'literal' && typeof v.value === 'string'
        ? parsePortRange(v.value)
        : undefined
    const rule: IngressRule = pair
      ? {
          fromPort: { kind: 'literal', value: pair.from },
          toPort: { kind: 'literal', value: pair.to },
          cidrBlocks,
        }
      : { fromPort: v, toPort: v, cidrBlocks }
    return admitsUnknown ? { ...rule, admitsUnknown } : rule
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
  const cidrBlocks = resolveCidrList(srcRaw, scope, OWN_TEXT)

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
        const un = resolveValue(p, scope, 8, 'own')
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
    const t = resolveValue(block.type, scope, 8, 'own')
    if (t.kind === 'literal' && t.value === 'egress') return []
    // Field names differ from the modern rule: `cidr_blocks` /
    // `ipv6_cidr_blocks` (lists), not `cidr_ipv4` / `cidr_ipv6` (scalars).
    const cidrs: unknown[] = []
    if (Array.isArray(block.cidr_blocks)) cidrs.push(...block.cidr_blocks)
    if (Array.isArray(block.ipv6_cidr_blocks))
      cidrs.push(...block.ipv6_cidr_blocks)
    return [
      {
        fromPort: resolveValue(block.from_port, scope, 8, 'own'),
        toPort: resolveValue(block.to_port, scope, 8, 'own'),
        cidrBlocks: resolveCidrList(cidrs, scope, OWN_TEXT),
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

// Object-literal keys (`ident = …`) in an HCL expression string. A single
// `=` (not `==`/`>=`/etc.) is HCL's attribute-assignment operator, so this
// reliably picks up flat map keys inside a `merge(...)` argument.
const OBJECT_KEY = /([A-Za-z_][A-Za-z0-9_-]*)\s*=(?!=)/g
// A whole argument that is exactly one `var.x` / `local.y` ref (optionally
// `${…}`-wrapped). Only such TOP-LEVEL merge args contribute tag keys — refs
// inside an object literal's *values* (e.g. `Ou = var.ou`) must not count.
const ARG_REF = /^\$?\{?\s*(var|local)\.([A-Za-z0-9_-]+)\s*\}?$/

/** The substring inside the outermost `fname( … )` call, or null if the
 *  string does not start with `fname(`, the parens are unbalanced, or the
 *  call is not the whole expression (`concat(a)[0]` is an element, not the
 *  list). The general form of the merge-only helper below; used by the
 *  function-call evaluator (`tryEvalFunctionCall`) to extract any function's
 *  argument list. */
function callInner(value: string, fname: string): string | null {
  const m = new RegExp(`^${fname}\\s*\\(`).exec(value)
  if (!m) return null
  let depth = 0
  const start = m[0].length
  for (let i = start; i < value.length; i++) {
    const c = value[i]
    if (c === '(') depth++
    else if (c === ')') {
      if (depth > 0) depth--
      else if (value.slice(i + 1).trim() === '') return value.slice(start, i)
      else return null
    }
  }
  return null
}

/** The substring inside the outermost `merge( … )`, or null if unbalanced. */
function mergeInner(value: string): string | null {
  return callInner(value, 'merge')
}

/** Split an argument list on top-level commas, respecting (), {}, [], quotes. */
function splitTopLevelArgs(inner: string): string[] {
  const args: string[] = []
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
    else if (c === ',' && depth === 0) {
      args.push(inner.slice(start, i))
      start = i + 1
    }
  }
  args.push(inner.slice(start))
  return args.map((a) => a.trim()).filter((a) => a.length > 0)
}

/**
 * Resolve ONE `merge(...)` argument to a partial map result, or null.
 * Shared by `resolveMergeMap`. An arg may be: an object literal (`{ K = V }`),
 * a sole `var`/`local` reference, or a nested function call (merge or other).
 * Object literals carry their literal values when fully knowable; if any
 * value is a ref/compound, parseHclValue rejects the whole object and we fall
 * back to KEY-PRESENCE extraction (the partial-key semantic tags rely on: a
 * ref-valued key like `{ Ou = var.ou }` still proves Ou is present). Returns
 * `{map, complete}`: `complete` is true only when the arg is fully knowable
 * (merge only adds keys, so an incomplete arg means the merged set could grow).
 */
function resolveMergeArg(
  arg: string,
  scope: Scope,
  depth: number,
  /** In the call's text: its `var`/`local` refs are the caller's — unknown. */
  foreign: boolean,
): { map: Record<string, unknown>; complete: boolean } | null {
  const s = arg.trim()
  if (s.length === 0) return { map: {}, complete: true }
  // Object literal — prefer a full structural parse (value-producing); fall
  // back to OBJECT_KEY presence when any value is a ref/compound. Either way
  // the KEY SET is fully knowable (the identifiers are literal), so this arg
  // is always `complete` for the key-presence purpose tags rely on — ref
  // values make the VALUE unknowable (stored undefined), not the key presence.
  if (s[0] === '{') {
    const parsed = parseHclValue(s)
    if (
      parsed !== UNRESOLVED &&
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      return { map: { ...(parsed as Record<string, unknown>) }, complete: true }
    }
    // Ref-valued (or compound) entries — keep presence, values undefined.
    const map: Record<string, unknown> = {}
    for (const m of s.match(OBJECT_KEY) ?? [])
      map[m.replace(/\s*=$/, '')] = undefined
    return { map, complete: true }
  }
  // Sole var/local ref — follow to its value and recurse (handles a ref whose
  // value is itself a merge expr or another ref chain).
  const ref = ARG_REF.exec(s)
  if (ref && ref[1] !== undefined && ref[2] !== undefined) {
    const key = `${ref[1]}.${ref[2]}`
    if (foreign || !scope.has(key)) return { map: {}, complete: false }
    return resolveMergeMap(scope.get(key), scope, depth - 1)
  }
  // Nested function call — recurse for merge; other functions degrade.
  if (/^[a-z_][a-z0-9_]*\s*\(/.test(s)) {
    return resolveMergeMap(s, scope, depth - 1, foreign)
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
  /** Read in the call's text already (a nested call of it). */
  inCallText = false,
): { map: Record<string, unknown>; complete: boolean } | null {
  if (value === undefined) return { map: {}, complete: true }
  if (value && typeof value === 'object' && !Array.isArray(value))
    return { map: value as Record<string, unknown>, complete: true }
  if (typeof value !== 'string' || depth <= 0) return null
  // The call's text (`merge(var.base, { … })` passed as `tags`) names the
  // CALLER's `var.base`: unknown here, never this module's of the same name
  // (7c quality gate round 4). Its literal maps still prove their keys.
  const foreign = inCallText || writtenByCall(scope, value)

  // Sole var/local ref — follow the chain to its value.
  const ref = SOLE_REF.exec(value)
  if (foreign && ref) return null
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
    const inner = mergeInner(stripped)
    if (inner === null) return null
    const merged: Record<string, unknown> = {}
    let complete = true
    for (const arg of splitTopLevelArgs(inner)) {
      const sub = resolveMergeArg(arg, scope, depth - 1, foreign)
      if (sub === null) {
        complete = false // unresolvable — could add unknown keys
        continue
      }
      for (const [k, v] of Object.entries(sub.map)) merged[k] = v // later wins
      if (!sub.complete) complete = false
    }
    return { map: merged, complete }
  }

  return null // not a merge, not a ref, not an object → opaque
}

/**
 * Keys known to be present on a tags value, and whether that set is
 * COMPLETE. Delegates to `resolveMergeMap` (the generalized merge resolver)
 * and projects to the key set. Returns `null` when nothing can be determined
 * (an unresolvable reference or an opaque expression) — which becomes
 * "could not evaluate".
 */
function tagKeys(
  value: unknown,
  scope: Scope,
  depth = 8,
): { keys: string[]; complete: boolean } | null {
  const m = resolveMergeMap(value, scope, depth)
  if (m === null) return null
  return { keys: Object.keys(m.map), complete: m.complete }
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
  return r.complete ? { kind: 'resolved', keys } : { kind: 'partial', keys }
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
    if (env !== undefined) return resolveValue(env, scope, 8, 'own')
  }
  // Fall back to the provider default for `environment`, if any.
  const pdEnv = pd?.tagValues.environment
  return pdEnv === undefined ? undefined : resolveValue(pdEnv, scope)
}

// Blocks handled elsewhere (ingress/egress) or as tags — not attributes.
// Blocks handled elsewhere (ingress/egress) or as tags — not attributes.
// NOTE: `dynamic` is NOT here — it is expanded by `dynamicInstances` inside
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

/** One instance of a nested block: its body, who wrote it, whether it may not exist. */
interface BlockInstance {
  readonly body: Record<string, unknown>
  readonly writer: Writer
  /** From a `dynamic` whose `for_each` cannot be read: 0..n such blocks. */
  readonly maybe: boolean
}

/** A `dynamic "<name>"` block's instances, and what is known of its presence. */
interface DynamicInstances {
  readonly instances: BlockInstance[]
  /** Some element exists: the block is present. */
  definite: boolean
  /** The `for_each` cannot be read: the block may or may not be present. */
  conditional: boolean
}

/**
 * The `dynamic "<name>" { for_each = … content { … } }` blocks of a body, by
 * name, for any name EXCEPT ingress/egress/tags (those have dedicated
 * extractors — `dynamicBlocks` produces IngressRules, `tagsOf` reads the tags
 * map; collecting them here would duplicate). When the `for_each` collection
 * resolves to a concrete list/map, each element is one block instance, its
 * `<iterator>.value` references substituted; when it cannot be read (a var
 * without default, a function call) the content is one instance that may not
 * exist, its iterator references unknown. `collect` joins these with the
 * literal blocks of the same name: a `dynamic` block's elements are blocks
 * like any other (7c quality gate round 6 — collected straight into the
 * resource, the last element overwrote the others).
 */
function dynamicInstances(
  dyn: unknown,
  scope: Scope,
  writer: Writer,
): Map<string, DynamicInstances> {
  const out = new Map<string, DynamicInstances>()
  if (!dyn || typeof dyn !== 'object' || Array.isArray(dyn)) return out
  // hcl2json: `dynamic: { <name>: [ { for_each, content, iterator }, ... ] }`.
  for (const [name, entries] of Object.entries(
    dyn as Record<string, unknown>,
  )) {
    if (NON_ATTR_BLOCKS.has(name)) continue
    const found: DynamicInstances = out.get(name) ?? {
      instances: [],
      definite: false,
      conditional: false,
    }
    out.set(name, found)
    for (const entry of Array.isArray(entries) ? entries : []) {
      const dobj = asObject(entry)
      const contents = Array.isArray(dobj.content) ? dobj.content : []
      if (contents.length === 0) continue
      const iterator = typeof dobj.iterator === 'string' ? dobj.iterator : name
      const { elements, from } = dynamicElements(dobj.for_each, scope, writer)
      // Presence: non-empty → present; `[]` → absent (recording it was a
      // false-positive source for denyBlockPresence); unreadable → may be.
      if (elements && elements.length > 0) found.definite = true
      else if (!elements) found.conditional = true
      // The element's parts are whoever wrote them; the rest, this content's.
      for (const el of elements ?? [undefined])
        for (const c of contents)
          found.instances.push({
            ...substituted(asObject(c), iterator, el, scope, writer, from),
            maybe: elements === undefined,
          })
    }
  }
  return out
}

/**
 * Extract scalar attributes and list-valued attributes from a block,
 * recursing through nested blocks and flattening to dotted keys
 * (`vpc_config { public_access_cidrs = [...] }` -> list
 * `vpc_config.public_access_cidrs`; `metadata_options { http_tokens = x }`
 * -> attribute `metadata_options.http_tokens`). Maps (tags) are skipped;
 * ingress/egress are handled elsewhere; `dynamic "<name>"` blocks are
 * expanded by `dynamicInstances` (for any name except ingress/egress/tags).
 */
/**
 * Collect a (possibly repeated) nested block: every instance — the literal
 * `<name> {}` blocks (hcl2json gives N repeated blocks as an array of N) and
 * a `dynamic "<name>"`'s elements. A key that appears in only ONE block stays
 * a scalar attribute (backward-compatible with single-block rules); a key
 * that recurs is aggregated into `lists`, so no block's value is lost (the
 * BigQuery multi-`access{}` case), with the blocks that leave it out counted
 * (`absent`; one that may not exist adds an unknown item instead — 7c
 * quality gate round 6). A list inside the blocks keeps every block's items,
 * and their nested blocks — conditional ones too — are all recorded.
 */
function collectNestedBlocks(
  key: string,
  instances: readonly BlockInstance[],
  scope: Scope,
  out: Extracted,
): void {
  if (instances.length === 1) {
    const only = instances[0]!
    collect(key, only.body, scope, out, only.writer)
    return
  }
  const temps: Extracted[] = instances.map((b) => {
    const t: Extracted = {
      attributes: {},
      lists: {},
      blocks: [],
      conditionalBlocks: [],
    }
    collect(key, b.body, scope, t, b.writer)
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
    if (arr.length === 1) {
      out.attributes[k] = arr[0]!
      continue
    }
    const items = [...arr]
    let absent = 0
    temps.forEach((t, n) => {
      if (Object.hasOwn(t.attributes, k) || Object.hasOwn(t.lists, k)) return
      if (instances[n]!.maybe)
        items.push({ kind: 'unresolved', expr: UNKNOWN_VALUE })
      else absent++
    })
    out.lists[k] =
      absent > 0
        ? { kind: 'resolved', items, absent }
        : { kind: 'resolved', items }
  }
  // A list inside the blocks: every block's items, gathered once per key
  // (linear — copying the list for each block was quadratic); one block's
  // unreadable list makes it unreadable.
  const nested = new Map<string, NormalizedValue[] | null>()
  for (const t of temps)
    for (const [k, l] of Object.entries(t.lists)) {
      const acc = nested.get(k)
      if (l.kind !== 'resolved') nested.set(k, null)
      else if (acc === undefined) nested.set(k, [...l.items])
      else if (acc !== null) for (const x of l.items) acc.push(x)
    }
  for (const [k, acc] of nested) {
    const prev = out.lists[k]
    out.lists[k] =
      acc === null || prev?.kind === 'unresolved'
        ? { kind: 'unresolved' }
        : { kind: 'resolved', items: prev ? [...prev.items, ...acc] : acc }
  }
  // Every block's nested blocks, once each (a Set: linear in the blocks).
  const seen = new Set(out.blocks)
  const maybe = new Set(out.conditionalBlocks)
  for (const t of temps) {
    for (const b of t.blocks)
      if (!seen.has(b)) {
        seen.add(b)
        out.blocks.push(b)
      }
    for (const b of t.conditionalBlocks)
      if (!maybe.has(b)) {
        maybe.add(b)
        out.conditionalBlocks.push(b)
      }
  }
}

function collect(
  prefix: string,
  obj: Record<string, unknown>,
  scope: Scope,
  out: Extracted,
  /** Who wrote each value of `obj` (`imports.ts`, `Writer`). */
  writer: Writer,
): void {
  // `dynamic` may appear at ANY nesting depth (e.g. a `dynamic` inside a
  // `network_interface` block); its elements join the literal blocks of the
  // same name.
  const dynamics = dynamicInstances(obj.dynamic, scope, writer)
  const pathOf = (k: string) => (prefix ? `${prefix}.${k}` : k)
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || k === 'dynamic') continue // `null`: unset
    if (prefix === '' && (NON_ATTR_BLOCKS.has(k) || RESOURCE_META.has(k)))
      continue
    const key = pathOf(k)
    if (isNestedBlock(v)) {
      out.blocks.push(key) // record the block path (even if empty)
      const dyn = dynamics.get(k)
      dynamics.delete(k)
      if (dyn?.conditional) out.conditionalBlocks.push(key)
      const literal = v.map((body) => ({ body, writer, maybe: false }))
      collectNestedBlocks(
        key,
        dyn ? [...literal, ...dyn.instances] : literal,
        scope,
        out,
      )
    } else if (Array.isArray(v)) {
      out.lists[key] = {
        kind: 'resolved',
        items: v.map((x) => resolveValue(x, scope, 8, writer(x))),
      }
    } else if (typeof v !== 'object') {
      // A scalar-typed raw value (string/number/boolean). Usually resolves to
      // a scalar literal. BUT a function-call string (`'${concat(...)}'` etc.)
      // may resolve to a list literal — and that MUST route to `lists`, not
      // `attributes`, so the engine's scalar-attribute evaluators never see an
      // array where they expect a scalar (Phase 0 routing contract). An
      // unresolvable function call stays an `unresolved` NormalizedValue in
      // attributes (honest — not a known list, not a known scalar).
      const resolved = resolveValue(v, scope, 8, writer(v))
      // A ref to a whole list (`var.sgs`, maybe passed into a module): its
      // items, each resolved in this scope — a ref among them keeps its
      // resolved ref and origin (n4), where the list as one value had none.
      // The items were written where the list was (`from`).
      const from = { provenance: writer(v) }
      const held =
        resolved.kind === 'unresolved' ? resolveRaw(v, scope, 8, from) : v
      if (resolved.kind === 'literal' && Array.isArray(resolved.value)) {
        // A list a function builds (`concat(local.refs, [])`) holds its items
        // as written: one that is still a live template is read as a value,
        // by value, never as its text (7c quality gate round 24: `${var.pw}`
        // was a literal, a false `denyLiteral` violation).
        out.lists[key] = {
          kind: 'resolved',
          items: (resolved.value as readonly Scalar[]).map(
            (x): NormalizedValue =>
              typeof x === 'string' && readTemplate(x).kind !== 'text'
                ? resolveValue(x, scope, 8, 'unknown')
                : { kind: 'literal', value: x },
          ),
        }
      } else if (Array.isArray(held)) {
        out.lists[key] = {
          kind: 'resolved',
          items: held.map((x) => resolveValue(x, scope, 8, from.provenance)),
        }
      } else {
        out.attributes[key] = resolved
      }
    }
  }
  for (const [name, dyn] of dynamics) {
    const key = pathOf(name)
    if (dyn.definite) out.blocks.push(key)
    if (dyn.conditional) out.conditionalBlocks.push(key)
    if (dyn.instances.length > 0)
      collectNestedBlocks(key, dyn.instances, scope, out)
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
  // The resource's own block: text the module wrote (`imports.ts`).
  if (block) collect('', block, scope, out, OWN_TEXT)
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
 * comma splitter (like `splitTopLevelArgs`) would miss newline-separated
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
    if ((c === '$' || c === '%') && s[i + 1] === c && s[i + 2] === '{') {
      // The template escape `$${` / `%%{` is the text `${` / `%{`. Lenient
      // mode keeps it as written: its caller reads the string again
      // (`isInterpolated`), and must see an escape, not a live `${`.
      out += lenient ? c + c + '{' : c + '{'
      i += 2
      continue
    }
    if ((c === '$' || c === '%') && s[i + 1] === '{') {
      // An interpolation, or a directive: its text is not its value.
      if (!lenient) return UNRESOLVED
      // In lenient mode, keep it in the string so the caller can read it
      // (template.ts) and treat it as a reference: `${…}` for a hardcoded-value
      // check (`interpolates`), either one for a value (`literalText`).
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
 * inside the `${...}` wrapper) by matching balanced `()` inside the one
 * interpolation the string must be (template.ts) — `${jsonencode(…)}-x` or a
 * directive after it is not a policy document.
 */
function jsonencodeInner(raw: string): string | null {
  const expr = wholeInterpolation(raw)
  if (expr === undefined) return null
  return callInner(expr.trim(), 'jsonencode')?.trim() ?? null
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
  const text = literalText(raw)
  if (text !== undefined) {
    // Literal JSON (heredoc / inline string), its template escapes resolved
    // (`$${aws:username}` is the policy variable `${aws:username}`).
    try {
      doc = JSON.parse(text)
    } catch {
      return { kind: 'unresolved' }
    }
  } else {
    // Try jsonencode(<HCL literal>); fall back to unresolved for var/local/
    // other — and for a directive, whose text is not the document.
    const inner = jsonencodeInner(raw)
    if (inner === null) return { kind: 'unresolved' }
    const parsed = parseHclValue(inner)
    if (parsed === UNRESOLVED) return { kind: 'unresolved' }
    doc = parsed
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
    // `privileged` should be boolean true/false. A string that is not plain
    // text (an interpolation or a directive, kept in lenient mode) is marked
    // privilegedUnresolved, so denyPrivilegedContainers degrades to
    // could-not-evaluate rather than treating it as false.
    const privUnresolved =
      typeof priv === 'string' && literalText(priv) === undefined
    // Extract environment variables, marking each as literal or reference.
    const envRaw = co.environment
    const environment: EnvVar[] = Array.isArray(envRaw)
      ? envRaw.map((e) => {
          const eo = asObject(e)
          const name = typeof eo.name === 'string' ? eo.name : ''
          const value = typeof eo.value === 'string' ? eo.value : ''
          return envVar(name, value, !isInterpolated(value), value)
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

/**
 * An env var; `unread` when its value is a template pluvian cannot read to
 * its end — neither a reference nor text it knows (7c quality gate round 10:
 * every branch of one could be a plaintext secret, and it passed).
 */
const envVar = (
  name: string,
  value: string,
  isLiteral: boolean,
  raw: unknown,
): EnvVar =>
  typeof raw === 'string' && unreadTemplate(raw)
    ? { name, value, isLiteral, unread: true }
    : { name, value, isLiteral }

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
    const resolved = resolveValue(raw, scope, 8, 'own')
    const value =
      resolved.kind === 'literal'
        ? String(resolved.value)
        : (raw?.toString() ?? '')
    vars.push(envVar(name, value, isLit, raw))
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

/** Best-effort line of a `resource "type" "name"` block via text scan. */
function findLine(text: string, type: string, name: string): number {
  const lines = text.split(/\r?\n/)
  const needle = new RegExp(
    `resource\\s+"${escapeRegExp(type)}"\\s+"${escapeRegExp(name)}"`,
  )
  for (let i = 0; i < lines.length; i++) {
    if (needle.test(lines[i] ?? '')) return i + 1
  }
  return 1
}

/** Best-effort line of a `data "type" "name"` block via text scan. */
function findDataLine(text: string, type: string, name: string): number {
  const lines = text.split(/\r?\n/)
  const needle = new RegExp(
    `data\\s+"${escapeRegExp(type)}"\\s+"${escapeRegExp(name)}"`,
  )
  for (let i = 0; i < lines.length; i++) {
    if (needle.test(lines[i] ?? '')) return i + 1
  }
  return 1
}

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
  rawText: string,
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
        // A count past the bound is known to be many, unlike one that does
        // not resolve (`c ? 1 : 0`, at most one): an indexed ref to it names
        // one of unknown many instances (7c gates round 14).
        let many = false
        if (countRaw !== undefined) {
          // Resolve count: a literal number (`count = 3`) directly; a
          // var/local ref (`count = var.n`) via resolveRaw. count = 0 was
          // already skipped above, so a resolved count > 0 expands.
          const countVal = countNumber(countRaw, scope)
          many = typeof countVal === 'number' && countVal > MAX_COUNT_INSTANCES
          if (
            typeof countVal === 'number' &&
            countVal > 0 &&
            countVal <= MAX_COUNT_INSTANCES
          ) {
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
                  findLine(rawText, type, name),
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
          // count unresolvable (var.x ?: N, a compound expr) or past the
          // bound → fall through to a single instance, honestly (count.index
          // refs degrade to CNE).
        }
        const one = normalizeOne(
          type,
          name,
          block,
          file,
          findLine(rawText, type, name),
          scope,
          environmentOverride,
          pd,
          undefined,
          aliasFor(type, block),
          regionFor(aliasFor(type, block)),
          dataPolicies,
          moduleOutputPolicies,
        )
        out.push(many ? { ...one, instancesUnknown: true } : one)
        continue
      }

      // for_each present and non-empty → expand per element. `expandForEach`
      // never returns null here (for_each !== undefined) and never returns []
      // (forEachIsEmpty already returned for empty), so the array is non-empty.
      const iteration = elementsWrittenBy(block.for_each, scope)
      const expanded = expandForEach(block.for_each, scope) ?? []
      // Keyed by value; a `for_each` cannot name `each`, so its keys are
      // read without the enclosing module call's element.
      const keyed = evaluatedKeys(expanded, iteration, withoutIteration(scope))
      // Read once for every instance whose keys are unknown (7c quality gate
      // round 11: serialised per instance, a long map was quadratic).
      let over: IterationOver | undefined
      for (const el of keyed ?? expanded) {
        // Per-instance scope: copy the caller's scope so each.* bindings are
        // isolated to this instance (do NOT mutate the shared scope).
        // An UNRESOLVABLE for_each (`unkeyed`) → follow once with no each.*
        // and no instanceKey (one instance, honest). The binding is REMOVED,
        // not just left unset: inside a for_each'd module the scope carries
        // the module call's element, and this block's `each.*` is its own
        // (unknown) element, never the call's (E1). Decided by the marker,
        // never the key text — a real key `""` or `"?"` is still an element.
        // Keys that cannot be evaluated are read like that, but each element
        // keeps its key's text and its value: one instance of unknown many,
        // per element.
        const keyless = el.unkeyed === true || keyed === undefined
        const instScope = keyless ? withoutIteration(scope) : new Map(scope)
        if (!el.unkeyed) {
          instScope.set('each.value', el.value)
          // A scope holds HCL text: a key pluvian evaluated, escaped again;
          // one it could not, as written — its text, read where it is used
          // (gates round 10: left unbound, `user = each.key` linked nothing).
          instScope.set('each.key', keyless ? el.key : asTemplateText(el.key))
        }
        if (keyless)
          instScope.set(EACH_OVER_KEY, (over ??= iterationOver(block.for_each)))
        // Its `each.*` is its own element, not the module call's (n4) —
        // written by whoever wrote the collection.
        markOwnIteration(instScope, iteration)
        const instanceKey = keyless ? undefined : el.key
        const one = normalizeOne(
          type,
          name,
          block,
          file,
          findLine(rawText, type, name),
          instScope,
          environmentOverride,
          pd,
          instanceKey,
          aliasFor(type, block),
          regionFor(aliasFor(type, block)),
          dataPolicies,
          moduleOutputPolicies,
        )
        out.push(keyless ? { ...one, instancesUnknown: true } : one)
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
          findDataLine(rawText, type, name),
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

/** Best-effort line of an `output "name"` block via text scan. */
function findOutputLine(text: string, name: string): number {
  const lines = text.split(/\r?\n/)
  const needle = new RegExp(`output\\s+"${escapeRegExp(name)}"`)
  for (let i = 0; i < lines.length; i++) {
    if (needle.test(lines[i] ?? '')) return i + 1
  }
  return 1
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
  rawText: string,
): { type: string; name: string; file: string; line: number }[] {
  const out: { type: string; name: string; file: string; line: number }[] = []
  for (const [type, byName] of Object.entries(parsed.resource ?? {})) {
    if (KNOWN_TYPES.has(type)) continue
    // Utility types (random_*, terraform_data) have no security surface —
    // NOT a coverage gap to surface, just plumbing. Silently skipped per
    // ROADMAP #4 (a visible tag-noise report would be worse than silent).
    if (UTILITY_TYPES.has(type)) continue
    for (const name of Object.keys(byName)) {
      out.push({ type, name, file, line: findLine(rawText, type, name) })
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
        line: findDataLine(rawText, type, name),
      })
    }
  }
  return out
}

export function normalizeOutputs(
  parsed: Hcl2JsonRoot,
  file: string,
  rawText: string,
  scope: Scope,
): NormalizedOutput[] {
  const out: NormalizedOutput[] = []
  for (const [name, blocks] of Object.entries(parsed.output ?? {})) {
    const block = asObject(Array.isArray(blocks) ? blocks[0] : undefined)
    // Resolve through scope so a sole var/local ref to a secret bottoms out
    // at the resource-ref expr (the engine's secret matcher sees the real
    // attr, not the indirection). Compound / resource refs keep their expr.
    const value = resolveValue(block.value, scope, 8, 'own')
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
      line: findOutputLine(rawText, name),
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

/** Best-effort line of a `variable "name"` block via text scan. */
function findVariableLine(text: string, name: string): number {
  const lines = text.split(/\r?\n/)
  const needle = new RegExp(`variable\\s+"${escapeRegExp(name)}"`)
  for (let i = 0; i < lines.length; i++) {
    if (needle.test(lines[i] ?? '')) return i + 1
  }
  return 1
}

/** Best-effort line of a `locals {` block (all entries share it — per-entry
 *  line would need block-interior scanning; best-effort, like findLine fallback). */
function findLocalsLine(text: string): number {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*locals\s*\{/.test(lines[i] ?? '')) return i + 1
  }
  return 1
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
  rawText: string,
): NormalizedBinding[] {
  const out: NormalizedBinding[] = []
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
      line: findVariableLine(rawText, name),
      sensitive,
      isLiteral: isScalarLiteral(block.default),
      type: typeof block.type === 'string' ? block.type : undefined,
    })
  }
  if (Array.isArray(parsed.locals)) {
    const line = findLocalsLine(rawText)
    for (const block of parsed.locals) {
      for (const [name, value] of Object.entries(asObject(block))) {
        out.push({
          kind: 'local',
          name,
          file,
          line,
          sensitive: false,
          isLiteral: isScalarLiteral(value),
          ...(typeof value === 'string' && unreadTemplate(value)
            ? { unread: true as const }
            : {}),
        })
      }
    }
  }
  return out
}

/** Best-effort line of a `terraform {` block. */
function findTerraformLine(text: string): number {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*terraform\s*\{/.test(lines[i] ?? '')) return i + 1
  }
  return 1
}

/**
 * Normalize the top-level `terraform {}` settings block: `required_version`
 * (the TF engine constraint string) and `required_providers` (per-provider
 * `{ name, version }` constraints). A separate surface; version-pinning rules
 * govern it. Returns at most one entry (one `terraform` block per dir; extra
 * blocks merge into the first in HCL — pluvian reads the first).
 */
export function normalizeSettings(
  parsed: Hcl2JsonRoot,
  file: string,
  rawText: string,
): NormalizedTerraformSettings[] {
  if (!Array.isArray(parsed.terraform) || parsed.terraform.length === 0)
    return []
  const block = asObject(parsed.terraform[0])
  const requiredVersion =
    typeof block.required_version === 'string'
      ? block.required_version
      : undefined
  const requiredProviders: { name: string; version: string }[] = []
  const rp = block.required_providers
  if (Array.isArray(rp)) {
    for (const entry of rp) {
      for (const [name, spec] of Object.entries(asObject(entry))) {
        const v = asObject(spec).version
        if (typeof v === 'string') requiredProviders.push({ name, version: v })
      }
    }
  }
  // Backend: hcl2json emits `backend: { <type>: [{ …attrs }] }` (one entry).
  let backend: NormalizedBackend | undefined
  const be = block.backend
  if (be && typeof be === 'object' && !Array.isArray(be)) {
    for (const [type, entries] of Object.entries(
      be as Record<string, unknown>,
    )) {
      const cfg = asObject(Array.isArray(entries) ? entries[0] : undefined)
      let encrypted: boolean | 'unresolved' | undefined = undefined
      if (cfg.encrypt === true || cfg.encrypt === false) {
        encrypted = cfg.encrypt
      } else if (cfg.encrypt !== undefined) {
        encrypted = 'unresolved'
      }
      backend = {
        type,
        encrypted,
        locked:
          typeof cfg.dynamodb_table === 'string' ||
          typeof cfg.lock_table === 'string' ||
          cfg.use_lockfile === true,
      }
      break // one backend per terraform block
    }
  }
  return [
    {
      requiredVersion,
      requiredProviders,
      backend,
      file,
      line: findTerraformLine(rawText),
    },
  ]
}
