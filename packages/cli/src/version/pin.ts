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
