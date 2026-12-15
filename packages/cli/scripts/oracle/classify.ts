/**
 * The oracle's verdicts, from the values OpenTofu gives (scripts/oracle/README.md).
 *
 * `denyLiteral` asks where a value comes from, which a value alone does not
 * say. So every input that is not written in the `.tf` files (a variable with
 * no value, an attribute a resource computes) is given a sentinel, twice: set 1
 * and set 2. A value is a literal when both runs give the same text with no
 * sentinel in it, a reference when it is only sentinels, and mixed otherwise.
 */
import { randomInt } from 'node:crypto'

/** A value OpenTofu does not know at plan time. */
export const UNKNOWN: unique symbol = Symbol('unknown')
export type Value = unknown

/**
 * Each set's brackets and number of digits. Set 1 and set 2 differ at every
 * position and in length, so written text cannot stand in for a piece of a
 * sentinel in both runs: it can put back neither a bracket nor a digit, and
 * one cut cannot fit both lengths.
 */
const SHAPE = {
  1: { open: '⟦', close: '⟧', digits: 15 },
  2: { open: '⟪', close: '⟫', digits: 16 },
} as const
/** Text a sentinel could be part of: a case's files may not hold it. */
export const BRACKET = /[⟦⟧⟪⟫]/
const SHAPED = /[⟦⟪]\d+[⟧⟫]/g

/** Each number's two sentinels, and what each sentinel stands for. */
const made = new Map<number, Record<1 | 2, string>>()
const given = new Map<string, { set: 1 | 2; n: number }>()

/**
 * Digits made at random for each number, the first time it is asked for in
 * this process: a case cannot guess one it is not given. Brackets and
 * digits: case and NFC leave it as it is.
 */
export function sentinel(set: 1 | 2, n: number): string {
  let pair = made.get(n)
  while (pair === undefined) {
    const one = Array.from({ length: SHAPE[1].digits }, () => randomInt(10))
    // Each digit of set 2 is another than set 1's in its place.
    const two = Array.from({ length: SHAPE[2].digits }, (_, i) => {
      const d = one[i]
      return d === undefined ? randomInt(10) : (d + 1 + randomInt(9)) % 10
    })
    const texts = {
      1: `${SHAPE[1].open}${one.join('')}${SHAPE[1].close}`,
      2: `${SHAPE[2].open}${two.join('')}${SHAPE[2].close}`,
    }
    if (given.has(texts[1]) || given.has(texts[2])) continue
    given.set(texts[1], { set: 1, n })
    given.set(texts[2], { set: 2, n })
    made.set(n, texts)
    pair = texts
  }
  return pair[set]
}

/** A sentinel found in a text: what it stands for, and where it starts. */
export interface Found {
  readonly text: string
  readonly set: 1 | 2
  readonly n: number
  readonly index: number
}

/** The sentinels this process gave, in a text; text of their shape is not one. */
export function sentinelsIn(text: string): Found[] {
  return [...text.matchAll(SHAPED)].flatMap((m) => {
    const g = given.get(m[0])
    return g ? [{ text: m[0], ...g, index: m.index }] : []
  })
}

export type Provenance = 'literal' | 'reference' | 'mixed' | 'unset' | 'unknown'

/** Whether a value, or any part of it, is not known until apply. */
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
    // Written text of a sentinel's shape (by an escape) is written all the same.
    if (one === two && sentinelsIn(one).length === 0) return 'literal'
    const only = (s: string) =>
      sentinelsIn(s).reduce((left, f) => left - f.text.length, s.length) === 0
    return only(one) && only(two) ? 'reference' : 'mixed'
  }
  const [a, b] = [JSON.stringify(one), JSON.stringify(two)]
  return a === b && sentinelsIn(a).length === 0 ? 'literal' : 'mixed'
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
 * chose. No run gives one for now: each kind below withholds every P it
 * makes, and `exact` is kept for a change that gives one back (DECISIONS).
 * Never from `sentinel`, the runs that give each text a sentinel: a sentinel
 * is one text of many, and whether the case picks by the text it is given
 * (`coalesce`, a comparison, an index or a key made from it) is code the
 * oracle does not read. A reader written by hand kept missing ways to pick
 * (docs/DECISIONS.md).
 * Never from `links`, the association run: it reads a link where a child's
 * text equals a parent's, and a function can make text that names a parent
 * in AWS but not in the plan (`lower`, `trimprefix`, `urlencode` of an ID
 * the provider makes), in a list no one can close.
 * Never from `planned`, a value rule's unknown run: the oracle calls the root
 * as a module and leaves inputs unknown, and three gate rounds found plans
 * of the root itself that differ (a list or a map where it tried text, an
 * unknown OpenTofu converts once it is known, a value a provider computes
 * that a later plan knows, `path.module`, `plantimestamp()`).
 */
export function withholdPass(
  label: string | undefined,
  runs: {
    readonly exact: boolean
    readonly sentinel?: boolean
    readonly links?: boolean
    readonly planned?: boolean
  },
): string | undefined {
  if (label !== 'P') return undefined
  if (runs.links)
    return 'a pass read from a link: a function can name a parent in AWS that the plan shows as another text'
  if (runs.sentinel)
    return 'a pass for the sentinel texts only: the oracle does not read whether the case picks by the text it is given, so another text may not pass'
  if (runs.planned)
    return "a pass in the oracle's plan only: it calls the root as a module and leaves inputs unknown, so a plan of the root itself may not pass"
  if (!runs.exact)
    return 'a pass where OpenTofu planned, but it refused a world another value or kind may not'
  return undefined
}
