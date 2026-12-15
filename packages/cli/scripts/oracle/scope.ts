/**
 * Which resources a rule judges, as the engine scopes them: its tables
 * (`src/engine/scope.ts`), so the oracle can say a rule has nothing to judge
 * without running it. A table the engine reads cannot question the engine,
 * so the oracle also looks at the names of the types a case declares
 * (`namedLike`).
 */
import { CHILD_SCOPES, PROJECT_KINDS } from '../../src/engine/scope'
import type { Condition } from '../../src/spec/rule'

/**
 * The types a condition judges on a rule on `types`, and the children it
 * judges with them; `undefined` when it judges the project (outputs,
 * variables, settings, module calls, a resource required anywhere), so a
 * case with none of these types may still fail it. The engine narrows some
 * children to a condition on one attribute (`attrs`), and this does not: the
 * oracle then withholds a P it could give, and gives none it should not.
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

/**
 * A declared type named as one of `types` is, all but its last word
 * (`aws_s3_bucket_policy` like `aws_s3_bucket`, by `aws_s3_`), and the type
 * it is named like. It may be a separate resource that a rule on `types`
 * judges too, so the oracle gives the rule no P beside it. A type of two
 * words shares its first, the provider's, with every type of that provider,
 * and a type with no `_` (no provider names one so) shares its empty stem
 * with every type: either withholds more, never less.
 */
export function namedLike(
  types: readonly string[],
  declared: Iterable<string>,
): { type: string; like: string } | undefined {
  for (const type of declared) {
    if (types.includes(type)) continue
    const like = types.find((t) =>
      type.startsWith(t.slice(0, t.lastIndexOf('_') + 1)),
    )
    if (like) return { type, like }
  }
  return undefined
}
