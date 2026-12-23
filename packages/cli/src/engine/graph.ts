/**
 * The v2 graph layer (doc 10): a multi-hop dependency graph over normalized
 * resources, plus the module-instance scope key it shares with the
 * single-hop association index (`associations.ts`). Built once per evaluation;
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
import {
  firstOf,
  inWords,
  lastPart,
  NOT_KNOWN,
  reasonOf,
  whetherThere,
  type MaybeBlock,
} from './reasons'
import { heldBy, valuesAt, type Held } from './values'
import { NormalizedResource, Unresolved } from '../hcl/model'
import {
  firstNameIn,
  instancesNamed,
  resourcesNamed,
  type ResourcesNamed,
} from '../hcl/resources-named'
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
 * Where a resource can be that a value of a resource in `file` names: its own
 * module. The names of what a call gives are those of a module that called this
 * one, and the value does not say of which.
 */
export const placesOf = (
  file: string,
  name: string,
  value: Unresolved,
): string[] => [
  scopeKey(file, name),
  ...(value.given ? [...callersOf(file)].map((i) => `${i}\0${name}`) : []),
]

// ── v2 graph layer (doc 10) ──────────────────────────────────────────────

/** What a typed attribute links to: the kind of edge, and the types of resource
 *  that it can name, for where its value does not say which. */
interface Link {
  readonly edgeType: EdgeType
  readonly names: RegExp
  /** Whether a way goes along it only to what it names. */
  readonly oneWay?: true
  /** Whether a way goes on from what it names, where that is not certain. */
  readonly onward?: 'maybe' | 'never'
  /** Whether the resource is in what it names. A way that comes from there ends at
   *  the resource for certain, and may go on by its other values. */
  readonly isIn?: true
  /** Whether a text is one of them too, by its `name`. */
  readonly byName?: true
  /** Whether nothing comes in by it from the other side: no way goes on from there.
   *  One that is not known is still could-not-evaluate. */
  readonly onlyOut?: true
  /** Whether a way tells one instance of what it names from another one, by its key:
   *  a block can have a public and a private subnet. */
  readonly byKey?: true
}

const links = (
  edgeType: EdgeType,
  attrs: Record<string, RegExp>,
  more: Partial<Link> = {},
): [string, Link][] =>
  Object.entries(attrs).map(([attr, names]) => [
    attr,
    { edgeType, names, ...more },
  ])

const SUBNET = /_subnet(?:work)?$/
const VPC_ENDPOINT = /_vpc_endpoint$/
const INTERFACE = /_network_interface$/

/** What a route of AWS can lead to. */
const ROUTE_TARGETS = {
  gateway_id: /_gateway$/,
  transit_gateway_id: /_transit_gateway$/,
  vpc_peering_connection_id: /_vpc_peering_connection$/,
  network_interface_id: INTERFACE,
  vpc_endpoint_id: VPC_ENDPOINT,
  carrier_gateway_id: /_carrier_gateway$/,
  local_gateway_id: /_local_gateway$/,
  core_network_id: /_core_network$/,
}

/** The same, for what lets nothing in that comes from the other side. */
const ROUTE_TARGETS_OUT = {
  nat_gateway_id: /_nat_gateway$/,
  egress_only_gateway_id: /_egress_only_internet_gateway$/,
}

/** The group of subnets that a database is in: `aws_docdb_subnet_group` too. */
const DB_SUBNET_GROUP = /_(?:doc)?db_subnet_group$/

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
  ...links('routing', { subnet_id: SUBNET }, { isIn: true, byKey: true }),
  ...links('routing', { route_table_id: /_route_table$/ }, { byKey: true }),
  ...links('routing', {
    network_interface_ids: INTERFACE,
    public_ip_address_id: /_public_ip$/,
    ...ROUTE_TARGETS,
    ...ROUTE_TARGETS_OUT,
  }),
  ...links(
    'routing',
    { db_subnet_group_name: DB_SUBNET_GROUP },
    { oneWay: true, byName: true },
  ),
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

const SUBNETS_OF_A_GROUP = new Map(
  links('routing', { subnet_ids: /_subnet$/ }, { oneWay: true, byKey: true }),
)
const TARGETS_OF_A_ROUTE = new Map([
  ...links('routing', ROUTE_TARGETS, { onward: 'maybe' }),
  ...links('routing', ROUTE_TARGETS_OUT, { onward: 'maybe', onlyOut: true }),
])
const SUBNET_OF_A_TABLE = new Map(
  links('routing', { subnet_id: SUBNET }, { byKey: true }),
)

/** The attributes that are something else on one type of resource than `LINKS`
 *  says.
 *
 *  `undefined` is for one whose NAME reads like a routing/security/encryption edge,
 *  but which on that type is a deployment / placement ref (structural) — not a path
 *  the graph rules should follow. The canonical case: `subnet_id` on an
 *  `aws_nat_gateway` is WHERE the NAT is deployed (it needs a public IP), not a
 *  routing path for transit traffic — traffic routes TO the NAT via route tables.
 *  Treating it as routing created a false chain (private DB → NAT → public subnet →
 *  IGW).
 *
 *  What a route leads to can be the end of a way, for the same reason: a machine
 *  that does the work of a NAT gateway has a public subnet too, and a peering has
 *  more tables that lead to it, with the internet gateway of another network in
 *  them. But a firewall lets in what comes from the internet, and what is attached
 *  to a transit gateway is reached by it. So a way that goes on from there is one
 *  that there may be. Nothing comes in by a NAT gateway, or by an endpoint for S3 or
 *  DynamoDB: all route tables can have the same one.
 *
 *  From a subnet, a way goes on by its route table. By something else in the subnet
 *  it may go on: a machine with an interface in another subnet, an endpoint. */
const LINKS_BY_TYPE: ReadonlyMap<
  string,
  ReadonlyMap<string, Link | undefined>
> = new Map<string, ReadonlyMap<string, Link | undefined>>([
  ['aws_nat_gateway', new Map([['subnet_id', undefined]])],
  ['aws_route_table_association', SUBNET_OF_A_TABLE],
  [
    'aws_vpc_endpoint_route_table_association',
    new Map(
      links('routing', { vpc_endpoint_id: VPC_ENDPOINT }, { onward: 'never' }),
    ),
  ],
  ['aws_db_subnet_group', SUBNETS_OF_A_GROUP],
  ['aws_docdb_subnet_group', SUBNETS_OF_A_GROUP],
  ['aws_route', TARGETS_OF_A_ROUTE],
  ['aws_route_table', TARGETS_OF_A_ROUTE],
  ['aws_default_route_table', TARGETS_OF_A_ROUTE],
])

/** What an attribute links to, by its name and the type of its resource.
 *  Undefined for one that is structural: the safe default, which the routing and
 *  security queries do not follow. */
const linkOf = (via: string, resourceType: string): Link | undefined => {
  const last = lastPart(via)
  const ofType = LINKS_BY_TYPE.get(resourceType)
  return ofType?.has(last) ? ofType.get(last) : LINKS.get(last)
}

/** Whether an attribute names one resource: `subnet_id`, and not
 *  `security_groups`. */
const namesOne = (via: string): boolean => !via.endsWith('s')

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
 * `conditional`. What it does not say is a value that is not known (`Open`). One
 * without a type is a `structural` edge (`depend`), and what it does not say is
 * nothing here: `.denyIfReachableAttr()` follows those, and `.denyIfSharedWith()`
 * for the other resource. See doc 10.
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
  readonly targetType: string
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

const areApart = (one: string, other: string): boolean =>
  instanceOf(one) !== instanceOf(other)

/** The key of a type in a module instance. */
const typeIn = (instance: string, type: string): string =>
  `${instance}\0${type}`

/** Why these values are not known: the first few reasons, each once. */
const whyNot = (values: readonly Open[]): readonly string[] =>
  firstOf(values.map((value) => value.because))

const NO: ReachResult = { reachable: false, conditional: false }
const YES: ReachResult = { reachable: true, conditional: false }
const maybe = (reasons: Iterable<string>): ReachResult => ({
  reachable: false,
  conditional: true,
  because: inWords(reasons),
})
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

  /** A text is the same in each call of a module: it is read once. */
  const names = new Map<string, ResourcesNamed>()
  const read = (text: string): ResourcesNamed => {
    const named = names.get(text) ?? resourcesNamed(text)
    names.set(text, named)
    return named
  }

  /** The instances of a block that a value names by their key, `aws_subnet.a["x"]`,
   *  each with a place of its own. */
  const instancesOf = new Map<string, string[]>()
  /** What is said of the block is said of each instance: so a way goes from one to
   *  the block, and back. The links of one block are one choice, so it does not go on
   *  from there to another instance: these are two subnets. But for a rule that
   *  follows each dependency they are one block. */
  const instanceAt = (addr: string, key: string | undefined): string => {
    if (key === undefined) return addr
    const place = `${addr}[${/^\d+$/.test(key) ? key : `"${key}"`}]`
    if (nodes.has(place)) return place
    const choice = nodes.get(addr)!
    nodes.set(place, choice)
    put(instancesOf, addr, place)
    const link = { from: place, to: addr, via: AN_INSTANCE_OF_IT }
    sure.add({ ...link, edgeType: 'routing', choice })
    sure.add({ ...link, edgeType: 'structural' })
    return place
  }

  /** The database subnet group of each module instance that has a name: `null` if
   *  more than one has it, as in two regions. */
  const groupNamed = new Map<string, string | null>()
  for (const [addr, instances] of nodes)
    if (DB_SUBNET_GROUP.test(typeOf(addr) ?? ''))
      for (const { attributes } of instances) {
        if (attributes['name']?.kind !== 'literal') continue
        const name = `${instanceOf(addr)}\0${attributes['name'].value}`
        const had = groupNamed.get(name)
        groupNamed.set(name, had === undefined || had === addr ? addr : null)
      }

  /** The places of a resource where a way ends: one for each route table or route
   *  that leads to it, and one for each subnet that it is in. */
  const ends = new Map<string, Set<string>>()
  /** The resource of each of them. */
  const allEnds = new Map<string, string>()
  const endOf = (addr: string, beside: string): string => {
    const end = `${beside}\0${addr}`
    nodes.set(end, nodes.get(addr)!)
    ends.set(addr, (ends.get(addr) ?? new Set()).add(end))
    allEnds.set(end, addr)
    return end
  }

  /** Those that can be in more than one subnet of a block, or of more than one route
   *  table: with two values for it, or one for each element of a `dynamic` block. */
  const inMany = new Set<string>()

  /** Whether a resource is one, and not one for each of something. */
  const isOne = (addr: string): boolean =>
    (nodes.get(addr) ?? []).every(
      (r) => r.instanceKey === undefined && !r.maybeNone,
    )

  /** Why it is not known where a way goes on to from a route table or a route. */
  const leadsOn = new Map<string, string>()

  /** The edges of a typed attribute to what it names. A link that limits a way is a
   *  plain dependency too, without a limit. */
  const join = (edges: Edges, link: Link, named: Omit<Edge, 'edgeType'>) => {
    const { edgeType, oneWay, onward, onlyOut, isIn } = link
    const edge: Edge = { ...named, edgeType }
    const { from, to } = edge
    const [name, there] = [cleanAddr(from), cleanAddr(to)]
    if (onward) {
      const end = endOf(to, from)
      edges.add({ ...edge, to: end })
      const because = `a route leads to ${there}, and what comes in by that is not known`
      if (onward === 'maybe' && !onlyOut) {
        possible.add({ from: end, to, via: edge.via, edgeType, because })
        leadsOn.set(from, because)
      }
    } else if (isIn) {
      edges.add({ ...edge, oneWay: true })
      edges.add({ ...edge, from: endOf(from, to) })
      const because = `${name} is in ${there} too, and what comes in by that is not known`
      possible.add({ because, ...edge })
    } else {
      edges.add(oneWay ? { ...edge, oneWay } : edge)
      if (!oneWay) return
    }
    edges.add({ ...named, edgeType: 'structural' })
  }

  /** The edge of a text that is the name of what a typed attribute links to: none
   *  if nothing in the project has it. */
  const joinNamed = (
    edges: Edges,
    link: Link,
    edge: Omit<Edge, 'edgeType' | 'to'>,
    text: string,
  ): void => {
    const { from, via, choice } = edge
    const to = groupNamed.get(`${instanceOf(from)}\0${text}`)
    if (to) join(edges, link, { ...edge, to })
    if (to !== null) return
    const because = `more than one group has the name "${text}"`
    const why = reasonOf(cleanAddr(from), via, { ...NOT_KNOWN, because })
    put(open, from, { from, via, link, because: why, choice })
  }

  /** The edges of a value of a typed attribute, or of an item of its list. A literal
   *  is a name here: `byName` says which attributes have one. */
  const consider = (
    link: Link,
    r: NormalizedResource,
    from: string,
    { via, value, maybe }: Held,
  ): void => {
    const whyMaybe = maybe && whetherThere(cleanAddr(from), maybe)
    if (value.kind === 'literal') {
      const edges = whyMaybe ? possible : sure
      const edge = { from, via, because: whyMaybe }
      joinNamed(edges, link, edge, String(value.value))
      return
    }
    const named = read(value.expr)
    let unnamed = named.unnamed || named.attributeOf.size > 0
    const because = reasonOf(cleanAddr(from), via, value)
    const ofEach = isOfEachElement(via, value.expr)
    const choice = namesOne(via) && !ofEach ? value : undefined
    const keys = link.byKey ? instancesNamed(value.expr) : undefined
    if (link.byKey && ofEach) inMany.add(from)
    const add = (name: string, certain: boolean): void => {
      const declared = placesOf(r.file, name, value).filter((a) => nodes.has(a))
      if (declared.length === 0) unnamed = true
      for (const addr of declared) {
        const to = instanceAt(addr, keys?.get(name))
        if (!certain || value.given)
          join(possible, link, { from, to, via, because, choice })
        else if (whyMaybe)
          join(possible, link, { from, to, via, because: whyMaybe })
        else join(sure, link, { from, to, via })
      }
    }
    for (const name of named.sure) add(name, true)
    for (const name of named.maybe) add(name, false)
    for (const text of link.byName ? named.texts : [])
      joinNamed(possible, link, { from, via, because, choice }, text)
    if (unnamed) put(open, from, { from, via, link, because, choice })
  }

  /** The edges of a value of an attribute without a type: to the first name in it,
   *  whatever that names and the text does with it, and to each resource that the
   *  value is or may be. Nearly every resource has such a value that is not known,
   *  and a policy or a description mentions many a resource: these say nothing. */
  const depend = (
    r: NormalizedResource,
    from: string,
    via: string,
    value: Unresolved,
    maybe: MaybeBlock | undefined,
  ): void => {
    const edge = { from, via, edgeType: 'structural' } as const
    const first = firstNameIn(value.expr)
    const certain = new Set<string>()
    // What a call gives can have the name of a resource of this module. It gets a
    // place of its own, where two resources that are given the same meet.
    const place = value.given ? `${instanceOf(from)}\0` : instanceOf(from)
    if (first && !NO_THING.test(first.of))
      certain.add(`${place}\0${first.name}`)
    const named = read(value.expr)
    const perhaps = [...named.maybe].filter((n) => !named.mentioned.has(n))
    if (value.given) perhaps.push(...named.sure)
    else for (const name of named.sure) certain.add(scopeKey(r.file, name))
    if (maybe) {
      const because = whetherThere(cleanAddr(from), maybe)
      for (const to of certain) possible.add({ ...edge, to, because })
    } else for (const to of certain) sure.add({ ...edge, to })
    if (perhaps.length === 0) return
    const because = reasonOf(cleanAddr(from), via, value)
    const choice = namesOne(via) ? value : undefined
    for (const name of perhaps)
      for (const to of placesOf(r.file, name, value))
        possible.add({ ...edge, to, because, choice })
  }

  for (const [from, instances] of [...nodes]) {
    // What is written once for all instances is one value.
    const had = new Set<string>()
    for (const r of instances) {
      const lastText = new Map<Link, string>()
      for (const held of heldBy(r)) {
        const { via, value, maybe } = held
        const link = linkOf(via, r.type)
        // A text says nothing, but as a name.
        if (value.kind === 'literal' && !link?.byName) continue
        const text =
          value.kind === 'literal'
            ? String(value.value)
            : `${value.given ?? ''}\0${value.expr}`
        if (link?.byKey) {
          if ((lastText.get(link) ?? text) !== text) inMany.add(from)
          lastText.set(link, text)
        }
        const said = `${via}\0${maybe ? 'maybe' : ''}\0${text}`
        if (had.has(said)) continue
        had.add(said)
        if (link) consider(link, r, from, held)
        else if (value.kind === 'unresolved') depend(r, from, via, value, maybe)
      }
    }
  }

  /** The subnets of which a route table association is certain: a subnet has one,
   *  so they take no other. */
  const withTable = new Set<string>()
  for (const [addr, instances] of nodes) {
    if (typeOf(addr) !== ROUTE_TABLE_ASSOCIATION) continue
    if (instances.every((r) => r.maybeNone)) continue
    for (const { via, to } of sure.from(addr))
      // One association is of one subnet, also where it does not say which.
      if (via === 'subnet_id' && !(isOne(addr) && instancesOf.has(to)))
        withTable.add(to)
  }
  /** With each instance of a block that has one. */
  const settled = new Set(
    [...withTable].flatMap((addr) => [addr, ...(instancesOf.get(addr) ?? [])]),
  )

  const joins = new Map<string, boolean>()
  linkInstances()
  linkChoices()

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
        const { edgeType, oneWay } = value.link
        if (!follows(edgeType) || (oneWay && !follows('structural'))) continue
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

  /**
   * Two instances of a block can have more in common than what is said of both, so
   * there may be a way from the one to the other:
   *
   * - Two subnets can have one route table, but for one with an association of its
   *   own: by an association for the block, or the main one.
   * - One thing can join them (`joinsSeveral`). The block does not say so, nor the
   *   thing: it names the block without a key, or names nothing.
   */
  function linkInstances(): void {
    const unnamed = joinersByUnnamed()
    for (const [block, places] of instancesOf) {
      const link = (from: string, because: string) =>
        possible.add({
          from,
          to: `${block}[*]`,
          via: AN_INSTANCE_OF_IT,
          edgeType: 'routing',
          because,
        })
      const sameTable = `whether each ${cleanAddr(block)} has the same route table is not known`
      if (SUBNET.test(typeOf(block) ?? ''))
        for (const place of places)
          if (!withTable.has(place)) link(place, sameTable)
      const because = inSeveral(block, unnamed)
      if (!because) continue
      // With those that no value names by their key: the block itself.
      for (const place of [...places, block]) link(place, because)
    }
  }

  /** A value of a resource with `count` is one for each instance: it can be one side
   *  of a conditional for the first and the other for the second. So it is a choice
   *  only if nothing joins the instances. */
  function linkChoices(): void {
    for (const from of nodes.keys())
      for (const edge of allEnds.has(from) ? [] : [...possible.from(from)])
        if (
          edge.choice &&
          leadsBothWays(edge) &&
          joinsSeveral(
            from,
            typeOf(edge.to) ?? '',
            areApart(from, allEnds.get(edge.to) ?? edge.to),
          )
        )
          possible.add({ ...edge, choice: undefined })
  }

  /** Why a way may go from one instance of a block to another by something that can
   *  be in several of them: undefined if nothing can. */
  function inSeveral(
    block: string,
    unnamed: ReadonlyMap<string, string>,
  ): string | undefined {
    const type = typeOf(block) ?? ''
    const named = [sure, possible]
      .flatMap((edges) => edges.to(block))
      .filter((e) => leadsBothWays(e) && e.via !== AN_INSTANCE_OF_IT)
      .find(
        ({ from }) =>
          !allEnds.has(from) && joinsSeveral(from, type, areApart(from, block)),
      )
    const by = named?.from ?? unnamed.get(typeIn(instanceOf(block), type))
    return by === undefined
      ? leadsOn.get(block)
      : (leadsOn.get(by) ??
          `${cleanAddr(by)} may be in more than one ${cleanAddr(block)}, and what comes in by that is not known`)
  }

  /** The first one that joins several of a type by a value that does not say which
   *  ones, for each module instance and type of a block. What the call of a module
   *  gives can be of each module that called it. */
  function joinersByUnnamed(): Map<string, string> {
    const types = new Set([...instancesOf.keys()].map((b) => typeOf(b) ?? ''))
    const first = new Map<string, string>()
    /** The modules of which all callers have one, for a type: a chain of calls can be
     *  long, so no part of it is gone through twice. */
    const called = new Set<string>()
    for (const [from, values] of open)
      for (const type of types) {
        if (!values.some((v) => !v.link.oneWay && v.link.names.test(type)))
          continue
        const here = typeIn(instanceOf(from), type)
        if (!first.has(here) && joinsSeveral(from, type, false))
          first.set(here, from)
        if (called.has(here) || !joinsSeveral(from, type, true)) continue
        called.add(here)
        for (const caller of callersOf(nodes.get(from)![0]!.file)) {
          const key = typeIn(caller, type)
          if (!first.has(key)) first.set(key, from)
          if (called.has(key)) break
          called.add(key)
        }
      }
    return first
  }

  /** Whether a resource can join several of a type: one thing that is in all of them,
   *  or one for each that leads to the same. A call of a module can be one for each
   *  too, and does not say so: `apart` is for those of another module instance. */
  function joinsSeveral(from: string, type: string, apart: boolean): boolean {
    // An association is of one subnet and one table.
    if (typeOf(from) === ROUTE_TABLE_ASSOCIATION) return false
    if (inMany.has(from)) return true
    if (isOne(from) && !apart) return false
    const key = `${from}\0${type}`
    const had = joins.get(key)
    if (had !== undefined) return had
    const does =
      // Interfaces are of a machine, also of one that is not seen.
      INTERFACE.test(typeOf(from) ?? '') ||
      leadsOn.has(from) ||
      goesBeyond(from, type)
    joins.set(key, does)
    return does
  }

  /** Whether a way goes on from a resource to more than those of a type, or may go on
   *  by a value that is not known. */
  function goesBeyond(addr: string, type: string): boolean {
    for (const edges of [sure, possible])
      for (const [edge, next] of edges.steps(addr, 'both'))
        if (leadsBothWays(edge) && !allEnds.has(next) && typeOf(next) !== type)
          return true
    return (open.get(addr) ?? []).some(
      ({ link }) =>
        leadsBothWays(link) &&
        link.onward !== 'never' &&
        !link.onlyOut &&
        !link.names.test(type),
    )
  }

  function lookFor(search: Search): Answer {
    const { targetType, found, because, direction, follows } = search
    const back = BACK[direction]
    const targets = new Map<string, undefined>()
    const others = new Map<string, undefined>()
    // The ends first, so that the reason for an answer goes by a certain way where
    // there is one.
    for (const addr of new Set([...allEnds.keys(), ...nodes.keys()])) {
      const is = found(addr)
      if (is) targets.set(addr, undefined)
      else if (is === undefined) others.set(addr, undefined)
    }
    const starts = new Map<string, Way | undefined>([...targets, ...others])
    const near = walk(starts, [sure, possible], back, follows)
    // The values of a resource itself are edges from it, so none that a search
    // which only goes back can take. One that is no way on can only be what is
    // looked for.
    const own = new Map<string, readonly string[]>()
    for (const [addr, opens] of direction === 'reverse' ? [] : open) {
      const values = opens.filter(
        ({ link: { edgeType, onward, names } }) =>
          follows(edgeType) && (onward !== 'never' || names.test(targetType)),
      )
      if (values.length === 0) continue
      own.set(addr, whyNot(values))
      const choice = values.length === 1 ? values[0]!.choice : undefined
      starts.set(addr, choice && !starts.has(addr) ? { choice } : undefined)
    }
    // Those of another resource are edges to this one, not from it.
    const named = new Map<string, readonly string[]>()
    if (direction !== 'forward')
      for (const [addr, why] of namedByOthers(near, follows)) {
        // A block is one instance here, of which the key is not known: each one that
        // it can be is a start as well.
        starts.set(addr, { choice: nodes.get(addr)! })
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

  /** Where a walk came to a resource: to itself, or to one of its ends. If it came
   *  to it from an end, what comes in by it does not matter. */
  const cameTo = ({ seen }: Walk, addr: string): string | undefined => {
    const places = ends.get(addr) ?? new Set<string>()
    const by = seen.get(addr)?.[0]?.from
    if (by !== undefined && places.has(by)) return by
    return [addr, ...places].find((place) => seen.has(place))
  }

  function ask(addr: string, search: Search): ReachResult {
    const { certain, possible, reasons } = answerTo(search)
    if (cameTo(certain, addr) !== undefined) return YES
    const start = cameTo(possible, addr)
    if (start === undefined) return NO
    const path = pathToStart(possible, start)
    const last = path.reduce((at, e) => (e.from === at ? e.to : e.from), start)
    return maybe([
      ...path.flatMap((edge) => edge.because ?? []),
      ...reasons(last),
    ])
  }

  function pathFrom(addr: string, search: Search): GraphEdge[] | null {
    const { certain } = answerTo(search)
    const start = cameTo(certain, addr)
    return start === undefined ? null : pathToStart(certain, start)
  }

  const toType = (
    targetType: string,
    direction: Direction,
    edgeTypes?: readonly EdgeType[],
  ): Search => ({
    key: `${targetType}\0${direction}\0${edgeTypes?.join() ?? '*'}`,
    targetType,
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
    // What each has: the values of each block.
    const attrsAt = (addr: string) =>
      nodes.get(addr)?.map((r) => valuesAt(r, attr)) ?? []
    const isWanted = ({ value, maybe }: Held) =>
      value.kind === 'unresolved'
        ? undefined
        : !Array.isArray(value.value) &&
          wanted.has(String(value.value)) &&
          (maybe ? undefined : true)
    return {
      key: JSON.stringify([targetType, attr, values, direction]),
      targetType,
      found: (addr) => {
        if (typeOf(addr) !== targetType) return false
        const all = new Set(
          attrsAt(addr).map((has) => {
            const answers = has.map(isWanted)
            return (
              answers.includes(true) ||
              (answers.includes(undefined) ? undefined : false)
            )
          }),
        )
        return all.size === 1 ? [...all][0] : undefined
      },
      because: (addr) =>
        attrsAt(addr)
          .flat()
          .filter((held) => isWanted(held) === undefined)
          .map(({ value, maybe }) =>
            value.kind === 'unresolved'
              ? reasonOf(cleanAddr(addr), attr, value)
              : maybe && whetherThere(cleanAddr(addr), maybe),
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

/** Whether a value in a block is of an element that a `dynamic` one goes over:
 *  `subnet_mapping.value.id`, and not `each.value.id`. The iterator can have any name,
 *  so each other `.value` and `.key` counts: `aws_ssm_parameter.a.value` too. */
const isOfEachElement = (via: string, text: string): boolean =>
  via.includes('.') && /(?<!\beach\s*)\.\s*(?:key|value)\b/.test(text)

/** The `via` of a link between a resource and one instance of it: no attribute. */
const AN_INSTANCE_OF_IT = ''

/** What is no thing that two resources can have in common: a value, and what is
 *  other in each folder or instance. */
const NO_THING = /^(?:var|local|data|terraform|path|count|each|self)$/

const leadsBothWays = ({ edgeType, oneWay }: Edge | Link): boolean =>
  edgeType === 'routing' && !oneWay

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
    if (edge.via === AN_INSTANCE_OF_IT) {
      current = edge.from === current ? edge.to : edge.from
    } else if (edge.from === current) {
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
