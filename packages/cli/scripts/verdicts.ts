/**
 * What a check run said, reduced to what the gate compares: how many checks
 * passed, and for each rule, resource and file how many violations (by effect)
 * and could-not-evaluate results. Messages and reasons are left out, so
 * rewording one is not a verdict change.
 */

export interface Count {
  /** Violations that block the build. */
  readonly v?: number
  /** Violations that need a sign-off (`require_approval`). */
  readonly a?: number
  /** Violations that only warn. */
  readonly w?: number
  /** Could-not-evaluate. */
  readonly c?: number
}

export interface CaseResult {
  /** Set when the engine returned an error or threw: there are no verdicts. */
  readonly error?: string
  /** Checks that passed; with the findings, how many checks ran. */
  readonly passed: number
  readonly findings: Record<string, Count>
}

interface Keyed {
  readonly ruleId: string
  readonly resource: string
  readonly file: string
}

export interface ReportLike {
  readonly passed: number
  readonly violations: readonly (Keyed & { readonly effect: string })[]
  readonly couldNotEvaluate: readonly Keyed[]
}

export interface Move {
  readonly key: string
  readonly before: string
  readonly after: string
  /** A move toward unsafe (DECISIONS 2026-12-07, "the gate criterion"). */
  readonly unsafe: boolean
}

export const findingKey = (f: Keyed, rule: string = f.ruleId): string =>
  `${rule}|${f.resource}|${f.file}`

export function toVerdicts(
  report: ReportLike,
  label: (ruleId: string) => string = (id) => id,
): CaseResult {
  const counts = new Map<string, { -readonly [K in keyof Count]: Count[K] }>()
  const add = (f: Keyed, kind: keyof Count) => {
    const key = findingKey(f, label(f.ruleId))
    const entry = counts.get(key) ?? {}
    entry[kind] = (entry[kind] ?? 0) + 1
    counts.set(key, entry)
  }
  const byEffect: Record<string, keyof Count> = {
    block: 'v',
    require_approval: 'a',
  }
  for (const f of report.violations) add(f, byEffect[f.effect] ?? 'w')
  for (const f of report.couldNotEvaluate) add(f, 'c')
  const sorted = [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return { passed: report.passed, findings: Object.fromEntries(sorted) }
}

const blocking = (n: Count): number => n.v ?? 0
const signedOff = (n: Count): number => blocking(n) + (n.a ?? 0)
const violations = (n: Count): number => signedOff(n) + (n.w ?? 0)
const findings = (n: Count): number => violations(n) + (n.c ?? 0)

export const checksRun = (r: CaseResult): number =>
  Object.values(r.findings).reduce((sum, n) => sum + findings(n), r.passed)

const describeCount = (n: Count): string => {
  const parts = [
    n.v ? `${n.v} violation` : '',
    n.a ? `${n.a} approval` : '',
    n.w ? `${n.w} warn` : '',
    n.c ? `${n.c} could-not-evaluate` : '',
  ].filter(Boolean)
  return parts.join(' + ') || 'pass'
}

/** Fewer findings at some strength: blocking, sign-off, violation, any. */
const isUnsafe = (before: Count, after: Count): boolean =>
  [blocking, signedOff, violations, findings].some(
    (of) => of(after) < of(before),
  )

/**
 * An error fails the build and gives no verdicts. Losing verdicts to a new one
 * is unsafe, and so is one giving way to a run that no longer fails the build.
 */
const errorMove = (before: CaseResult, after: CaseResult): Move => ({
  key: '(engine)',
  before: before.error ?? 'ran',
  after: after.error ?? 'ran',
  unsafe:
    before.error === undefined ||
    (after.error === undefined &&
      !Object.values(after.findings).some((n) => blocking(n) > 0)),
})

export function diffVerdicts(before: CaseResult, after: CaseResult): Move[] {
  if (before.error !== after.error) return [errorMove(before, after)]
  const keys = new Set([
    ...Object.keys(before.findings),
    ...Object.keys(after.findings),
  ])
  const moves: Move[] = []
  for (const key of [...keys].sort()) {
    const b = before.findings[key] ?? {}
    const a = after.findings[key] ?? {}
    if (describeCount(b) === describeCount(a)) continue
    moves.push({
      key,
      before: describeCount(b),
      after: describeCount(a),
      unsafe: isUnsafe(b, a),
    })
  }
  // A check that stops running leaves no finding behind: only the total shows it.
  const ran = checksRun(before)
  const now = checksRun(after)
  if (ran !== now)
    moves.push({
      key: '(checks run)',
      before: String(ran),
      after: String(now),
      unsafe: now < ran,
    })
  return moves
}

export const unsafeMoves = (moves: readonly Move[]): Move[] =>
  moves.filter((m) => m.unsafe)
