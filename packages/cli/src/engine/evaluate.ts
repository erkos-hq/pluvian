import {
  Rule,
  Condition,
  ResourceTarget,
  isLeftOutCondition,
  UnknownEffect,
} from '../spec/rule'
import {
  NormalizedResource,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedBackend,
  NormalizedRootSettings,
  NormalizedTerraformBlock,
  NormalizedTerraformSettings,
  NormalizedModuleCall,
  IngressRule,
  NormalizedValue,
  OwnChild,
  PolicyInfo,
  PolicyStatement,
  PolicyText,
  address,
  displayAddress,
  providerSource,
  tagField,
} from '../hcl/model'
import {
  buildGraph,
  formatPath,
  scopeKey,
  RESOURCE_REF,
  ResourceGraph,
} from './graph'
import { canBe, expressionIn, mayBeWritten } from '../hcl/expression'
import { toBool, toNumber } from '../hcl/scalar'
import { traceRoot } from '../hcl/trace'
import { joinReasons } from '../hcl/why-unknown'
import { copiedReason } from './copies'
import { entitiesOf, mayName, mayNameInPart, type Entity } from './entities'
import {
  NOT_WIDE,
  isWhole,
  isWide,
  meet,
  rangeOf,
  without,
  type Range,
} from './ranges'
import { CHILD_SCOPES, PROJECT_KINDS } from './scope'
import { Effect, AwsResource, Port, Cidr } from '../vocabulary'
import {
  ENVIRONMENT_NAMES,
  environmentNamed,
  oneOf,
} from '../vocabulary/environment-names'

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
  /** What is behind it, if that is known: the names of the references whose
   *  values are not, and never the text of an expression. */
  readonly detail?: string
  /** What the rule wants done about it (`onCouldNotEvaluate`). Without one, it is
   *  only reported. */
  readonly effect?: UnknownEffect
  /** Who approves, if that is the effect. */
  readonly approvers?: string[]
}

/** The ignore comment behind a waived finding, as far as it says something. */
export interface Waiver {
  /** The rule it names. Without one, it waives every rule on its block. */
  readonly ruleId?: string
  /** Free text from the repository. */
  readonly reason?: string
}

/**
 * A finding that an ignore comment took out of the verdict, with all it says.
 * In one that could not be evaluated, `reason` is why not; why it was waived is
 * in `waiver`.
 */
export type Waived =
  | (Violation & { readonly kind: 'violation'; readonly waiver: Waiver })
  | (Unevaluable & {
      readonly kind: 'couldNotEvaluate'
      readonly waiver: Waiver
    })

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
  /** Findings that an ignore comment waived. They are in none of the lists
   *  above, and change neither the exit code nor the approval. */
  readonly waived: Waived[]
}

type ConditionOutcome =
  | { kind: 'pass' }
  | { kind: 'violation'; detail: string }
  | { kind: 'cannotEvaluate'; reason: string; detail?: string }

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

interface EvalContext {
  readonly associations: Associations
  /** Parents a child MAY link to: a resource named in a conditional (or any
   *  other expression) pluvian cannot decide. Same keys as `associations`. */
  readonly maybeLinks: Associations
  readonly unresolvableCandidates: UnresolvableCandidates
  readonly literalLinks: LiteralLinks
  readonly literalElsewhere: LiteralLinks
  readonly graph: ResourceGraph
  /** What denies a port in the network ACL a resource is, or is an entry of. */
  readonly deniedFor: (
    r: NormalizedResource,
    port: Port,
  ) => readonly IngressRule[]
}

/**
 * A resource reference anywhere in an expression: `aws_s3_bucket.b` in
 * `var.x ? aws_s3_bucket.b.id : var.y`. A heuristic: a resource type always
 * has a provider prefix (`aws_`, `google_`, …) and a name after a dot
 * (`data.aws_x.y`, `module.a_b.c`, `var.a_b`) is not one; text inside a quoted
 * string that looks like a reference is taken for one, which only makes a
 * verdict could-not-evaluate.
 */
const ANY_RESOURCE_REF =
  /(?<![\w.])([a-z][a-z0-9]*_[a-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_-]*)/g

/** The `childType|via` pairs the rules' association conditions ask about. */
function associationsAsked(rules: readonly Rule[]): Set<string> {
  const out = new Set<string>()
  for (const rule of rules)
    for (const c of rule.conditions)
      if (c.kind === 'mustHaveAssociated' || c.kind === 'denyIfAssociated')
        out.add(`${c.childType}|${c.via}`)
  return out
}

/**
 * The indexes `evaluate` builds once per run (exported for tests). `asked`:
 * the `childType|via` pairs the rules ask about (`associationsAsked`); a
 * possible link (`maybeLinks`) is indexed only for those — absent, for all.
 * Every other index is built for every child and attribute, as before.
 */
export function buildAssociations(
  resources: NormalizedResource[],
  asked?: ReadonlySet<string>,
): EvalContext {
  const idx: Associations = new Map()
  const maybe: Associations = new Map()
  const declared = new Set(resources.map((r) => scopeKey(r.file, address(r))))
  // The resources an expression names, per text: a module's text is the same
  // in each of its instances, so it is scanned once, not once per instance.
  const addresses = new Set(resources.map(address))
  const named = new Map<string, readonly string[]>()
  const resourcesNamedIn = (expr: string): readonly string[] => {
    let hit = named.get(expr)
    if (hit === undefined) {
      const found = new Set<string>()
      for (const ref of expr.matchAll(ANY_RESOURCE_REF)) {
        const a = `${ref[1]}.${ref[2]}`
        if (addresses.has(a)) found.add(a)
      }
      hit = [...found]
      named.set(expr, hit)
    }
    return hit
  }
  const unresolved: UnresolvableCandidates = new Map()
  const literalLinks: LiteralLinks = new Map()
  const literalElsewhere: LiteralLinks = new Map()
  const addLink = (m: LiteralLinks, k: string, link: string): void => {
    const set = m.get(k) ?? new Set<string>()
    set.add(link)
    m.set(k, set)
  }
  for (const res of resources) {
    for (const [attr, v] of Object.entries(res.attributes)) {
      const key = `${res.type}|${attr}`
      if (v.kind === 'unresolved') {
        // Prefer the structured `resolvedRef` (covers both direct refs and
        // var/local chains that bottom out at a resource ref). Fall back to
        // inspecting the expr for any other unresolved shape.
        if (v.resolvedRef) {
          const parentAddr = `${v.resolvedRef.type}.${v.resolvedRef.name}`
          const scoped = scopeKey(res.file, parentAddr)
          const set = idx.get(scoped) ?? new Set<string>()
          set.add(key)
          idx.set(scoped, set)
          continue
        }

        // A sole `${var.x}` / `${local.y}` whose chain did NOT resolve to a
        // resource ref — record it as an unresolvable candidate so the parent
        // can degrade to could-not-evaluate rather than false-violating.
        if (UNRESOLVED_REF.test(v.expr)) {
          unresolved.set(key, (unresolved.get(key) ?? 0) + 1)
          continue
        }

        // Any other unresolved expression: each resource it names MAY be the
        // parent — a conditional nothing decides, a function call (2.5.0
        // dogfood review, fix 6). Those parents are could-not-evaluate, not a
        // definite verdict either way. (`expr` is missing at run time when a
        // dynamic block's absent field reaches `toValue` as `undefined`,
        // whatever its type says.)
        // Only for a child and attribute some rule asks about: every
        // resource a text names, under every attribute it is written in, grew
        // a crafted module's index to D × C (882 KB: 1.9 GB, `main` 0.5 GB).
        if (asked === undefined || asked.has(key))
          for (const a of resourcesNamedIn(v.expr ?? '')) {
            const scoped = scopeKey(res.file, a)
            // Only a resource this module instance declares
            // (`resourcesNamedIn` already dropped names no resource has: an
            // entry per such name per instance ran a ~1 MB expression in a
            // module created 300 times out of memory, step 8e's security
            // review); here, a name declared only in another instance or the
            // root.
            if (!declared.has(scoped)) continue
            const set = maybe.get(scoped) ?? new Set<string>()
            set.add(key)
            maybe.set(scoped, set)
          }
        // Then, as before 2.5.0, the first `${type.name` in the text
        // (`RESOURCE_REF`, graph.ts) is a definite link. A text value whose
        // first reference is a resource's already took the `resolvedRef`
        // branch above (`refAtBottom` reads it the same way, even when it
        // only opens a larger expression: ROADMAP, "A conditional that starts
        // with a resource reference is read as a link"); what reaches here is
        // a list or map value as JSON text, or a text whose first reference
        // is a `var.`/`local.`/`data.` one (or a lone unresolved `each.`/
        // `count.` one), indexed under an address no resource has; anything
        // else matches nothing and is skipped.
        const m = RESOURCE_REF.exec(v.expr)
        if (!m) continue
        const parentAddr = `${m[1]}.${m[2]}`
        const scoped = scopeKey(res.file, parentAddr)
        const set = idx.get(scoped) ?? new Set<string>()
        set.add(key)
        idx.set(scoped, set)
        continue
      }
      // A literal string in an attr MAY be a parent-name reference (the C6
      // "literal-name association" case: `bucket = "data"` → parent
      // `aws_s3_bucket.data`). Index it in the child's module instance (a
      // link) and project-wide (an ambiguous match) — see `LiteralLinks`.
      // A literal with NUL is never a name: instance keys join their parts
      // with NUL, so such a literal could forge another instance's key.
      if (
        v.kind === 'literal' &&
        typeof v.value === 'string' &&
        !v.value.includes('\0')
      ) {
        addLink(literalLinks, scopeKey(res.file, v.value), key)
        addLink(literalElsewhere, v.value, key)
      }
    }
  }
  return {
    associations: idx,
    maybeLinks: maybe,
    unresolvableCandidates: unresolved,
    literalLinks,
    literalElsewhere,
    graph: buildGraph(resources),
    deniedFor: deniedEntries(resources, declared),
  }
}

const assertNever = (x: never): never => {
  throw new Error(`unhandled condition: ${JSON.stringify(x)}`)
}

/**
 * Whether a resource is in scope for a given condition of a rule. The
 * base match is target-vs-type; a few conditions also reach the decomposed
 * child resources of their target (`CHILD_SCOPES`, which the corpus oracle
 * reads too).
 */
function inScope(
  condition: Condition,
  target: ResourceTarget,
  r: NormalizedResource,
): boolean {
  if (target.kind === 'all') return true
  if (target.types.includes(r.type)) return true
  return CHILD_SCOPES.some(
    (s) =>
      s.kind === condition.kind &&
      s.child === r.type &&
      target.types.includes(s.parent) &&
      (!s.attrs || ('attr' in condition && s.attrs.includes(condition.attr))),
  )
}

/**
 * Whether a rule applies to a resource, by one of its scope methods: it does,
 * it does not, or pluvian does not know, and then why.
 */
type Applies =
  | { readonly kind: 'yes' }
  | { readonly kind: 'no' }
  | { readonly kind: 'notKnown'; readonly why: string }

const YES: Applies = { kind: 'yes' }
const NO: Applies = { kind: 'no' }

/** `: var.x has no value in the project`, where pluvian knows why. */
const andWhy = (v: NormalizedValue): string => {
  const because = becauseOf(v)
  return because === undefined ? '' : `: ${because}`
}

/** A text from the repository in a finding: its start, quoted. */
const MAX_SHOWN = 40
const shown = (text: string): string =>
  JSON.stringify(
    text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text,
  )

/**
 * Environment scoping: an env-scoped rule applies to resources whose
 * environment is that one. The environment is what the root has in
 * `pluvian.json`, else what the `environment` tag says, read by name
 * (`environmentNamed`: `Production` and `prod` are production). A resource
 * with no such tag, with one whose value is not known, or with one that names
 * none of pluvian's environments (`qa`) may be in the rule's environment: not
 * known, which `evaluate` reports where the rule would not hold.
 */
function environmentApplies(rule: Rule, r: NormalizedResource): Applies {
  if (!rule.environment) return YES
  const tag = tagField(r.type) === 'labels' ? 'label' : 'tag'
  const e = r.environment
  if (!e)
    return {
      kind: 'notKnown',
      why: `no environment ${tag}, and pluvian.json gives this root no environment`,
    }
  if (e.kind !== 'literal')
    return {
      kind: 'notKnown',
      why: `the environment ${tag} is not known${andWhy(e)}`,
    }
  const named = environmentNamed(String(e.value))
  if (named === undefined)
    return {
      kind: 'notKnown',
      why: `the environment ${tag} says ${shown(String(e.value))}, which names none of ${ENVIRONMENT_NAMES.join(', ')}`,
    }
  return named === rule.environment ? YES : NO
}

/**
 * Provider-alias scoping is a filter: a `.providerAlias(X)` rule applies only
 * to resources pinned to alias X. A resource on the default provider (no
 * `provider` arg → undefined alias) is skipped by an alias-scoped rule; an
 * un-scoped rule applies to all. The alias is written on the resource, so it
 * is always known.
 */
function providerAliasMatches(rule: Rule, r: NormalizedResource): boolean {
  if (!rule.providerAlias) return true
  return r.providerAlias === rule.providerAlias
}

/**
 * Region scoping: a `.region(X, Y)` rule applies to resources in those
 * regions. The region is the one of the resource's provider block. Where that
 * block gives none, or one that pluvian cannot work out, the resource may be
 * in the rule's regions: not known, which `evaluate` reports where the rule
 * would not hold.
 */
function regionApplies(rule: Rule, r: NormalizedResource): Applies {
  if (!rule.regions || rule.regions.length === 0) return YES
  const region = r.providerRegion
  if (!region)
    return {
      kind: 'notKnown',
      why: 'no provider block gives this resource a region',
    }
  if (region.kind !== 'literal')
    return {
      kind: 'notKnown',
      why: `the region of the provider is not known${andWhy(region)}`,
    }
  return rule.regions.includes(String(region.value)) ? YES : NO
}

/**
 * What a rule's scope methods say of a resource: the rule applies, it does
 * not, or that is not known. Not known only where nothing says that it does
 * not apply: a resource in another region is left out, whatever its
 * environment.
 */
type RuleScope = 'applies' | 'leftOut' | ScopeNotKnown

/** Whether the rule applies is not known. */
interface ScopeNotKnown {
  /** `environment is not known`: a tool can match on it. */
  readonly reason: string
  /** Why it is not known, and when the rule applies. */
  readonly why: string
  readonly when: string
}

function scopeOf(rule: Rule, r: NormalizedResource): RuleScope {
  if (!providerAliasMatches(rule, r)) return 'leftOut'
  // Most rules have no scope: nothing to ask, for each resource.
  if (!rule.environment && !rule.regions?.length) return 'applies'
  const environment = environmentApplies(rule, r)
  const region = regionApplies(rule, r)
  if (environment.kind === 'no' || region.kind === 'no') return 'leftOut'
  const open = [
    ...(environment.kind === 'notKnown'
      ? [
          {
            name: 'environment',
            why: environment.why,
            when: String(rule.environment),
          },
        ]
      : []),
    ...(region.kind === 'notKnown'
      ? [
          {
            name: 'region',
            why: region.why,
            when: `in ${oneOf(rule.regions ?? [])}`,
          },
        ]
      : []),
  ]
  if (open.length === 0) return 'applies'
  const names = open.map((a) => a.name)
  return {
    reason: `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} not known`,
    why: open.map((a) => a.why).join('; '),
    when: `If it is ${open.map((a) => a.when).join(' and ')}`,
  }
}

/**
 * The outcome of a condition on a resource that the rule may apply to
 * (`scopeOf`). Where the condition holds, it holds whether the rule applies or
 * not: a pass. Where it would be a violation, pluvian cannot say that it is
 * one: could not be evaluated, with what the rule would report. A condition
 * that cannot be evaluated anyway keeps its own finding.
 */
function ifItApplies(
  scope: ScopeNotKnown,
  outcome: ConditionOutcome,
): ConditionOutcome {
  if (outcome.kind !== 'violation') return outcome
  return {
    kind: 'cannotEvaluate',
    reason: scope.reason,
    detail: `${scope.why}. ${scope.when}: ${outcome.detail}`,
  }
}

/** A number that is known, also one written as a text. */
const numberIn = (v: NormalizedValue | undefined): number | undefined => {
  const n = v?.kind === 'literal' ? toNumber(v.value) : undefined
  return typeof n === 'number' ? n : undefined
}

/** The ports of a rule, if both are known. */
function portsIn(ing: IngressRule): readonly [number, number] | undefined {
  const [from, to] = [numberIn(ing.fromPort), numberIn(ing.toPort)]
  return from === undefined || to === undefined ? undefined : [from, to]
}

/** A protocol by its number: those a `deny` is compared by, and all traffic. */
const PROTOCOLS = new Map([
  [-1, 'all'],
  [6, 'tcp'],
  [17, 'udp'],
])

/** The name of a rule's protocol, in small letters, when it is known. */
const protocolOf = (ing: IngressRule): string | undefined => {
  if (ing.protocol?.kind !== 'literal') return undefined
  const text = String(ing.protocol.value).toLowerCase()
  return PROTOCOLS.get(Number(text)) ?? text
}

/** Yes, no, or not known. */
type Answer = boolean | 'unknown'

/** Whether the rule is about the port: opens it, or closes it. */
const portInRange = (port: number, ing: IngressRule): Answer => {
  // AWS keeps no ports for all traffic: a rule for it says 0 to 0, or anything.
  if (protocolOf(ing) === 'all') return true
  const ports = portsIn(ing)
  if (!ports) return 'unknown'
  if (port >= ports[0] && port <= ports[1]) return true
  return ing.protocol?.kind === 'unresolved' ? 'unknown' : false
}

const EVERY_V6 = rangeOf(Cidr.InternetV6)

/**
 * The network that a source is, when its text is one in CIDR form. A text with
 * a colon that ends in `/0` is every IPv6 address, also when it is no address
 * that a cloud takes (`[::]/0`): versions up to 2.8.1 read it so, and no
 * finding is lost for the way a range is read now.
 */
function networkOf(source: unknown): Range | undefined {
  if (typeof source !== 'string') return undefined
  const asBefore = source.includes(':') && source.endsWith('/0')
  return rangeOf(source) ?? (asBefore ? EVERY_V6 : undefined)
}

/** Whether a `deny` entry of a network ACL comes before an `allow`. */
function isBefore(deny: IngressRule, allow: IngressRule): Answer {
  const [first, then] = [deny.ruleNumber, allow.ruleNumber].map((n) =>
    // `rule_no = "100"` is a number to Terraform.
    n?.kind === 'literal' && /^\d+$/.test(`${n.value}`) ? Number(n.value) : NaN,
  ) as [number, number]
  return Number.isNaN(first) || Number.isNaN(then) ? 'unknown' : first < then
}

/** Whether it is about the traffic the `allow` lets through. */
function sameProtocol(deny: IngressRule, allow: IngressRule): Answer {
  const [denied, allowed] = [protocolOf(deny), protocolOf(allow)]
  if (denied === 'all') return true
  if (denied === undefined || allowed === undefined) return 'unknown'
  // What a rule of the spec denies (SSH, RDP, a database) is reached over TCP.
  return denied === allowed || (denied === 'tcp' && allowed === 'all')
}

/** What a `deny` entry of a network ACL takes from what an `allow` lets in. */
interface Cut {
  readonly entry: IngressRule
  /**
   * The entry is there, comes first, and is about the port and the protocol:
   * none of that is in doubt.
   */
  readonly certain: boolean
  /** The networks it denies, of those that are known. */
  readonly ranges: readonly Range[]
  /** A source of it is not known: that may be any network. */
  readonly unknownSource: boolean
}

type Denied = Pick<Cut, 'ranges' | 'unknownSource'>

/**
 * The sources of each `deny` entry, turned into networks once: every `allow`
 * of its ACL asks for them, for every port, and an ACL can have very many
 * entries.
 */
const deniedNetworks = new WeakMap<IngressRule, Denied>()

function deniedBy(deny: IngressRule): Denied {
  const known = deniedNetworks.get(deny)
  if (known) return known
  const read = {
    ranges: deny.cidrBlocks.flatMap((c) =>
      c.kind === 'literal' ? (networkOf(c.value) ?? []) : [],
    ),
    unknownSource: deny.cidrBlocks.some((c) => c.kind === 'unresolved'),
  }
  deniedNetworks.set(deny, read)
  return read
}

/** The cut of a `deny` entry, unless it is sure not to count for the port. */
function cutOf(
  port: Port,
  allow: IngressRule,
  deny: IngressRule,
): Cut | undefined {
  const about = [
    isBefore(deny, allow),
    portInRange(port, deny),
    sameProtocol(deny, allow),
  ]
  if (about.includes(false)) return undefined
  return {
    entry: deny,
    certain: !deny.maybe && !about.includes('unknown'),
    ...deniedBy(deny),
  }
}

/**
 * Whether the `deny` entries of a network ACL close the port to `source` before
 * `allow` opens it. Of the entries that match, the one with the lowest number
 * decides for each address, so the earlier ones take their networks from the
 * source: it is closed when what they leave of it is not wide (`ranges.ts`).
 * `mayClose`: the entries that may close it, when that is not known.
 */
function closedFirst(
  port: Port,
  source: Range,
  allow: IngressRule,
  denied: readonly IngressRule[],
): { readonly closed: Answer; readonly mayClose: readonly IngressRule[] } {
  // Only those that take something from the source, or may.
  const cuts = denied
    .flatMap((deny) => cutOf(port, allow, deny) ?? [])
    .filter((c) => c.unknownSource || meet(c.ranges, [source]))
  const left = without(
    [source],
    cuts.filter((c) => c.certain).flatMap((c) => c.ranges),
  )
  if (!isWide(left)) return { closed: true, mayClose: [] }
  // Those that may take more: one that may not count, or may deny anything.
  const doubts = cuts.filter((c) => !c.certain || c.unknownSource)
  const open =
    !doubts.some((c) => c.unknownSource) &&
    isWide(
      without(
        left,
        doubts.flatMap((c) => c.ranges),
      ),
    )
  return open
    ? { closed: false, mayClose: [] }
    : { closed: 'unknown', mayClose: doubts.map((c) => c.entry) }
}

/**
 * What a finding says after an open source: that it is wide, where it is not
 * every address (a reader may not take `0.0.0.0/1` for the internet), and that
 * the rule is for all traffic.
 */
function noteOn(source: unknown, allTraffic: boolean): string {
  const range = networkOf(source)
  const notes = [
    ...(range && !isWhole(range)
      ? [`a public range wider than /${range.v6 ? NOT_WIDE.v6 : NOT_WIDE.v4}`]
      : []),
    ...(allTraffic ? ['all traffic'] : []),
  ]
  return notes.length > 0 ? ` (${notes.join(', ')})` : ''
}

const becauseOf = (v: NormalizedValue | undefined): string | undefined =>
  v?.kind === 'unresolved' ? v.because : undefined

/** What values say of why they are not known: the `detail` of a finding. */
const why = (
  values: readonly (NormalizedValue | undefined)[],
): string | undefined => joinReasons(values.map(becauseOf))

/** The same for attributes, each with its name: for a reason without one. The name
 *  of a key in a file is free text, so not one that no attribute can have. */
const whyOf = (
  { attributes }: Pick<NormalizedResource, 'attributes'>,
  attrs: readonly string[],
): string | undefined =>
  joinReasons(
    attrs.map((attr) => {
      const because = becauseOf(attributes[attr])
      return because && /^[\w.-]+$/.test(attr) ? `${attr}: ${because}` : because
    }),
  )

/** Why it is not known if a rule opens a port, and the values behind that. */
interface Doubt {
  readonly reason: string
  readonly behind: readonly (NormalizedValue | undefined)[]
}

/** All that an entry of a network ACL says. */
const valuesOf = (e: IngressRule): (NormalizedValue | undefined)[] => [
  e.ruleNumber,
  e.protocol,
  e.fromPort,
  e.toPort,
  ...e.cidrBlocks,
]

/**
 * Shared port/CIDR check for deny-ingress and deny-egress (three-way):
 * does any rule in `rules` open a targeted port to the internet, a wide source
 * of a family in `from` (`ranges.ts`)?
 * `deniedOn`: the `deny` entries about a port, when the rules are those of a
 * network ACL.
 */
function evalPortCidr(
  c: { ports: Port[]; from: Cidr[] },
  rules: IngressRule[],
  direction: string,
  deniedOn: (port: Port) => readonly IngressRule[] = () => [],
): ConditionOutcome {
  const NOT_KNOWN = `${direction} port or cidr is an unresolved reference`
  const MAYBE_ALL = `${direction} protocol is an unresolved reference: it may be all traffic`
  const denied = new Map(c.ports.map((p) => [p, deniedOn(p)]))

  /** Whether `ing` opens the port to the source, or why that is not known. */
  const opens = (
    port: Port,
    ing: IngressRule,
    source: NormalizedValue,
  ): boolean | Doubt => {
    const inRange = portInRange(port, ing)
    if (inRange === false) return false
    if (source.kind === 'unresolved')
      return inRange === true
        ? { reason: NOT_KNOWN, behind: [source] }
        : { reason: MAYBE_ALL, behind: [ing.protocol, source] }
    // The internet: a wide network of a family that the rule denies.
    const range = networkOf(source.value)
    const family = range?.v6 ? Cidr.InternetV6 : Cidr.Internet
    if (!range || !c.from.includes(family) || !isWide([range])) return false
    const { closed, mayClose } = closedFirst(
      port,
      range,
      ing,
      denied.get(port) ?? [],
    )
    if (closed === true) return false
    if (closed === 'unknown')
      return {
        reason: 'a `deny` entry of the network ACL may close the port first',
        behind: [ing.ruleNumber, ing.protocol, ...mayClose.flatMap(valuesOf)],
      }
    if (inRange === 'unknown')
      return { reason: MAYBE_ALL, behind: [ing.protocol] }
    return ing.maybe
      ? {
          reason: `it is not known whether there is such a rule for ${direction}, or whether its action and protocol open a port`,
          behind: [],
        }
      : true
  }

  // Why a rule may open a denied port. The first reason found is given, with what
  // is behind it in every rule that it is true of. Only the words are kept: there
  // can be very many values.
  let reason: string | undefined
  const because = new Set<string | undefined>()
  const mayOpen = (doubt: Doubt): void => {
    reason ??= doubt.reason
    if (doubt.reason === reason)
      for (const v of doubt.behind) because.add(becauseOf(v))
  }
  // Every rule that opens a denied port, named once each: one violation.
  const opened = new Set<string>()

  for (const ing of rules) {
    const all = protocolOf(ing) === 'all'
    if (!all && !portsIn(ing))
      mayOpen({ reason: NOT_KNOWN, behind: [ing.fromPort, ing.toPort] })
    else
      for (const source of ing.cidrBlocks) {
        const answers = c.ports.map((p) => opens(p, ing, source))
        const open = c.ports.filter((_, i) => answers[i] === true)
        if (open.length > 0 && source.kind === 'literal') {
          opened.add(
            `port ${open.join('/')} open to ${source.value}${noteOn(source.value, all)}`,
          )
          break
        }
        const doubt = answers.find((a) => typeof a === 'object')
        if (doubt) mayOpen(doubt)
      }
  }

  if (opened.size > 0)
    return { kind: 'violation', detail: [...opened].join('; ') }
  if (reason === undefined) return { kind: 'pass' }
  return { kind: 'cannotEvaluate', reason, detail: joinReasons(because) }
}

/**
 * A network ACL named in an expression, and its element: one that is written, or
 * the one of the rule itself. Or another reference: `module.vpc.acl_id`.
 */
const ACL_REF =
  /(?<![\w.-])(?:(aws_(?:default_)?network_acl\.[\w-]+)(?:\[(?:(\d+)|"([^"\\$%]*)"|(each\.key|count\.index)|[^[\]]*)\])?|(?!each\.|count\.)[a-z][\w-]*(?:\[[^[\]]*\]|\.[\w-]+)+)/g

/** A network ACL that a resource may be, or may be an entry of. */
interface AclName {
  /** The root, and the address or any other text that stands for the ACL. */
  readonly key: string
  /**
   * The module instance, if it is declared there. If not, a caller gave it, and
   * the same name in another instance may stand for the same ACL.
   */
  readonly home: string | undefined
  /** The element, of a `count` or a `for_each`, if it is known. */
  readonly element: string | undefined
}

/** Whether two with the same key may be the same ACL: what is not known may be. */
const maySame = (a: AclName, b: AclName): boolean =>
  (a.home ?? b.home) === (b.home ?? a.home) &&
  (a.element ?? b.element) === (b.element ?? a.element)

/** All that it may be: a condition can choose between two. */
function aclNames(
  r: NormalizedResource,
  declared: ReadonlySet<string>,
): AclName[] {
  const name = (text: string, element?: string): AclName => {
    const here = scopeKey(r.file, text)
    return {
      key: `${traceRoot(r.file)}\0${text}`,
      home: declared.has(here) ? here : undefined,
      // A key that is not resolved is the text of an expression.
      element: element?.includes('${') ? undefined : element,
    }
  }
  if (r.type !== AwsResource.NetworkAclRule)
    return [name(address(r), r.instanceKey)]
  const id = r.attributes.network_acl_id
  const text = id?.kind === 'unresolved' ? id.expr : `${id?.value}`
  // Without the condition that chooses between two.
  const named = [...text.replace(/^[^?]*\?/, '').matchAll(ACL_REF)].map((m) =>
    name(m[1] ?? m[0], m[4] ? r.instanceKey : (m[2] ?? m[3])),
  )
  return named.length > 0 ? named : [name(text)]
}

/**
 * An entry without what its values say of why they are not known: that is about
 * the folder of its resource, and the finding can be in another.
 */
function withoutWhy(e: IngressRule): IngressRule {
  const bare = (v: NormalizedValue): NormalizedValue =>
    v.kind === 'unresolved' ? { ...v, because: undefined } : v
  return {
    ...e,
    fromPort: bare(e.fromPort),
    toPort: bare(e.toPort),
    cidrBlocks: e.cidrBlocks.map(bare),
    ...(e.protocol && { protocol: bare(e.protocol) }),
    ...(e.ruleNumber && { ruleNumber: bare(e.ruleNumber) }),
  }
}

/**
 * The `deny` entries of each network ACL about a port. Those in its own blocks
 * are as certain as they are written. Those of an `aws_network_acl_rule`, or of
 * the blocks of the ACL such a rule names, are `maybe`: a `count` can leave the
 * rule out, and the ACL it names is only compared as text.
 */
function deniedEntries(
  resources: readonly NormalizedResource[],
  declared: ReadonlySet<string>,
): EvalContext['deniedFor'] {
  interface Entry {
    readonly acl: AclName
    readonly isRule: boolean
    readonly entry: IngressRule
  }
  const byAcl = new Map<string, Map<string, Entry>>()
  for (const r of resources) {
    if (!r.denied?.length) continue
    const isRule = r.type === AwsResource.NetworkAclRule
    for (const acl of aclNames(r, declared)) {
      const entries = byAcl.get(acl.key) ?? new Map<string, Entry>()
      byAcl.set(acl.key, entries)
      // Each once: a `count` gives as many that are the same.
      for (const d of r.denied.map(withoutWhy))
        entries.set(JSON.stringify([acl, isRule, d]), {
          acl,
          isRule,
          entry: { ...d, maybe: true },
        })
    }
  }
  // Kept for the next rule of the same ACL: there can be many of them.
  const found = new Map<string, IngressRule[]>()
  return (r, port) => {
    // Only a network ACL or an entry of one has `denied`, if only an empty one.
    if (!r.denied) return []
    const isRule = r.type === AwsResource.NetworkAclRule
    const about = (d: IngressRule) => portInRange(port, d) !== false
    const maybe = aclNames(r, declared).flatMap((acl) => {
      const id = JSON.stringify([acl, isRule, port])
      const known = found.get(id)
      if (known) return known
      const entries = [...(byAcl.get(acl.key)?.values() ?? [])]
        // An ACL has its own blocks: not those of an override file.
        .filter((e) => (isRule || e.isRule) && maySame(e.acl, acl))
        .map((e) => e.entry)
        .filter(about)
      found.set(id, entries)
      return entries
    })
    return isRule ? maybe : [...r.denied.filter(about), ...maybe]
  }
}

const evalDenyIngress = (
  c: DenyIngress,
  r: NormalizedResource,
  ctx: EvalContext,
) => evalPortCidr(c, r.ingress, 'ingress', (port) => ctx.deniedFor(r, port))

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
      detail: r.tags.because,
    }
  const present = new Set(r.tags.keys)
  const missing = c.tags.filter((t) => !present.has(t))
  if (missing.length === 0) return { kind: 'pass' }
  // A `partial` set (e.g. merge(<literal>, var.tags)) proves presence but not
  // absence — a var arg may supply the missing key, so don't claim a
  // violation; degrade honestly instead. Unless every key pluvian could not
  // read starts with known text (`unknownPrefixes`): a tag that starts with
  // none of it is provably absent.
  if (r.tags.kind === 'partial') {
    const prefixes = r.tags.unknownPrefixes
    const open =
      prefixes === undefined
        ? missing
        : missing.filter((t) => prefixes.some((p) => t.startsWith(p)))
    if (open.length === missing.length)
      return {
        kind: 'cannotEvaluate',
        reason: `tag(s) not in the resolvable portion (a var/merge arg may add them): ${missing.join(', ')}`,
        detail: r.tags.because,
      }
    const absent = missing.filter((t) => !open.includes(t))
    const unknown =
      open.length > 0 ? ` (could not evaluate: ${open.join(', ')})` : ''
    return {
      kind: 'violation',
      detail: `missing tags: ${absent.join(', ')}${unknown}`,
    }
  }
  return { kind: 'violation', detail: `missing tags: ${missing.join(', ')}` }
}

const isLiteralTrue = (v: NormalizedValue | undefined): boolean =>
  v?.kind === 'literal' && toBool(v.value) === true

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
  for (const attr of c.attrs) {
    const v = r.attributes[attr]
    if (v?.kind === 'unresolved') {
      sawUnknown = true
      continue
    }
    if (!isLiteralTrue(v)) failing.push(attr)
  }
  if (failing.length > 0)
    return { kind: 'violation', detail: `must be true: ${failing.join(', ')}` }
  if (sawUnknown)
    return {
      kind: 'cannotEvaluate',
      reason: 'attribute is an unresolved reference',
      detail: whyOf(r, c.attrs),
    }
  return { kind: 'pass' }
}

const isLiteralFalse = (v: NormalizedValue | undefined): boolean =>
  v?.kind === 'literal' && toBool(v.value) === false

/**
 * Boolean attribute must be explicitly false. Absent counts as a
 * violation — use for attributes whose insecure provider default is `true`
 * (e.g. EKS `vpc_config.endpoint_public_access`). Unresolved, or absent where
 * a copy can take it from its source (`copies.ts`) => cannot evaluate.
 */
function evalMustBeFalse(
  c: MustBeFalse,
  r: NormalizedResource,
): ConditionOutcome {
  let unknown: string | undefined
  const failing: string[] = []
  for (const attr of c.attrs) {
    const v = r.attributes[attr]
    if (isLiteralFalse(v)) continue
    const reason =
      v === undefined
        ? copiedReason(r, attr)
        : v.kind === 'unresolved'
          ? 'attribute is an unresolved reference'
          : undefined
    if (reason === undefined) failing.push(attr)
    else unknown ??= reason
  }
  if (failing.length > 0)
    return { kind: 'violation', detail: `must be false: ${failing.join(', ')}` }
  if (unknown !== undefined)
    return {
      kind: 'cannotEvaluate',
      reason: unknown,
      detail: whyOf(r, c.attrs),
    }
  return { kind: 'pass' }
}

/**
 * AwsAttribute must be present. Absent is the violation; any value — literal
 * or an unresolved reference — counts as set (so this never degrades to
 * cannotEvaluate: presence is statically knowable).
 */
function evalMustBeSet(c: MustBeSet, r: NormalizedResource): ConditionOutcome {
  const missing = c.attrs.filter((a) => r.attributes[a] === undefined)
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
  for (const attr of c.attrs) {
    const v = r.attributes[attr]
    if (v?.kind === 'unresolved') {
      sawUnknown = true
      continue
    }
    if (isLiteralTrue(v)) offending.push(attr)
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
      detail: whyOf(r, c.attrs),
    }
  return { kind: 'pass' }
}

/** Deny a public ACL. Absent `acl` => default private => pass. */
function evalDenyAcl(c: DenyAcl, r: NormalizedResource): ConditionOutcome {
  const v = r.attributes.acl
  if (v === undefined) return { kind: 'pass' }
  if (v.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: 'acl is an unresolved reference',
      detail: why([v]),
    }
  if (c.acls.includes(v.value as never))
    return { kind: 'violation', detail: `acl is ${v.value}` }
  return { kind: 'pass' }
}

/** AwsAttribute must equal a specific value (absent => not equal => violation). */
function evalMustEqual(c: MustEqual, r: NormalizedResource): ConditionOutcome {
  const v = r.attributes[c.attr]
  if (v?.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
      detail: why([v]),
    }
  if (
    v?.kind === 'literal' &&
    !Array.isArray(v.value) &&
    String(v.value) === c.value
  )
    return { kind: 'pass' }
  return { kind: 'violation', detail: `${c.attr} must equal "${c.value}"` }
}

/** Numeric attribute must be >= min (absent/below => violation). */
function evalMustBeAtLeast(
  c: MustBeAtLeast,
  r: NormalizedResource,
): ConditionOutcome {
  const v = r.attributes[c.attr]
  if (v?.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
      detail: why([v]),
    }
  if ((numberIn(v) ?? NaN) >= c.min) return { kind: 'pass' }
  return { kind: 'violation', detail: `${c.attr} must be >= ${c.min}` }
}

/** Numeric attribute must be <= max (absent/above => violation). */
function evalMustBeAtMost(
  c: MustBeAtMost,
  r: NormalizedResource,
): ConditionOutcome {
  const v = r.attributes[c.attr]
  if (v?.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
      detail: why([v]),
    }
  if ((numberIn(v) ?? NaN) <= c.max) return { kind: 'pass' }
  return { kind: 'violation', detail: `${c.attr} must be <= ${c.max}` }
}

/** Whether all of these hold. One that does not is enough for a no. */
const allOf = (...answers: Answer[]): Answer => {
  if (answers.includes(false)) return false
  return answers.includes('unknown') ? 'unknown' : true
}

/** Whether at least one of these holds. One that does is enough for a yes. */
const anyOf = (answers: Answer[]): Answer => {
  if (answers.includes(true)) return true
  return answers.includes('unknown') && 'unknown'
}

/** Whether a text of a policy is one of these, in small or capital letters. */
const textIs = (text: PolicyText, ...wanted: string[]): Answer => {
  if (typeof text === 'string') return wanted.includes(text.toLowerCase())
  const expr = text.expr.toLowerCase()
  return wanted.some((w) => canBe(expr, w)) && 'unknown'
}

/** Whether a statement is there, has this effect, and `part` holds for it. */
const statementIs = (
  s: PolicyStatement,
  effect: 'allow' | 'deny',
  part: Answer,
): Answer => allOf(textIs(s.effect, effect), part, s.maybe ? 'unknown' : true)

const UNRESOLVED_POLICY =
  'policy is not statically resolvable (jsonencode(var/local) or non-literal expression)'

const unresolvedStatement = (parts: string): string =>
  `a statement of the policy is not statically resolvable (its effect, its ${parts}, or whether it is there)`

/**
 * What a rule says of a policy in which no statement may allow what `opens` finds.
 * One that does is a violation, whatever is not known of the others.
 */
function denyAllowing(
  p: PolicyInfo | undefined,
  opens: (s: PolicyStatement) => Answer,
  detail: (s: PolicyStatement) => string,
  parts: string,
): ConditionOutcome {
  if (!p) return { kind: 'pass' } // no inline policy document
  if (p.kind === 'unresolved')
    return { kind: 'cannotEvaluate', reason: UNRESOLVED_POLICY }
  const answers = p.statements.map((s) => statementIs(s, 'allow', opens(s)))
  const found = p.statements[answers.indexOf(true)]
  if (found) return { kind: 'violation', detail: detail(found) }
  return answers.includes('unknown')
    ? { kind: 'cannotEvaluate', reason: unresolvedStatement(parts) }
    : { kind: 'pass' }
}

/** The ways to write every action there is. */
const EVERY_ACTION = ['*', '*:*']

/**
 * Flag over-permissive IAM `Allow` statements:
 *  - `Action: "*"`, or `"*:*"` (full privileges) — sharpened to "full
 *    administrative access" when paired with `Resource: "*"`;
 *  - `NotAction` (allow everything EXCEPT a list) — an over-broad grant AWS
 *    warns against, and a real least-privilege anti-pattern.
 * What is not known is could-not-evaluate: the policy (`jsonencode(var.x)`, a
 * bare variable), or the part of a statement that decides it.
 */
function evalDenyIamWildcard(
  _c: DenyIamWildcard,
  r: NormalizedResource,
): ConditionOutcome {
  return denyAllowing(
    r.policy,
    (s) =>
      anyOf([
        ...s.actions.map((a) => textIs(a, ...EVERY_ACTION)),
        ...s.notActions.map((a) => typeof a === 'string' || 'unknown'),
      ]),
    (s) => {
      const action = EVERY_ACTION.find((a) => s.actions.includes(a))
      // Not the list itself: it can have the value of a sensitive variable.
      if (!action)
        return 'Allow with NotAction grants every action that is not in its list'
      return s.resources.includes('*')
        ? `Allow grants Action "${action}" on Resource "*" (full administrative access)`
        : `Allow statement grants Action "${action}" (full privileges)`
    },
    'actions',
  )
}

/** Whether a statement is about `Principal: "*"`, everyone. */
const isForEveryone = (s: PolicyStatement): Answer =>
  anyOf(s.principals.map((p) => textIs(p, '*')))

/**
 * Whether a statement with these `NotPrincipal` entries is about everyone not in
 * them: one is there, and none is `*`, which leaves no one.
 */
const letsInAllBut = (notPrincipals: PolicyText[]): Answer => {
  const leavesNoOne = anyOf(notPrincipals.map((p) => textIs(p, '*')))
  return allOf(
    anyOf(notPrincipals.map((p) => typeof p === 'string' || 'unknown')),
    leavesNoOne === 'unknown' ? 'unknown' : !leavesNoOne,
  )
}

/**
 * Flag an `Allow` statement with `Principal: "*"` (public access — everyone
 * can access the resource). CIS AWS: S3 bucket policies should not grant
 * public access. A `Deny` with `Principal: "*"` is fine (restrictive). What
 * is not known of the policy degrades to could-not-evaluate.
 *
 * So is an `Allow` with `NotPrincipal`. AWS means it for `Deny`, but takes it
 * with `Allow` too, and then it lets in every principal not in the list,
 * anonymous users too (IAM Access Analyzer, `ALLOW_WITH_NOT_PRINCIPAL`).
 */
function evalDenyPublicPrincipal(
  _c: DenyPublicPrincipal,
  r: NormalizedResource,
): ConditionOutcome {
  return denyAllowing(
    r.policy,
    (s) => anyOf([isForEveryone(s), letsInAllBut(s.notPrincipals)]),
    // Not the list itself: it can have the value of a sensitive variable.
    (s) =>
      isForEveryone(s) === true
        ? 'Allow statement grants access to Principal "*" (public)'
        : 'Allow with NotPrincipal grants access to every principal not in its list (public)',
    'principals',
  )
}

/**
 * Require the resource's `policy` to deny non-SSL transport — a `Deny`
 * statement with `Condition: { Bool: { "aws:SecureTransport": "false" } }`
 * (CIS AWS — S3 bucket policies should reject HTTP). Passes when no policy
 * is present (combine with `mustHaveAssociated` to require a policy exists).
 * A policy that is not known, or one with a statement that may be it, degrades
 * to could-not-evaluate. The `"false"` value is compared case-insensitively;
 * only the `Bool` operator is matched (not `BoolIfExists` — a weaker condition
 * that does not satisfy the CIS control).
 */
function evalRequireSslOnlyPolicy(
  _c: RequireSslOnlyPolicy,
  r: NormalizedResource,
): ConditionOutcome {
  const p = r.policy
  if (!p) return { kind: 'pass' } // no policy — not this rule's concern
  if (p.kind === 'unresolved')
    return { kind: 'cannotEvaluate', reason: UNRESOLVED_POLICY }
  const denied = anyOf(
    p.statements.map((s) => {
      const http = Object.entries(s.conditions.Bool ?? {})
        .filter(([key]) => key.toLowerCase() === 'aws:securetransport')
        .flatMap(([, values]) => values.map((v) => textIs(v, 'false')))
      if (s.unknownConditions) http.push('unknown')
      return statementIs(s, 'deny', anyOf(http))
    }),
  )
  if (denied === true) return { kind: 'pass' }
  if (denied === 'unknown')
    return {
      kind: 'cannotEvaluate',
      reason: unresolvedStatement('conditions'),
    }
  return {
    kind: 'violation',
    detail:
      'policy does not deny non-SSL transport (no Deny with Condition Bool aws:SecureTransport=false)',
  }
}

/** The known items of a list, as text: Terraform makes `"22"` of a `22` there. */
const literalItems = (items: NormalizedValue[]): string[] =>
  items.flatMap((i) =>
    i.kind === 'literal' && !Array.isArray(i.value) ? [String(i.value)] : [],
  )

const hasUnresolvedItem = (items: NormalizedValue[]): boolean =>
  items.some((i) => i.kind === 'unresolved')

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
          detail: why([r.attributes[c.attr]]),
        }
      : { kind: 'pass' } // absent list -> nothing forbidden present
  }
  if (l.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
    }
  const found = literalItems(l.items).find((v) => c.values.includes(v))
  if (found !== undefined)
    return {
      kind: 'violation',
      detail: `${c.attr} contains "${found}"`,
    }
  if (hasUnresolvedItem(l.items))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} has an unresolved element`,
      detail: why(l.items),
    }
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
          detail: why([r.attributes[c.attr]]),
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
  const present = literalItems(l.items)
  const missing = c.values.filter((v) => !present.includes(v))
  if (missing.length === 0) return { kind: 'pass' }
  if (hasUnresolvedItem(l.items))
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} has an unresolved element`,
      detail: why(l.items),
    }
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
 * Conservative limits (each falls back to couldNotEvaluate):
 *  - multiple `${...}` blocks (literal text between interpolations is not
 *    examined — the common case is single-interp);
 *  - a denylist scalar that itself contains `${` (dynamic — no reasoning);
 *  - no literal text outside the interpolation (a bare `${ref}`);
 *  - a `%{…}` directive, or a list or a map as JSON: not the value's own text;
 *  - an interpolation whose first `}` may not be its end.
 */
function denyValueExcludedByLiteral(
  expr: string,
  denylist: (string | number)[],
): boolean {
  // A dynamic denylist scalar voids the literal-prefix reasoning.
  if (denylist.some((d) => String(d).includes('${'))) return false
  const around = textAround(expr)
  if (!around) return false
  const { prefix, suffix } = around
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
 * The text before and after the one `${…}` of a value that is not known, or
 * undefined if there is none, or if it may not be the value's own (the limits on
 * `expr` of {@link denyValueExcludedByLiteral}).
 */
function textAround(
  expr: string,
): { prefix: string; suffix: string } | undefined {
  if (!expr.includes('${')) return undefined
  if (expressionIn(expr)) return undefined // no text around it
  // A directive is no text of the value, and nor is a list or a map, as JSON.
  if (expr.includes('%{') || /^[[{]/.test(expr)) return undefined
  const firstOpen = expr.indexOf('${')
  const firstClose = expr.indexOf('}', firstOpen)
  if (firstOpen === -1 || firstClose === -1) return undefined
  // In a text (`"}"`), a map, a second `${…}`, a heredoc or a comment, that `}`
  // is not the end. With an escape (`\"`), the quotes do not tell.
  const inside = expr.slice(firstOpen + 2, firstClose)
  if (/[{\\#]|<<|\/[/*]/.test(inside)) return undefined
  if (inside.split('"').length % 2 === 0) return undefined
  // Single interpolation only — multi-interp literal-between handling is
  // intentionally out of scope (conservative).
  if (expr.indexOf('${', firstClose + 1) !== -1) return undefined
  const prefix = expr.slice(0, firstOpen)
  const suffix = expr.slice(firstClose + 1)
  return prefix === '' && suffix === '' ? undefined : { prefix, suffix }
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

/**
 * Whether a value that is not known can be one of a denylist: not if the text
 * around its interpolation rules out each (ROADMAP #5), nor if the provider's
 * semantics do (e.g. google_service_account.*.member vs allUsers).
 */
const mayBeDenied = (
  v: NormalizedValue,
  denylist: (string | number)[],
): boolean =>
  v.kind === 'unresolved' &&
  !denyValueExcludedByLiteral(v.expr, denylist) &&
  !denyValueExcludedByResourceAttr(v.expr, denylist)

/** Flag a scalar attribute whose literal value is in a forbidden set. */
function evalDenyValue(c: DenyValue, r: NormalizedResource): ConditionOutcome {
  // Another way to write a GCP grant says it under names of its own.
  const granted = r.grants?.[c.attr]
  const v = granted ? undefined : r.attributes[c.attr]
  if (v !== undefined) {
    if (v.kind === 'unresolved') {
      if (!mayBeDenied(v, c.values)) return { kind: 'pass' }
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} is an unresolved reference`,
        detail: why([v]),
      }
    }
    if (!Array.isArray(v.value) && c.values.includes(String(v.value)))
      return { kind: 'violation', detail: `${c.attr} is "${String(v.value)}"` }
    return { kind: 'pass' }
  }
  // Absent as a scalar — may be a list aggregated from repeated nested blocks
  // (e.g. a multi-`access{}` BigQuery dataset), or the grants.
  const list = r.lists?.[c.attr]
  const items = granted ?? (list?.kind === 'resolved' ? list.items : [])
  return evalDenyItems(c, items, granted ? entitiesOf(r.type, c.values) : [])
}

/**
 * The list-aware mirror of the scalar path of {@link evalDenyValue}. Fire if ANY
 * literal item is in the denylist; degrade to could-not-evaluate if any item may
 * be in it; pass only if no item can match, as where there is none. `entities`:
 * the denied members as an access control list spells them, if it is one.
 */
function evalDenyItems(
  c: DenyValue,
  items: readonly NormalizedValue[],
  entities: readonly Entity[],
): ConditionOutcome {
  const known = items.flatMap((item) =>
    item.kind === 'literal' && !Array.isArray(item.value)
      ? [String(item.value)]
      : [],
  )
  for (const text of known) {
    const detail = `${c.attr} includes "${text}"`
    if (c.values.includes(text)) return { kind: 'violation', detail }
    const entity = entities.find((e) => e.text === text)
    if (entity)
      return {
        kind: 'violation',
        detail: `${detail} ("${entity.member}" in IAM)`,
      }
  }
  for (const text of known) {
    const entity = entities.find((e) => mayName(e, text))
    if (entity)
      return {
        kind: 'cannotEvaluate',
        reason: `${c.attr} includes "${text}", which may be "${entity.member}"`,
      }
  }
  const denylist = [...c.values, ...entities.map((e) => e.text)]
  const mayBeOne = (item: NormalizedValue): boolean => {
    if (mayBeDenied(item, denylist)) return true
    const around = item.kind === 'unresolved' && textAround(item.expr)
    return around ? entities.some((e) => mayNameInPart(e, around)) : false
  }
  const maybe = items.filter(mayBeOne)
  return maybe.length > 0
    ? {
        kind: 'cannotEvaluate',
        reason: `${c.attr} has an unresolved item`,
        detail: why(maybe),
      }
    : { kind: 'pass' }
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
  const v = r.attributes[c.attr]
  if (v?.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is an unresolved reference`,
      detail: why([v]),
    }
  if (
    v?.kind === 'literal' &&
    !Array.isArray(v.value) &&
    c.values.includes(String(v.value))
  )
    return { kind: 'pass' }
  return {
    kind: 'violation',
    detail: `${c.attr} must be one of ${c.values.join(', ')}`,
  }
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
  const proto = r.attributes.protocol
  if (proto === undefined) return { kind: 'pass' }
  if (proto.kind === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: 'listener protocol is an unresolved reference',
      detail: why([proto]),
    }
  if (!PLAINTEXT_PROTOCOLS.has(String(proto.value))) return { kind: 'pass' }
  const action = r.attributes['default_action.type']
  if (action?.kind === 'literal' && action.value === 'redirect')
    return { kind: 'pass' } // HTTP->HTTPS redirect is fine
  return {
    kind: 'violation',
    detail: `plaintext listener (protocol ${String(proto.value)})`,
  }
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
    }
  }
  if (sawUnknown.length > 0)
    return { kind: 'cannotEvaluate', reason: sawUnknown.join('; ') }
  return { kind: 'pass' }
}

/**
 * Flag a hardcoded literal where a reference belongs (e.g. a secret).
 * Inverts the usual semantics: a *literal* is the violation; a value shown
 * not to be written in the `.tf` files (`notWritten`: a resource or data
 * reference, a variable with no value, or built only from those) passes;
 * absent passes (nothing set here). Anything else may be a constant pluvian
 * cannot read: could-not-evaluate, never a silent pass (2.5.0, the flip).
 * Repeated blocks put an attribute in `lists`: every item is judged.
 * The values of `.tfvars` files are left out (`without-files.ts`).
 */
function evalDenyLiteral(
  c: DenyLiteral,
  r: NormalizedResource,
): ConditionOutcome {
  const { attributes, lists } = r.withoutFiles ?? r
  const offending: string[] = []
  const unread: string[] = []
  // Lists, joined at the end: one can be too long for `push(...list)`.
  const behind: (NormalizedValue | undefined)[][] = []
  for (const a of c.attrs) {
    const list = lists?.[a]
    const values =
      list === undefined
        ? [attributes[a]]
        : list.kind === 'resolved'
          ? list.items
          : [undefined]
    if (list?.kind === 'unresolved') unread.push(a)
    const maybe = values.filter(
      (v) => v?.kind === 'unresolved' && !v.notWritten,
    )
    if (values.some((v) => v?.kind === 'literal')) offending.push(a)
    else if (maybe.length > 0) {
      unread.push(a)
      behind.push(maybe)
    }
  }
  if (offending.length > 0)
    return {
      kind: 'violation',
      detail: `hardcoded value — use a reference: ${offending.join(', ')}`,
    }
  if (unread.length > 0)
    return {
      kind: 'cannotEvaluate',
      reason: `cannot show ${unread.join(', ')} is not written in the .tf files: only a resource or data reference, a variable with no value, or a value built from those alone passes`,
      detail: why(behind.flat()),
    }
  return { kind: 'pass' }
}

/** A literal-name match found only outside this resource's module instance (E2). */
const ambiguousLiteralLink = (
  childType: string,
  via: string,
): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `literal-name association via ${via} is matched only by ${childType} in another module instance or root — cannot tell whether it names this resource`,
})

/**
 * What the resource's own blocks make as a `childType` naming it in `via` would
 * (`OwnChild`), if they make one.
 */
const ownChild = (
  r: NormalizedResource,
  c: { childType: string; via: string },
): OwnChild | undefined =>
  r.ownChildren?.find((o) => o.childType === c.childType && o.via === c.via)

/** Such a block may not be there, for the reason it has. */
const maybeOwnChild = ({
  block,
  childType,
  maybe,
}: OwnChild): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `cannot tell whether an ${block} block, the same as an ${childType}, is there: ${maybe}`,
})

/** A `childType` names this resource in an expression pluvian cannot decide. */
const maybeLink = (childType: string, via: string): ConditionOutcome => ({
  kind: 'cannotEvaluate',
  reason: `a ${childType} names this resource in its ${via} through an expression pluvian cannot decide (a conditional, a function call) — cannot tell whether it is linked`,
})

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
 * and one that must be omitted. A block of the resource that makes the same
 * child (`OwnChild`: a role's `inline_policy`) counts too; one that may not be
 * there is could-not-evaluate, with the reason.
 */
function evalMustHaveAssociated(
  c: MustHaveAssociated,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const key = `${c.childType}|${c.via}`
  if (ctx.associations.get(scopeKey(r.file, address(r)))?.has(key))
    return { kind: 'pass' }
  // C6 literal-name linking: a child in THIS module instance whose `via` attr
  // is a literal string equal to this resource's Terraform label (e.g.
  // `bucket = "data"` for `aws_s3_bucket.data`). Heuristic — see
  // `LiteralLinks`; a match only in another instance is ambiguous.
  if (ctx.literalLinks.get(scopeKey(r.file, r.name))?.has(key))
    return { kind: 'pass' }
  const own = ownChild(r, c)
  if (own?.maybe) return maybeOwnChild(own)
  if (own) return { kind: 'pass' }
  if (ctx.literalElsewhere.get(r.name)?.has(key))
    return ambiguousLiteralLink(c.childType, c.via)
  if (ctx.maybeLinks.get(scopeKey(r.file, address(r)))?.has(key))
    return maybeLink(c.childType, c.via)
  if (ctx.unresolvableCandidates.get(key)) {
    return {
      kind: 'cannotEvaluate',
      reason: `association via ${c.via} is an unresolvable var/local reference — cannot determine the parent`,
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
 *  A block of the resource that makes the same child (`OwnChild`: a role's
 *  `inline_policy`) counts too. Degrades to could-not-evaluate when the
 *  association is unresolvable (a var/local ref in the `via` attribute), or
 *  when such a block may not be there. */
function evalDenyIfAssociated(
  c: DenyIfAssociated,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  const key = `${c.childType}|${c.via}`
  if (ctx.associations.get(scopeKey(r.file, address(r)))?.has(key)) {
    return {
      kind: 'violation',
      detail: `has an associated ${c.childType} (referencing this via ${c.via}) — use a managed policy instead`,
    }
  }
  // C6 literal-name linking — mirror of mustHaveAssociated's check.
  if (ctx.literalLinks.get(scopeKey(r.file, r.name))?.has(key)) {
    return {
      kind: 'violation',
      detail: `has an associated ${c.childType} (referencing this via ${c.via} by literal name) — use a managed policy instead`,
    }
  }
  const own = ownChild(r, c)
  if (own?.maybe) return maybeOwnChild(own)
  if (own)
    return {
      kind: 'violation',
      detail: `declares an ${own.block} block, the same as an ${c.childType} — use a managed policy instead`,
    }
  if (ctx.literalElsewhere.get(r.name)?.has(key))
    return ambiguousLiteralLink(c.childType, c.via)
  if (ctx.maybeLinks.get(scopeKey(r.file, address(r)))?.has(key))
    return maybeLink(c.childType, c.via)
  if (ctx.unresolvableCandidates.get(key)) {
    return {
      kind: 'cannotEvaluate',
      reason: `association via ${c.via} is an unresolvable var/local reference — cannot determine the parent`,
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
        ? String(item.value)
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
 * `_version` is a write-only argument's version counter
 * (`secret_string_wo_version`) and `_special` a set of characters
 * (`random_password_override_special`) — 2.5.0 dogfood review.
 */
const CONFIG_FLAG_SUFFIX =
  /(_enabled|_disabled|_interval|_timeout|_count|_mode|_provider|_addon|_via_dns|_max_length|_min_length|_status|_policy|_arns|_arn|_permission|_age|_length|_required|_prevention|_duration|_expression|_key_id|_strategy|_name|_suffix|_path|_version|_special)$/i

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
  ruleId: string,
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
  // Terraform never writes an ephemeral value to state or plan files — the
  // leak `sensitive` guards against (2.5.0, the user's decision).
  if (b.ephemeral === true) return { kind: 'pass' }
  if (b.sensitive === 'unresolved')
    return {
      kind: 'cannotEvaluate',
      reason: `sensitive flag on "${b.name}" is an unresolvable reference — cannot determine if it is protected`,
    }
  const word = SECRET_NAME_PATTERN.exec(b.name)?.[0] ?? ''
  // The rule-scoped waiver: a bare `# pluvian:ignore` would silence every
  // rule on the variable.
  return {
    kind: 'violation',
    detail: `secret-looking variable "${b.name}" (its name contains "${word}") is not marked sensitive — it leaks in plans/logs; if it holds no secret, waive this rule with \`# pluvian:ignore ${ruleId}: <reason>\``,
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

/** What a settings rule says, and where: the `terraform` block it is about. */
type SettingsOutcome = ConditionOutcome & { readonly at: Place }
type Place = Pick<NormalizedTerraformSettings, 'file' | 'line'>

/** A directory's backends, each with its `terraform` block. */
const backendsIn = (
  s: NormalizedTerraformSettings,
): (NormalizedBackend & { readonly at: Place })[] =>
  s.blocks.flatMap((at) => at.backends.map((b) => ({ ...b, at })))

/** The blocks outside override files, if there are any. An override file can be
 *  local to one machine: it is judged by what it sets, and excuses no other. */
function mainBlocks(
  s: NormalizedTerraformSettings,
): readonly NormalizedTerraformBlock[] {
  const main = s.blocks.filter((b) => !b.override)
  return main.length > 0 ? main : s.blocks
}

/**
 * Where a setting the directory lacks is reported, if it does: in every file
 * without it, on its first block. On one of them only, an ignore comment there,
 * left from when another file had the setting, would hide it.
 */
function placesWithout(
  s: NormalizedTerraformSettings,
  has: (b: NormalizedTerraformBlock) => boolean,
): Place[] {
  if (s.blocks.length === 0) return [s]
  if (mainBlocks(s).some(has)) return []
  const having = new Set(s.blocks.filter(has).map((b) => b.file))
  const first = new Map<string, Place>()
  for (const b of s.blocks)
    if (!having.has(b.file) && !first.has(b.file)) first.set(b.file, b)
  return [...first.values()]
}

/** The modules whose versions are judged: those with a `terraform` block, unless
 *  they are off. */
const versionedIn = (
  root: NormalizedRootSettings,
): readonly NormalizedTerraformSettings[] =>
  root.modules.filter((m) => m.blocks.length > 0 && !m.off)

/**
 * Settings-surface: `required_version` must be an EXACT pin (`= X.Y.Z`).
 * Absent or any non-`=` constraint (bare/`~>`/`>=`) is the violation. Terraform
 * checks the constraints of a root and of the modules it calls, so one that the
 * root pins is pinned for its modules too. Not the other way round: the root is
 * where a version is pinned. A root without a `terraform` block says nothing
 * about versions: only its modules are judged, if one has such a block.
 */
function evalRequireExactTerraformVersion(
  _c: RequireExactTerraformVersion,
  root: NormalizedRootSettings,
): SettingsOutcome[] {
  const modules = versionedIn(root)
  const rootPins = terraformVersionOf(root).every((o) => o.kind === 'pass')
  const judged =
    root.blocks.length === 0 && modules.length > 0
      ? modules
      : [root, ...modules]
  return judged.flatMap((s): SettingsOutcome[] =>
    rootPins ? [{ kind: 'pass', at: s }] : terraformVersionOf(s),
  )
}

/**
 * The Terraform version of one directory. Terraform checks the constraint of
 * every block, so one exact pin is enough; without one, each block's constraint
 * is reported, on its own line. The constraints of an override file replace the
 * others: it needs a pin of its own.
 */
function terraformVersionOf(s: NormalizedTerraformSettings): SettingsOutcome[] {
  const unset =
    'terraform.required_version is not set — the TF engine is not pinned'
  const group = (b: NormalizedTerraformBlock) => (b.override ? b.file : '')
  // `null` is in here: it is set, to no version.
  const constraints = s.blocks.filter((b) => b.requiredVersion !== undefined)
  const pinned = new Set(
    constraints.filter((b) => /^\s*=/.test(b.requiredVersion ?? '')).map(group),
  )
  const failing = [
    ...placesWithout(s, (b) => b.requiredVersion !== undefined).map((at) => ({
      at,
      detail: unset,
    })),
    ...constraints
      .filter((b) => !pinned.has(group(b)))
      .map((at) => ({
        at,
        detail: at.requiredVersion
          ? `terraform.required_version "${at.requiredVersion}" is not an exact pin (use "= X.Y.Z")`
          : unset,
      })),
  ]
  if (failing.length === 0) return [{ kind: 'pass', at: s }]
  return failing.map((f) => ({ kind: 'violation', ...f }))
}

/**
 * Settings-surface: each named provider must have a PINNED constraint (`=` or
 * `~>`) in required_providers. Floating, or absent while it is in use →
 * violation. One that the root pins is pinned for its modules too, as a
 * Terraform version is.
 */
function evalDenyFloatingProviderVersion(
  c: DenyFloatingProviderVersion,
  root: NormalizedRootSettings,
): SettingsOutcome[] {
  const pinned = pinnedSources(root)
  return [
    ...providerVersionsOf(root, c.names, pinned, (n) => rootNeeds(root, n)),
    ...versionedIn(root).flatMap((s) =>
      providerVersionsOf(s, c.names, pinned, (n) => uses(s, n)),
    ),
  ]
}

const providersOf = (blocks: readonly NormalizedTerraformBlock[]) =>
  blocks.flatMap((b) => b.requiredProviders ?? [])

/** Whether an entry is for the provider that a rule names: it has that name, or
 *  another one for the same provider (`amazon = { source = "hashicorp/aws" }`). */
const isFor =
  (name: string) =>
  (entry: { readonly name: string; readonly source: string }): boolean =>
    entry.name === name || entry.source === providerSource(name)

/** Whether a directory has a provider in use: Terraform installs those it has a
 *  resource or the like of, and those in `required_providers`. */
const uses = (s: NormalizedTerraformSettings, name: string): boolean =>
  s.providers.has(name) || providersOf(s.blocks).some(isFor(name))

/**
 * A root needs a version of what it uses, and of what a module uses that does
 * not pin it. A root without a `terraform` block does not need one of what a
 * module with such a block uses: that module does.
 */
function rootNeeds(root: NormalizedRootSettings, name: string): boolean {
  const inUse = (s: NormalizedTerraformSettings) => uses(s, name)
  if (root.blocks.length === 0 && versionedIn(root).some(inUse)) return false
  const pins = (m: NormalizedTerraformSettings) => {
    const entries = providersOf(m.blocks).filter(isFor(name))
    const pinned = pinnedSources(m)
    return entries.length > 0 && entries.every((p) => pinned.has(p.source))
  }
  return inUse(root) || root.modules.some((m) => inUse(m) && !pins(m))
}

/** The sources of the providers that a directory pins. Not that of a name with
 *  an entry that is not pinned or is for another provider, nor one that is no
 *  text. */
function pinnedSources(s: NormalizedTerraformSettings): ReadonlySet<string> {
  const sources = new Map(
    providersOf(mainBlocks(s)).map((p) => [p.name, p.source]),
  )
  for (const { name, source, version } of providersOf(s.blocks)) {
    const pinned = version !== undefined && isPinnedConstraint(version)
    if (!pinned || source !== sources.get(name)) sources.delete(name)
  }
  return new Set([...sources.values()].filter(Boolean))
}

/**
 * The providers of one directory. One that is floating or has no version is
 * reported on its own block, all of a block's in one violation. An absent one
 * that is needed is on the first `required_providers` outside override files;
 * without one there, in every file that lacks it, on the file's own list if it
 * has one. `pinnedByRoot` has the sources that the root pins.
 */
function providerVersionsOf(
  s: NormalizedTerraformSettings,
  names: readonly string[],
  pinnedByRoot: ReadonlySet<string>,
  needs: (name: string) => boolean,
): SettingsOutcome[] {
  const main = mainBlocks(s)
  const list = main.find((b) => b.requiredProviders)
  const listIn = new Map<string, Place>()
  for (const b of s.blocks) {
    if (b.requiredProviders && !listIn.has(b.file)) listIn.set(b.file, b)
  }
  const failing = new Map<Place, Set<string>>()
  const fail = (at: Place, what: string): void => {
    const there = failing.get(at)
    if (there) there.add(what)
    else failing.set(at, new Set([what]))
  }
  // Terraform joins what all entries of a provider say about its version.
  const pinned = new Set([...pinnedByRoot, ...pinnedSources(s)])
  const absent = (name: string) => `${name} (not pinned in required_providers)`
  for (const asked of names) {
    const entries = (b: NormalizedTerraformBlock) =>
      (b.requiredProviders ?? []).filter(isFor(asked))
    const has = (b: NormalizedTerraformBlock) => entries(b).length > 0
    // Without an entry, the name stands for HashiCorp's provider.
    const isPinned = pinned.has(providerSource(asked))
    if (!main.some(has) && !isPinned && needs(asked)) {
      for (const at of list ? [list] : placesWithout(s, has)) {
        fail(listIn.get(at.file) ?? at, absent(asked))
      }
    }
    for (const b of s.blocks) {
      for (const { name, source, version } of entries(b)) {
        if (pinned.has(source)) continue
        if (version === undefined) fail(b, absent(name))
        else if (!isPinnedConstraint(version)) fail(b, `${name} ("${version}")`)
      }
    }
  }
  if (failing.size === 0) return [{ kind: 'pass', at: s }]
  return [...failing].map(([at, what]) => ({
    kind: 'violation',
    at,
    detail: `floating/absent provider version constraints: ${[...what].join(', ')}`,
  }))
}

/**
 * Backends whose storage always encrypts state at rest: Cloud Storage
 * (`gcs`), Azure Storage (`azurerm`), HCP Terraform (`remote`).
 */
const ENCRYPTED_AT_REST_BACKENDS: ReadonlySet<string> = new Set([
  'gcs',
  'azurerm',
  'remote',
])

/**
 * Settings-surface: a declared state backend must be encrypted. Only the root's
 * is in use: Terraform ignores one in a module that it calls. No backend →
 * pass (a module repo's concern is its consumer's; `denyLocalBackend` asks
 * for one). A backend in `ENCRYPTED_AT_REST_BACKENDS` passes. Otherwise
 * `encrypt = true` passes; `encrypt` not literally true → violation; `encrypt`
 * as a var ref → could-not-evaluate. Backends with no `encrypt` concept
 * (e.g. `local`) → violation (can't prove encryption).
 */
function evalRequireEncryptedBackend(
  _c: RequireEncryptedBackend,
  s: NormalizedTerraformSettings,
): SettingsOutcome[] {
  const backends = backendsIn(s)
  // Absence = pass (not a violation). A module repo intentionally declares
  // no backend — the backend is the env/layer consumer's concern. The rule
  // fires only when a backend IS declared but unencrypted. The "must declare
  // a backend" concern is `denyLocalBackend`'s job (opt-in, not in the base
  // coreSecurity preset). (Dogfood round 2: the old absence=violation semantic
  // caused a 40-60x false-positive storm on every module repo's versions.tf.)
  if (backends.length === 0) return [{ kind: 'pass', at: s }]
  return backends.map((be) => ({ ...backendEncryption(be), at: be.at }))
}

function backendEncryption(be: NormalizedBackend): ConditionOutcome {
  // The service encrypts every state object at rest; the backend has no
  // switch for it (2.5.0 dogfood review: every `gcs` backend failed).
  if (ENCRYPTED_AT_REST_BACKENDS.has(be.type)) return { kind: 'pass' }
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
 * defaults to local). Local state is unencrypted, unshared, and unlocked. Only
 * the root's is in use: Terraform ignores one in a module that it calls.
 */
function evalDenyLocalBackend(
  _c: DenyLocalBackend,
  s: NormalizedTerraformSettings,
): SettingsOutcome[] {
  const missing = placesWithout(s, (b) => b.backends.length > 0)
  return [
    ...missing.map((at): SettingsOutcome => ({
      kind: 'violation',
      at,
      detail: 'no backend declared — Terraform defaults to local state',
    })),
    ...backendsIn(s).map(({ type, at }): SettingsOutcome =>
      type === 'local'
        ? {
            kind: 'violation',
            at,
            detail:
              'backend is "local" — use a remote, encrypted, locked backend',
          }
        : { kind: 'pass', at },
    ),
  ]
}

/**
 * Same-resource: a `connection {}` block (used by file/remote-exec
 * provisioners) with a plaintext secret — a `connection.<key>` attribute
 * whose key matches the secret-name pattern (PASSWORD/SECRET/KEY/TOKEN/
  CREDENTIAL) AND whose value is a literal (not a `${ref}`). The safe pattern
 * is a reference (Secrets Manager / SSM / a runtime file read). The values of
 * `.tfvars` files are left out (`without-files.ts`).
 */
function evalDenyPlaintextConnectionSecret(
  _c: DenyPlaintextConnectionSecret,
  r: NormalizedResource,
): ConditionOutcome {
  const { attributes } = r.withoutFiles ?? r
  const hits: string[] = []
  const maybe: string[] = []
  for (const [attr, v] of Object.entries(attributes)) {
    if (!attr.startsWith('connection.')) continue
    const field = attr.slice('connection.'.length)
    if (!SECRET_NAME_PATTERN.test(field)) continue
    if (v.kind === 'literal') {
      hits.push(field)
      continue
    }
    // A reference is the safe pattern.
    if (!v.notWritten && mayBeWritten(v.expr)) maybe.push(attr)
  }
  if (hits.length > 0)
    return {
      kind: 'violation',
      detail: `plaintext secret in connection block: ${hits.join(', ')} — use a reference (Secrets Manager / SSM / a runtime file read)`,
    }
  return maybe.length > 0
    ? {
        kind: 'cannotEvaluate',
        reason: 'connection block secret may be plaintext',
        detail: whyOf({ attributes }, maybe),
      }
    : { kind: 'pass' }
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
      detail: becauseOf(r.providerRegion),
    }
  const region = String(r.providerRegion.value)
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
 * a value on the way that is not known, of this resource or of another one →
 * could-not-evaluate (never a false pass); otherwise a definite pass.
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
      detail: result.because,
    }
  return { kind: 'pass' }
}

/**
 * v2 graph layer (doc 10): deny if this resource shares a `sharedType`
 * (e.g. a security group) with a resource of `otherType` (e.g. a public
 * load balancer). Lateral-movement prevention — isolates trust boundaries.
 * Uses the graph's `sharedWith` query (forward to sharedType, then reverse
 * to check for otherType). Degrades to could-not-evaluate when this resource,
 * or one of `otherType`, has a value that does not say which one it names.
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
      detail: result.because,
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
      detail: result.because,
    }
  return { kind: 'pass' }
}

/** Exhaustive dispatch: a new condition kind is a compile error (Layer 4). */
function evalCondition(
  c: Condition,
  r: NormalizedResource,
  ctx: EvalContext,
): ConditionOutcome {
  // `couldNotEvaluateWhenLeftOut`: a left-out attribute (a `null` one is
  // dropped in normalizing) is no violation, for the rule's reason. A value
  // held as a list (a key in repeated nested blocks, a list function's
  // result) is in `lists`, not `attributes`: it is set, so it is judged.
  if (
    isLeftOutCondition(c) &&
    c.leftOutReason !== undefined &&
    r.attributes[c.attr] === undefined &&
    r.lists?.[c.attr] === undefined
  )
    return {
      kind: 'cannotEvaluate',
      reason: `${c.attr} is left out: ${c.leftOutReason}`,
    }
  switch (c.kind) {
    case 'denyIngress':
      return evalDenyIngress(c, r, ctx)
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
  settings: NormalizedRootSettings[] = [],
  moduleCalls: NormalizedModuleCall[] = [],
): CheckReport {
  const violations: Violation[] = []
  const couldNotEvaluate: Unevaluable[] = []
  let passed = 0
  const record = (
    rule: Rule,
    resource: string,
    { file, line }: { readonly file: string; readonly line: number },
    outcome: ConditionOutcome,
  ): void => {
    switch (outcome.kind) {
      case 'violation':
        violations.push({
          ruleId: rule.id,
          message: rule.message,
          rationale: rule.rationale,
          effect: rule.effect,
          resource,
          file,
          line,
          approvers: rule.approvers,
          detail: outcome.detail,
        })
        break
      case 'cannotEvaluate':
        couldNotEvaluate.push({
          ruleId: rule.id,
          resource,
          file,
          line,
          reason: outcome.reason,
          ...(outcome.detail !== undefined && { detail: outcome.detail }),
          ...(rule.onCouldNotEvaluate && { effect: rule.onCouldNotEvaluate }),
          ...(rule.onCouldNotEvaluate === Effect.RequireApproval &&
            rule.approvers && { approvers: rule.approvers }),
        })
        break
      case 'pass':
        passed += 1
        break
    }
  }
  const ctx: EvalContext = buildAssociations(
    resources,
    associationsAsked(rules),
  )

  for (const rule of rules) {
    for (const resource of resources) {
      const scope = scopeOf(rule, resource)
      if (scope === 'leftOut') continue
      for (const condition of rule.conditions) {
        // Conditions on outputs, variables and locals, settings, module calls
        // and the project are evaluated in passes of their own — skip them
        // here so they neither violate nor inflate the passed count against
        // resources (`PROJECT_KINDS` in ./scope.ts, which the corpus oracle
        // reads too).
        // Stryker disable all: skip-optimization — these conditions are no-ops
        // in the RESOURCE pass (eval'd in their own pass), so removing any
        // branch only risks redundant evaluation; it never changes a verdict.
        if (PROJECT_KINDS.has(condition.kind)) continue
        // Stryker restore all
        if (!inScope(condition, rule.target, resource)) continue

        const outcome = evalCondition(condition, resource, ctx)
        record(
          rule,
          displayAddress(resource),
          resource,
          scope === 'applies' ? outcome : ifItApplies(scope, outcome),
        )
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
        record(rule, `output.${output.name}`, output, outcome)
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
            ? evalInsensitiveVariable(condition, binding, rule.id)
            : condition.kind === 'denyPlaintextLocalSecret' &&
                binding.kind === 'local'
              ? evalPlaintextLocalSecret(condition, binding)
              : null
        if (outcome === null) continue
        record(rule, `${binding.kind}.${binding.name}`, binding, outcome)
      }
    }
  }

  // Settings pass — settings-targeted conditions (requireExactTerraformVersion
  // / denyFloatingProviderVersion / requireEncryptedBackend /
  // denyLocalBackend) apply to the `terraform` blocks of each root, together
  // with those of the modules it calls. Address: `terraform`.
  for (const rule of rules) {
    for (const s of settings) {
      for (const condition of rule.conditions) {
        const outcomes =
          condition.kind === 'requireExactTerraformVersion'
            ? evalRequireExactTerraformVersion(condition, s)
            : condition.kind === 'denyFloatingProviderVersion'
              ? evalDenyFloatingProviderVersion(condition, s)
              : condition.kind === 'requireEncryptedBackend'
                ? evalRequireEncryptedBackend(condition, s)
                : condition.kind === 'denyLocalBackend'
                  ? evalDenyLocalBackend(condition, s)
                  : []
        for (const outcome of outcomes)
          record(rule, 'terraform', outcome.at, outcome)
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
        record(rule, `module.${m.label}`, m, outcome)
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

  return { violations, passed, couldNotEvaluate, ungoverned: [], waived: [] }
}
