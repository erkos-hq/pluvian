import type { IgnoreDirective } from '../hcl/parse'
import type { CheckReport, Waived, Waiver } from '../engine/evaluate'

/**
 * Match findings against inline `pluvian:ignore` directives by EXACT
 * `(file, line[, ruleId])` equality — no parsing of either side.
 *
 * A finding's `file` is the same string the directive was recorded under:
 * a root file's relative path, or, for a followed module, that call's full
 * trace (`env/prd › modules/sg/main.tf (sg)`) — `parse.ts` records a module
 * file's directives once per call, under that call's trace. Never recover a
 * physical path from a trace: a module label or `for_each` key is free text
 * and can imitate another file's trace, which would let a finding borrow an
 * unrelated directive (the suppression-forgery the exact match rules out).
 * The exact match is only sound because traces are INJECTIVE: `parse.ts`
 * escapes `%`, `›` and the label/key delimiters where it builds a trace
 * (`hcl/trace.ts`), so two different call chains never print the same text.
 *
 * A directive WITH a ruleId (`# pluvian:ignore rule-5: reason`) suppresses
 * ONLY that rule on the block; without one it suppresses ALL findings there.
 *
 * Gives the directive to show for a finding, or undefined if none waives it. If
 * several do: one that says why, and one that names the rule before one for all.
 */
export function buildWaiverFinder(
  ignores: readonly IgnoreDirective[],
): (file: string, line: number, ruleId: string) => Waiver | undefined {
  // NUL-joined: no file path can contain it, so keys cannot collide. No rule has
  // an empty id: that place is for the directives that name none.
  const key = (file: string, line: number, ruleId = '') =>
    `${file}\0${line}\0${ruleId}`
  // One directive for each place, chosen here: a block may have many, and a
  // module many calls.
  const waivers = new Map<string, Waiver>()
  for (const { file, line, ruleId, reason } of ignores) {
    const at = key(file, line, ruleId)
    const shown = waivers.get(at)
    if (shown && (shown.reason || !reason)) continue
    waivers.set(at, { ...(ruleId && { ruleId }), ...(reason && { reason }) })
  }
  return (file, line, ruleId) => {
    const named = waivers.get(key(file, line, ruleId))
    const general = waivers.get(key(file, line))
    return [named, general].find((w) => w?.reason) ?? named ?? general
  }
}

/**
 * Takes the findings that a directive waives off their lists, and keeps them in
 * `waived`: whoever reads the report can see what was waived, where and why.
 */
export function applyWaivers(
  report: CheckReport,
  ignores: readonly IgnoreDirective[],
): CheckReport {
  const waiverOf = buildWaiverFinder(ignores)
  const waived: Waived[] = []
  const violations = report.violations.filter((v) => {
    const waiver = waiverOf(v.file, v.line, v.ruleId)
    if (waiver) waived.push({ kind: 'violation', ...v, waiver })
    return !waiver
  })
  const couldNotEvaluate = report.couldNotEvaluate.filter((u) => {
    const waiver = waiverOf(u.file, u.line, u.ruleId)
    if (waiver) waived.push({ kind: 'couldNotEvaluate', ...u, waiver })
    return !waiver
  })
  return { ...report, violations, couldNotEvaluate, waived }
}
