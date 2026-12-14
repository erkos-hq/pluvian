/**
 * Each rule the oracle labels, read on the values OpenTofu planned: the
 * definitions in docs/user/reference/dsl.md, applied to evaluated values
 * instead of HCL text. A condition or a resource type it does not read is `?`.
 */
import type { Condition } from '../../src/spec/rule'
import { AwsResource } from '../../src/vocabulary/aws'
import {
  RANK,
  UNKNOWN,
  provenance,
  worldVerdict,
  type Provenance,
  type Value,
  type Verdict,
  type WorldVerdict,
} from './classify'
import { leaves } from './plan'

const worst = (vs: readonly Verdict[]): Verdict =>
  vs.reduce<Verdict>((a, b) => (RANK[b] > RANK[a] ? b : a), 'P')

const field = (v: Value, name: string): Value =>
  v === UNKNOWN
    ? UNKNOWN
    : typeof v === 'object' && v !== null && !Array.isArray(v)
      ? ((v as Record<string, Value>)[name] ?? null)
      : null

/**
 * The protocols with no ports: they open none. A copy of the engine's
 * `NO_PORTS` (normalize.ts), not an import, so the oracle does not take the
 * engine's reading on trust; ICMP, GRE, ESP, AH and IP-in-IP have no ports.
 */
const NO_PORTS = new Set(
  'icmp 1 icmpv6 ipv6-icmp 58 gre 47 esp 50 ah 51 ipip 4 94'.split(' '),
)
const BY_NUMBER = new Map([
  ['-1', 'all'],
  ['6', 'tcp'],
  ['17', 'udp'],
])

/** `0.0.0.0/0`, or any spelling of the IPv6 `/0`. */
const isInternet = (cidr: string, from: readonly string[]): boolean =>
  from.includes(cidr.includes(':') && cidr.endsWith('/0') ? '::/0' : cidr)

/** Whether one ingress entry opens `port` to a source in `from`. */
function entryOpens(
  entry: Value,
  port: number,
  from: readonly string[],
): Verdict {
  if (entry === UNKNOWN) return 'C'
  const raw = field(entry, 'protocol')
  const protocol =
    typeof raw === 'string'
      ? (BY_NUMBER.get(raw.trim()) ?? raw.trim().toLowerCase())
      : raw
  if (typeof protocol === 'string' && NO_PORTS.has(protocol)) return 'P'
  const [lo, hi] = [field(entry, 'from_port'), field(entry, 'to_port')]
  const inRange: boolean | 'unknown' =
    protocol === 'all'
      ? true
      : typeof lo !== 'number' || typeof hi !== 'number'
        ? 'unknown'
        : port >= lo && port <= hi
          ? true
          : protocol === UNKNOWN
            ? 'unknown'
            : false
  if (inRange === false) return 'P'
  const sources = ['cidr_blocks', 'ipv6_cidr_blocks'].flatMap((name) => {
    const list = field(entry, name)
    return list === UNKNOWN ? [UNKNOWN] : Array.isArray(list) ? list : []
  })
  return worst(
    sources.map((s): Verdict => {
      if (s === UNKNOWN) return 'C'
      if (typeof s !== 'string' || !isInternet(s, from)) return 'P'
      return inRange === true ? 'V' : 'C'
    }),
  )
}

function denyIngress(
  c: Extract<Condition, { kind: 'denyIngress' }>,
  type: string,
  v: Value,
): WorldVerdict {
  const from = c.from as readonly string[]
  const ports = c.ports as readonly number[]
  const verdictOf = (entries: readonly Value[]) =>
    worst(entries.flatMap((e) => ports.map((p) => entryOpens(e, p, from))))
  if (type === (AwsResource.SecurityGroup as string)) {
    const ingress = field(v, 'ingress')
    if (ingress === UNKNOWN) return 'C'
    return verdictOf(Array.isArray(ingress) ? ingress : [])
  }
  if (type === (AwsResource.SecurityGroupRule as string)) {
    const kind = field(v, 'type')
    const open = verdictOf([v])
    // Egress or ingress: only an entry that may open the port is in doubt.
    if (kind === UNKNOWN) return open === 'P' ? 'P' : 'C'
    return kind === 'ingress' ? open : 'P'
  }
  return '?'
}

/** The leaves of every attribute of a rule, on one instance. */
const valuesOf = (attrs: readonly string[], v: Value): Value[] =>
  attrs.flatMap((a) => leaves(v, a).map(([, leaf]) => leaf))

/** A condition other than `denyLiteral`, on one instance of the unknown run. */
export function valueVerdict(
  c: Condition,
  type: string,
  v: Value,
): WorldVerdict {
  switch (c.kind) {
    case 'denyIngress':
      return denyIngress(c, type, v)
    case 'mustBeTrue': {
      const values = valuesOf(c.attrs, v)
      if (values.some((x) => x !== true && x !== UNKNOWN)) return 'V'
      return values.includes(UNKNOWN) ? 'C' : 'P'
    }
    case 'denyWhenTrue': {
      const values = valuesOf(c.attrs, v)
      if (values.includes(true)) return 'V'
      return values.includes(UNKNOWN) ? 'C' : 'P'
    }
    case 'mustBeAtLeast': {
      const values = valuesOf([c.attr], v)
      if (values.some((x) => typeof x === 'number' && x < c.min)) return 'V'
      if (values.includes(UNKNOWN)) return 'C'
      if (values.some((x) => x === null))
        return c.leftOutReason === undefined ? 'V' : 'C'
      return 'P'
    }
    default:
      return '?'
  }
}

/** A bool from outside the files, as text: no sentinel can mark it. */
const BOOL_TEXT = new Set<unknown>(['true', 'false', true, false])

/**
 * `denyLiteral` on one instance: its values in the run of set 1 and set 2.
 * In a world that gives a variable a bool (`bools`), a leaf that is a bool's
 * text may have come from it, so it is not known.
 */
export function literalVerdict(
  attrs: readonly string[],
  one: Value,
  two: Value,
  bools = false,
): WorldVerdict {
  const found: Provenance[] = []
  for (const attr of attrs) {
    const a = new Map(leaves(one, attr))
    const b = new Map(leaves(two, attr))
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      if (!a.has(key) || !b.has(key)) {
        found.push('mixed')
        continue
      }
      const p = provenance(a.get(key), b.get(key))
      found.push(
        bools && p === 'literal' && BOOL_TEXT.has(a.get(key)) ? 'unknown' : p,
      )
    }
  }
  return worldVerdict(found)
}
