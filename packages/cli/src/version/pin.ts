/**
 * The only shape a version pin may have: an exact `MAJOR.MINOR.PATCH[-prerelease]`.
 *
 * `pluvian.json` is repository content, and a pin is both echoed to people
 * (error text, a copy-paste `run:` line) and handed to npm (the 2.5 re-exec), so
 * anything that is not exactly a registry version — a tag, a range, a URL, a
 * path, build metadata, whitespace, a shell fragment — is not a pin.
 */

const MAX_PIN_LENGTH = 64

// Strict semver: no build metadata (not part of a registry version) and no
// leading zeros. Dotted identifiers cannot backtrack into each other, and the
// length is capped before this runs.
const EXACT_SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/

/**
 * Narrows `unknown` to a string pin without coercing it: an array or an object
 * with a custom `toString` would otherwise pass through the regex and dodge the
 * length cap.
 */
export function isExactPin(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_PIN_LENGTH ||
    !EXACT_SEMVER.test(value)
  )
    return false
  // semver cannot represent a version NUMBER above 2^53 - 1: a 21-digit
  // "version" is not one, however well it matches the grammar. Only all-digit
  // identifiers are numbers; `1a` is a name. (semver itself accepts a huge
  // all-digit PRERELEASE identifier as a string; we stay stricter — a pin that
  // odd is not one a person wrote.)
  const dash = value.indexOf('-')
  const core = dash < 0 ? value : value.slice(0, dash)
  const pre = dash < 0 ? '' : value.slice(dash + 1)
  return [...core.split('.'), ...pre.split('.')].every(
    (id) => !/^\d+$/.test(id) || Number.isSafeInteger(Number(id)),
  )
}

/** How the pin of a project compares with the engine that runs. */
export type PinStatus = 'same' | 'older' | 'newer' | 'not exact'

const isNumber = (id: string): boolean => /^\d+$/.test(id)

/** Semver's order of two identifiers (§11.4): a number comes before a name. */
function compareIds(a: string, b: string): number {
  if (isNumber(a) && isNumber(b)) return Number(a) - Number(b)
  if (isNumber(a) !== isNumber(b)) return isNumber(a) ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

function compareLists(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIds(a[i] ?? '', b[i] ?? '')
    if (order !== 0) return order
  }
  return a.length - b.length
}

const partsOf = (version: string): { core: string[]; pre: string[] } => {
  const dash = version.indexOf('-')
  return dash < 0
    ? { core: version.split('.'), pre: [] }
    : {
        core: version.slice(0, dash).split('.'),
        pre: version.slice(dash + 1).split('.'),
      }
}

/** `running` has to be an exact version, as the one of an engine is. */
export function pinStatus(pinned: string, running: string): PinStatus {
  if (!isExactPin(pinned)) return 'not exact'
  const [a, b] = [partsOf(pinned), partsOf(running)]
  let order = compareLists(a.core, b.core)
  // A version with a pre-release part comes before the one without.
  if (order === 0 && (a.pre.length === 0 || b.pre.length === 0))
    order = b.pre.length - a.pre.length
  else if (order === 0) order = compareLists(a.pre, b.pre)
  return order === 0 ? 'same' : order < 0 ? 'older' : 'newer'
}

/**
 * A command with this exact version in it. For what writes a pin, `@2` will not
 * do: npx may have an older 2.x in its cache, or find one in the project.
 */
export const commandOf = (running: string, args: string): string =>
  `npx @erkos/pluvian@${running} ${args}`
