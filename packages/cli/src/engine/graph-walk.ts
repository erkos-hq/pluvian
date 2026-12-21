/**
 * The edges of the resource graph (`graph.ts`), and the walk over them. An edge is
 * one that there is, or one that there may be: a value can be what either side of
 * a conditional names. Of such a value only one holds, so a walk that came to a
 * resource by one of them does not go on by another one: `x ? private : public`
 * is no way from the private subnet to the public one.
 */

/** Semantic category of a graph edge, derived from the referencing attribute.
 *  Prevents false-positive over-connection (e.g. `vpc_id` links every VPC
 *  resource through the VPC node — a structural dependency, not a routing path). */
export type EdgeType = 'routing' | 'security' | 'encryption' | 'structural'

/** A directed reference edge in the resource dependency graph. */
export interface GraphEdge {
  readonly from: string
  readonly to: string
  readonly via: string
  readonly edgeType: EdgeType
  /** Whether a way goes along it only from `from` to `to`. A subnet group leads to
   *  each of its subnets, and none of these leads to the group: that would be a way
   *  from one subnet to another one. */
  readonly oneWay?: true
}

/** An edge, with what its value says where it is not certain that there is one. */
export interface Edge extends GraphEdge {
  /** Why it is not known. */
  readonly because?: string
  /** The value, if it can be only one of the resources that it names. */
  readonly choice?: object
}

export type Direction = 'forward' | 'reverse' | 'both'

/** The edges of a graph by where they start, and by where they end. */
export class Edges {
  private readonly forward = new Map<string, Edge[]>()
  private readonly reverse = new Map<string, Edge[]>()

  add(edge: Edge): void {
    put(this.forward, edge.from, edge)
    put(this.reverse, edge.to, edge)
  }
  from(addr: string): readonly Edge[] {
    return this.forward.get(addr) ?? []
  }
  to(addr: string): readonly Edge[] {
    return this.reverse.get(addr) ?? []
  }

  /** Which way a walk can go from a resource: an edge, and what is at its end. A
   *  walk goes back, from the end of a way to its start: so to come from `from` to
   *  `to` is to go against the edge. */
  *steps(addr: string, direction: Direction): Generator<[Edge, string]> {
    if (direction !== 'reverse')
      for (const edge of this.from(addr))
        if (!edge.oneWay) yield [edge, edge.to]
    if (direction !== 'forward')
      for (const edge of this.to(addr)) yield [edge, edge.from]
  }
}

export function put<T>(map: Map<string, T[]>, key: string, value: T): void {
  const had = map.get(key)
  if (had) had.push(value)
  else map.set(key, [value])
}

/** Where a walk was. */
export interface Walk {
  /** Each resource that it came to, with the first way there, and each other one that
   *  lets it go on by what those before it rule out. */
  readonly seen: ReadonlyMap<string, readonly Way[]>
  /** What all the ways have in common by which it came to a resource, for those
   *  where that is something. */
  readonly only: ReadonlyMap<string, Way>
}

/** How a walk came to a resource. It does not go on to where it came from, nor by
 *  the value that it came by, if that is only one of what it names. */
export interface Way {
  readonly from?: string
  readonly choice?: object
  /** Its last edge, and the way before that one: none where a walk starts. */
  readonly edge?: Edge
  readonly before?: Way
}

/** Whether two of them are of one value that is only one of them. */
export const areOneChoice = (a: Way | undefined, b: Way): boolean =>
  a?.choice !== undefined && a.choice === b.choice

const inCommon = (a: Way, b: Way): Way => ({
  ...(a.from === b.from && { from: a.from }),
  ...(a.choice === b.choice && { choice: a.choice }),
})

/** Whether a walk that came this way goes on by an edge to `next`. */
const goesOn = (way: Way | undefined, edge: Edge, next: string): boolean =>
  next !== way?.from && !areOneChoice(way, edge)

/**
 * A walk from all of `starts`, the nearest first. A start can have a value that
 * takes the place of the edge by which a walk comes to a resource.
 *
 * An edge can be taken in both ways, and so can what is ruled out: where a walk
 * from A comes to B, one from B comes to A. So one walk from what is looked for
 * says of all the resources whether they lead to it.
 */
export function walk(
  starts: ReadonlyMap<string, Way | undefined>,
  edges: readonly Edges[],
  direction: Direction,
  follows: (edgeType: EdgeType) => boolean,
): Walk {
  const seen = new Map<string, Way[]>()
  const only = new Map<string, Way>()
  for (const [addr, way] of starts) {
    seen.set(addr, [way ?? {}])
    if (way) only.set(addr, way)
  }
  const queue = [...starts.keys()]

  /** What it came to in a second way is gone through again: by the edges that
   *  the first one ruled out. */
  const comeTo = (addr: string, way: Way): void => {
    const ways = seen.get(addr)
    const had = only.get(addr)
    if (!ways) {
      seen.set(addr, [way])
      only.set(addr, way)
    } else if (had) {
      const left = inCommon(had, way)
      if (left.from === had.from && left.choice === had.choice) return
      if (left.from ?? left.choice) only.set(addr, left)
      else only.delete(addr)
      ways.push(way)
    } else return
    queue.push(addr)
  }

  // An Array gives what is added while it is gone through.
  for (const addr of queue) {
    const by = only.get(addr)
    const ways = seen.get(addr) ?? []
    for (const all of edges)
      for (const [edge, next] of all.steps(addr, direction)) {
        if (!follows(edge.edgeType) || !goesOn(by, edge, next)) continue
        // The way that lets it, or the last one if only all of them together do.
        const before =
          ways.find((way) => goesOn(way, edge, next)) ?? ways.at(-1)
        comeTo(next, { from: addr, choice: edge.choice, edge, before })
      }
  }
  return { seen, only }
}

/** The edges from a resource where a walk was to the start of the walk. */
export function pathToStart({ seen }: Walk, addr: string): Edge[] {
  const path: Edge[] = []
  for (let way = seen.get(addr)?.[0]; way?.edge; way = way.before)
    path.push(way.edge)
  return path
}
