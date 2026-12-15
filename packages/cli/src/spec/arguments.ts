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

/** Compared or printed as it is. */
const TEXT: Argument = {
  what: 'text',
  ok: (value) => typeof value === 'string',
}

/** What a misspelled member leaves in a text: `${AwsAttribute.Pasword}_id`. */
const UNDEFINED = /(?<![a-z0-9])undefined(?![a-z0-9])/i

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

const TEXT_OR_NUMBER: Argument = {
  what: 'text or a number',
  ok: (value) => TEXT.ok(value) || NUMBER.ok(value),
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
const PORTS = [some('port', NUMBER)]
const VALUES = [NAME, some('value', TEXT)]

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
  onViolation: [oneOf(Object.values(Effect))],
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
  mustEqual: [NAME, TEXT],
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
  denyIfReachableAttr: [NAME, NAME, some('value', TEXT_OR_NUMBER)],
}

/** A wrong value, in a few words. */
const show = (value: unknown): string => {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null || ['number', 'boolean'].includes(typeof value))
    return String(value)
  if (Array.isArray(value)) return 'a list'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

const MISSPELLED = 'Is an enum member misspelled, or no longer there?'

const wrong = (value: unknown, what: string): string => {
  if (value === undefined) return `is undefined. ${MISSPELLED}`
  const problem = `must be ${what} (got ${show(value)})`
  return typeof value === 'string' && UNDEFINED.test(value)
    ? `${problem}. ${MISSPELLED}`
    : problem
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
