/**
 * Which resources a rule judges, as the engine scopes them: its tables
 * (`src/engine/scope.ts`), so the oracle can say a rule has nothing to judge
 * without running it.
 */
import { CHILD_SCOPES, PROJECT_KINDS } from '../../src/engine/scope'
import type { Condition } from '../../src/spec/rule'

/**
 * The types a condition judges on a rule on `types`, and the children it
 * judges with them; `undefined` when it judges the project (outputs,
 * variables, settings, module calls, a resource required anywhere), so a
 * case with none of these types may still fail it.
 */
export function judgedTypes(
  kind: Condition['kind'],
  types: readonly string[],
): { types: string[]; children: string[] } | undefined {
  if (PROJECT_KINDS.has(kind)) return undefined
  const children = CHILD_SCOPES.filter(
    (c) => c.kind === kind && types.includes(c.parent),
  ).map((c) => c.child)
  return { types: [...types], children }
}
