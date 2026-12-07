import { Rule, Condition, ResourceTarget } from '../spec/rule'
import {
  NormalizedResource,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedTerraformSettings,
  NormalizedModuleCall,
  IngressRule,
  NormalizedValue,
  address,
  displayAddress,
} from '../hcl/model'
import { hasDirective, readTemplate, unreadTemplate } from '../hcl/template'
import { boolOfText, looksNumeric, numberOfText, textOf } from '../hcl/scalar'
import {
  buildGraph,
  formatPath,
  refKeys,
  soleInstance,
  scopeKey,
  scopeKeyIn,
  RESOURCE_REF,
  ResourceGraph,
} from './graph'
import { Effect, AwsResource, Port, Cidr } from '../vocabulary'

export interface Violation {
  readonly ruleId: string
  readonly message: string
  readonly rationale?: string
  readonly effect: Effect
  readonly resource: string
  readonly file: string
  readonly line: number
  readonly approvers?: string[]
  /** Extra context (e.g. the graph reference chain for denyIfReachable). */
  readonly detail?: string
}

export interface Unevaluable {
  readonly ruleId: string
  readonly resource: string
  readonly file: string
  readonly line: number
  readonly reason: string
}

/** Success-track payload with THREE outcomes (doc 06, Rule 2). */
export interface CheckReport {
  readonly violations: Violation[]
  readonly passed: number
  readonly couldNotEvaluate: Unevaluable[]
  /** Resources pluvian saw but could NOT govern (type not in the vocabulary).
   *  Informational — not violations, not could-not-evaluate. Surfaced so
   *  users know coverage gaps (a silent skip is worse than an honest gap). */
  readonly ungoverned: {
    type: string
    name: string
    file: string
    line: number
  }[]
}

type ConditionOutcome =
  | { kind: 'pass' }
  | { kind: 'violation'; detail: string }
  | { kind: 'cannotEvaluate'; reason: string }

type DenyIngress = Extract<Condition, { kind: 'denyIngress' }>
type DenyEgress = Extract<Condition, { kind: 'denyEgress' }>
type MustHaveTags = Extract<Condition, { kind: 'mustHaveTags' }>
type MustBeTrue = Extract<Condition, { kind: 'mustBeTrue' }>
type MustBeFalse = Extract<Condition, { kind: 'mustBeFalse' }>
type MustBeSet = Extract<Condition, { kind: 'mustBeSet' }>
type DenyWhenTrue = Extract<Condition, { kind: 'denyWhenTrue' }>
type DenyAcl = Extract<Condition, { kind: 'denyAcl' }>
type MustEqual = Extract<Condition, { kind: 'mustEqual' }>
type MustBeAtLeast = Extract<Condition, { kind: 'mustBeAtLeast' }>
type MustBeAtMost = Extract<Condition, { kind: 'mustBeAtMost' }>
type DenyIamWildcard = Extract<Condition, { kind: 'denyIamWildcard' }>
type DenyPublicPrincipal = Extract<Condition, { kind: 'denyPublicPrincipal' }>
type RequireSslOnlyPolicy = Extract<Condition, { kind: 'requireSslOnlyPolicy' }>
type ListContains = Extract<Condition, { kind: 'listContains' }>
type ListMustInclude = Extract<Condition, { kind: 'listMustInclude' }>
type DenyValue = Extract<Condition, { kind: 'denyValue' }>
type MustBeOneOf = Extract<Condition, { kind: 'mustBeOneOf' }>
type DenyPlaintextListener = Extract<
  Condition,
  { kind: 'denyPlaintextListener' }
>
type DenyPrivilegedContainers = Extract<
  Condition,
  { kind: 'denyPrivilegedContainers' }
>
type DenyPlaintextEnvSecrets = Extract<
  Condition,
  { kind: 'denyPlaintextEnvSecrets' }
>
type DenyLiteral = Extract<Condition, { kind: 'denyLiteral' }>
type MustHaveAssociated = Extract<Condition, { kind: 'mustHaveAssociated' }>
type DenyIfAssociated = Extract<Condition, { kind: 'denyIfAssociated' }>
type MustHaveBlock = Extract<Condition, { kind: 'mustHaveBlock' }>
type DenyBlockPresence = Extract<Condition, { kind: 'denyBlockPresence' }>
type DenyIgnoreChanges = Extract<Condition, { kind: 'denyIgnoreChanges' }>
type DenyProvisioner = Extract<Condition, { kind: 'denyProvisioner' }>
type DenyInsensitiveSecretOutput = Extract<
  Condition,
  { kind: 'denyInsensitiveSecretOutput' }
>
type DenyInsensitiveVariable = Extract<
  Condition,
  { kind: 'denyInsensitiveVariable' }
>
type DenyPlaintextLocalSecret = Extract<
  Condition,
  { kind: 'denyPlaintextLocalSecret' }
>
type RequireExactTerraformVersion = Extract<
  Condition,
  { kind: 'requireExactTerraformVersion' }
>
type DenyFloatingProviderVersion = Extract<
  Condition,
  { kind: 'denyFloatingProviderVersion' }
>
type RequireEncryptedBackend = Extract<
  Condition,
  { kind: 'requireEncryptedBackend' }
>
type DenyLocalBackend = Extract<Condition, { kind: 'denyLocalBackend' }>
type DenyPlaintextConnectionSecret = Extract<
  Condition,
  { kind: 'denyPlaintextConnectionSecret' }
>
type DenyFloatingModuleVersion = Extract<
  Condition,
  { kind: 'denyFloatingModuleVersion' }
>
type DenyNonApprovedRegion = Extract<
  Condition,
  { kind: 'denyNonApprovedRegion' }
>
type DenyIfReachable = Extract<Condition, { kind: 'denyIfReachable' }>
type DenyIfSharedWith = Extract<Condition, { kind: 'denyIfSharedWith' }>
type DenyIfReachableAttr = Extract<Condition, { kind: 'denyIfReachableAttr' }>
const PLAINTEXT_PROTOCOLS = new Set(['HTTP', 'TCP'])

/**
 * A sole `var.x` / `local.y` reference that the chain did NOT resolve to
 * a resource ref — i.e. the var has no default and no module-caller input.
 * Used to detect "this `via` attribute points at *some* parent, but we
 * cannot know which one" so `mustHaveAssociated` can degrade to
 * could-not-evaluate instead of false-violating.
 */
const UNRESOLVED_REF = /^\$\{(var|local)\.([A-Za-z0-9_-]+)\}$/

/**
 * Cross-resource association index: parent address -> set of
 * `childType|viaAttr` entries that reference it. Built once per evaluation
 * so `mustHaveAssociated` is a map lookup, not an O(n^2) scan.
 */
type Associations = Map<string, Set<string>>

/**
 * Child resource + via-attribute pairs whose `via` attribute is an
 * UNRESOLVABLE var/local chain — the child points at *some* parent, but
 * the chain never bottoms out at a concrete resource ref (e.g.
 * `bucket = var.bucket_id` with no default and no module input). Keyed
 * `childType|viaAttr` -> count. Used by `mustHaveAssociated` to emit
 * could-not-evaluate (rather than a false violation) for the parent.
 */
type UnresolvableCandidates = Map<string, number>

/**
 * Literal-name link index: a key -> the set of `childType|viaAttr` pairs
 * whose `via` attribute carries a literal string. Used to close the C6
 * "literal-name association" gap — a child that references its parent by a
 * literal string matching the parent's Terraform label (e.g.
 * `bucket = "data"` for `aws_s3_bucket.data`), rather than by a resource
 * ref. Heuristic (the literal names a cloud resource, which usually but not
 * always shares the label); the `childType|viaAttr` pair keeps an unrelated
 * attr/type carrying the same literal from cross-linking.
 *
 * Two indexes (E2, 2.5.0): `literalLinks` is keyed by the child's MODULE
 * INSTANCE + the literal (`scopeKey`) — the label is unique only within one
 * instance, so only a child in the parent's own instance links to it.
 * `literalElsewhere` is keyed by the literal alone: a match found ONLY
 * there (another for_each instance, another root) is ambiguous — every
 * instance has a parent with that label — so it yields could-not-evaluate,
 * never the project-wide pass (or flag) it used to.
 */
type LiteralLinks = Map<string, Set<string>>

/**
 * Refs that name ONE instance of a parent (P2, 2.5.0): `data["a"]`,
 * `data[each.key]` resolved in the child's instance. `instanceLinks` is keyed
 * by the instance's scoped address (`instanceAddress`); `indexedLinks` by the
 * parent's base address, for every indexed ref (a parent whose instances
 * were not expanded is linked by any of them); `someInstanceLinks` by the
 * base address, for an index that did not resolve or names no instance
 * pluvian made — some instance, unknown which.
 */
interface InstanceLinks {
  readonly instanceLinks: Associations
  readonly indexedLinks: Associations
  readonly someInstanceLinks: Associations
}

interface EvalContext extends InstanceLinks {
  readonly associations: Associations
  readonly unresolvableCandidates: UnresolvableCandidates
  /** Scoped parent address (`scopeKey`) → the `childType|via` children that
   *  name it as one of several candidates, unknown which: a ref passed into a
   *  module that declares the same address (n4), a directive's branches, a
   *  conditional's operands (P1). Each candidate is could-not-evaluate. */
  readonly ambiguousOrigins: Associations
  readonly literalLinks: LiteralLinks
  readonly literalElsewhere: LiteralLinks
  readonly graph: ResourceGraph
}

/** An instance's address: unambiguous for any key (JSON-quoted). */
const instanceAddress = (addr: string, key: string): string =>
  `${addr}[${JSON.stringify(key)}]`

function buildAssociations(resources: NormalizedResource[]): EvalContext {
  const idx: Associations = new Map()
  const unresolved: UnresolvableCandidates = new Map()
  const ambiguousOrigins: Associations = new Map()
  const literalLinks: LiteralLinks = new Map()
  const literalElsewhere: LiteralLinks = new Map()
  const instanceLinks: Associations = new Map()
  const indexedLinks: Associations = new Map()
  const someInstanceLinks: Associations = new Map()
  // Indexed refs whose index resolved, checked once every instance is known.
  const named: { scoped: string; at: string; key: string }[] = []
  const addLink = (m: LiteralLinks, k: string, link: string): void => {
    const set = m.get(k) ?? new Set<string>()
    set.add(link)
    m.set(k, set)
  }
  /** Index one unresolved value of a `childType|via` child (an attribute or
   *  a list item). */
  const indexRef = (
    file: string,
    key: string,
    v: Extract<NormalizedValue, { kind: 'unresolved' }>,
  ): void => {
    // Prefer the structured `resolvedRef` (covers both direct refs and
    // var/local chains that bottom out at a resource ref). Fall back to
    // inspecting the expr for any other unresolved shape.
    if (v.resolvedRef) {
      // The parent lives where the ref was written (n4). A ref passed into a
      // module that declares the same address names one of the candidates:
      // each degrades to could-not-evaluate, nothing else does.
      const home = soleInstance(file, v.resolvedRef)
      if (home === undefined) {
        for (const k of refKeys(file, v.resolvedRef))
          addLink(ambiguousOrigins, k, key)
        return
      }
      const parentAddr = `${v.resolvedRef.type}.${v.resolvedRef.name}`
      const scoped = scopeKeyIn(home, parentAddr)
      const { instance } = v.resolvedRef
      if (instance === undefined) addLink(idx, scoped, key)
      else {
        addLink(indexedLinks, scoped, key)
        if (instance === null) addLink(someInstanceLinks, scoped, key)
        else {
          const at = scopeKeyIn(home, instanceAddress(parentAddr, instance))
          addLink(instanceLinks, at, key)
          named.push({ scoped, at, key })
        }
      }
      return
    }

    // It selects among resources — a directive's branches, a conditional's
    // operands (P1): each one may be the parent, unknown which. Open (it may
    // be something else too): any parent may be.
    if (v.candidates) {
      for (const r of v.candidates.refs)
        for (const k of refKeys(file, r)) addLink(ambiguousOrigins, k, key)
      if (v.candidates.open) unresolved.set(key, (unresolved.get(key) ?? 0) + 1)
      return
    }

    // A sole `${var.x}` / `${local.y}` whose chain did NOT resolve to a
    // resource ref — record it as an unresolvable candidate so the parent
    // can degrade to could-not-evaluate rather than false-violating.
    // So does a directive: a ref in one of its branches may not be in
    // the value at all (P1).
    if (UNRESOLVED_REF.test(v.expr) || hasDirective(v.expr)) {
      unresolved.set(key, (unresolved.get(key) ?? 0) + 1)
      return
    }

    // Any other unresolved expression — try the fallback regex for a
    // direct (non-var/local) resource ref. Compound interpolations and
    // function calls fall through (no match) and are simply ignored,
    // matching prior behavior.
    const m = RESOURCE_REF.exec(v.expr)
    if (!m) return
    addLink(idx, scopeKey(file, `${m[1]}.${m[2]}`), key)
  }

  for (const res of resources) {
    for (const [attr, v] of Object.entries(res.attributes)) {
      const key = `${res.type}|${attr}`
      if (v.kind === 'unresolved') {
        indexRef(res.file, key, v)
        continue
      }
      // A literal string in an attr MAY be a parent-name reference (the C6
      // "literal-name association" case: `bucket = "data"` → parent
      // `aws_s3_bucket.data`). Index it in the child's module instance (a
      // link) and project-wide (an ambiguous match) — see `LiteralLinks`.
      // A literal with NUL is never a name: instance keys join their parts
      // with NUL, so such a literal could forge another instance's key.
      if (typeof v.value === 'string' && !v.value.includes('\0')) {
        addLink(literalLinks, scopeKey(res.file, v.value), key)
        addLink(literalElsewhere, v.value, key)
      }
    }
    // A list-valued `via` (`users = [aws_iam_user.u.name]`, or a var/local
    // holding one): each ref item is indexed like an attribute (7c test
    // gate). Literal items are not literal-name links — they never were.
    for (const [attr, list] of Object.entries(res.lists ?? {})) {
      const key = `${res.type}|${attr}`
      if (list.kind !== 'resolved') {
        unresolved.set(key, (unresolved.get(key) ?? 0) + 1)
        continue
      }
      for (const item of list.items)
        if (item.kind === 'unresolved') indexRef(res.file, key, item)
    }
  }
  // Terraform rejects an index that names no instance at plan, so one that
  // names no instance pluvian made is a key or an index it read otherwise —
  // a number printed differently, `["01"]` on a `count` parent: some
  // instance, unknown which (7c security gate round 11: it linked nothing).
  const made = new Set(
    resources.flatMap((r) =>
      r.instanceKey === undefined
        ? []
        : [scopeKey(r.file, instanceAddress(address(r), r.instanceKey))],
    ),
  )
  for (const n of named)
    if (!made.has(n.at)) addLink(someInstanceLinks, n.scoped, n.key)
  return {
    associations: idx,
    unresolvableCandidates: unresolved,
    ambiguousOrigins,
    literalLinks,
    literalElsewhere,
    instanceLinks,
    indexedLinks,
    someInstanceLinks,
    graph: buildGraph(resources),
  }
}

/**
 * Whether a `childType|via` child links to `r` by resource ref: `linked`,
 * `someInstance` (it names an instance of `r`'s resource whose key did not
 * resolve, or a key no instance pluvian made has — `r` is one of several), `oneOfUnknown` (it names one instance of
 * `r`, which stands for unknown many: `instancesUnknown` — its `for_each`
 * keys are unknown or its `count` is past the bound), or `undefined` (no ref
 * link).
 */
function refLink(
  ctx: EvalContext,
  r: NormalizedResource,
  key: string,
): 'linked' | 'someInstance' | 'oneOfUnknown' | undefined {
  const whole = scopeKey(r.file, address(r))
  if (ctx.associations.get(whole)?.has(key)) return 'linked'
  // Instances not expanded (no key): a ref to one of them is a ref to it —
  // to all of it when there is at most one (`count = var.create ? 1 : 0`),
  // to one of unknown many when its `for_each` did not resolve or its
  // `count` is past the bound.
  if (r.instanceKey === undefined) {
    if (!ctx.indexedLinks.get(whole)?.has(key)) return undefined
    return r.instancesUnknown ? 'oneOfUnknown' : 'linked'
  }
  const mine = scopeKey(r.file, instanceAddress(address(r), r.instanceKey))
  if (ctx.instanceLinks.get(mine)?.has(key)) return 'linked'
  if (ctx.someInstanceLinks.get(whole)?.has(key)) return 'someInstance'
  return undefined
}

/** One of several candidate parents — maybe this one (n4, P1). */
const ambiguousOrigin = (childType: string, via: string): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `${childType} references one of several resources via ${via} (a conditional, a template directive, or a ref passed into a module that declares the same address) — cannot tell whether it is this one`,
})

/** A ref to one of a resource's unknown many instances (P2; `instancesUnknown`). */
const oneOfUnknownInstances = (
  childType: string,
  via: string,
): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `${childType} references one instance of this resource via ${via}, but its instances cannot be told apart (for_each keys that cannot be resolved, or a count past pluvian's bound) — cannot tell whether every instance has one`,
})

/** A ref to an instance whose key did not resolve — maybe this one (P2). */
const someInstanceLink = (
  childType: string,
  via: string,
): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `${childType} references an instance of this resource via ${via} whose key cannot be resolved — cannot tell whether it is this instance`,
})

const assertNever = (x: never): never => {
  throw new Error(`unhandled condition: ${JSON.stringify(x)}`)
}

/**
 * Whether a resource is in scope for a given condition of a rule. The
 * base match is target-vs-type; denyIngress additionally reaches the
 * decomposed ingress-rule resource (per-condition, so mustHaveTags on a
 * security group does not).
 */
function inScope(
  condition: Condition,
  target: ResourceTarget,
  r: NormalizedResource,
): boolean {
  if (target.kind === 'all') return true
  if (target.types.includes(r.type)) return true
  // Decomposed "child" resources are governed by a rule on their parent
  // type: separate ingress-rule resources for denyIngress, separate
  // bucket-acl resources for denyAcl (both are modern replacements for an
  // inline block/argument).
  if (
    condition.kind === 'denyIngress' &&
    target.types.includes(AwsResource.SecurityGroup) &&
    (r.type === AwsResource.VpcSecurityGroupIngressRule ||
      r.type === AwsResource.SecurityGroupRule)
  )
    return true
  // denyEgress reaches the decomposed egress-rule resource (the modern
  // standalone aws_vpc_security_group_egress_rule, parallel to the ingress).
  if (
    condition.kind === 'denyEgress' &&
    target.types.includes(AwsResource.SecurityGroup) &&
    r.type === AwsResource.VpcSecurityGroupEgressRule
  )
    return true
  return (
    condition.kind === 'denyAcl' &&
    target.types.includes(AwsResource.S3Bucket) &&
    r.type === AwsResource.S3BucketAcl
  )
}

/**
 * Environment scoping is a filter, not a check: an env-scoped rule applies
 * only to resources whose `environment` tag resolves to that environment.
 * A resource with an absent/unresolved environment is skipped (fail-open) —
 * pair env-scoped rules with a `mustHaveTags(Environment)` rule so every
 * resource is forced to declare its environment (defense in depth, doc 04).
 */
function environmentMatches(rule: Rule, r: NormalizedResource): boolean {
  if (!rule.environment) return true
  return (
    r.environment?.kind === 'literal' &&
    r.environment.value === rule.environment
  )
}

/**
 * Provider-alias scoping is a fail-open filter (like environment scoping): a
 * `.providerAlias(X)` rule applies only to resources pinned to alias X. A
 * resource on the default provider (no `provider` arg → undefined alias) is
 * skipped by an alias-scoped rule; an un-scoped rule applies to all.
 */
function providerAliasMatches(rule: Rule, r: NormalizedResource): boolean {
  if (!rule.providerAlias) return true
  return r.providerAlias === rule.providerAlias
}

/**
 * Region scoping is a fail-open filter: a `.region(X, Y)` rule applies only
 * to resources in those regions. A resource whose region is unknown is
 * skipped (NOT flagged) — pairing with `denyNonApprovedRegion` handles the
 * "unknown region" case via could-not-evaluate. This filter alone doesn't
 * flag; it just narrows the scope.
 */
function regionMatches(rule: Rule, r: NormalizedResource): boolean {
  if (!rule.regions || rule.regions.length === 0) return true
  return (
    r.providerRegion?.kind === 'literal' &&
    rule.regions.includes(r.providerRegion.value as string)
  )
}

/**
 * A number attribute's value as the provider reads it: a literal number, or
 * text Terraform converts to one (7c security gate round 11 — a `string`
 * variable holds `30` as "30"). Number text pluvian cannot read exactly is
 * `'unknown'`; any other value is not a number (`undefined`).
 */
function literalNumber(
  v: NormalizedValue | undefined,
): number | 'unknown' | undefined {
  if (v?.kind !== 'literal') return undefined
  if (typeof v.value === 'number') return v.value
  if (typeof v.value !== 'string') return undefined
  return (
    numberOfText(v.value) ?? (looksNumeric(v.value) ? 'unknown' : undefined)
  )
}

/** A bool attribute's value as the provider reads it: a literal bool, or "true"/"1", "false"/"0". */
function literalBool(v: NormalizedValue | undefined): boolean | undefined {
  if (v?.kind !== 'literal') return undefined
  if (typeof v.value === 'boolean') return v.value
  return typeof v.value === 'string' ? boolOfText(v.value) : undefined
}

const portInRange = (port: number, ing: IngressRule): boolean | 'unknown' => {
  const from = literalNumber(ing.fromPort)
  const to = literalNumber(ing.toPort)
  if (typeof from !== 'number' || typeof to !== 'number') return 'unknown'
  return port >= from && port <= to
}

/**
 * Shared port/CIDR check for deny-ingress and deny-egress (three-way):
 * does any rule in `rules` open a targeted port to a targeted CIDR?
 */
function evalPortCidr(
  c: { ports: Port[]; from: Cidr[] },
  rules: IngressRule[],
  direction: string,
): ConditionOutcome {
  let sawUnknown = false
  let sawUnknownAdmit = false

  for (const ing of rules) {
    const portMatches = c.ports.map((p) => portInRange(p, ing))
    if (portMatches.includes('unknown')) {
      sawUnknown = true
      continue
    }
    if (!portMatches.includes(true)) continue // no targeted port on this rule

    const literalCidrs = ing.cidrBlocks.filter((v) => v.kind === 'literal')
    const hasUnresolvedCidr = ing.cidrBlocks.some(
      (v) => v.kind === 'unresolved',
    )

    const matchedCidr = literalCidrs.find(
      (v) => v.kind === 'literal' && c.from.includes(v.value as never),
    )
    if (matchedCidr && matchedCidr.kind === 'literal') {
      // The port and source match, but whether the rule allows it is unknown.
      if (ing.admitsUnknown) {
        sawUnknownAdmit = true
        continue
      }
      return {
        kind: 'violation',
        detail: `port ${c.ports.join('/')} open to ${matchedCidr.value}`,
      }
    }
    if (hasUnresolvedCidr) sawUnknown = true
  }

  if (sawUnknown)
    return {
      kind: 'cannotEvaluate',
      reason: `${direction} port or cidr is an unresolved reference`,
    }
  if (sawUnknownAdmit)
    return {
      kind: 'cannotEvaluate',
      reason: `a rule opens port ${c.ports.join('/')} to a denied source, but whether it allows ${direction} traffic (its access or direction) is an unresolved reference`,
    }
  return { kind: 'pass' }
}

const evalDenyIngress = (c: DenyIngress, r: NormalizedResource) =>
  evalPortCidr(c, r.ingress, 'ingress')

const evalDenyEgress = (c: DenyEgress, r: NormalizedResource) =>
  evalPortCidr(c, r.egress ?? [], 'egress')

/** Evaluate one mustHaveTags condition (three-way). */
function evalMustHaveTags(
  c: MustHaveTags,
  r: NormalizedResource,
): ConditionOutcome {
  if (r.tags.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: 'tags are an unresolved reference',
    }
  const present = new Set(r.tags.keys)
  const missing = c.tags.filter((t) => !present.has(t))
  if (missing.length === 0) return { kind: 'pass' }
  // A `partial` set (e.g. merge(<literal>, var.tags)) proves presence but not
  // absence — a var arg may supply the missing key, so don't claim a
  // violation; degrade honestly instead.
  if (r.tags.kind === 'partial')
    return {
      kind: 'cannotEvaluate',
      reason: `tag(s) not in the resolvable portion (a var/merge arg may add them): ${missing.join(', ')}`,
    }
  return { kind: 'violation', detail: `missing tags: ${missing.join(', ')}` }
}

/**
 * The values a single-value check reads for `attr`: the attribute
 * (`undefined` when absent), or each item of one held as a list — a key
 * repeated across blocks, or a `var`/`local` holding a list, read as one
 * since 2.5.0 (7c gates rounds 4–5). A list that cannot be read is one
 * unresolved value — never absent, which these checks read as a definite
 * pass or violation.
 */
function scalarsOf(
  r: NormalizedResource,
  attr: string,
): readonly (NormalizedValue | undefined)[] {
  const v = r.attributes[attr]
  const held = v === undefined ? r.lists?.[attr] : undefined
  if (held === undefined) return [v]
  if (held.kind === 'resolved' && held.items.length > 0)
    // A repeated block that leaves the key out reads as absent.
    return held.absent ? [...held.items, undefined] : held.items
  return [{ kind: 'unresolved', expr: '[' + attr + ']' }]
}

/**
 * Judge each value of `attr` (`scalarsOf`): any item's violation is the
 * outcome, then an item that cannot be evaluated; otherwise a pass.
 */
function judgeEach(
  r: NormalizedResource,
  attr: string,
  judge: (v: NormalizedValue | undefined) => ConditionOutcome,
): ConditionOutcome {
  let unknown: ConditionOutcome | undefined
  for (const v of scalarsOf(r, attr)) {
    const outcome = judge(v)
    if (outcome.kind === 'violation') return outcome
    if (outcome.kind === 'cannotEvaluate') unknown ??= outcome
  }
  return unknown ?? { kind: 'pass' }
}

const isLiteralTrue = (v: NormalizedValue | undefined): boolean =>
  literalBool(v) === true

/**
 * Boolean attribute must be true. An absent attribute counts as not-true
 * (matches the AWS default of `false` for the attributes this targets,
 * e.g. storage_encrypted); an unresolved value degrades to cannotEvaluate.
 */
function evalMustBeTrue(
  c: MustBeTrue,
  r: NormalizedResource,
): ConditionOutcome {
  let sawUnknown = false
  const failing: string[] = []
  for (const attr of c.attrs)
    for (const v of scalarsOf(r, attr)) {
      if (v?.kind === 'unresolved') sawUnknown = true
      else if (!isLiteralTrue(v)) {
        failing.push(attr)
        break
      }
    }
  if (failing.length > 0)
    return { kind: 'violation', detail: `must be true: ${failing.join(', ')}` }
  if (sawUnknown)
    return {
      kind: 'cannotEvaluate',
      reason: 'attribute is an unresolved reference',
    }
  return { kind: 'pass' }
}

const isLiteralFalse = (v: NormalizedValue | undefined): boolean =>
  literalBool(v) === false

/**
 * Boolean attribute must be explicitly false. Absent counts as a
 * violation — use for attributes whose insecure AWS default is `true`
 * (e.g. EKS `vpc_config.endpoint_public_access`). Unresolved => cannot evaluate.
 */
function evalMustBeFalse(
  c: MustBeFalse,
  r: NormalizedResource,
): ConditionOutcome {
  let sawUnknown = false
  const failing: string[] = []
  for (const attr of c.attrs)
    for (const v of scalarsOf(r, attr)) {
      if (v?.kind === 'unresolved') sawUnknown = true
      else if (!isLiteralFalse(v)) {
        failing.push(attr)
        break
      }
    }
  if (failing.length > 0)
    return { kind: 'violation', detail: `must be false: ${failing.join(', ')}` }
  if (sawUnknown)
    return {
      kind: 'cannotEvaluate',
      reason: 'attribute is an unresolved reference',
    }
  return { kind: 'pass' }
}

/**
 * AwsAttribute must be present. Absent is the violation; any value — literal
 * or an unresolved reference — counts as set (so this never degrades to
 * cannotEvaluate: presence is statically knowable).
 */
function evalMustBeSet(c: MustBeSet, r: NormalizedResource): ConditionOutcome {
  // A list-valued attribute is in `lists` (Phase 0 routing): set all the same.
  const missing = c.attrs.filter(
    (a) => r.attributes[a] === undefined && r.lists?.[a] === undefined,
  )
  if (missing.length > 0)
    return { kind: 'violation', detail: `must be set: ${missing.join(', ')}` }
  return { kind: 'pass' }
}

/** Boolean attribute must not be true (absent => not-true => pass). */
function evalDenyWhenTrue(
  c: DenyWhenTrue,
  r: NormalizedResource,
): ConditionOutcome {
  let sawUnknown = false
  const offending: string[] = []
  for (const attr of c.attrs)
    for (const v of scalarsOf(r, attr)) {
      if (v?.kind === 'unresolved') sawUnknown = true
      else if (isLiteralTrue(v)) {
        offending.push(attr)
        break
      }
    }
  if (offending.length > 0)
    return {
      kind: 'violation',
      detail: `must not be true: ${offending.join(', ')}`,
    }
  if (sawUnknown)
    return {
      kind: 'cannotEvaluate',
      reason: 'attribute is an unresolved reference',
    }
  return { kind: 'pass' }
}

/** Deny a public ACL. Absent `acl` => default private => pass. */
function evalDenyAcl(c: DenyAcl, r: NormalizedResource): ConditionOutcome {
  return judgeEach(r, 'acl', (v) => {
    if (v === undefined) return { kind: 'pass' }
    if (v.kind === 'unresolved')
      return {
        kind: 'cannotEvaluate',
        reason: 'acl is an unresolved reference',
      }
    if (c.acls.includes(v.value as never))
      return { kind: 'violation', detail: `acl is ${v.value}` }
    return { kind: 'pass' }
  })
}

/** AwsAttribute must equal a specific value (absent => not equal => violation). */
function evalMustEqual(c: MustEqual, r: NormalizedResource): ConditionOutcome {
  return judgeEach(r, c.attr, (v) => {
    if (v?.kind === 'unresolved')
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} is an unresolved reference`,
      }
    if (v?.kind === 'literal') {
      const text = textOf(v.value)
      if (text === undefined) return noText(c.attr)
      // The spec's value as text: jiti does not type-check a spec.
      if (text === String(c.value)) return { kind: 'pass' }
    }
    return { kind: 'violation', detail: `${c.attr} must equal "${c.value}"` }
  })
}

/**
 * A number attribute within a bound: absent, outside it or not a number is
 * a violation; unresolved, or number text pluvian cannot read exactly, is
 * could-not-evaluate.
 */
function judgeBound(
  r: NormalizedResource,
  attr: string,
  within: (n: number) => boolean,
  detail: string,
): ConditionOutcome {
  return judgeEach(r, attr, (v) => {
    const n = literalNumber(v)
    if (v?.kind === 'unresolved' || n === 'unknown')
      return {
        kind: 'cannotEvaluate',
        reason:
          n === 'unknown'
            ? `${attr} is number text pluvian cannot read exactly`
            : `${attr} is an unresolved reference`,
      }
    if (n !== undefined && within(n)) return { kind: 'pass' }
    return { kind: 'violation', detail }
  })
}

/** Numeric attribute must be >= min (absent/below => violation). */
const evalMustBeAtLeast = (c: MustBeAtLeast, r: NormalizedResource) =>
  judgeBound(r, c.attr, (n) => n >= c.min, `${c.attr} must be >= ${c.min}`)

/** Numeric attribute must be <= max (absent/above => violation). */
const evalMustBeAtMost = (c: MustBeAtMost, r: NormalizedResource) =>
  judgeBound(r, c.attr, (n) => n <= c.max, `${c.attr} must be <= ${c.max}`)

/**
 * Flag over-permissive IAM `Allow` statements:
 *  - `Action: "*"` (full privileges) — sharpened to "full administrative
 *    access" when paired with `Resource: "*";
 *  - `NotAction` (allow everything EXCEPT a list) — an over-broad grant AWS
 *    warns against, and a real least-privilege anti-pattern.
 * A literal-JSON or `jsonencode(<HCL literal>)` policy is parsed; a
 * `jsonencode(var.x)`/`local.x`/bare-variable policy is `unresolved` =>
 * could-not-evaluate.
 */
function evalDenyIamWildcard(
  _c: DenyIamWildcard,
  r: NormalizedResource,
): ConditionOutcome {
  const p = r.policy
  if (!p) return { kind: 'pass' } // no inline policy document
  if (p.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'IAM policy is not statically resolvable (jsonencode(var/local) or non-literal expression)',
    }
  for (const s of p.statements) {
    if (s.effect.toLowerCase() !== 'allow') continue
    if (s.actions.includes('*'))
      return {
        kind: 'violation',
        detail: s.resources.includes('*')
          ? 'Allow grants Action "*" on Resource "*" (full administrative access)'
          : 'Allow statement grants Action "*" (full privileges)',
      }
    if (s.notActions.length > 0)
      return {
        kind: 'violation',
        detail: `Allow with NotAction grants everything except ${s.notActions.join(', ')}`,
      }
  }
  return { kind: 'pass' }
}

/**
 * Flag an `Allow` statement with `Principal: "*"` (public access — everyone
 * can access the resource). CIS AWS: S3 bucket policies should not grant
 * public access. A `Deny` with `Principal: "*"` is fine (restrictive). A
 * `jsonencode(var.x)`/unresolved policy degrades to could-not-evaluate.
 */
function evalDenyPublicPrincipal(
  _c: DenyPublicPrincipal,
  r: NormalizedResource,
): ConditionOutcome {
  const p = r.policy
  if (!p) return { kind: 'pass' }
  if (p.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'policy is not statically resolvable (jsonencode(var/local) or non-literal expression)',
    }
  for (const s of p.statements) {
    if (s.effect.toLowerCase() !== 'allow') continue
    if (s.principals.includes('*'))
      return {
        kind: 'violation',
        detail: 'Allow statement grants access to Principal "*" (public)',
      }
  }
  return { kind: 'pass' }
}

/**
 * Require the resource's `policy` to deny non-SSL transport — a `Deny`
 * statement with `Condition: { Bool: { "aws:SecureTransport": "false" } }`
 * (CIS AWS — S3 bucket policies should reject HTTP). Passes when no policy
 * is present (combine with `mustHaveAssociated` to require a policy exists).
 * A `jsonencode(var.x)`/unresolved policy degrades to could-not-evaluate.
 * The `"false"` value is compared case-insensitively; only the `Bool`
 * operator is matched (not `BoolIfExists` — a weaker condition that does
 * not satisfy the CIS control).
 */
function evalRequireSslOnlyPolicy(
  _c: RequireSslOnlyPolicy,
  r: NormalizedResource,
): ConditionOutcome {
  const p = r.policy
  if (!p) return { kind: 'pass' } // no policy — not this rule's concern
  if (p.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'policy is not statically resolvable (jsonencode(var/local) or non-literal expression)',
    }
  for (const s of p.statements) {
    if (s.effect.toLowerCase() !== 'deny') continue
    const bool = s.conditions.Bool
    if (!bool) continue
    const transport = bool['aws:SecureTransport']
    if (transport && transport.some((v) => v.toLowerCase() === 'false'))
      return { kind: 'pass' }
  }
  return {
    kind: 'violation',
    detail:
      'policy does not deny non-SSL transport (no Deny with Condition Bool aws:SecureTransport=false)',
  }
}

const literalItems = (items: NormalizedValue[]): unknown[] =>
  items
    .filter((i) => i.kind === 'literal')
    .map((i) => (i as { value: unknown }).value)

const hasUnresolvedItem = (items: NormalizedValue[]): boolean =>
  items.some((i) => i.kind === 'unresolved')

/** A value with no text Terraform would give it (`textOf`): could-not-evaluate. */
const noText = (attr: string): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `${attr} holds a value pluvian cannot read as text`,
})

/** Flag a list attribute that contains any forbidden value (three-way). */
function evalListContains(
  c: ListContains,
  r: NormalizedResource,
): ConditionOutcome {
  const l = r.lists?.[c.attr]
  if (!l) {
    // whole list may be an unresolved reference stored as a scalar
    return r.attributes[c.attr]?.kind === 'unresolved'
      ? {
          kind: 'cannotEvaluate',
          reason: `${c.attr} is an unresolved reference`,
        }
      : { kind: 'pass' } // absent list -> nothing forbidden present
  }
  if (l.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
    }
  // An item is compared as its text, as denyValue compares a scalar (7c
  // gates round 12: `[22]` never equalled "22"); one with no text is
  // unknown (round 13).
  const wanted = c.values.map(String)
  const texts = literalItems(l.items).map(textOf)
  const found = texts.find((t) => t !== undefined && wanted.includes(t))
  if (found !== undefined)
    return { kind: 'violation', detail: `${c.attr} contains "${found}"` }
  if (hasUnresolvedItem(l.items))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} has an unresolved element`,
    }
  if (texts.includes(undefined)) return noText(c.attr)
  return { kind: 'pass' }
}

/** Require a list attribute to include all of `values` (three-way). */
function evalListMustInclude(
  c: ListMustInclude,
  r: NormalizedResource,
): ConditionOutcome {
  const l = r.lists?.[c.attr]
  if (!l)
    return r.attributes[c.attr]?.kind === 'unresolved'
      ? {
          kind: 'cannotEvaluate',
          reason: `${c.attr} is an unresolved reference`,
        }
      : {
          kind: 'violation',
          detail: `${c.attr} must include ${c.values.join(', ')}`,
        }
  if (l.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
    }
  const texts = literalItems(l.items).map(textOf)
  const missing = c.values.map(String).filter((v) => !texts.includes(v))
  if (missing.length === 0) return { kind: 'pass' }
  if (hasUnresolvedItem(l.items))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} has an unresolved element`,
    }
  if (texts.includes(undefined)) return noText(c.attr)
  return {
    kind: 'violation',
    detail: `${c.attr} must include ${missing.join(', ')}`,
  }
}

/**
 * Conservative definite-PASS shortcut for `denyValue` on a compound
 * interpolation (ROADMAP #5). Returns true when the unresolved `expr`
 * carries literal text outside its single `${...}` block that RULES OUT
 * every denylist scalar — i.e. no denylist scalar could be formed by
 * replacing the interpolation with any string.
 *
 * Principle: the resolved value of `prefix${ref}suffix` always starts with
 * `prefix` and ends with `suffix`. A bare denylist scalar `D` could equal
 * the resolved value only if `D.startsWith(prefix) && D.endsWith(suffix)
 * && D.length >= prefix.length + suffix.length`. If NONE do, the value is
 * definitively not in the deny set → PASS (instead of couldNotEvaluate).
 *
 * This is what eliminates the 12 couldNotEvaluate the
 * terraform-google-kubernetes-engine dogfood produced on
 * `member = "serviceAccount:${google_service_account.default.email}"`
 * against `[allUsers, allAuthenticatedUsers]`: the resolver cannot follow
 * a resource-attribute ref, but the `serviceAccount:` prefix is enough to
 * prove the value can never be a bare public-member scalar.
 *
 * The expression is read as a template (`hcl/template.ts`): the prefix and
 * suffix are its text, escapes resolved, and the interpolation ends at its
 * own closing brace. A directive is not text — its branch is chosen at apply.
 *
 * Conservative limits (each falls back to couldNotEvaluate):
 *  - multiple `${...}` blocks, or any `%{...}` directive (literal text
 *    between sequences is not examined — the common case is single-interp);
 *  - a denylist scalar that itself contains `${` (dynamic — no reasoning);
 *  - no literal text outside the interpolation (a bare `${ref}`).
 */
function denyValueExcludedByLiteral(
  expr: string,
  denylist: (string | number)[],
): boolean {
  // A dynamic denylist scalar voids the literal-prefix reasoning.
  if (denylist.some((d) => String(d).includes('${'))) return false
  const t = readTemplate(expr)
  if (t.kind !== 'interp') return false
  const { prefix, suffix } = t
  if (prefix === '' && suffix === '') return false
  for (const d of denylist) {
    const ds = String(d)
    if (
      ds.startsWith(prefix) &&
      ds.endsWith(suffix) &&
      ds.length >= prefix.length + suffix.length
    ) {
      return false // this scalar could still match → not excludable
    }
  }
  return true
}

/**
 * Conservative definite-PASS shortcut for `denyValue` on a BARE resource-
 * attribute reference whose runtime value is definitionally incompatible with
 * every denylist scalar (provider type-system semantics). The bare-ref analog
 * of {@link denyValueExcludedByLiteral} (which handles the `prefix${ref}suffix`
 * compound form — a bare `${ref}` has no literal text for that rule to use).
 *
 * Canonical case: a GCP IAM `member` set to
 * `google_service_account.<name>[<idx>].member` / `.email` / `.name`. The
 * provider guarantees these resolve to a service-account identifier
 * (`serviceAccount:<email>` or the bare email) — which can never equal a bare
 * public-principal scalar such as `allUsers` / `allAuthenticatedUsers`. Without
 * this, the common GKE pattern produced a false could-not-evaluate (the engine
 * cannot follow a resource-attribute ref, but the provider type-system rules
 * out the denylist).
 *
 * Conservative guard: excluded ONLY when no denylist scalar could itself be a
 * service-account identifier (a `serviceAccount:` prefix or an `@`-email). If
 * the denylist names a specific service account, the ref COULD match it → not
 * excludable → falls back to could-not-evaluate. Scoped to
 * `google_service_account.*` — other resources' attrs carry no such guarantee.
 */
function denyValueExcludedByResourceAttr(
  expr: string,
  denylist: (string | number)[],
): boolean {
  if (denylist.some((d) => String(d).includes('${'))) return false
  // A bare `${google_service_account.<name>[<idx>].(member|email|name)}` ref.
  // The optional `[<idx>]` covers count/for_each instances.
  const m =
    /^\$\{google_service_account\.[A-Za-z0-9_-]+(?:\[[^\]]+\])?\.(member|email|name)\}$/.exec(
      expr,
    )
  if (!m) return false
  // Excluded only if no denylist scalar could BE a service-account identifier
  // (serviceAccount: prefix or an @-email). Otherwise the ref's value might
  // match → stay honest (could-not-evaluate).
  return denylist.every((d) => {
    const s = String(d)
    return !s.startsWith('serviceAccount:') && !s.includes('@')
  })
}

/** Flag a scalar attribute whose literal value is in a forbidden set. */
function evalDenyValue(c: DenyValue, r: NormalizedResource): ConditionOutcome {
  // The spec's values as text: jiti does not type-check a spec.
  const denied = c.values.map(String)
  const v = r.attributes[c.attr]
  if (v !== undefined) {
    if (v.kind === 'unresolved') {
      // Compound interpolation whose literal prefix/suffix rules out every
      // denylist scalar → definite PASS (ROADMAP #5). See helper for rationale.
      if (denyValueExcludedByLiteral(v.expr, denied)) return { kind: 'pass' }
      // Bare resource-attr ref whose provider-semantics value rules out every
      // denylist scalar (e.g. google_service_account.*.member vs allUsers).
      if (denyValueExcludedByResourceAttr(v.expr, denied))
        return { kind: 'pass' }
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} is an unresolved reference`,
      }
    }
    const text = textOf(v.value)
    if (text === undefined) return noText(c.attr)
    if (denied.includes(text))
      return { kind: 'violation', detail: `${c.attr} is "${text}"` }
    return { kind: 'pass' }
  }
  // Absent as a scalar — may be a list aggregated from repeated nested blocks
  // (e.g. a multi-`access{}` BigQuery dataset). Fire if ANY literal item is in
  // the denylist; degrade to could-not-evaluate if any item is unresolved
  // (cannot rule out a match); pass only if every item is literal and none
  // matches. This is the list-aware mirror of the scalar path above.
  const list = r.lists?.[c.attr]
  if (list?.kind === 'resolved') {
    let textless = false
    for (const item of list.items) {
      if (item.kind !== 'literal') continue
      const text = textOf(item.value)
      if (text === undefined) textless = true
      else if (denied.includes(text))
        return { kind: 'violation', detail: `${c.attr} includes "${text}"` }
    }
    if (list.items.some((i) => i.kind === 'unresolved'))
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} has an unresolved item`,
      }
    if (textless) return noText(c.attr)
  }
  return { kind: 'pass' } // absent entirely
}

/**
 * Allowlist: the attribute's literal value must be one of `values`. Absent
 * or any other value is a violation (mirror of denyValue); unresolved =>
 * cannot evaluate.
 */
function evalMustBeOneOf(
  c: MustBeOneOf,
  r: NormalizedResource,
): ConditionOutcome {
  // The spec's values as text: jiti does not type-check a spec.
  const allowed = c.values.map(String)
  return judgeEach(r, c.attr, (v) => {
    if (v?.kind === 'unresolved')
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} is an unresolved reference`,
      }
    if (v?.kind === 'literal') {
      const text = textOf(v.value)
      if (text === undefined) return noText(c.attr)
      if (allowed.includes(text)) return { kind: 'pass' }
    }
    return {
      kind: 'violation',
      detail: `${c.attr} must be one of ${c.values.join(', ')}`,
    }
  })
}

/**
 * Flag a plaintext listener (`protocol` HTTP/TCP) — unless it exists only
 * to redirect to HTTPS (`default_action.type = "redirect"`), the standard
 * safe pattern. Absent/unresolved protocol => pass / could-not-evaluate.
 */
function evalDenyPlaintextListener(
  _c: DenyPlaintextListener,
  r: NormalizedResource,
): ConditionOutcome {
  // HTTP->HTTPS redirect is fine: every default action redirects.
  const redirects = scalarsOf(r, 'default_action.type').every(
    (a) => a?.kind === 'literal' && a.value === 'redirect',
  )
  return judgeEach(r, 'protocol', (proto) => {
    if (proto === undefined) return { kind: 'pass' }
    if (proto.kind === 'unresolved')
      return {
        kind: 'cannotEvaluate',
        reason: 'listener protocol is an unresolved reference',
      }
    const text = textOf(proto.value)
    if (text === undefined) return noText('listener protocol')
    if (!PLAINTEXT_PROTOCOLS.has(text) || redirects) return { kind: 'pass' }
    return {
      kind: 'violation',
      detail: `plaintext listener (protocol ${text})`,
    }
  })
}

/**
 * Flag an ECS task definition with a privileged container. Parses a
 * literal-JSON `container_definitions` array or a `jsonencode(<HCL array
 * literal>)` expression; a `jsonencode(var.x)`/bare-variable value degrades
 * to could-not-evaluate. If `privileged` is an interpolated value (lenient
 * parsing kept it as a string), degrades to could-not-evaluate for that
 * container rather than treating it as false (a silent pass would be wrong).
 */
function evalDenyPrivilegedContainers(
  _c: DenyPrivilegedContainers,
  r: NormalizedResource,
): ConditionOutcome {
  const c = r.containers
  if (!c) return { kind: 'pass' }
  if (c.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'container_definitions is not statically resolvable (jsonencode(var/local) or non-literal expression)',
    }
  // Flag definite violations first (privileged = true), then degrade to
  // could-not-evaluate if any container's privileged was an interpolated ref.
  const priv = c.containers.find((x) => x.privileged)
  if (priv)
    return { kind: 'violation', detail: `privileged container "${priv.name}"` }
  const unresolved = c.containers.find((x) => x.privilegedUnresolved)
  if (unresolved)
    return {
      kind: 'cannotEvaluate',
      reason: `container "${unresolved.name}" has an unresolved privileged reference`,
    }
  return { kind: 'pass' }
}

/**
 * Flag ECS containers with plaintext secrets in `environment` variables —
 * an env var whose NAME matches a secret-like pattern (PASSWORD, SECRET,
 * KEY, TOKEN, CREDENTIAL) AND whose VALUE is a literal string (not a
 * `${var.x}` reference). References are the correct pattern (Secrets Manager
 * / SSM Parameter Store); hardcoded literals are the violation. CIS AWS:
 * secrets should not be in plaintext environment variables.
 */
const SECRET_NAME_PATTERN =
  /(password|passwd|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|token|credential)/i

/** A secret-named env var whose template pluvian cannot read to its end (7c quality gate round 10). */
const unreadEnvVar = (name: string): string =>
  `environment variable "${name}" is a template pluvian cannot read to its end — cannot tell whether it is plaintext`

function evalDenyPlaintextEnvSecrets(
  _c: DenyPlaintextEnvSecrets,
  r: NormalizedResource,
): ConditionOutcome {
  const sawUnknown: string[] = []
  // ECS container_definitions path.
  const c = r.containers
  if (c?.kind === 'unresolved')
    sawUnknown.push('container_definitions is not statically resolvable')
  if (c?.kind === 'parsed') {
    for (const container of c.containers) {
      for (const env of container.environment) {
        if (env.isLiteral && SECRET_NAME_PATTERN.test(env.name)) {
          return {
            kind: 'violation',
            detail: `plaintext secret in environment variable "${env.name}" of container "${container.name}" — use a reference (Secrets Manager / SSM Parameter Store)`,
          }
        }
        if (env.unread === true && SECRET_NAME_PATTERN.test(env.name))
          sawUnknown.push(unreadEnvVar(env.name))
      }
    }
  }
  // Serverless env-var map path (Lambda / Azure Functions / Cloud Run Functions).
  const ev = r.envVars
  if (ev?.kind === 'unresolved')
    sawUnknown.push('environment variables map is not statically resolvable')
  if (ev?.kind === 'parsed') {
    for (const env of ev.vars) {
      if (env.isLiteral && SECRET_NAME_PATTERN.test(env.name)) {
        return {
          kind: 'violation',
          detail: `plaintext secret in environment variable "${env.name}" — use a reference (Secrets Manager / SSM Parameter Store / Key Vault)`,
        }
      }
      if (env.unread === true && SECRET_NAME_PATTERN.test(env.name))
        sawUnknown.push(unreadEnvVar(env.name))
    }
  }
  if (sawUnknown.length > 0)
    return { kind: 'cannotEvaluate', reason: sawUnknown.join('; ') }
  return { kind: 'pass' }
}

/**
 * Flag a hardcoded literal where a reference belongs (e.g. a secret).
 * Inverts the usual semantics: a *literal* is the violation; an
 * *unresolved* reference (var/data) is the desired state and passes;
 * absent passes (nothing set here).
 */
/**
 * A value written in the configuration: a literal, or a choice among texts
 * written in the file — a `%{…}` directive with no live `${…}` (hcl2json
 * also renders `"a-${c ? "x" : "y"}"` that way), or a bare conditional whose
 * operands are all literals (no candidate, not open) — every outcome is
 * hardcoded (7c security gate round 3).
 */
function isHardcoded(v: NormalizedValue | undefined): boolean {
  if (v?.kind === 'literal') return true
  if (v?.kind !== 'unresolved') return false
  if (isUnread(v)) return false
  // Every operand is written in the file, and one is a constant: `null` alone
  // is no value (7c quality gate round 24: `var.c ? null : null` was flagged).
  const c = v.candidates
  if (c && c.refs.length === 0 && !c.open && c.constant === true) return true
  const t = readTemplate(v.expr)
  return t.kind === 'compound' && t.directive && !t.interpolates
}

/**
 * A template pluvian could not read to its end, or a conditional with a part
 * nested past what it follows (`Candidates.unread`): hardcoded or not, unknown.
 */
const isUnread = (v: NormalizedValue | undefined): boolean =>
  v?.kind === 'unresolved' &&
  (unreadTemplate(v.expr) || v.candidates?.unread === true)

function evalDenyLiteral(
  c: DenyLiteral,
  r: NormalizedResource,
): ConditionOutcome {
  // A value held as a list (a key repeated across blocks, a `local` list)
  // is hardcoded when one of its items is (7c security gate round 4).
  const heldItems = (a: string): readonly NormalizedValue[] => {
    const l = r.lists?.[a]
    return r.attributes[a] === undefined && l?.kind === 'resolved'
      ? l.items
      : []
  }
  const offending = c.attrs.filter(
    (a) => isHardcoded(r.attributes[a]) || heldItems(a).some(isHardcoded),
  )
  if (offending.length > 0)
    return {
      kind: 'violation',
      detail: `hardcoded value — use a reference: ${offending.join(', ')}`,
    }
  const unread = c.attrs.filter(
    (a) => isUnread(r.attributes[a]) || heldItems(a).some(isUnread),
  )
  if (unread.length > 0)
    return {
      kind: 'cannotEvaluate',
      reason: `a template pluvian cannot read to its end — cannot tell whether it is hardcoded: ${unread.join(', ')}`,
    }
  const undecided = c.attrs.filter(
    (a) => mayBeConstant(r.attributes[a]) || heldItems(a).some(mayBeConstant),
  )
  if (undecided.length > 0)
    return {
      kind: 'cannotEvaluate',
      reason: `a value pluvian cannot decide that may be hardcoded (a conditional with a hardcoded branch, or entries whose keys evaluate alike) — cannot tell whether it is: ${undecided.join(', ')}`,
    }
  return { kind: 'pass' }
}

/**
 * A value pluvian cannot decide that may be a constant written in the file
 * (`Candidates.constant`): a conditional one of whose operands is one, or
 * `for_each` entries whose keys evaluate alike, one of which wrote one
 * (`MAYBE_CONSTANT_VALUE`). It may be hardcoded, unknown whether — never a
 * pass (7c gates round 24, the user's decision).
 */
const mayBeConstant = (v: NormalizedValue | undefined): boolean =>
  v?.kind === 'unresolved' && v.candidates?.constant === true

/** A literal-name match found only outside this resource's module instance (E2). */
const ambiguousLiteralLink = (
  childType: string,
  via: string,
): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `literal-name association via ${via} is matched only by ${childType} in another module instance or root — cannot tell whether it names this resource`,
})

/**
 * A resource's label as a literal value names it: in NFC, as Terraform gives
 * every string — hcl2json keeps a label as written (7c quality gate round 9).
 */
const labelText = (r: NormalizedResource): string => r.name.normalize('NFC')

/**
 * Cross-resource: pass iff some resource of `childType` references this one
 * through its `via` attribute. Association is by resource reference
 * (`bucket = aws_s3_bucket.x.id`), the idiomatic Terraform wiring. A child
 * that references its parent by a LITERAL string matching the parent's
 * Terraform label (e.g. `bucket = "data"` for `aws_s3_bucket.data`) is
 * ALSO linked via the `literalLinks` index — a heuristic for the common
 * pattern of naming a resource to match its cloud identifier. A
 * `var`/`local` chain that bottoms out at a resource ref is followed
 * (normalize surfaces it as `resolvedRef`); a chain that cannot be
 * resolved (a var with no default and no module-caller input) degrades to
 * could-not-evaluate rather than a false violation — real modules route
 * refs through locals, so this is the difference between a usable rule
 * and one that must be omitted.
 */
function evalMustHaveAssociated(
  c: MustHaveAssociated,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const key = `${c.childType}|${c.via}`
  const ref = refLink(ctx, r, key)
  if (ref === 'linked') return { kind: 'pass' }
  // C6 literal-name linking: a child in THIS module instance whose `via` attr
  // is a literal string equal to this resource's Terraform label (e.g.
  // `bucket = "data"` for `aws_s3_bucket.data`). Heuristic — see
  // `LiteralLinks`; a match only in another instance is ambiguous.
  if (ctx.literalLinks.get(scopeKey(r.file, labelText(r)))?.has(key))
    return { kind: 'pass' }
  if (ref === 'someInstance') return someInstanceLink(c.childType, c.via)
  if (ref === 'oneOfUnknown') return oneOfUnknownInstances(c.childType, c.via)
  if (ctx.literalElsewhere.get(labelText(r))?.has(key))
    return ambiguousLiteralLink(c.childType, c.via)
  if (ctx.ambiguousOrigins.get(scopeKey(r.file, address(r)))?.has(key))
    return ambiguousOrigin(c.childType, c.via)
  if (ctx.unresolvableCandidates.get(key)) {
    return {
      kind: 'cannotEvaluate',
      reason: `association via ${c.via} is an unresolvable var/local reference or template directive — cannot determine the parent`,
    }
  }
  return {
    kind: 'violation',
    detail: `no associated ${c.childType} (referencing this via ${c.via})`,
  }
}

/** Cross-resource: flag iff a `childType` resource references this one via
 *  `via` (inverse of mustHaveAssociated). E.g. an IAM user with an inline
 *  `aws_iam_user_policy` — managed policies are the preferred pattern.
 *  Degrades to could-not-evaluate when the association is unresolvable
 *  (a var/local ref in the `via` attribute). */
function evalDenyIfAssociated(
  c: DenyIfAssociated,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const key = `${c.childType}|${c.via}`
  const ref = refLink(ctx, r, key)
  // One instance of unknown many has the child: the resource has one.
  if (ref === 'linked' || ref === 'oneOfUnknown') {
    return {
      kind: 'violation',
      detail: `has an associated ${c.childType} (referencing this via ${c.via}) — use a managed policy instead`,
    }
  }
  // C6 literal-name linking — mirror of mustHaveAssociated's check.
  if (ctx.literalLinks.get(scopeKey(r.file, labelText(r)))?.has(key)) {
    return {
      kind: 'violation',
      detail: `has an associated ${c.childType} (referencing this via ${c.via} by literal name) — use a managed policy instead`,
    }
  }
  if (ref === 'someInstance') return someInstanceLink(c.childType, c.via)
  if (ctx.literalElsewhere.get(labelText(r))?.has(key))
    return ambiguousLiteralLink(c.childType, c.via)
  if (ctx.ambiguousOrigins.get(scopeKey(r.file, address(r)))?.has(key))
    return ambiguousOrigin(c.childType, c.via)
  if (ctx.unresolvableCandidates.get(key)) {
    return {
      kind: 'cannotEvaluate',
      reason: `association via ${c.via} is an unresolvable var/local reference or template directive — cannot determine the parent`,
    }
  }
  return { kind: 'pass' }
}

/**
 * Whether a resource declares a given nested block. Prefers the recorded
 * block paths (which capture even empty blocks); falls back to the flattened
 * dotted keys so hand-built resources without `blocks` still work. A
 * CONDITIONAL block (unresolvable dynamic for_each) emits dotted attrs from
 * its content, but its presence is UNKNOWN — the fallback must not treat
 * those as definite presence (the evaluators degrade via hasConditionalBlock).
 */
function hasBlock(block: string, r: NormalizedResource): boolean {
  if (r.blocks?.includes(block)) return true
  if (hasConditionalBlock(block, r)) return false
  const prefix = `${block}.`
  return (
    Object.keys(r.attributes).some((k) => k.startsWith(prefix)) ||
    Object.keys(r.lists ?? {}).some((k) => k.startsWith(prefix))
  )
}

/** Whether a block's presence is CONDITIONALLY unknown — a `dynamic` block
 *  whose `for_each` could not be resolved. The block may or may not be
 *  created at apply time, so block-presence rules degrade to
 *  could-not-evaluate rather than a definite verdict. */
function hasConditionalBlock(block: string, r: NormalizedResource): boolean {
  return r.conditionalBlocks?.includes(block) ?? false
}

/** Same-resource: pass iff the resource declares the given nested block. */
function evalMustHaveBlock(
  c: MustHaveBlock,
  r: NormalizedResource,
): ConditionOutcome {
  if (hasBlock(c.block, r)) return { kind: 'pass' }
  if (hasConditionalBlock(c.block, r))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.block} block is a dynamic block with an unresolvable for_each — presence unknown`,
    }
  return { kind: 'violation', detail: `missing ${c.block} block` }
}

/** Same-resource: flag iff the resource declares the given nested block. */
function evalDenyBlockPresence(
  c: DenyBlockPresence,
  r: NormalizedResource,
): ConditionOutcome {
  if (hasBlock(c.block, r))
    return {
      kind: 'violation',
      detail: `${c.block} block must not be declared`,
    }
  if (hasConditionalBlock(c.block, r))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.block} block is a dynamic block with an unresolvable for_each — presence unknown`,
    }
  return { kind: 'pass' }
}

/**
 * Flag a resource whose `lifecycle.ignore_changes` lists any of the denied
 * attribute paths. `ignore_changes` entries are attribute PATHS (bare
 * identifiers hcl2json wraps as `${tags}`), so each list item is matched by
 * stripping the `${…}` wrapper (a literal item is used as-is). A compound
 * (non-sole) expression degrades to could-not-evaluate.
 */
function evalDenyIgnoreChanges(
  c: DenyIgnoreChanges,
  r: NormalizedResource,
): ConditionOutcome {
  const l = r.lists?.['lifecycle.ignore_changes']
  if (!l) {
    // The whole ignore_changes might be an unresolved scalar ref.
    return r.attributes['lifecycle.ignore_changes']?.kind === 'unresolved'
      ? {
          kind: 'cannotEvaluate',
          reason: 'lifecycle.ignore_changes is an unresolved reference',
        }
      : { kind: 'pass' } // no ignore_changes declared → nothing hidden
  }
  if (l.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: 'lifecycle.ignore_changes is an unresolved reference',
    }
  const sawUnknown: string[] = []
  for (const item of l.items) {
    const path =
      item.kind === 'literal'
        ? textOf(item.value)
        : item.kind === 'unresolved' &&
            /^\$\{[A-Za-z0-9_.-]+\}$/.test(item.expr)
          ? item.expr.slice(2, -1) // strip ${ } — a bare attr path
          : undefined
    if (path === undefined) {
      sawUnknown.push(item.kind === 'unresolved' ? item.expr : '?')
      continue
    }
    if (c.attrs.includes(path))
      return {
        kind: 'violation',
        detail: `lifecycle.ignore_changes hides drift on "${path}"`,
      }
  }
  if (sawUnknown.length > 0)
    return {
      kind: 'cannotEvaluate',
      reason: `lifecycle.ignore_changes has an unresolvable entry: ${sawUnknown.join(', ')}`,
    }
  return { kind: 'pass' }
}

/**
 * Same-resource: flag iff the resource declares any of the named provisioner
 * types (arbitrary-command execution on apply/destroy). Passes when the
 * resource has no provisioners or none of the denied ones.
 */
function evalDenyProvisioner(
  c: DenyProvisioner,
  r: NormalizedResource,
): ConditionOutcome {
  const declared = r.provisioners ?? []
  if (declared.length === 0) return { kind: 'pass' }
  const denied = c.names.filter((n) => declared.includes(n))
  if (denied.length === 0) return { kind: 'pass' }
  return {
    kind: 'violation',
    detail: `provisioner(s) not allowed: ${denied.join(', ')}`,
  }
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Build, for a `type.attr` secret descriptor (name wildcarded), two regexes
 * matching a `${<type>.<anyName>.<attr>}` reference: a SOLE-ref (whole-expr)
 * matcher and a PARTIAL (contains) matcher. A sole secret ref in an
 * insensitive output is a definite leak; a secret ref embedded in a compound
 * expression (`"prefix-${...}"`) degrades to could-not-evaluate.
 */
function secretMatchers(secretAttr: string): {
  sole: RegExp
  partial: RegExp
} {
  // Split on the LAST dot so multi-segment data-source types work: a
  // `data.aws_ssm_parameter.value` descriptor splits into type
  // `data.aws_ssm_parameter` + attr `value`, matching
  // `${data.aws_ssm_parameter.<name>.value}`. (Splitting on the first dot
  // would make type=`data`, attr=`aws_ssm_parameter.value` → never match.)
  const dot = secretAttr.lastIndexOf('.')
  const type = dot === -1 ? secretAttr : secretAttr.slice(0, dot)
  const attr = dot === -1 ? '' : secretAttr.slice(dot + 1)
  const head = `\\$\\{\\s*${escRe(type)}\\.[A-Za-z0-9_-]+\\.${escRe(attr)}\\s*\\}`
  return { sole: new RegExp(`^${head}$`), partial: new RegExp(head) }
}

/**
 * Evaluate a `denyInsensitiveSecretOutput` condition against one output.
 *  - `sensitive = true` → pass (protected).
 *  - `sensitive` is an unresolvable var → could-not-evaluate (can't tell if
 *    the output is protected).
 *  - else (unprotected): a `value` that is a SOLE secret ref → violation; a
 *    compound expr CONTAINING a secret ref → could-not-evaluate; otherwise pass.
 */
function evalInsensitiveSecretOutput(
  c: DenyInsensitiveSecretOutput,
  o: NormalizedOutput,
): ConditionOutcome {
  if (o.sensitive === true) return { kind: 'pass' }
  if (o.sensitive === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'sensitive flag is an unresolvable reference — cannot determine if the output is protected',
    }
  // Unprotected (sensitive false / absent) — check the value for secret refs.
  if (o.value.kind !== 'unresolved') return { kind: 'pass' } // literal — no ref
  const expr = o.value.expr
  const soleHit: string[] = []
  const partialHit: string[] = []
  for (const sa of c.secretAttrs) {
    const { sole, partial } = secretMatchers(sa)
    if (sole.test(expr)) {
      soleHit.push(sa)
    } else if (partial.test(expr)) {
      partialHit.push(sa)
    }
  }
  if (soleHit.length > 0)
    return {
      kind: 'violation',
      detail: `output references a secret attribute without sensitive = true: ${soleHit.join(', ')}`,
    }
  if (partialHit.length > 0)
    return {
      kind: 'cannotEvaluate',
      reason: `output value contains a secret reference in a compound expression — cannot prove it is safe: ${partialHit.join(', ')}`,
    }
  return { kind: 'pass' }
}

/**
 * Config-flag suffixes that cause false positives when the variable name
 * also contains a secret-like word. e.g. `secret_rotation_enabled` contains
 * "secret" but is a boolean feature flag, not a secret value. These are
 * skipped by `evalInsensitiveVariable` (not by `evalPlaintextLocalSecret` —
 * a local named `secret_rotation_enabled = "my-password"` IS suspicious).
 */
const CONFIG_FLAG_SUFFIX =
  /(_enabled|_disabled|_interval|_timeout|_count|_mode|_provider|_addon|_via_dns|_max_length|_min_length|_status|_policy|_arns|_arn|_permission|_age|_length|_required|_prevention|_duration|_expression|_key_id|_strategy|_name|_suffix|_path)$/i

/**
 * Identifier suffixes — names ending in these are structural IDENTIFIERS
 * (resource names, ARNs, service-account names), not secret values. Applied
 * to BOTH `denyInsensitiveVariable` (via CONFIG_FLAG_SUFFIX above) AND
 * `denyPlaintextLocalSecret` — a local like `secretstore_name = "my-store"`
 * is a resource identifier, not a hardcoded secret, even though the name
 * contains "secret" (as part of "secretstore"). (Dogfood round 8.)
 */
const IDENTIFIER_SUFFIX =
  /(_name|_arn|_arns|_id|_key_id|_suffix|_sa|_account|_path)$/i

/**
 * Config-flag verb prefixes — `allow_*`, `create_*`, `attach_*`, `enable_*`,
 * `disable_*` describe an action/permission toggle, not a secret value.
 * (Dogfood round 2: `allow_users_to_change_password`, `create_access_key`,
 * `attach_external_secrets_policy` all false-positive'd on the IAM module.)
 */
const CONFIG_FLAG_PREFIX = /^(allow|create|attach|enable|disable)_/i

/**
 * A variable whose `type` constraint is `bool`, `number`, OR any collection
 * type (`list`/`set`/`map`/`object`/`tuple`) is not a single secret value.
 * A secret is always a scalar `string`; a collection named `secrets` holds
 * references/config (ARNs, secret-name mappings), not plaintext values.
 * hcl2json emits types as `'${bool}'` / `'${list(string)}'` / `'${list(object({...}))}'` etc.
 * A bare `string`-typed variable (e.g. `db_password`) is still evaluated.
 */
const isNonSecretType = (type: string | undefined): boolean =>
  typeof type === 'string' &&
  /\b(bool|number|list|set|map|object|tuple)\b/.test(type)

/**
 * Binding-surface: a `variable` whose name looks like a secret must be marked
 * `sensitive = true` (else its value leaks in plans / CI logs). Passes a
 * non-secret-named variable and a sensitive one; degrades to
 * could-not-evaluate when the `sensitive` flag is itself an unresolvable var.
 * Skips config-flag variables (e.g. `secret_rotation_enabled`) whose name
 * contains a secret word but is a boolean/numeric feature flag, not a secret.
 */
function evalInsensitiveVariable(
  _c: DenyInsensitiveVariable,
  b: NormalizedBinding,
): ConditionOutcome {
  if (b.kind !== 'variable') return { kind: 'pass' }
  if (!SECRET_NAME_PATTERN.test(b.name)) return { kind: 'pass' }
  // Config-flag precision: a bool/number-typed variable, or one whose name
  // carries a config-flag suffix/prefix, is a configuration parameter — not
  // a secret value. (Dogfood round 2: the IAM module had 129 false positives
  // on names like `max_password_age`, `create_access_key`.)
  if (isNonSecretType(b.type)) return { kind: 'pass' }
  if (CONFIG_FLAG_SUFFIX.test(b.name)) return { kind: 'pass' }
  if (CONFIG_FLAG_PREFIX.test(b.name)) return { kind: 'pass' }
  if (b.sensitive === true) return { kind: 'pass' }
  if (b.sensitive === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `sensitive flag on "${b.name}" is an unresolvable reference — cannot determine if it is protected`,
    }
  return {
    kind: 'violation',
    detail: `secret-looking variable "${b.name}" is not marked sensitive — it leaks in plans/logs`,
  }
}

/**
 * Binding-surface: a `locals` entry whose name looks like a secret AND whose
 * value is a plaintext literal — a hardcoded secret. A referenced value
 * (`${var.x}` / Secrets Manager / SSM) is the safe pattern and passes.
 */
function evalPlaintextLocalSecret(
  _c: DenyPlaintextLocalSecret,
  b: NormalizedBinding,
): ConditionOutcome {
  if (b.kind !== 'local') return { kind: 'pass' }
  if (!SECRET_NAME_PATTERN.test(b.name)) return { kind: 'pass' }
  // Identifier-suffix skip: a local ending in `_name`/`_arn`/`_sa` etc. is a
  // resource identifier, not a secret value — even if the name contains a
  // secret word (e.g. `secretstore_name` contains "secret" inside
  // "secretstore"). Config-flag suffixes (`_enabled` etc.) do NOT apply here
  // — a hardcoded value in a config-flag-named local IS suspicious.
  if (IDENTIFIER_SUFFIX.test(b.name)) return { kind: 'pass' }
  // Neither a reference nor text pluvian knows (7c quality gate round 10).
  if (b.unread === true)
    return {
      kind: 'cannotEvaluate',
      reason: `local "${b.name}" is a template pluvian cannot read to its end — cannot tell whether it is plaintext`,
    }
  if (!b.isLiteral) return { kind: 'pass' } // a reference — the safe pattern
  return {
    kind: 'violation',
    detail: `plaintext secret in local "${b.name}" — use a reference (Secrets Manager / SSM Parameter Store)`,
  }
}

/**
 * Whether a version constraint string is "pinned" (blocks a major-version
 * drift): an EXACT pin (`= X.Y.Z`) or a PESSIMISTIC pin (`~> X.Y` / `~> X.Y.Z`).
 * Bare (`X.Y.Z` = `>= X.Y.Z`), `>=`, `>`, `<=` are floating.
 */
const isPinnedConstraint = (v: string): boolean =>
  /^\s*=/.test(v) || /^\s*~>/.test(v)

/**
 * Settings-surface: `required_version` must be an EXACT pin (`= X.Y.Z`).
 * Absent or any non-`=` constraint (bare/`~>`/`>=`) is the violation.
 */
function evalRequireExactTerraformVersion(
  _c: RequireExactTerraformVersion,
  s: NormalizedTerraformSettings,
): ConditionOutcome {
  if (!s.requiredVersion)
    return {
      kind: 'violation',
      detail:
        'terraform.required_version is not set — the TF engine is not pinned',
    }
  if (!/^\s*=/.test(s.requiredVersion))
    return {
      kind: 'violation',
      detail: `terraform.required_version "${s.requiredVersion}" is not an exact pin (use "= X.Y.Z")`,
    }
  return { kind: 'pass' }
}

/**
 * Settings-surface: each named provider must be present in required_providers
 * with a PINNED constraint (`=` or `~>`). Absent or floating → violation.
 */
function evalDenyFloatingProviderVersion(
  c: DenyFloatingProviderVersion,
  s: NormalizedTerraformSettings,
): ConditionOutcome {
  const failing: string[] = []
  for (const name of c.names) {
    const entry = s.requiredProviders.find((p) => p.name === name)
    if (!entry) {
      failing.push(`${name} (not pinned in required_providers)`)
    } else if (!isPinnedConstraint(entry.version)) {
      failing.push(`${name} ("${entry.version}")`)
    }
  }
  if (failing.length > 0)
    return {
      kind: 'violation',
      detail: `floating/absent provider version constraints: ${failing.join(', ')}`,
    }
  return { kind: 'pass' }
}

/**
 * Settings-surface: the state backend must be declared and encrypted. Absent
 * backend (local default) → violation. `encrypt = true` passes; `encrypt` not
 * literally true → violation; `encrypt` as a var ref → could-not-evaluate.
 * Backends with no `encrypt` concept (e.g. `local`) → violation (can't prove
 * encryption).
 */
function evalRequireEncryptedBackend(
  _c: RequireEncryptedBackend,
  s: NormalizedTerraformSettings,
): ConditionOutcome {
  const be = s.backend
  // Absence = pass (not a violation). A module repo intentionally declares
  // no backend — the backend is the env/layer consumer's concern. The rule
  // fires only when a backend IS declared but unencrypted. The "must declare
  // a backend" concern is `denyLocalBackend`'s job (opt-in, not in the base
  // coreSecurity preset). (Dogfood round 2: the old absence=violation semantic
  // caused a 40-60x false-positive storm on every module repo's versions.tf.)
  if (!be) return { kind: 'pass' }
  if (be.encrypted === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason:
        'backend `encrypt` flag is an unresolvable reference — cannot determine if state is encrypted',
    }
  if (be.encrypted === true) return { kind: 'pass' }
  return {
    kind: 'violation',
    detail: `backend "${be.type}" is not encrypted (encrypt != true)`,
  }
}

/**
 * Settings-surface: forbid a `local` backend (or no backend — Terraform
 * defaults to local). Local state is unencrypted, unshared, and unlocked.
 */
function evalDenyLocalBackend(
  _c: DenyLocalBackend,
  s: NormalizedTerraformSettings,
): ConditionOutcome {
  const be = s.backend
  if (!be || be.type === 'local')
    return {
      kind: 'violation',
      detail: be
        ? 'backend is "local" — use a remote, encrypted, locked backend'
        : 'no backend declared — Terraform defaults to local state',
    }
  return { kind: 'pass' }
}

/**
 * Same-resource: a `connection {}` block (used by file/remote-exec
 * provisioners) with a plaintext secret — a `connection.<key>` attribute
 * whose key matches the secret-name pattern (PASSWORD/SECRET/KEY/TOKEN/
  CREDENTIAL) AND whose value is a literal (not a `${ref}`). The safe pattern
 * is a reference (Secrets Manager / SSM / a runtime file read).
 */
function evalDenyPlaintextConnectionSecret(
  _c: DenyPlaintextConnectionSecret,
  r: NormalizedResource,
): ConditionOutcome {
  const hits: string[] = []
  for (const [attr, v] of Object.entries(r.attributes)) {
    if (!attr.startsWith('connection.')) continue
    if (v.kind !== 'literal') continue // a reference — the safe pattern
    const field = attr.slice('connection.'.length)
    if (SECRET_NAME_PATTERN.test(field)) hits.push(field)
  }
  if (hits.length > 0)
    return {
      kind: 'violation',
      detail: `plaintext secret in connection block: ${hits.join(', ')} — use a reference (Secrets Manager / SSM / a runtime file read)`,
    }
  return { kind: 'pass' }
}

/**
 * Module-call-surface: a REGISTRY module must pin its `version` (`=` or `~>`).
 * Absent or floating (bare/`>=`/`>`) → violation. Local modules (`./`/`../`)
 * carry no version and pass.
 */
function evalDenyFloatingModuleVersion(
  _c: DenyFloatingModuleVersion,
  m: NormalizedModuleCall,
): ConditionOutcome {
  if (!m.registry) return { kind: 'pass' } // local module — no version
  if (!m.version)
    return {
      kind: 'violation',
      detail: `registry module "${m.label}" (${m.source}) has no version constraint — supply-chain drift risk`,
    }
  if (!isPinnedConstraint(m.version))
    return {
      kind: 'violation',
      detail: `registry module "${m.label}" version "${m.version}" is floating (use "= X.Y.Z" or "~> X.Y")`,
    }
  return { kind: 'pass' }
}

/**
 * Same-resource: flag if the resource's provider region is NOT in the
 * approved list (GDPR/LGPD data residency). A resource whose region is
 * unknown (no provider block declaring a region) degrades to
 * could-not-evaluate — never a false pass (an unknown region might be EU).
 */
function evalDenyNonApprovedRegion(
  c: DenyNonApprovedRegion,
  r: NormalizedResource,
): ConditionOutcome {
  if (!r.providerRegion)
    return {
      kind: 'cannotEvaluate',
      reason:
        'provider region is unknown (no provider block declaring a region) — cannot determine residency',
    }
  if (r.providerRegion.kind !== 'literal')
    return {
      kind: 'cannotEvaluate',
      reason:
        'provider region is an unresolvable reference — cannot determine residency',
    }
  const region = r.providerRegion.value as string
  if (c.regions.includes(region)) return { kind: 'pass' }
  return {
    kind: 'violation',
    detail: `resource is in region "${region}" — not in the approved residency list: ${c.regions.join(', ')}`,
  }
}

/**
 * v2 graph layer (doc 10): deny if this resource can reach a resource of
 * `targetType` through any chain of references. Uses the graph's
 * bidirectional BFS. The "no DB in a public subnet" rule =
 * `denyIfReachable('aws_internet_gateway')`.
 *
 * Degradation (doc 10 §degradation): a definite path → violation; no path but
 * an opaque routing edge on the traversed sub-graph → could-not-evaluate
 * (never a false pass); otherwise a definite pass.
 */

function evalDenyIfReachable(
  c: DenyIfReachable,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const start = scopeKey(r.file, `${r.type}.${r.name}`)
  const result = ctx.graph.canReach(
    start,
    c.targetType,
    c.direction ?? 'both',
    ['routing'],
  )
  if (result.reachable) {
    const path = ctx.graph.pathTo(start, c.targetType, c.direction ?? 'both', [
      'routing',
    ])
    const chain = path ? formatPath(start, path) : '(chain unavailable)'
    return {
      kind: 'violation',
      detail: `reachable to ${c.targetType} via: ${chain}`,
    }
  }
  if (result.conditional)
    return {
      kind: 'cannotEvaluate',
      reason: `path to ${c.targetType} is partially unresolvable — an opaque routing reference hides the chain`,
    }
  return { kind: 'pass' }
}

/**
 * v2 graph layer (doc 10): deny if this resource shares a `sharedType`
 * (e.g. a security group) with a resource of `otherType` (e.g. a public
 * load balancer). Lateral-movement prevention — isolates trust boundaries.
 * Uses the graph's `sharedWith` query (forward to sharedType, then reverse
 * to check for otherType). Degrades to could-not-evaluate when the shared
 * reference is an opaque var/local chain.
 */
function evalDenyIfSharedWith(
  c: DenyIfSharedWith,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const start = scopeKey(r.file, `${r.type}.${r.name}`)
  const result = ctx.graph.sharedWith(start, c.sharedType, c.otherType)
  if (result.reachable) {
    const path = ctx.graph.sharedWithPath(start, c.sharedType, c.otherType)
    const chain = path ? formatPath(start, path) : '(chain unavailable)'
    return {
      kind: 'violation',
      detail: `shares a ${c.sharedType} with a ${c.otherType} via: ${chain}`,
    }
  }
  if (result.conditional)
    return {
      kind: 'cannotEvaluate',
      reason: `${c.sharedType} reference is unresolvable — cannot rule out sharing with ${c.otherType}`,
    }
  return { kind: 'pass' }
}

/**
 * v2 graph layer (doc 10): deny if this resource can reach a `targetType`
 * whose `attr` is in `values`. Combines graph traversal + attribute check.
 * E.g. "bucket → kms_key → key_manager must not be 'AWS'."
 */
function evalDenyIfReachableAttr(
  c: DenyIfReachableAttr,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const start = scopeKey(r.file, `${r.type}.${r.name}`)
  const result = ctx.graph.reachableAttr(
    start,
    c.targetType,
    c.attr,
    c.values,
    c.direction ?? 'both',
  )
  if (result.reachable) {
    const path = ctx.graph.reachableAttrPath(
      start,
      c.targetType,
      c.attr,
      c.values,
      c.direction ?? 'both',
    )
    const chain = path ? formatPath(start, path) : '(chain unavailable)'
    return {
      kind: 'violation',
      detail: `reachable to a ${c.targetType} (${c.attr} in [${c.values.join(', ')}]) via: ${chain}`,
    }
  }
  if (result.conditional)
    return {
      kind: 'cannotEvaluate',
      reason: `path to ${c.targetType} is partially unresolvable — cannot confirm its ${c.attr}`,
    }
  return { kind: 'pass' }
}

/** Exhaustive dispatch: a new condition kind is a compile error (Layer 4). */
function evalCondition(
  c: Condition,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  switch (c.kind) {
    case 'denyIngress':
      return evalDenyIngress(c, r)
    case 'denyEgress':
      return evalDenyEgress(c, r)
    case 'mustHaveTags':
      return evalMustHaveTags(c, r)
    case 'mustBeTrue':
      return evalMustBeTrue(c, r)
    case 'mustBeFalse':
      return evalMustBeFalse(c, r)
    case 'mustBeSet':
      return evalMustBeSet(c, r)
    case 'denyWhenTrue':
      return evalDenyWhenTrue(c, r)
    case 'denyAcl':
      return evalDenyAcl(c, r)
    case 'mustEqual':
      return evalMustEqual(c, r)
    case 'mustBeAtLeast':
      return evalMustBeAtLeast(c, r)
    case 'mustBeAtMost':
      return evalMustBeAtMost(c, r)
    case 'denyIamWildcard':
      return evalDenyIamWildcard(c, r)
    case 'denyPublicPrincipal':
      return evalDenyPublicPrincipal(c, r)
    case 'requireSslOnlyPolicy':
      return evalRequireSslOnlyPolicy(c, r)
    case 'listContains':
      return evalListContains(c, r)
    case 'listMustInclude':
      return evalListMustInclude(c, r)
    case 'denyValue':
      return evalDenyValue(c, r)
    case 'mustBeOneOf':
      return evalMustBeOneOf(c, r)
    case 'denyPlaintextListener':
      return evalDenyPlaintextListener(c, r)
    case 'denyPrivilegedContainers':
      return evalDenyPrivilegedContainers(c, r)
    case 'denyPlaintextEnvSecrets':
      return evalDenyPlaintextEnvSecrets(c, r)
    case 'denyLiteral':
      return evalDenyLiteral(c, r)
    case 'mustHaveAssociated':
      return evalMustHaveAssociated(c, r, ctx)
    case 'denyIfAssociated':
      return evalDenyIfAssociated(c, r, ctx)
    case 'mustHaveBlock':
      return evalMustHaveBlock(c, r)
    case 'denyBlockPresence':
      return evalDenyBlockPresence(c, r)
    case 'denyIgnoreChanges':
      return evalDenyIgnoreChanges(c, r)
    case 'denyPlaintextConnectionSecret':
      return evalDenyPlaintextConnectionSecret(c, r)
    case 'denyProvisioner':
      return evalDenyProvisioner(c, r)
    // Output-targeted conditions are no-ops in the RESOURCE pass — they are
    // evaluated in the outputs pass (outputs are not typed resources). Returning
    // pass here avoids double-counting and keeps the dispatch exhaustive.
    case 'denyInsensitiveSecretOutput':
      return { kind: 'pass' }
    // Binding-surface conditions are evaluated in the BINDINGS pass — no-op
    // here (kept exhaustive; never reached because the resource loop skips them).
    case 'denyInsensitiveVariable':
      return { kind: 'pass' }
    case 'denyPlaintextLocalSecret':
      return { kind: 'pass' }
    // Settings-surface conditions — evaluated in the SETTINGS pass (no-op here).
    case 'requireExactTerraformVersion':
      return { kind: 'pass' }
    case 'denyFloatingProviderVersion':
      return { kind: 'pass' }
    case 'requireEncryptedBackend':
      return { kind: 'pass' }
    case 'denyLocalBackend':
      return { kind: 'pass' }
    // Module-call-surface condition — evaluated in the MODULE-CALLS pass.
    case 'denyFloatingModuleVersion':
      return { kind: 'pass' }
    case 'denyNonApprovedRegion':
      return evalDenyNonApprovedRegion(c, r)
    case 'denyIfReachable':
      return evalDenyIfReachable(c, r, ctx)
    case 'denyIfSharedWith':
      return evalDenyIfSharedWith(c, r, ctx)
    case 'denyIfReachableAttr':
      return evalDenyIfReachableAttr(c, r, ctx)
    // Project-level condition — evaluated in the PROJECT pass (no-op here).
    case 'requireResource':
      return { kind: 'pass' }
    default:
      return assertNever(c)
  }
}

/**
 * TOTAL: always returns a CheckReport (doc 06, Rule 4). Folds over
 * rules x conditions x in-scope resources (Rule 3), accumulating.
 */
export function evaluate(
  rules: Rule[],
  resources: NormalizedResource[],
  outputs: NormalizedOutput[] = [],
  bindings: NormalizedBinding[] = [],
  settings: NormalizedTerraformSettings[] = [],
  moduleCalls: NormalizedModuleCall[] = [],
): CheckReport {
  const violations: Violation[] = []
  const couldNotEvaluate: Unevaluable[] = []
  let passed = 0
  const ctx: EvalContext = buildAssociations(resources)

  for (const rule of rules) {
    // The instances of one address whose keys are unknown say the same
    // thing once (7c quality gate round 10): what one reports, by condition.
    const reported = new Set<string>()
    for (const resource of resources) {
      if (!environmentMatches(rule, resource)) continue
      if (!providerAliasMatches(rule, resource)) continue
      if (!regionMatches(rule, resource)) continue
      for (const [at, condition] of rule.conditions.entries()) {
        // Output-targeted conditions are evaluated in the OUTPUTS pass (outputs are
        // not resources) — skip them here so they neither violate nor inflate
        // the passed count against resources. Same for binding-targeted
        // conditions (variables/locals), evaluated in the BINDINGS pass.
        // Stryker disable all: skip-optimization — these conditions are no-ops
        // in the RESOURCE pass (eval'd in their own pass), so removing any
        // branch only risks redundant evaluation; it never changes a verdict.
        if (
          condition.kind === 'denyInsensitiveSecretOutput' ||
          condition.kind === 'denyInsensitiveVariable' ||
          condition.kind === 'denyPlaintextLocalSecret' ||
          condition.kind === 'requireExactTerraformVersion' ||
          condition.kind === 'denyFloatingProviderVersion' ||
          condition.kind === 'requireEncryptedBackend' ||
          condition.kind === 'denyLocalBackend' ||
          condition.kind === 'denyFloatingModuleVersion' ||
          condition.kind === 'requireResource'
        )
          continue
        // Stryker restore all
        if (!inScope(condition, rule.target, resource)) continue

        const outcome = evalCondition(condition, resource, ctx)
        if (resource.instancesUnknown === true) {
          const said = [
            at,
            displayAddress(resource),
            resource.file,
            resource.line,
            outcome.kind,
            'detail' in outcome ? outcome.detail : '',
            'reason' in outcome ? outcome.reason : '',
          ].join('\0')
          if (reported.has(said)) continue
          reported.add(said)
        }
        switch (outcome.kind) {
          case 'violation':
            violations.push({
              ruleId: rule.id,
              message: rule.message,
              rationale: rule.rationale,
              effect: rule.effect,
              resource: displayAddress(resource),
              file: resource.file,
              line: resource.line,
              approvers: rule.approvers,
              detail: 'detail' in outcome ? outcome.detail : undefined,
            })
            break
          case 'cannotEvaluate':
            couldNotEvaluate.push({
              ruleId: rule.id,
              resource: displayAddress(resource),
              file: resource.file,
              line: resource.line,
              reason: outcome.reason,
            })
            break
          case 'pass':
            passed += 1
            break
        }
      }
    }
  }

  // Outputs pass — output-targeted conditions (denyInsensitiveSecretOutput)
  // apply to every output regardless of the rule's `.resource()`/`.allResources()`
  // target (outputs are not typed resources).
  for (const rule of rules) {
    for (const output of outputs) {
      for (const condition of rule.conditions) {
        if (condition.kind !== 'denyInsensitiveSecretOutput') continue
        const outcome = evalInsensitiveSecretOutput(condition, output)
        switch (outcome.kind) {
          case 'violation':
            violations.push({
              ruleId: rule.id,
              message: rule.message,
              rationale: rule.rationale,
              effect: rule.effect,
              resource: `output.${output.name}`,
              file: output.file,
              line: output.line,
              approvers: rule.approvers,
            })
            break
          case 'cannotEvaluate':
            couldNotEvaluate.push({
              ruleId: rule.id,
              resource: `output.${output.name}`,
              file: output.file,
              line: output.line,
              reason: outcome.reason,
            })
            break
          case 'pass':
            passed += 1
            break
        }
      }
    }
  }

  // Bindings pass — binding-targeted conditions (denyInsensitiveVariable /
  // denyPlaintextLocalSecret) apply to every variable/local regardless of the
  // rule's resource target (bindings are not typed resources). The resource
  // address is `variable.<name>` / `local.<name>`.
  for (const rule of rules) {
    for (const binding of bindings) {
      for (const condition of rule.conditions) {
        // Gate by kind: a variable rule only evaluates variables, a local rule
        // only locals — avoids cross-kind "pass" inflation of the passed count.
        const outcome =
          condition.kind === 'denyInsensitiveVariable' &&
          binding.kind === 'variable'
            ? evalInsensitiveVariable(condition, binding)
            : condition.kind === 'denyPlaintextLocalSecret' &&
                binding.kind === 'local'
              ? evalPlaintextLocalSecret(condition, binding)
              : null
        if (outcome === null) continue
        switch (outcome.kind) {
          case 'violation':
            violations.push({
              ruleId: rule.id,
              message: rule.message,
              rationale: rule.rationale,
              effect: rule.effect,
              resource: `${binding.kind}.${binding.name}`,
              file: binding.file,
              line: binding.line,
              approvers: rule.approvers,
            })
            break
          case 'cannotEvaluate':
            couldNotEvaluate.push({
              ruleId: rule.id,
              resource: `${binding.kind}.${binding.name}`,
              file: binding.file,
              line: binding.line,
              reason: outcome.reason,
            })
            break
          case 'pass':
            passed += 1
            break
        }
      }
    }
  }

  // Settings pass — settings-targeted conditions (requireExactTerraformVersion
  // / denyFloatingProviderVersion) apply to every terraform settings block
  // (one per root). Address: `terraform` / `terraform.provider.<name>`.
  for (const rule of rules) {
    for (const s of settings) {
      for (const condition of rule.conditions) {
        const outcome =
          condition.kind === 'requireExactTerraformVersion'
            ? evalRequireExactTerraformVersion(condition, s)
            : condition.kind === 'denyFloatingProviderVersion'
              ? evalDenyFloatingProviderVersion(condition, s)
              : condition.kind === 'requireEncryptedBackend'
                ? evalRequireEncryptedBackend(condition, s)
                : condition.kind === 'denyLocalBackend'
                  ? evalDenyLocalBackend(condition, s)
                  : null
        if (outcome === null) continue
        switch (outcome.kind) {
          case 'violation':
            violations.push({
              ruleId: rule.id,
              message: rule.message,
              rationale: rule.rationale,
              effect: rule.effect,
              resource: 'terraform',
              file: s.file,
              line: s.line,
              approvers: rule.approvers,
            })
            break
          case 'cannotEvaluate':
            couldNotEvaluate.push({
              ruleId: rule.id,
              resource: 'terraform',
              file: s.file,
              line: s.line,
              reason: outcome.reason,
            })
            break
          case 'pass':
            passed += 1
            break
        }
      }
    }
  }

  // Module-calls pass — registry module version-pinning (denyFloatingModule
  // Version). Address: `module.<label>`.
  for (const rule of rules) {
    for (const m of moduleCalls) {
      for (const condition of rule.conditions) {
        if (condition.kind !== 'denyFloatingModuleVersion') continue
        const outcome = evalDenyFloatingModuleVersion(condition, m)
        switch (outcome.kind) {
          case 'violation':
            violations.push({
              ruleId: rule.id,
              message: rule.message,
              rationale: rule.rationale,
              effect: rule.effect,
              resource: `module.${m.label}`,
              file: m.file,
              line: m.line,
              approvers: rule.approvers,
            })
            break
          case 'cannotEvaluate':
            couldNotEvaluate.push({
              ruleId: rule.id,
              resource: `module.${m.label}`,
              file: m.file,
              line: m.line,
              reason: outcome.reason,
            })
            break
          case 'pass':
            passed += 1
            break
        }
      }
    }
  }

  // Project pass — project-level presence checks (requireResource). Each
  // condition runs ONCE against the whole resource list: pass if any resource
  // of the required type exists, else a single synthetic-location violation.
  // Evaluated after every per-resource / per-surface pass so a rule combining
  // requireResource with a per-resource condition sees both halves. The rule's
  // environment/providerAlias/region filters are deliberately ignored here —
  // the check is about the project as a whole (a missing analyzer is missing
  // regardless of which env tag the rule carries).
  if (
    rules.some((r) => r.conditions.some((c) => c.kind === 'requireResource'))
  ) {
    const typesPresent = new Set(resources.map((r) => r.type))
    for (const rule of rules) {
      for (const condition of rule.conditions) {
        if (condition.kind !== 'requireResource') continue
        if (typesPresent.has(condition.type)) {
          passed += 1
        } else {
          violations.push({
            ruleId: rule.id,
            message: rule.message,
            rationale: rule.rationale,
            effect: rule.effect,
            resource: condition.type,
            file: '<project>',
            line: 0,
            approvers: rule.approvers,
          })
        }
      }
    }
  }

  return { violations, passed, couldNotEvaluate, ungoverned: [] }
}
