import type { IgnoreDirective } from '../hcl/parse'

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
 */
export function buildIgnoreMatcher(
  ignores: readonly IgnoreDirective[],
): (file: string, line: number, ruleId: string) => boolean {
  // NUL-joined: no file path can contain it, so keys cannot collide.
  const key = (file: string, line: number) => `${file}\0${line}`
  const allRules = new Set<string>()
  const perRule = new Set<string>()
  for (const d of ignores) {
    if (d.ruleId) perRule.add(`${key(d.file, d.line)}\0${d.ruleId}`)
    else allRules.add(key(d.file, d.line))
  }
  return (file, line, ruleId) =>
    allRules.has(key(file, line)) ||
    perRule.has(`${key(file, line)}\0${ruleId}`)
}
