/**
 * The v2 graph layer (doc 10): a multi-hop dependency graph over normalized
 * resources, plus the module-instance scope key it shares with the
 * single-hop association index in `evaluate.ts`. Built once per evaluation;
 * the graph conditions (`denyIfReachable`, `denyIfSharedWith`,
 * `denyIfReachableAttr`) query it.
 */
import { NormalizedResource, NormalizedValue, ResolvedRef } from '../hcl/model'
import { hasDirective } from '../hcl/template'
import { moduleInstance } from '../hcl/trace'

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
  scopeKeyIn(moduleInstance(file), addr)

/** `scopeKey` for a module instance given directly. */
export const scopeKeyIn = (instance: string, addr: string): string =>
  `${instance}\0${addr}`

/**
 * The module instance a resolved ref's parent is looked up in: where the ref
 * was written (`origin`, n4) when it reached this module through a call
 * argument, else the referring resource's own. A list: the instances it may
 * be in, unknown which — the module declares the same address as the caller
 * it came from.
 */
export const refInstance = (
  file: string,
  ref: ResolvedRef,
): string | readonly string[] =>
  ref.origin === undefined ? moduleInstance(file) : ref.origin

/** The one module instance a ref names, or `undefined` when it names candidates. */
export const soleInstance = (
  file: string,
  ref: ResolvedRef,
): string | undefined => {
  const home = refInstance(file, ref)
  if (typeof home === 'string') return home
  return home.length === 1 ? home[0] : undefined
}

/** The scoped keys a ref may name: one, or each candidate instance's. */
export const refKeys = (file: string, ref: ResolvedRef): string[] => {
  const home = refInstance(file, ref)
  const addr = `${ref.type}.${ref.name}`
  return typeof home === 'string'
    ? [scopeKeyIn(home, addr)]
    : home.map((h) => scopeKeyIn(h, addr))
}

/**
 * A resource reference embedded in an unresolved expression, e.g.
 * `${aws_s3_bucket.data.id}` -> captures type `aws_s3_bucket`, name `data`.
 * Used only as a fallback when `resolvedRef` is not set — normalize
 * surfaces `resolvedRef` for both direct refs and `var`/`local` chains
 * that bottom out at a resource ref, so the engine usually does not
 * need to inspect the expr string itself. A live `${` only: `$${…}` is
 * read as the escape (`template.ts`; hcl2json also renders the rare
 * `${"$"}${…}` that way).
 */
export const RESOURCE_REF = /(?<!\$)\$\{\s*([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)/

// ── v2 graph layer (doc 10) ──────────────────────────────────────────────

/** Semantic category of a graph edge, derived from the referencing attribute.
 *  Prevents false-positive over-connection (e.g. `vpc_id` links every VPC
 *  resource through the VPC node — a structural dependency, not a routing path). */
type EdgeType = 'routing' | 'security' | 'encryption' | 'structural'

/** Attributes whose reference edges represent NETWORK REACHABILITY paths —
 *  AWS route-table targets (subnet membership, route-table association,
 *  gateway/nat/tgw targeting) PLUS the cross-cloud network-attachment edges
 *  (Azure VM → NIC, NIC → public IP). `network_interface_id` (AWS ENI) and its
 *  Azure plural `network_interface_ids` are network attachments; a NIC's
 *  `public_ip_address_id` is a direct internet-exposure edge. Together these
 *  let `denyIfReachable(['routing'])` follow both AWS route chains and the
 *  Azure VM→NIC→PublicIP chain.
 *
 *  Deferred (not route targets): `peer_vpc_id`, `customer_gateway_id`,
 *  `vpn_gateway_id` — these are connection/attachment identifiers, not
 *  route-table targets, and following them adds topology noise without
 *  improving the IGW/public-IP reachability rules. (Peering reachability is
 *  already covered via the `vpc_peering_connection_id` route target.) */
const ROUTING_ATTRS = new Set([
  'subnet_id',
  'route_table_id',
  'gateway_id',
  'nat_gateway_id',
  'transit_gateway_id',
  'vpc_peering_connection_id',
  'egress_only_gateway_id',
  'network_interface_id',
  'network_interface_ids',
  'vpc_endpoint_id',
  'carrier_gateway_id',
  'local_gateway_id',
  'core_network_id',
  'public_ip_address_id',
])

/** Security attrs — including Azure NSG attachment. */
const SECURITY_ATTRS = new Set([
  'security_groups',
  'vpc_security_group_ids',
  'security_group_ids',
  'network_security_group_id',
])

/** Attributes whose reference edges represent KMS/encryption configuration. */
const ENCRYPTION_ATTRS = new Set([
  'kms_master_key_id',
  'kms_key_id',
  'server_side_encryption',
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

/** Classify an attribute name (or its last dotted segment) into an edge type,
 *  aware of the referencing resource's type. Unclassified attrs → 'structural'
 *  (safe default — excluded from routing/security/encryption-specific queries). */
const classifyEdge = (via: string, resourceType: string): EdgeType => {
  const last = via.split('.').pop() ?? via
  if (STRUCTURAL_REF_BY_TYPE.get(resourceType)?.has(last)) return 'structural'
  if (ROUTING_ATTRS.has(last)) return 'routing'
  if (SECURITY_ATTRS.has(last)) return 'security'
  if (ENCRYPTION_ATTRS.has(last)) return 'encryption'
  return 'structural'
}

/** A directed reference edge in the resource dependency graph. */
export interface GraphEdge {
  readonly from: string
  readonly to: string
  readonly via: string
  readonly edgeType: EdgeType
}

/** Result of a graph reachability query.
 *  - `reachable`: a DEFINITE path (all-resolved edges) reaches the target.
 *  - `conditional`: target NOT reached via definite edges, BUT it is reached
 *    once POSSIBLE edges count too (an edge to one of several known
 *    resources, unknown which), or a node on the traversed sub-graph carries
 *    an unresolvable edge of a type the query follows — the chain MIGHT
 *    continue to the target. Evaluators degrade this to could-not-evaluate
 *    (never a false pass). */
export interface ReachResult {
  readonly reachable: boolean
  readonly conditional: boolean
}

/**
 * A multi-hop dependency graph over normalized resources. Built from the
 * SAME `resolvedRef` data as `buildAssociations`, but generalized to ALL
 * attributes (not just the one `via` per condition). Supports bidirectional
 * BFS — the "no DB in a public subnet" chain alternates forward (db→subnet)
 * and reverse (who references this subnet?) hops.
 *
 * Definite edges are resolvedRef chains that bottom out at a concrete
 * resource; a value that may name one of several (`candidates`, an ambiguous
 * origin) adds POSSIBLE edges, and an unresolvable ref marks its node opaque.
 * A query that reaches its target only through a possible edge, or touches
 * an opaque node, is conditional (could-not-evaluate). See doc 10.
 */
export interface ResourceGraph {
  /** BFS: can `start` reach any resource of `targetType`? */
  canReach(
    start: string,
    targetType: string,
    direction: 'forward' | 'reverse' | 'both',
    edgeTypes?: readonly EdgeType[],
  ): ReachResult
  /** BFS: the edge chain from `start` to the first `targetType` found.
   *  Returns null if not reachable. For violation detail. */
  pathTo(
    start: string,
    targetType: string,
    direction: 'forward' | 'reverse' | 'both',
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
  /** BFS: can `start` reach a `targetType` whose `attr` is in `values`? */
  reachableAttr(
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: 'forward' | 'reverse' | 'both',
  ): ReachResult
  /** The traversal chain to the first `targetType` whose `attr` matches, or
   *  null. For violation detail. */
  reachableAttrPath(
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: 'forward' | 'reverse' | 'both',
  ): GraphEdge[] | null
}

/** Build the forward + reverse adjacency + a type lookup, return the graph. */
export function buildGraph(resources: NormalizedResource[]): ResourceGraph {
  const forward = new Map<string, GraphEdge[]>()
  const reverse = new Map<string, GraphEdge[]>()
  const nodeTypes = new Map<string, string>()
  const nodeResources = new Map<string, NormalizedResource>()
  /** A node's UNRESOLVABLE typed-edge attrs: an attr that classifies to
   *  routing/security/encryption but whose var/local ref never bottomed out at
   *  a concrete resource. Such an edge points somewhere the graph cannot see —
   *  a query that would follow it degrades to could-not-evaluate rather than
   *  producing a false pass (doc 10 §degradation). An opaque structural ref
   *  is NOT recorded (structural is the unclassified default, and a `var` ref
   *  in one is everywhere). An edge to one of several KNOWN resources is a
   *  possible edge instead (`maybeForward`). */
  const conditionalEdges = new Map<string, Set<EdgeType>>()
  /** POSSIBLE edges: to each of several known resources, unknown which one
   *  (a conditional's operands, a directive's branches, a ref passed into a
   *  module that declares the same address). Never a definite path; a query
   *  follows them only to tell a pass from could-not-evaluate — so a node a
   *  candidate edge reaches keeps its verdict for every query that reaches
   *  it over definite edges (7c gate round 3), structural edges included. */
  const maybeForward = new Map<string, GraphEdge[]>()
  const maybeReverse = new Map<string, GraphEdge[]>()
  const markConditional = (node: string, et: EdgeType): void => {
    const set = conditionalEdges.get(node) ?? new Set<EdgeType>()
    set.add(et)
    conditionalEdges.set(node, set)
  }

  const addEdge = (
    fwd: Map<string, GraphEdge[]>,
    key: string,
    edge: GraphEdge,
  ) => {
    const arr = fwd.get(key)
    if (arr) arr.push(edge)
    else fwd.set(key, [edge])
  }

  /** Consider a single attribute value (scalar OR a list item) for edge
   *  creation. A resolved ref → a definite forward+reverse edge; a sole
   *  var/local ref that did not resolve → a conditional edge for typed attrs
   *  (so the query degrades to CNE instead of a false pass). Shared by the
   *  scalar-attribute scan and the list-item scan. */
  const consider = (
    from: string,
    file: string,
    attr: string,
    resType: string,
    value: NormalizedValue,
  ) => {
    if (value.kind !== 'unresolved') return
    const et = classifyEdge(attr, resType)
    const opaque = () => {
      if (et !== 'structural') markConditional(from, et)
    }
    /** An edge to one of `targets`, unknown which: a possible edge to each. */
    const possible = (targets: readonly string[]) => {
      for (const to of targets) {
        const edge: GraphEdge = { from, to, via: attr, edgeType: et }
        addEdge(maybeForward, from, edge)
        addEdge(maybeReverse, to, edge)
      }
    }
    // Prefer resolvedRef (structured — covers var/local chains).
    if (value.resolvedRef) {
      const targets = refKeys(file, value.resolvedRef)
      // Passed into a module that declares the same address (n4): one of the
      // candidates, unknown which — never an edge to the wrong resource.
      if (targets.length !== 1) return possible(targets)
      const toAddr = targets[0] as string
      const edge: GraphEdge = { from, to: toAddr, via: attr, edgeType: et }
      addEdge(forward, from, edge)
      addEdge(reverse, toAddr, edge)
      return
    }
    // It selects among resources — a directive's branches, a conditional's
    // operands (P1): one of them, unknown which.
    if (value.candidates) {
      possible(value.candidates.refs.flatMap((r) => refKeys(file, r)))
      if (value.candidates.open) opaque()
      return
    }
    // A `%{…}` directive branch may hold a ref that is not in the value (P1).
    if (hasDirective(value.expr)) return opaque()
    // Fallback: RESOURCE_REF regex for direct (non-var/local/data) refs.
    const m = RESOURCE_REF.exec(value.expr)
    if (!m || m[1] === undefined || m[2] === undefined) return
    if (m[1] === 'var' || m[1] === 'local' || m[1] === 'data') return opaque()
    const toAddr = scopeKey(file, `${m[1]}.${m[2]}`)
    const edge: GraphEdge = { from, to: toAddr, via: attr, edgeType: et }
    addEdge(forward, from, edge)
    addEdge(reverse, toAddr, edge)
  }

  for (const res of resources) {
    const addr = scopeKey(res.file, `${res.type}.${res.name}`)
    nodeTypes.set(addr, res.type)
    nodeResources.set(addr, res)
    for (const [attr, value] of Object.entries(res.attributes))
      consider(addr, res.file, attr, res.type, value)
    // List-valued attrs: each item is a separate potential edge. Real Terraform
    // routes multi-value refs through lists (vpc_security_group_ids,
    // network_interface_ids). Scanning items — not just scalar attributes — is
    // what makes the SG-shared rule fire on real configs and the Azure
    // VM→NIC chain traversable. An opaque whole-list ref (var.sgs) degrades to
    // a conditional edge for typed attrs (honest CNE).
    if (res.lists) {
      for (const [attr, list] of Object.entries(res.lists)) {
        if (list.kind === 'resolved') {
          for (const item of list.items)
            consider(addr, res.file, attr, res.type, item)
        } else {
          const et = classifyEdge(attr, res.type)
          if (et !== 'structural') markConditional(addr, et)
        }
      }
    }
  }

  /** Did the definite-edge BFS visit a node that carries an unresolvable edge
   *  of a type this query follows? If so the chain MIGHT continue to the
   *  target through an opaque ref → degrade to could-not-evaluate. */
  const conditionalOn = (
    visited: ReadonlySet<string>,
    allow: (et: EdgeType) => boolean,
  ): boolean => {
    for (const a of visited) {
      const types = conditionalEdges.get(a)
      if (!types) continue
      for (const et of types) if (allow(et)) return true
    }
    return false
  }

  /** BFS over definite AND possible edges the query follows: whether it
   *  reaches a node `hit` accepts, and every node it visited (for
   *  `conditionalOn`). Run after the definite search failed, so a hit here
   *  went through a possible edge. */
  const explore = (
    start: string,
    direction: 'forward' | 'reverse' | 'both',
    allow: (et: EdgeType) => boolean,
    hit: (addr: string) => boolean,
  ): { found: boolean; visited: Set<string> } => {
    const visited = new Set<string>([start])
    const queue: string[] = [start]
    for (let i = 0; i < queue.length; i++) {
      const addr = queue[i] as string
      const next: string[] = []
      for (const [fwd, rev] of [
        [forward, reverse],
        [maybeForward, maybeReverse],
      ] as const) {
        if (direction !== 'reverse')
          for (const e of fwd.get(addr) ?? [])
            if (allow(e.edgeType)) next.push(e.to)
        if (direction !== 'forward')
          for (const e of rev.get(addr) ?? [])
            if (allow(e.edgeType)) next.push(e.from)
      }
      for (const n of next) {
        if (visited.has(n)) continue
        visited.add(n)
        if (hit(n)) return { found: true, visited }
        queue.push(n)
      }
    }
    return { found: false, visited }
  }

  /** BFS from `start` in the given direction, checking each visited node's
   *  type against `targetType`. Returns reachable=true on first match.
   *  `edgeTypes` filters which edges to follow (default: all types). */
  const canReach = (
    start: string,
    targetType: string,
    direction: 'forward' | 'reverse' | 'both',
    edgeTypes?: readonly EdgeType[],
  ): ReachResult => {
    const allow = (et: EdgeType) => !edgeTypes || edgeTypes.includes(et)
    const visited = new Set<string>([start])
    if (nodeTypes.get(start) === targetType)
      return { reachable: true, conditional: false }
    const queue: string[] = [start]
    while (queue.length > 0) {
      const addr = queue.shift()!
      const neighbors: string[] = []
      if (direction !== 'reverse') {
        for (const e of forward.get(addr) ?? [])
          if (allow(e.edgeType)) neighbors.push(e.to)
      }
      if (direction !== 'forward') {
        for (const e of reverse.get(addr) ?? [])
          if (allow(e.edgeType)) neighbors.push(e.from)
      }
      for (const n of neighbors) {
        if (visited.has(n)) continue
        visited.add(n)
        if (nodeTypes.get(n) === targetType)
          return { reachable: true, conditional: false }
        queue.push(n)
      }
    }
    const maybe = explore(
      start,
      direction,
      allow,
      (n) => nodeTypes.get(n) === targetType,
    )
    return {
      reachable: false,
      conditional: maybe.found || conditionalOn(maybe.visited, allow),
    }
  }

  /** The SG-bridge chain [start→shared, other→shared], or null if not shared.
   *  `sharedEdge` is the forward security edge from `start` to a `sharedType`
   *  node; `otherEdge` is a reverse edge (some `otherType` → that shared node). */
  const sharedWithPath = (
    start: string,
    sharedType: string,
    otherType: string,
  ): GraphEdge[] | null => {
    for (const sharedEdge of forward.get(start) ?? []) {
      if (sharedEdge.edgeType !== 'security') continue
      if (nodeTypes.get(sharedEdge.to) !== sharedType) continue
      for (const otherEdge of reverse.get(sharedEdge.to) ?? []) {
        if (otherEdge.from === start) continue
        if (nodeTypes.get(otherEdge.from) === otherType)
          return [sharedEdge, otherEdge]
      }
    }
    return null
  }

  /** Does `start` share a `sharedType` resource with any `otherType` resource?
   *  Definite: forward to a `sharedType` node, then reverse to an `otherType`.
   *  Conditional: the two meet only when a possible edge counts, or `start`
   *  (or a reached shared node) has an opaque security edge — sharing cannot
   *  be ruled out → could-not-evaluate. */
  const sharedWith = (
    start: string,
    sharedType: string,
    otherType: string,
  ): ReachResult => {
    if (sharedWithPath(start, sharedType, otherType))
      return { reachable: true, conditional: false }
    const visited = new Set<string>([start])
    for (const m of [forward, maybeForward])
      for (const e of m.get(start) ?? [])
        if (e.edgeType === 'security' && nodeTypes.get(e.to) === sharedType)
          visited.add(e.to)
    for (const shared of visited) {
      if (shared === start) continue
      for (const m of [reverse, maybeReverse])
        for (const e of m.get(shared) ?? [])
          if (e.from !== start && nodeTypes.get(e.from) === otherType)
            return { reachable: false, conditional: true }
    }
    return {
      reachable: false,
      conditional: conditionalOn(visited, (et) => et === 'security'),
    }
  }

  /** True if a `targetType` node's `attr` is a literal in `values`. */
  const matchesAttr = (
    addr: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
  ): boolean => {
    if (nodeTypes.get(addr) !== targetType) return false
    const node = nodeResources.get(addr)
    const attrVal = node?.attributes[attr]
    return (
      attrVal?.kind === 'literal' &&
      !Array.isArray(attrVal.value) &&
      values.includes(String(attrVal.value))
    )
  }

  /** BFS: can `start` reach a `targetType` whose `attr` is in `values`?
   *  Follows all definite edges; conditional when an opaque typed edge exists
   *  on the traversed sub-graph. */
  const reachableAttr = (
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: 'forward' | 'reverse' | 'both',
  ): ReachResult => {
    if (reachableAttrPath(start, targetType, attr, values, direction))
      return { reachable: true, conditional: false }
    const all = () => true
    const maybe = explore(start, direction, all, (n) =>
      matchesAttr(n, targetType, attr, values),
    )
    return {
      reachable: false,
      conditional: maybe.found || conditionalOn(maybe.visited, all),
    }
  }

  /** BFS: the edge chain from `start` to the first `targetType` whose `attr`
   *  is in `values`, or null. Parent-tracking shortest-path reconstruction.
   *  For violation detail. */
  const reachableAttrPath = (
    start: string,
    targetType: string,
    attr: string,
    values: readonly (string | number)[],
    direction: 'forward' | 'reverse' | 'both',
  ): GraphEdge[] | null => {
    if (matchesAttr(start, targetType, attr, values)) return []
    const visited = new Set<string>([start])
    const parent = new Map<string, { edge: GraphEdge; from: string }>()
    const queue: string[] = [start]
    while (queue.length > 0) {
      const addr = queue.shift()!
      type N = { addr: string; edge: GraphEdge }
      const neighbors: N[] = []
      if (direction !== 'reverse')
        for (const e of forward.get(addr) ?? [])
          neighbors.push({ addr: e.to, edge: e })
      if (direction !== 'forward')
        for (const e of reverse.get(addr) ?? [])
          neighbors.push({ addr: e.from, edge: e })
      for (const { addr: n, edge } of neighbors) {
        if (visited.has(n)) continue
        visited.add(n)
        parent.set(n, { edge, from: addr })
        if (matchesAttr(n, targetType, attr, values)) {
          const path: GraphEdge[] = []
          let cur = n
          while (cur !== start) {
            const p = parent.get(cur)
            if (!p) break
            path.unshift(p.edge)
            cur = p.from
          }
          return path
        }
        queue.push(n)
      }
    }
    return null
  }

  /** BFS: the edge chain from `start` to the first `targetType` found.
   *  Returns null if not reachable. Uses parent-tracking for shortest-path
   *  reconstruction. For violation detail ("here's the chain that makes
   *  this resource public"). */
  const pathTo = (
    start: string,
    targetType: string,
    direction: 'forward' | 'reverse' | 'both',
    edgeTypes?: readonly EdgeType[],
  ): GraphEdge[] | null => {
    const allow = (et: EdgeType) => !edgeTypes || edgeTypes.includes(et)
    if (nodeTypes.get(start) === targetType) return []
    const visited = new Set<string>([start])
    const parent = new Map<string, { edge: GraphEdge; from: string }>()
    const queue: string[] = [start]
    while (queue.length > 0) {
      const addr = queue.shift()!
      type N = { addr: string; edge: GraphEdge }
      const neighbors: N[] = []
      if (direction !== 'reverse')
        for (const e of forward.get(addr) ?? [])
          if (allow(e.edgeType)) neighbors.push({ addr: e.to, edge: e })
      if (direction !== 'forward')
        for (const e of reverse.get(addr) ?? [])
          if (allow(e.edgeType)) neighbors.push({ addr: e.from, edge: e })
      for (const { addr: n, edge } of neighbors) {
        if (visited.has(n)) continue
        visited.add(n)
        parent.set(n, { edge, from: addr })
        if (nodeTypes.get(n) === targetType) {
          const path: GraphEdge[] = []
          let cur = n
          while (cur !== start) {
            const p = parent.get(cur)
            if (!p) break
            path.unshift(p.edge)
            cur = p.from
          }
          return path
        }
        queue.push(n)
      }
    }
    return null
  }

  return {
    canReach,
    pathTo,
    sharedWith,
    sharedWithPath,
    reachableAttr,
    reachableAttrPath,
  }
}

/** Format a graph edge chain into a readable string for violation detail.
 *  E.g. "db.subnet_id → aws_subnet.public ←(subnet_id) rta →(route_table_id) rt →(gateway_id) igw" */
const cleanAddr = (addr: string): string =>
  // A scope key is `<instance>\0<type.name>`, and a module instance itself
  // contains a NUL (`<dir>\0 (label)`): the address is always what follows
  // the LAST NUL (it can contain none — types are gated by KNOWN_TYPES).
  addr.slice(addr.lastIndexOf('\0') + 1)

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
