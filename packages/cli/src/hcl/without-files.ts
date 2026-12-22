/**
 * Each scope as it is without the values of `.tfvars` files (`var-files.ts`),
 * kept in the scope itself where a root has such files.
 *
 * The rules on hardcoded secrets go by the `.tf` files. Most `.tfvars` files are
 * not committed, and pluvian cannot see which are. So these rules judge a
 * resource as it is without them (`NormalizedResource.writtenInFiles`). What is only
 * there because of such a file, as an element of a `for_each`, is not known.
 */
import type { Scope } from './normalize'

const WITHOUT_FILES = 'pluvian:without-files'

export const withoutFiles = (scope: Scope): Scope | undefined =>
  scope.get(WITHOUT_FILES) as Scope | undefined

export const setWithoutFiles = (scope: Scope, without: Scope): Scope =>
  scope.set(WITHOUT_FILES, without)

/** What `make` makes of a scope, with what it makes of it without the files. */
export function derived(scope: Scope, make: (from: Scope) => Scope): Scope {
  const without = withoutFiles(scope)
  const out = make(scope)
  return without ? setWithoutFiles(out, make(without)) : out
}
