/**
 * The v2 graph layer (doc 10): a multi-hop dependency graph over normalized
 * resources, plus the module-instance scope key it shares with the
 * single-hop association index in `evaluate.ts`. Built once per evaluation;
 * the graph conditions (`denyIfReachable`, `denyIfSharedWith`,
 * `denyIfReachableAttr`) query it.
 */
import {
  areOneChoice,
  Edges,
  pathToStart,
  put,
  walk,
  type Direction,
  type Edge,
  type EdgeType,
  type GraphEdge,
  type Walk,
  type Way,
} from './graph-walk'
import { NormalizedResource, NormalizedValue, Unresolved } from '../hcl/model'
import { resourcesNamed, type ResourcesNamed } from '../hcl/resources-named'
import { callersOf, moduleInstance } from '../hcl/trace'

/**
 * Scope key for cross-resource association and graph nodes: the resource's
 * MODULE INSTANCE (`moduleInstance(file)`) + its address. Resources in
 * DIFFERENT module instances can share a base address (`aws_iam_role.this`
 * appears in a root module AND in each followed submodule), but a child's
 * direct `type.name` ref always points at a parent in its OWN module
 * (cross-module refs go through `module.x.y` outputs, not bare refs). Scoping
 * by instance prevents a submodule's child (e.g. a submodule's
 * `aws_iam_role_policy { role = aws_iam_role.this.id }`) from aliasing onto a
 * same-named root parent (v1.9.21) — while still linking resources declared
 * in different `.tf` files of one module (2.5.0: v1.9.21 keyed by FILE, which
 * broke every cross-file link).
 */
export const scopeKey = (file: string, addr: string): string =>
  `${moduleInstance(file)}\0${addr}`

/**
 * A resource reference embedded in an unresolved expression, e.g.
 * `${aws_s3_bucket.data.id}` -> captures type `aws_s3_bucket`, name `data`.
 * Used only as a fallback when `resolvedRef` is not set — normalize
 * surfaces `resolvedRef` for both direct refs and `var`/`local` chains
 * that bottom out at a resource ref, so the engine usually does not
 * need to inspect the expr string itself.
 */
export const RESOURCE_REF = /\$\{\s*([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)/

// ── v2 graph layer (doc 10) ──────────────────────────────────────────────

/** What a typed attribute links to: the kind of edge, and the types of resource
 *  that it can name, for where its value does not say which. */
interface Link {
  readonly edgeType: EdgeType
  readonly names: RegExp
}

const links = (
  edgeType: EdgeType,
  attrs: Record<string, RegExp>,
): [string, Link][] =>
  Object.entries(attrs).map(([attr, names]) => [attr, { edgeType, names }])

/**
 * The attributes whose references are more than a dependency, by the last part of
 * their name.
 *
 * `routing` is NETWORK REACHABILITY: AWS route-table targets (subnet
 * membership, route-table association, gateway/nat/tgw targeting) PLUS the
 * cross-cloud network-attachment edges (Azure VM → NIC, NIC → public IP).
 * `network_interface_id` (AWS ENI) and its Azure plural
 * `network_interface_ids` are network attachments; a NIC's
 * `public_ip_address_id` is a direct internet-exposure edge. Together these
 * let `denyIfReachable(['routing'])` follow both AWS route chains and the
 * Azure VM→NIC→PublicIP chain.
 *
 * Deferred (not route targets): `peer_vpc_id`, `customer_gateway_id`,
 * `vpn_gateway_id` — these are connection/attachment identifiers, not
 * route-table targets, and following them adds topology noise without
 * improving the IGW/public-IP reachability rules. (Peering reachability is
 * already covered via the `vpc_peering_connection_id` route target.)
 *
 * `security` includes the attachment of an Azure NSG.
 */
const LINKS: ReadonlyMap<string, Link> = new Map([
  ...links('routing', {
    subnet_id: /_subnet(?:work)?$/,
    route_table_id: /_route_table$/,
    gateway_id: /_gateway$/,
    nat_gateway_id: /_nat_gateway$/,
    transit_gateway_id: /_transit_gateway$/,
    vpc_peering_connection_id: /_vpc_peering_connection$/,
    egress_only_gateway_id: /_egress_only_internet_gateway$/,
    network_interface_id: /_network_interface$/,
    network_interface_ids: /_network_interface$/,
    vpc_endpoint_id: /_vpc_endpoint$/,
    carrier_gateway_id: /_carrier_gateway$/,
    local_gateway_id: /_local_gateway$/,
    core_network_id: /_core_network$/,
    public_ip_address_id: /_public_ip$/,
  }),
  ...links('security', {
    security_groups: /_security_group$/,
    vpc_security_group_ids: /_security_group$/,
    security_group_ids: /_security_group$/,
    network_security_group_id: /_security_group$/,
  }),
  ...links('encryption', {
    kms_master_key_id: /_kms_key$/,
    kms_key_id: /_kms_key$/,
    server_side_encryption: /_kms_key$/,
  }),
])

/** Per-resource-type overrides: attributes whose NAME reads like a routing/
 *  security/encryption edge, but which on that resource type are deployment /
 *  placement refs (structural) — not a path the graph rules should follow.
 *  The canonical case: `subnet_id` on an `aws_nat_gateway` is WHERE the NAT is
 *  deployed (it needs a public IP), not a routing path for transit traffic —
 *  traffic routes TO the NAT via route tables. Treating it as routing created
 *  a false chain (private DB → NAT → public subnet → IGW). */
const STRUCTURAL_REF_BY_TYPE: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([['aws_nat_gateway', new Set(['subnet_id'])]])

/** What an attribute links to, by its name and the type of its resource.
 *  Undefined for one that is structural: the safe default, which the routing and
 *  security queries do not follow. */
const linkOf = (via: string, resourceType: string): Link | undefined => {
  const last = lastPart(via)
  return STRUCTURAL_REF_BY_TYPE.get(resourceType)?.has(last)
    ? undefined
    : LINKS.get(last)
}

/** Whether an attribute names one resource: `subnet_id`, and not
 *  `security_groups`. */
const namesOne = (via: string): boolean => !via.endsWith('s')

const lastPart = (via: string): string => via.slice(via.lastIndexOf('.') + 1)

/** Result of a graph reachability query.
 *  - `reachable`: a DEFINITE path (all edges certain) reaches the target.
 *  - `conditional`: the target is NOT reached via definite edges, BUT it may
 *    be: over an edge that there may be, or by a value that names nothing.
 *    Evaluators degrade this to could-not-evaluate (never a false pass).
 *  - `because`: for `conditional`, which values are not known, and why. */
export interface ReachResult {
  readonly reachable: boolean
  readonly conditional: boolean
  readonly because?: string
}

/**
 * A multi-hop dependency graph over normalized resources, of ALL their
 * attributes (not just the one `via` per condition). Supports bidirectional
 * BFS — the "no DB in a public subnet" chain alternates forward (db→subnet)
 * and reverse (who references this subnet?) hops.
 *
 * A typed attribute (`LINKS`) is read as an expression (`resourcesNamed`): what it
 * is for certain is an edge, and what it may be is one that only makes an answer
 * `conditional`. What it does not say is a value that is not known (`Open`). A
 * structural one is an edge to the first name right after a `${` in it
 * (`firstReference`): of the rules, only `.denyIfReachableAttr()` follows those.
 * See doc 10.
 */
export interface ResourceGraph {
  /** Can `start` reach any resource of `targetType`? */
  canReach(
    start: string,
    targetType: string,
    direction: Direction,
    edgeTypes?: readonly EdgeType[],
  ): ReachResult
  /** The definite edge chain from `start` to the first `targetType` found.
   *  Returns null if there is none. For violation detail. */
  pathTo(
    start: string,
    targetType: string,
    direction: Direction,
    edgeTypes?: readonly EdgeType[],
  ): GraphEdge[] | null
  /** Does `start` share a `sharedType` resource with any `otherType` resource? */
  sharedWith(start: string, sharedType: string, otherType: string): ReachResult
  /** The SG-bridge chain: [start→shared, other→shared], or null if not shared.
   *  For violation detail (the two-edge "DB → SG ← LB" path). */
  sharedWithPath(
    start: string,
    sharedType: string,
    otherType: string,
  ): GraphEdge[] | null
  /** Can `start` reach a `targetType` whose `attr` is in `values`? */
  reachableAttr(
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: Direction,
  ): ReachResult
  /** The definite chain to the first `targetType` whose `attr` matches, or
   *  null. For violation detail. */
  reachableAttrPath(
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: Direction,
  ): GraphEdge[] | null
}

/** A value that names nothing, or something that pluvian has no resource for. */
interface Open {
  readonly from: string
  readonly via: string
  readonly link: Link
  readonly because: string
  readonly choice?: object
}

/** What is looked for, and in which way. */
interface Search {
  readonly key: string
  /** Whether a resource is what is looked for: undefined if that is not known. */
  readonly found: (addr: string) => boolean | undefined
  /** Why that is not known. */
  readonly because?: (addr: string) => string
  readonly direction: Direction
  readonly follows: (edgeType: EdgeType) => boolean
}

/** What a search says of all resources at once. */
interface Answer {
  /** From what is looked for, over the edges that are certain. */
  readonly certain: Walk
  /** From what may be it too, and from the values that are not known, over the
   *  edges that there may be too. */
  readonly possible: Walk
  /** What is not known of a start of `possible`. */
  readonly reasons: (addr: string) => readonly string[]
}

const instanceOf = (addr: string): string =>
  addr.slice(0, addr.lastIndexOf('\0'))

/** How many values that are not known a finding names. */
const MOST_REASONS = 5

/** The first few of them, each once: one more than are named, if there is one. */
function firstOf(reasons: Iterable<string>): readonly string[] {
  const first = new Set<string>()
  for (const reason of reasons) {
    first.add(reason)
    if (first.size > MOST_REASONS) break
  }
  return [...first]
}

/** Why these values are not known: the first few reasons, each once. */
const whyNot = (values: readonly Open[]): readonly string[] =>
  firstOf(values.map((value) => value.because))

const NO: ReachResult = { reachable: false, conditional: false }
const YES: ReachResult = { reachable: true, conditional: false }
const maybe = (reasons: Iterable<string>): ReachResult => {
  const first = firstOf(reasons)
  const named = first.slice(0, MOST_REASONS).join('; ')
  const because = first.length > MOST_REASONS ? `${named}; and more` : named
  return { reachable: false, conditional: true, because }
}
const maybeIfAny = (reasons: Iterable<string>): ReachResult => {
  const first = firstOf(reasons)
  return first.length === 0 ? NO : maybe(first)
}

const BACK = { forward: 'reverse', reverse: 'forward', both: 'both' } as const

/** Build the edges and what is not known of them, return the graph. */
export function buildGraph(resources: NormalizedResource[]): ResourceGraph {
  /** Each resource by its address, with all its `count`/`for_each` instances. */
  const nodes = new Map<string, NormalizedResource[]>()
  for (const r of resources)
    put(nodes, scopeKey(r.file, `${r.type}.${r.name}`), r)
  const typeOf = (addr: string): string | undefined =>
    nodes.get(addr)?.[0]?.type

  const sure = new Edges()
  /** Those that there may be. */
  const possible = new Edges()
  const open = new Map<string, Open[]>()

  /** Why a value of a resource is not known, with the name of the attribute. The
   *  name of a key in a file is free text, so not one that no attribute has. */
  const reasonOf = (from: string, via: string, value: Unresolved): string => {
    const attr = /^[\w.-]+$/.test(via) ? via : lastPart(via)
    const of = `${attr} of ${cleanAddr(from)}`
    return value.because ? `${of}: ${value.because}` : `${of} is not known`
  }

  /** A text is the same in each call of a module: it is read once. */
  const names = new Map<string, ResourcesNamed>()
  const read = (text: string): ResourcesNamed => {
    const named = names.get(text) ?? resourcesNamed(text)
    names.set(text, named)
    return named
  }

  /** The edges of one value: an attribute, or an item of a list. */
  const consider = (
    r: NormalizedResource,
    from: string,
    via: string,
    value: Unresolved,
  ): void => {
    const link = linkOf(via, r.type)
    if (!link) {
      const to = firstReference(value)
      if (to !== undefined)
        sure.add({
          from,
          to: scopeKey(r.file, to),
          via,
          edgeType: 'structural',
        })
      return
    }
    const { edgeType } = link
    const named = read(value.expr)
    let unnamed = named.unnamed
    const because = reasonOf(from, via, value)
    const choice = namesOne(via) ? value : undefined
    const add = (name: string, certain: boolean): void => {
      const own = scopeKey(r.file, name)
      // The names of what a call gives are those of a module that called this
      // one, and not of which.
      const all = value.given
        ? [own, ...callersOf(r.file).map((i) => `${i}\0${name}`)]
        : [own]
      const declared = all.filter((addr) => nodes.has(addr))
      if (declared.length === 0) unnamed = true
      for (const to of declared)
        if (certain && !value.given) sure.add({ from, to, via, edgeType })
        else possible.add({ from, to, via, edgeType, because, choice })
    }
    for (const name of named.sure) add(name, true)
    for (const name of named.maybe) add(name, false)
    if (unnamed) put(open, from, { from, via, link, because, choice })
  }

  for (const [addr, instances] of nodes) {
    // What is written once for all instances is one value.
    const had = new Set<string>()
    const once = (r: NormalizedResource, via: string, v: NormalizedValue) => {
      if (v.kind !== 'unresolved') return
      const written = `${via}\0${v.given ?? ''}\0${v.expr}`
      if (had.has(written)) return
      had.add(written)
      consider(r, addr, via, v)
    }
    for (const r of instances) {
      for (const [via, value] of Object.entries(r.attributes))
        once(r, via, value)
      // Real Terraform routes multi-value refs through lists
      // (vpc_security_group_ids, network_interface_ids).
      for (const [via, list] of Object.entries(r.lists ?? {}))
        if (list.kind === 'resolved')
          for (const item of list.items) once(r, via, item)
        else once(r, via, NOT_KNOWN)
    }
  }

  /** The subnets of which a route table association is certain: a subnet has one,
   *  so they take no other. */
  const settled = new Set<string>()
  for (const [addr, instances] of nodes)
    if (
      typeOf(addr) === ROUTE_TABLE_ASSOCIATION &&
      instances.some((r) => !r.maybeNone)
    )
      for (const edge of sure.from(addr))
        if (edge.via === 'subnet_id') settled.add(edge.to)

  /** Whether an open value of another resource can be the resource at `addr`. */
  const canName = (value: Open, addr: string): boolean =>
    value.link.names.test(typeOf(addr) ?? '') &&
    !(typeOf(value.from) === ROUTE_TABLE_ASSOCIATION && settled.has(addr))

  /** For each resource that open values of others can name, why these are not
   *  known. They count if their own resource leads to what is looked for: if it is
   *  one that `near` came to. */
  function* namedByOthers(
    near: Walk,
    follows: Search['follows'],
  ): Generator<[addr: string, reasons: readonly string[]]> {
    // In groups, of which all can name the same.
    const groups = new Map<string, Map<string, Open[]>>()
    for (const [addr, opens] of open)
      for (const value of near.seen.has(addr) ? opens : []) {
        if (!follows(value.link.edgeType)) continue
        if (areOneChoice(near.only.get(addr), value)) continue
        const here = groups.get(instanceOf(addr)) ?? new Map<string, Open[]>()
        groups.set(instanceOf(addr), here)
        put(here, `${typeOf(addr)}.${lastPart(value.via)}`, value)
      }
    const reasons = new Map<Open, readonly string[]>()
    for (const addr of groups.size > 0 ? nodes.keys() : [])
      for (const group of groups.get(instanceOf(addr))?.values() ?? []) {
        const [first] = group as [Open]
        if (!canName(first, addr)) continue
        const why = reasons.get(first) ?? whyNot(group)
        reasons.set(first, why)
        yield [addr, why]
      }
  }

  function lookFor({ found, because, direction, follows }: Search): Answer {
    const back = BACK[direction]
    const targets = new Map<string, undefined>()
    const others = new Map<string, undefined>()
    for (const addr of nodes.keys()) {
      const is = found(addr)
      if (is) targets.set(addr, undefined)
      else if (is === undefined) others.set(addr, undefined)
    }
    const starts = new Map<string, Way | undefined>([...targets, ...others])
    const near = walk(starts, [sure, possible], back, follows)
    // The values of a resource itself are edges from it, so none that a search
    // which only goes back can take.
    const own = new Map<string, readonly string[]>()
    for (const [addr, opens] of direction === 'reverse' ? [] : open) {
      const values = opens.filter((value) => follows(value.link.edgeType))
      if (values.length === 0) continue
      own.set(addr, whyNot(values))
      const choice = values.length === 1 ? values[0]!.choice : undefined
      starts.set(addr, choice && !starts.has(addr) ? { choice } : undefined)
    }
    // Those of another resource are edges to this one, not from it.
    const named = new Map<string, readonly string[]>()
    if (direction !== 'forward')
      for (const [addr, why] of namedByOthers(near, follows)) {
        starts.set(addr, undefined)
        if (!named.has(addr)) named.set(addr, why)
      }
    return {
      certain: walk(targets, [sure], back, follows),
      possible: walk(starts, [sure, possible], back, follows),
      reasons: (addr) =>
        others.has(addr) && because
          ? [because(addr)]
          : (own.get(addr) ?? named.get(addr) ?? []),
    }
  }

  /** Each search is asked of many resources, and answered once. */
  const answers = new Map<string, Answer>()
  function answerTo(search: Search): Answer {
    const had = answers.get(search.key) ?? lookFor(search)
    answers.set(search.key, had)
    return had
  }

  function ask(addr: string, search: Search): ReachResult {
    const { certain, possible, reasons } = answerTo(search)
    if (certain.seen.has(addr)) return YES
    if (!possible.seen.has(addr)) return NO
    const path = pathToStart(possible, addr)
    const last = path.reduce((at, e) => (e.from === at ? e.to : e.from), addr)
    return maybe([
      ...path.flatMap((edge) => edge.because ?? []),
      ...reasons(last),
    ])
  }

  function pathFrom(addr: string, search: Search): GraphEdge[] | null {
    const { certain } = answerTo(search)
    return certain.seen.has(addr) ? pathToStart(certain, addr) : null
  }

  const toType = (
    targetType: string,
    direction: Direction,
    edgeTypes?: readonly EdgeType[],
  ): Search => ({
    key: `${targetType}\0${direction}\0${edgeTypes?.join() ?? '*'}`,
    found: (addr) => typeOf(addr) === targetType,
    direction,
    follows: (edgeType) => !edgeTypes || edgeTypes.includes(edgeType),
  })

  /** Whether the `attr` of a resource is one of `values`. Which of its instances
   *  a reference means is not said: it is that of all of them, or not known. */
  const toAttr = (
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: Direction,
  ): Search => {
    const wanted = new Set(values.map(String))
    const attrsAt = (addr: string) =>
      nodes.get(addr)?.map((r) => r.attributes[attr]) ?? []
    return {
      key: JSON.stringify([targetType, attr, values, direction]),
      found: (addr) => {
        if (typeOf(addr) !== targetType) return false
        const all = new Set(
          attrsAt(addr).map((v) =>
            v?.kind === 'unresolved'
              ? undefined
              : v !== undefined &&
                !Array.isArray(v.value) &&
                wanted.has(String(v.value)),
          ),
        )
        return all.size === 1 ? [...all][0] : undefined
      },
      because: (addr) =>
        attrsAt(addr).flatMap((v) =>
          v?.kind === 'unresolved' ? reasonOf(addr, attr, v) : [],
        )[0] ?? `${attr} is not the same in each ${cleanAddr(addr)}`,
      direction,
      follows: () => true,
    }
  }

  /** The first way from `start` over a `sharedType` that an `otherType` names. */
  function bridge(
    start: string,
    sharedType: string,
    otherType: string,
    all: readonly Edges[],
  ): [Edge, Edge] | null {
    for (const shared of sharedBy(start, sharedType, all))
      for (const edges of all)
        for (const other of edgesOf(otherType, edges, shared.to))
          if (other.from !== start) return [shared, other]
    return null
  }

  /** The edges to a resource from those of a type: each one that shares it asks. */
  const ofType = new Map<string, readonly Edge[]>()
  function edgesOf(type: string, all: Edges, to: string): readonly Edge[] {
    const key = `${all === sure}\0${type}\0${to}`
    const had =
      ofType.get(key) ?? all.to(to).filter((e) => typeOf(e.from) === type)
    ofType.set(key, had)
    return had
  }

  const sharedBy = (
    start: string,
    sharedType: string,
    all: readonly Edges[],
  ): Edge[] =>
    all
      .flatMap((edges) => edges.from(start))
      .filter((e) => e.edgeType === 'security' && typeOf(e.to) === sharedType)

  /** Why the resources of a type do not say which security group they have, by
   *  module instance. */
  const securityOf = new Map<string, Map<string, Set<string>>>()
  function openSecurityOf(type: string): Map<string, Set<string>> {
    const had = securityOf.get(type)
    if (had) return had
    const reasons = new Map<string, Set<string>>()
    for (const [addr, opens] of open)
      if (typeOf(addr) === type)
        for (const value of opens) {
          if (value.link.edgeType !== 'security') continue
          const here = reasons.get(instanceOf(addr)) ?? new Set()
          reasons.set(instanceOf(addr), here.add(value.because))
        }
    securityOf.set(type, reasons)
    return reasons
  }

  const sharedWithPath = (
    start: string,
    sharedType: string,
    otherType: string,
  ): GraphEdge[] | null => bridge(start, sharedType, otherType, [sure])

  /** Definite: forward to a `sharedType` node, then reverse to an `otherType`.
   *  Conditional: over an edge that there may be, or where `start`, or an
   *  `otherType` next to what it has, does not say which. The values of the
   *  shared one itself do not count: the groups that a security group lets in
   *  are not those that have it. */
  const sharedWith = (
    start: string,
    sharedType: string,
    otherType: string,
  ): ReachResult => {
    if (sharedWithPath(start, sharedType, otherType)) return YES
    const all = [sure, possible]
    const maybeBy = bridge(start, sharedType, otherType, all)
    if (maybeBy) return maybe(maybeBy.flatMap((e) => e.because ?? []))
    return maybeIfAny(
      securityDoubts(start, otherType, sharedBy(start, sharedType, all)),
    )
  }

  /** The values of `start` that do not say which group it has, or else those of
   *  the resources of `otherType` next to the ones that it has. */
  function* securityDoubts(
    start: string,
    otherType: string,
    shared: readonly Edge[],
  ): Generator<string> {
    let any = false
    for (const value of open.get(start) ?? [])
      if (value.link.edgeType === 'security') {
        any = true
        yield value.because
      }
    if (any) return
    const others = openSecurityOf(otherType)
    if (others.size === 0) return
    for (const instance of new Set(shared.map((e) => instanceOf(e.to))))
      yield* others.get(instance) ?? []
  }

  return {
    canReach: (start, ...what) => ask(start, toType(...what)),
    pathTo: (start, ...what) => pathFrom(start, toType(...what)),
    sharedWith,
    sharedWithPath,
    reachableAttr: (start, ...what) => ask(start, toAttr(...what)),
    reachableAttrPath: (start, ...what) => pathFrom(start, toAttr(...what)),
  }
}

const ROUTE_TABLE_ASSOCIATION = 'aws_route_table_association'

/** A list of which nothing is known. */
const NOT_KNOWN: Unresolved = { kind: 'unresolved', expr: '${var.unknown}' }

/** The first `type.name` right after a `${` in a value: none if that is a variable,
 *  a local or a data source. It need not be a resource: `module.net` is one too. */
function firstReference(value: Unresolved): string | undefined {
  // Prefer resolvedRef (structured — covers var/local chains).
  if (value.resolvedRef)
    return `${value.resolvedRef.type}.${value.resolvedRef.name}`
  const [, type, name] = RESOURCE_REF.exec(value.expr) ?? []
  return type === undefined || /^(?:var|local|data)$/.test(type)
    ? undefined
    : `${type}.${name}`
}

const cleanAddr = (addr: string): string =>
  // A scope key is `<instance>\0<type.name>`, and a module instance itself
  // contains a NUL (`<dir>\0 (label)`): the address is always what follows
  // the LAST NUL (it can contain none — types are gated by KNOWN_TYPES).
  addr.slice(addr.lastIndexOf('\0') + 1)

/** Format a graph edge chain into a readable string for violation detail.
 *  E.g. "db.subnet_id → aws_subnet.public ←(subnet_id) rta →(route_table_id) rt →(gateway_id) igw" */
export function formatPath(start: string, path: readonly GraphEdge[]): string {
  if (path.length === 0) return cleanAddr(start)
  const parts: string[] = [cleanAddr(start)]
  let current = start
  for (const edge of path) {
    if (edge.from === current) {
      parts.push(`(${edge.via}) →`)
      parts.push(cleanAddr(edge.to))
      current = edge.to
    } else {
      parts.push(`←(${edge.via})`)
      parts.push(cleanAddr(edge.from))
      current = edge.from
    }
  }
  return parts.join(' ')
}
