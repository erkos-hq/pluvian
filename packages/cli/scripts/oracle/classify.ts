/**
 * The oracle's verdicts, from the values OpenTofu gives (scripts/oracle/README.md).
 *
 * `denyLiteral` asks where a value comes from, which a value alone does not
 * say. So every input that is not written in the `.tf` files (a variable with
 * no value, an attribute a resource computes) is given a sentinel, twice: set 1
 * and set 2. A value is a literal when both runs give the same text with no
 * sentinel in it, a reference when it is only sentinels, and mixed otherwise.
 */

/** A value OpenTofu does not know at plan time. */
export const UNKNOWN: unique symbol = Symbol('unknown')
export type Value = unknown

/** `⟦` + the set + six digits + `⟧`: case and NFC leave it as it is. */
export const sentinel = (set: 1 | 2, n: number): string =>
  `⟦${set}${String(n).padStart(6, '0')}⟧`

/** A sentinel: its set, then its number. */
export const SENTINEL = /⟦([12])(\d{6})⟧/g
const BRACKET = /[⟦⟧]/

export type Provenance = 'literal' | 'reference' | 'mixed' | 'unset' | 'unknown'

const hasUnknown = (v: Value): boolean =>
  v === UNKNOWN ||
  (typeof v === 'object' &&
    v !== null &&
    Object.values(v as object).some(hasUnknown))

/** Where one value comes from, read in the run of set 1 and of set 2. */
export function provenance(one: Value, two: Value): Provenance {
  if (hasUnknown(one) || hasUnknown(two)) return 'unknown'
  if (one === null && two === null) return 'unset'
  if (one === null || two === null) return 'mixed'
  if (typeof one === 'string' && typeof two === 'string') {
    if (one === two && !BRACKET.test(one)) return 'literal'
    const rest = [one, two].map((s) => s.replace(SENTINEL, ''))
    return rest.every((r) => r === '') ? 'reference' : 'mixed'
  }
  const [a, b] = [JSON.stringify(one), JSON.stringify(two)]
  return a === b && !BRACKET.test(a) ? 'literal' : 'mixed'
}

/** V violation, C could-not-evaluate, P pass. */
export type Verdict = 'V' | 'C' | 'P'
/** `?`: the oracle cannot tell. */
export type WorldVerdict = Verdict | '?'

/** One instance in one world, from its leaves: a literal decides. */
export function worldVerdict(leaves: readonly Provenance[]): WorldVerdict {
  if (leaves.includes('literal')) return 'V'
  if (leaves.includes('unknown')) return '?'
  if (leaves.includes('mixed')) return 'C'
  return 'P'
}

/** The verdicts a correct engine may give, sorted. */
export type Allowed = readonly Verdict[]

export const RANK: Record<Verdict, number> = { P: 0, C: 1, V: 2 }
const sorted = (vs: Iterable<Verdict>): Verdict[] =>
  [...new Set(vs)].sort((a, b) => RANK[a] - RANK[b])

/**
 * One instance across the worlds the inputs allow. A literal in some world
 * only is "may be a constant": the engine may flag it or say it cannot tell.
 * An instance a world leaves out counts as a pass in that world.
 */
export function instanceLabel(
  worlds: readonly WorldVerdict[],
): Allowed | undefined {
  if (worlds.length === 0 || worlds.includes('?')) return undefined
  const seen = sorted(worlds as Verdict[])
  if (seen.length === 1) return seen
  if (seen.includes('V')) return ['C', 'V']
  return ['C']
}

/**
 * Two instances of one rule. The engine reports a rule by its worst
 * instance, so every worst pair is allowed.
 */
export function combine(a: Allowed, b: Allowed): Allowed {
  const worst = a.flatMap((x) => b.map((y) => (RANK[x] >= RANK[y] ? x : y)))
  return sorted(worst)
}

/** The corpus spelling: `V`, `P`, `C`, `V|C`. */
export const labelOf = (allowed: Allowed): string =>
  [...allowed].reverse().join('|')

/**
 * Why a P must not be given, if it must not. Only a P can be wrong in the
 * direction the gate trusts: a world not tried could add a V or a C, which a
 * V, C or V|C allows for or is stricter than. So a P needs runs that stand for
 * every input: `exact`, no world refused for a value or a kind the oracle
 * chose; and not `branches`, a case that looks at the values it is given.
 */
export function withholdPass(
  label: string | undefined,
  runs: { readonly exact: boolean; readonly branches: boolean },
): string | undefined {
  if (label !== 'P') return undefined
  if (runs.branches)
    return 'a pass for the sentinel, but the case looks at the value: another text may not pass'
  if (!runs.exact)
    return 'a pass where OpenTofu planned, but it refused a world another value or kind may not'
  return undefined
}
