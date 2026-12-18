/**
 * Networks as ranges of addresses: what a source in CIDR form covers, what is
 * left of it without other networks, and whether that is wide.
 *
 * A source is the internet for `denyIngress` and `denyEgress` when it is wide:
 * it holds more public addresses than a /8 of IPv4 or a /16 of IPv6, the widest
 * networks that fix the first number of the address. Hardly any organisation
 * has more. So `0.0.0.0/1` counts as `0.0.0.0/0` does, and `17.0.0.0/8` and
 * `10.0.0.0/7` (its public part is `11.0.0.0/8`) do not.
 *
 * The caller gives one source at a time, of a family that the rule names
 * (`evaluate.ts`). Sources are not added up, so many of them, none wide, pass
 * together: adding them up would give a rule written as one block another
 * verdict than the same rule written as one resource for each source.
 */

/** A run of addresses of one family, as whole numbers. Both ends are in it. */
export interface Range {
  readonly v6: boolean
  readonly first: bigint
  readonly last: bigint
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function v4Address(text: string): bigint | undefined {
  const parts = V4.exec(text)?.slice(1).map(Number)
  if (!parts || parts.some((part) => part > 255)) return undefined
  return parts.reduce((n, part) => (n << 8n) | BigInt(part), 0n)
}

const GROUP = /^[0-9a-fA-F]{1,4}$/

function v6Address(text: string): bigint | undefined {
  // An address can end as an IPv4 one, after its last colon: its last 32 bits.
  // Found without a pattern, which would try every split of a long text.
  const tail = text.slice(text.lastIndexOf(':') + 1)
  if (tail.includes('.')) {
    const low = v4Address(tail)
    if (low === undefined) return undefined
    const head = text.slice(0, text.length - tail.length)
    return v6Address(
      `${head}${(low >> 16n).toString(16)}:${(low & 0xffffn).toString(16)}`,
    )
  }
  // `::` stands for one run of groups that are zero, of at least one.
  const sides = text.split('::')
  const groups = sides.map((side) => (side === '' ? [] : side.split(':')))
  const [front = [], back = []] = groups
  const missing = 8 - front.length - back.length
  if (sides.length > 2 || (sides.length === 2 ? missing < 1 : missing !== 0))
    return undefined
  const all = [...front, ...Array<string>(missing).fill('0'), ...back]
  if (!all.every((group) => GROUP.test(group))) return undefined
  return all.reduce((n, group) => (n << 16n) | BigInt(`0x${group}`), 0n)
}

/**
 * The addresses of a network in CIDR form, or undefined for any other text: a
 * single address, a service tag, an id. It is read as a number, so an address
 * inside the network (`1.2.3.4/0`) and a length with zeros before it
 * (`0.0.0.0/00`) are the network they stand for, where a cloud takes them.
 */
export function rangeOf(text: string): Range | undefined {
  const parts = /^([^/]+)\/0*(\d{1,3})$/.exec(text)
  if (!parts) return undefined
  const [, written = '', length = ''] = parts
  const v6 = written.includes(':')
  const bits = v6 ? 128n : 32n
  const address = v6 ? v6Address(written) : v4Address(written)
  if (address === undefined || BigInt(length) > bits) return undefined
  const size = 1n << (bits - BigInt(length))
  const first = address - (address % size)
  return { v6, first, last: first + size - 1n }
}

/** Whether a range is every address of its family. */
export const isWhole = (range: Range): boolean =>
  range.first === 0n && range.last === (1n << (range.v6 ? 128n : 32n)) - 1n

const overlap = (a: Range, b: Range): boolean =>
  a.v6 === b.v6 && a.first <= b.last && b.first <= a.last

/** Whether any of `ranges` has an address that one of `others` has too. */
export const meet = (
  ranges: readonly Range[],
  others: readonly Range[],
): boolean => ranges.some((r) => others.some((other) => overlap(r, other)))

/** IPv4 before IPv6, and in a family the lower first address before. */
const byAddress = (a: Range, b: Range): number =>
  a.v6 !== b.v6
    ? a.v6
      ? 1
      : -1
    : a.first < b.first
      ? -1
      : a.first > b.first
        ? 1
        : 0

/** Ranges in order, those that overlap as one: none has an address of another. */
function joined(ranges: readonly Range[]): Range[] {
  const out: Range[] = []
  for (const r of [...ranges].sort(byAddress)) {
    const before = out[out.length - 1]
    if (!before || before.v6 !== r.v6 || r.first > before.last) out.push(r)
    else if (r.last > before.last)
      out[out.length - 1] = { ...r, first: before.first }
  }
  return out
}

/** Whether all of `cut` comes before `r`, in the order of `byAddress`. */
const endsBefore = (cut: Range, r: Range): boolean =>
  cut.v6 === r.v6 ? cut.last < r.first : r.v6

/**
 * What is left of `ranges` without the addresses in `cuts`: the ranges in
 * order (IPv4 first, then by first address), each as the parts left of it. So
 * ranges that do not overlap give their parts in the order of the addresses.
 * Both lists are put in order and then gone through together, once when the
 * ranges do not overlap: an ACL can have very many entries, and every `allow`
 * of it asks for this.
 */
export function without(
  ranges: readonly Range[],
  cuts: readonly Range[],
): Range[] {
  const sorted = joined(cuts)
  // The first cut that does not end before the range at hand begins. No later
  // range begins before this one, so the cuts before it are of no account.
  let from = 0
  return [...ranges].sort(byAddress).flatMap((r) => {
    for (let cut = sorted[from]; cut && endsBefore(cut, r); cut = sorted[from])
      from += 1
    const parts: Range[] = []
    // The first address that is neither cut nor kept yet.
    let next = r.first
    for (let at = from; at < sorted.length; at += 1) {
      const cut = sorted[at]
      if (!cut || cut.v6 !== r.v6 || cut.first > r.last) break
      if (cut.first > next)
        parts.push({ ...r, first: next, last: cut.first - 1n })
      next = cut.last + 1n
      if (next > r.last) return parts
    }
    return [...parts, { ...r, first: next }]
  })
}

const network = (text: string): Range[] => {
  const range = rangeOf(text)
  return range ? [range] : []
}

/**
 * The IPv4 addresses that are not on the internet: private, shared between a
 * provider and its customers, of the host itself, link-local, and those for
 * multicast or kept for later (`224.0.0.0/3`). The small ranges for
 * documentation and for tests (a /15 at most) are left out, so they count as
 * public. Counting them as not public would change no verdict for a source in
 * CIDR form. It could for what a network ACL leaves of a source: as they count
 * as public, such a rest is reported.
 */
const NOT_PUBLIC_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/3',
].flatMap(network)

/** The IPv6 addresses that are given out for the internet. */
const PUBLIC_V6 = network('2000::/3')

/** The length of the widest network that is not wide yet, for each family. */
export const NOT_WIDE = { v4: 8, v6: 16 } as const

/** How many addresses are in ranges that do not overlap. */
const count = (ranges: readonly Range[]): bigint =>
  ranges.reduce((n, r) => n + (r.last - r.first + 1n), 0n)

/**
 * Whether ranges hold more public addresses, all of them together, than the
 * widest network that is not wide. They must not overlap, as the parts that
 * `without` leaves of one range do not. Each family is counted by itself.
 */
export function isWide(ranges: readonly Range[]): boolean {
  const v4 = ranges.filter((r) => !r.v6)
  const v6 = ranges.filter((r) => r.v6)
  return (
    count(without(v4, NOT_PUBLIC_V4)) > 1n << BigInt(32 - NOT_WIDE.v4) ||
    count(v6) - count(without(v6, PUBLIC_V6)) > 1n << BigInt(128 - NOT_WIDE.v6)
  )
}
