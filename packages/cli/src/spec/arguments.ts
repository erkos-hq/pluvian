import { Effect } from '../vocabulary'
import type { RuleBuilder } from './rule'

// What each method of the builder takes. An editor checks the types, but jiti
// strips them (`load.ts`), so an enum member that is misspelled, or that a
// release removed, reaches the builder as `undefined`.

interface Argument {
  /** What it has to be, for the message. */
  readonly what: string
  readonly ok: (value: unknown) => boolean
  /** The method takes any number of them. */
  readonly list?: boolean
  /** It needs at least one: what one is called. */
  readonly one?: string
}

/** Printed as it is. */
const TEXT: Argument = {
  what: 'text',
  ok: (value) => typeof value === 'string',
}

/** What a misspelled member leaves in a text: `${AwsAttribute.Pasword}_id`. */
const UNDEFINED = /undefined/i

/** Compared as it is. One that is only the word may be meant. */
const VALUE: Argument = {
  what: 'text',
  ok: (value) =>
    typeof value === 'string' &&
    (!UNDEFINED.test(value) || value.toLowerCase() === 'undefined'),
}

/** A type, an attribute, a tag, …: any text that can be one, known or not. */
const NAME: Argument = {
  what: 'a name',
  ok: (value) =>
    typeof value === 'string' && value !== '' && !UNDEFINED.test(value),
}

/** The rest of its pattern is checked by `validate()`. */
const ID: Argument = {
  what: 'a name',
  ok: (value) => typeof value === 'string' && value !== '',
}

/**
 * One that no provider can have is never in use, and a rule that names it would
 * always pass.
 */
const PROVIDER: Argument = {
  what: 'a name as in required_providers, such as "aws"',
  ok: (value) =>
    NAME.ok(value) && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value as string),
}

const NUMBER: Argument = { what: 'a number', ok: Number.isFinite }

const VALUE_OR_NUMBER: Argument = {
  what: 'text or a number',
  ok: (value) => VALUE.ok(value) || NUMBER.ok(value),
}

/** No traffic has another one, so no rule can name it. */
const PORT: Argument = {
  what: 'a port, a whole number from 0 to 65535',
  ok: (value) =>
    Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 65535,
}

// For a parameter that takes a few texts only. If a new method has `NAME` there
// instead, neither the compiler nor the tests see it, and any text is taken.
const oneOf = (texts: readonly unknown[]): Argument => ({
  what: `one of ${texts.map((text) => JSON.stringify(text)).join(', ')}`,
  ok: (value) => texts.includes(value),
})

const DIRECTION = oneOf(['forward', 'reverse', 'both'])

const some = (one: string, of = NAME): Argument => ({ ...of, list: true, one })

const ATTRIBUTES = [some('attribute')]
const PORTS = [some('port', PORT)]
const VALUES = [NAME, some('value', VALUE)]

export type Method = Exclude<keyof RuleBuilder, 'validate'>

/** A new method of the builder does not compile until it is here. */
export const ARGUMENTS: Readonly<Record<Method, readonly Argument[]>> = {
  // With nothing, the rule is "missing .resource() or .allResources()".
  resource: [{ ...NAME, list: true }],
  allResources: [],
  id: [ID],
  environment: [NAME],
  providerAlias: [NAME],
  region: [some('region')],
  unlessTrue: [NAME],
  onViolation: [oneOf(Object.values(Effect))],
  onCouldNotEvaluate: [oneOf([Effect.Block, Effect.RequireApproval])],
  approvers: [{ ...NAME, list: true }],
  // With nothing, the rule is "missing .message()".
  message: [{ ...TEXT, ok: (value) => !value || TEXT.ok(value) }],
  rationale: [TEXT],
  // Checks its reason itself.
  couldNotEvaluateWhenLeftOut: [{ ...TEXT, ok: () => true }],
  denyIngress: PORTS,
  denyEgress: PORTS,
  mustHaveTags: [some('tag')],
  mustBeTrue: ATTRIBUTES,
  mustBeFalse: ATTRIBUTES,
  mustBeSet: ATTRIBUTES,
  denyWhenTrue: ATTRIBUTES,
  denyAcl: [some('ACL')],
  mustEqual: [NAME, VALUE],
  mustBeAtLeast: [NAME, NUMBER],
  mustBeAtMost: [NAME, NUMBER],
  denyIamWildcard: [],
  denyPublicPrincipal: [],
  requireSslOnlyPolicy: [],
  listContains: VALUES,
  listMustInclude: VALUES,
  denyValue: VALUES,
  mustBeOneOf: VALUES,
  denyPlaintextListener: [],
  denyPrivilegedContainers: [],
  denyPlaintextEnvSecrets: [],
  denyLiteral: ATTRIBUTES,
  mustHaveAssociated: [NAME, NAME],
  denyIfAssociated: [NAME, NAME],
  mustHaveBlock: [NAME],
  denyBlockPresence: [NAME],
  denyIgnoreChanges: ATTRIBUTES,
  denyProvisioner: [some('name')],
  denyInsensitiveSecretOutput: ATTRIBUTES,
  denyInsensitiveVariable: [],
  denyPlaintextLocalSecret: [],
  requireExactTerraformVersion: [],
  denyFloatingProviderVersion: [some('name', PROVIDER)],
  requireEncryptedBackend: [],
  denyLocalBackend: [],
  denyPlaintextConnectionSecret: [],
  denyFloatingModuleVersion: [],
  denyNonApprovedRegion: [some('region')],
  requireResource: [NAME],
  denyIfReachable: [
    NAME,
    // May be left out: both, then.
    { ...DIRECTION, ok: (v) => v === undefined || DIRECTION.ok(v) },
  ],
  denyIfSharedWith: [NAME, NAME],
  denyIfReachableAttr: [NAME, NAME, some('value', VALUE_OR_NUMBER)],
}

/** A wrong value, in a few words. */
export const show = (value: unknown): string => {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null || ['number', 'boolean'].includes(typeof value))
    return String(value)
  if (Array.isArray(value)) return 'a list'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

const MISSPELLED = 'Is an enum member misspelled, or no longer there?'

const wrong = (value: unknown, what: string): string => {
  if (value === undefined) return `is undefined. ${MISSPELLED}`
  const got = `(got ${show(value)})`
  if (typeof value !== 'string' || !UNDEFINED.test(value))
    return `must be ${what} ${got}`
  // Text was asked for, and it is text: the word in it is what is wrong.
  const problem = what.startsWith('text')
    ? 'has "undefined" in its text'
    : `must be ${what}`
  return `${problem} ${got}. ${MISSPELLED}`
}

/** What is wrong with the arguments `given` to `method`. */
export function argumentProblems(
  method: Method,
  given: readonly unknown[],
): string[] {
  const takes = ARGUMENTS[method]
  const last = takes.at(-1)
  const list = last?.list ? last : undefined
  const fixed = list ? takes.length - 1 : takes.length
  if (!list && given.length > fixed) {
    const most = ['no arguments', '1 argument'][fixed] ?? `${fixed} arguments`
    return [`.${method}() takes ${most} (got ${given.length})`]
  }
  if (list?.one && given.length <= fixed)
    return [`.${method}() needs at least one ${list.one}`]

  const all = list
    ? [...takes.slice(0, fixed), ...given.slice(fixed).map(() => list)]
    : takes
  return all.flatMap(({ ok, what }, i) =>
    ok(given[i])
      ? []
      : [`.${method}(): argument ${i + 1} ${wrong(given[i], what)}`],
  )
}

/** What a rule has one of: a second call replaces what the first one gave. */
const SETTINGS: readonly Method[] = [
  'resource',
  'allResources',
  'id',
  'environment',
  'providerAlias',
  'region',
  'unlessTrue',
  'onViolation',
  'onCouldNotEvaluate',
  'approvers',
  'message',
  'rationale',
]

/** What is wrong with a call of `method` after the calls `before` it. */
export function repeatProblem(
  method: Method,
  before: readonly Method[],
): string | undefined {
  if (!SETTINGS.includes(method)) return undefined
  const lost = 'only the last one would count'
  if (before.includes(method)) {
    const list = ARGUMENTS[method].at(-1)?.list
    return `.${method}() is given twice: ${lost}${list ? '. Give all of them in one call' : ''}`
  }
  return (method === 'resource' && before.includes('allResources')) ||
    (method === 'allResources' && before.includes('resource'))
    ? `.resource() and .allResources() are both given: ${lost}`
    : undefined
}
