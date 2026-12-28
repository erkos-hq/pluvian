import { Environment } from './index'

/** The names of the enum, in its order: what a message can list. */
export const ENVIRONMENT_NAMES: readonly string[] = Object.values(Environment)

/**
 * What else names an environment, in lower case. `init` reads the name of a
 * folder with these; a check reads the `environment` tag of a resource and the
 * `environment` of a root in `pluvian.json` with them.
 */
const SHORT_NAMES = new Map<string, Environment>([
  ['dev', Environment.Development],
  ['sandbox', Environment.Development],
  ['stg', Environment.Staging],
  ['stage', Environment.Staging],
  ['prd', Environment.Production],
  ['prod', Environment.Production],
])

/** The short names, as a message lists them. */
export const ENVIRONMENT_SHORT_NAMES: readonly string[] = [
  ...SHORT_NAMES.keys(),
]

const BY_NAME = new Map<string, Environment>([
  ...ENVIRONMENT_NAMES.map((name) => [name, name as Environment] as const),
  ...SHORT_NAMES,
])

const listed = (names: readonly string[], last: 'and' | 'or'): string =>
  names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} ${last} ${names[names.length - 1]}`

/** `a, b or c`: the names that a text can be one of. */
export const oneOf = (names: readonly string[]): string => listed(names, 'or')

/** `a, b and c`: all of the names. */
export const eachOf = (names: readonly string[]): string => listed(names, 'and')

/**
 * The environment that a text names, in any letter case: `Production` and
 * `prod` are production. None for any other text, such as `qa`: pluvian does
 * not know which of its three environments that is.
 */
export const environmentNamed = (text: string): Environment | undefined =>
  BY_NAME.get(text.toLowerCase())
