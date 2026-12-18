/**
 * Each rule the oracle labels, read on the values OpenTofu planned: the
 * definitions in docs/user/reference/dsl.md, applied to evaluated values
 * instead of HCL text. A condition or a resource type it does not read is `?`.
 */
import type { Condition } from '../../src/spec/rule'
import { Cidr } from '../../src/vocabulary'
import { AwsAttribute, AwsResource } from '../../src/vocabulary/aws'
import {
  RANK,
  UNKNOWN,
  provenance,
  sentinelsIn,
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

/**
 * How many of the addresses that start with each first number of an IPv4
 * address are public, in /16 networks: a /8 has 256 of them.
 */
const publicIn = (first: number): number =>
  first === 0 || first === 10 || first === 127 || first >= 224
    ? 0
    : first === 100
      ? 256 - 64
      : first === 172
        ? 256 - 16
        : first === 169 || first === 192
          ? 256 - 1
          : 256

/**
 * Whether a source is the internet: a network with more public addresses than
 * a /8 of IPv4 or a /16 of IPv6, of a family that `from` names. Counted by the
 * first number of the address, and not with the engine's ranges
 * (`src/engine/ranges.ts`), so the oracle does not take the engine's reading on
 * trust. A plan has no network that the provider refused, so of an IPv6
 * address only the first group is read.
 */
function isInternet(cidr: string, from: readonly string[]): boolean {
  const [address = '', written = '', ...more] = cidr.split('/')
  if (more.length > 0 || !/^\d+$/.test(written)) return false
  // Zeros before the length do not change it.
  const length = Number(written)
  const count = (
    first: number,
    bits: number,
    isPublic: (n: number) => number,
  ) => {
    const size = 2 ** (bits - length)
    const start = first - (first % size)
    let found = 0
    for (let n = start; n < start + size; n++) found += isPublic(n)
    return found
  }
  if (address.includes(':')) {
    if (
      !from.includes(Cidr.InternetV6) ||
      length > 128 ||
      !/^[0-9a-f:.]+$/i.test(address)
    )
      return false
    const first = address.startsWith('::') ? 0 : parseInt(address, 16)
    // The public addresses are `2000::/3`. More than one /16 of them is wide.
    return (
      length < 16 &&
      count(first, 16, (n) => (n >= 0x2000 && n <= 0x3fff ? 1 : 0)) > 1
    )
  }
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (!from.includes(Cidr.Internet) || length > 32 || !octets) return false
  if (octets.slice(1).some((octet) => Number(octet) > 255)) return false
  return length < 8 && count(Number(octets[1]), 8, publicIn) > 256
}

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

/**
 * The values at each path. A block left out is an empty list in the plan, so
 * a path with no value reads as left out (`null`).
 */
const valuesOf = (attrs: readonly string[], v: Value): Value[] =>
  attrs.flatMap((a) => {
    const found = leaves(v, a)
    return found.length === 0 ? [null] : found.map(([, leaf]) => leaf)
  })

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
      // Left out, a provider's default decides it: the oracle models none.
      if (values.includes(null)) return '?'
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

/**
 * A parent's own attributes in OpenTofu's plan, which no rule reads: not in
 * the vocabulary. In AWS the `id` of each parent below is its name, or its
 * ARN for a load balancer.
 */
const NAME = 'name'
const ARN = 'arn'
const ID = 'id'

/**
 * The attributes of a parent a child's `via` value names, by
 * `parentType|childType|via`: what AWS reads that argument as, on that type
 * (a load balancer's ID is its ARN). An association not here is not labelled.
 */
const IDENTIFIES = new Map<string, readonly string[]>(
  (
    [
      [
        AwsResource.S3Bucket,
        AwsResource.S3BucketServerSideEncryptionConfiguration,
        AwsAttribute.Bucket,
        [AwsAttribute.Bucket, ID],
      ],
      [
        AwsResource.S3Bucket,
        AwsResource.S3BucketLogging,
        AwsAttribute.Bucket,
        [AwsAttribute.Bucket, ID],
      ],
      [
        AwsResource.S3Bucket,
        AwsResource.S3BucketVersioning,
        AwsAttribute.Bucket,
        [AwsAttribute.Bucket, ID],
      ],
      [
        AwsResource.S3Bucket,
        AwsResource.S3BucketPublicAccessBlock,
        AwsAttribute.Bucket,
        [AwsAttribute.Bucket, ID],
      ],
      [
        AwsResource.IamUser,
        AwsResource.IamUserPolicy,
        AwsAttribute.User,
        [NAME, ID],
      ],
      [
        AwsResource.IamRole,
        AwsResource.IamRolePolicy,
        AwsAttribute.Role,
        [NAME, ID],
      ],
      [
        AwsResource.EcrRepository,
        AwsResource.EcrLifecyclePolicy,
        AwsAttribute.Repository,
        [NAME, ID],
      ],
      [
        AwsResource.Lb,
        AwsResource.Wafv2WebAclAssociation,
        AwsAttribute.ResourceArn,
        [ARN, ID],
      ],
    ] as const
  ).map(([parent, child, via, attrs]) => [`${parent}|${child}|${via}`, attrs]),
)

export const identifiedBy = (
  parentType: string,
  childType: string,
  via: string,
): readonly string[] | undefined =>
  IDENTIFIES.get(`${parentType}|${childType}|${via}`)

/** One parent instance in one world, and the attributes its block sets. */
export interface Parent {
  readonly value: Value
  readonly sets: ReadonlySet<string>
  /** What a child's value names on it (`identifiedBy`). */
  readonly attrs: readonly string[]
}

/**
 * Whether a child names a parent: `linked`; `maybe`, what a user gives
 * decides it; `not`; `?`, the oracle cannot tell.
 */
export type Link = 'linked' | 'maybe' | 'not' | '?'

/** A link over a child it cannot read, and that over an input. */
const LINK_RANK: Record<Link, number> = { not: 0, maybe: 1, '?': 2, linked: 3 }

/**
 * For each parent of one world, whether some child names it in `via`: its
 * planned value is one of the parent's `attrs`, and no other parent's.
 * `fromInput`: whether a text holds what a user gives (a free variable's
 * sentinel). An identifier the provider makes for a parent (a bucket with no
 * name given) is never a text in the files; one the block sets from an
 * unknown may be, and leaves the parent `?`. A child's text the provider
 * makes may be a name too (a login profile's ID is its user's name): if it
 * names no parent, every parent is `?`.
 */
export function associationLinks(
  parents: ReadonlyMap<string, Parent>,
  children: readonly Value[],
  via: string,
  fromInput: (text: string) => boolean,
): Map<string, Link> {
  const links = new Map<string, Link>(
    [...parents.keys()].map((k) => [k, 'not']),
  )
  const raise = (key: string, link: Link) => {
    if (LINK_RANK[link] > LINK_RANK[links.get(key) ?? 'not'])
      links.set(key, link)
  }
  for (const child of children) {
    const v = field(child, via)
    if (v === null) continue
    if (typeof v !== 'string') {
      for (const key of parents.keys()) raise(key, '?')
      continue
    }
    const named: string[] = []
    for (const [key, parent] of parents) {
      const link = linkOf(v, parent, fromInput)
      if (link === 'linked') named.push(key)
      else raise(key, link)
    }
    if (named.length === 0 && madeByProvider(v, fromInput))
      for (const key of parents.keys()) raise(key, '?')
    for (const key of named) raise(key, named.length === 1 ? 'linked' : '?')
  }
  return links
}

/** Whether a text holds a sentinel no user gives: a value the provider makes. */
const madeByProvider = (
  text: string,
  fromInput: (text: string) => boolean,
): boolean => sentinelsIn(text).some((s) => !fromInput(s.text))

/** Whether one child's text names one parent. */
function linkOf(
  v: string,
  parent: Parent,
  fromInput: (text: string) => boolean,
): Link {
  let unsure = false
  let input = fromInput(v)
  for (const attr of parent.attrs) {
    const a = field(parent.value, attr)
    if (a === v) return 'linked'
    if (a === UNKNOWN) unsure ||= parent.sets.has(attr)
    else if (typeof a === 'string') {
      input ||= fromInput(a)
      // Some AWS names are one name whatever their case (IAM's): a text
      // that differs only in case may name the parent.
      unsure ||= a.toLowerCase() === v.toLowerCase()
    } else if (a !== null) unsure = true
  }
  return unsure ? '?' : input ? 'maybe' : 'not'
}

/** A parent's verdict in one world, as each condition reads its link. */
export function associationVerdict(
  kind: Extract<Condition['kind'], 'mustHaveAssociated' | 'denyIfAssociated'>,
  link: Link,
): WorldVerdict {
  if (link === '?') return '?'
  if (link === 'maybe') return 'C'
  const linked = link === 'linked'
  return kind === 'denyIfAssociated' ? (linked ? 'V' : 'P') : linked ? 'P' : 'V'
}
