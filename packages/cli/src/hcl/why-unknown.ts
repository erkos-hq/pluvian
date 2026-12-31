/**
 * Why a value is not known, in words for the finding that could not be
 * evaluated, and why a `dynamic` block makes no block, for a violation. They name
 * the references in an expression and never show the text of it: that can be a
 * secret, and the logs of CI are often public. So a name in an expression is only
 * shown if something with that name is declared, or if it is `each.key`,
 * `each.value` or `count.index`. The one text that is shown is a condition with
 * nothing in it but such names, signs and empty values (`sayCondition`).
 *
 * In a module, a text can be the caller's, who has other variables of the same
 * names (`isOwn`). Of such a text, only its names are said.
 */
import { expressionIn, matchBracket, splitText, withTexts } from './expression'
import type { Scope, TagKeys, TagsRead } from './normalize'
import {
  isDeclared,
  RESERVED_UNKNOWN_VARIABLE,
  ROOT_SCOPE,
  SOLE_SCOPE_REF,
} from './unwritten'

/** Scope key: what a folder declares and `DECLARED` does not have, as one set:
 *  `var.x`, `module.x`, and the data sources of `check` blocks. */
export const NAMES = 'pluvian:names'

/**
 * Scope key: set for a root in which pluvian has read every declaration. Only
 * there is a name that it did not find a wrong one.
 */
export const ALL_READ = 'pluvian:all-read'

/** Scope key: set for a folder with files that OpenTofu reads and pluvian does not
 *  (`hasTofuFiles`), and for each module that it calls. They can give a variable or
 *  a local another value, and a module gets its values from there. */
export const NOT_ALL_READ = 'pluvian:not-all-read'

/** What was worked out for each text of a folder: a thousand resources can share
 *  one that is long, or that names other long ones. */
export interface Said {
  readonly why: Map<string, Why>
  /** The arguments of a text that is a `merge`, or null for another. */
  readonly merged: Map<string, readonly string[] | null>
  /** Whether each key of an argument of a `merge` is known. */
  readonly keysKnown: Map<string, boolean>
  /** What a text of tags says of the environment (`tagsRead`). */
  readonly tagsOfText: Map<string, TagsRead>
  /** The same for a variable or a local, by the depth left and its name. */
  readonly tagsOfName: Map<string, TagsRead>
  /** The keys of the default tags that a name holds, by the same. */
  readonly keysOfName: Map<string, TagKeys>
}

export const nothingSaid = (): Said => ({
  why: new Map(),
  merged: new Map(),
  keysKnown: new Map(),
  tagsOfText: new Map(),
  tagsOfName: new Map(),
  keysOfName: new Map(),
})

/**
 * Scope key: the `Said` of a folder. `buildScope` puts one here, so the copies of a
 * scope made per `count`/`for_each` instance share it: they differ only in
 * `each.*`/`count.index`, whose values are never said. A copy that differs in a
 * variable needs its own.
 */
export const SAID = 'pluvian:said'

export function saidIn(scope: Scope): Said {
  const said = (scope.get(SAID) as Said | undefined) ?? nothingSaid()
  scope.set(SAID, said)
  return said
}

/** A longer text is not read: it would take long, only for a few names. */
export const MAX_TEXT = 10_000

const isLive = (v: unknown): v is string =>
  typeof v === 'string' && (v.includes('${') || v.includes('%{'))

interface Reference {
  readonly root: string
  /** What is declared: `var.x`, `aws_vpc.main`, `data.aws_vpc.main`. */
  readonly key: string
  /** All of it up to an index, which can hold a text: `aws_vpc.main.id`. */
  readonly name: string
}

// `data` and `resource` can also be the names of iterators: `data.value`.
const NAMED =
  /^(?:resource\.(?!(?:key|value)\b))?((data\.(?!(?:key|value)\b)[A-Za-z_][\w-]*|[A-Za-z_][\w-]*)\.[A-Za-z_][\w-]*)((?:\.[A-Za-z_][\w-]*)*)/
const STEP = /\.(?:[\w-]+|\*)/y

/**
 * The reference that a value is, if it is one and nothing more. Of any root and
 * with any steps after its name, which is more than the `SOLE_REF` that the
 * resolver can follow.
 */
function referenceIn(text: string): Reference | undefined {
  if (text.length > MAX_TEXT) return undefined
  const mask = expressionIn(text)?.mask
  const named = mask === undefined ? null : NAMED.exec(mask)
  if (mask === undefined || !named) return undefined
  for (let at = named[0].length; at < mask.length;) {
    STEP.lastIndex = at
    const end = mask[at] === '[' ? matchBracket(mask, at) + 1 : 0
    if (end > 0) at = end
    else if (STEP.test(mask)) at = STEP.lastIndex
    else return undefined
  }
  const [, key = '', root = '', more = ''] = named
  return { root: root.replace(/\..*/, ''), key, name: key + more }
}

/** What Terraform and OpenTofu give without a declaration, and `ephemeral`, whose
 *  declarations pluvian does not read. */
const NOT_DECLARED = new Set(
  'each count path self terraform tofu ephemeral'.split(' '),
)

/** Whether it may be right without a declaration that pluvian reads: `each.key`,
 *  or the iterator of a `dynamic` block, such as `ingress.value`. */
const needsNone = ({ root, key }: Reference): boolean =>
  NOT_DECLARED.has(root) || /\.(?:key|value)$/.test(key)

function declares(scope: Scope, key: string): boolean {
  const names = scope.get(NAMES)
  return (
    scope.has(key) ||
    isDeclared(scope, key) ||
    (names instanceof Set && names.has(key))
  )
}

/** Whether a text is certain to be of the folder that `scope` is of. */
const isOwn = (text: string, scope: Scope): boolean =>
  scope.has(ROOT_SCOPE) || SOLE_SCOPE_REF.test(text)

const MAX_NAME = 200
const short = (name: string): string =>
  name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name

/** What the call of a module gives a variable, if it has a `${…}` to work out.
 *  The default of one can only have an escaped one: `$${…}`. */
const GIVEN = /(?<!\$)\$\{|(?<!%)%\{/

/** Why a value is not known that the call of a module gives as an expression. */
export const GIVEN_BY_CALL =
  'the call of this module gives a value that pluvian does not know'

export const NOT_WORKED_OUT = 'an expression that pluvian does not work out'

function sayReference(ref: Reference, scope: Scope, own: boolean): string {
  const { root, key, name } = ref
  const notKnown = `pluvian does not know the value of ${short(name)}`
  // Nothing calls a root: there it stands for what the parser did not work out.
  if (key === `var.${RESERVED_UNKNOWN_VARIABLE}`)
    return scope.has(ROOT_SCOPE) ? NOT_WORKED_OUT : GIVEN_BY_CALL
  if (!declares(scope, key))
    return scope.has(ALL_READ) && !needsNone(ref)
      ? `${short(key)} is not declared in this folder`
      : notKnown
  if (root !== 'var' || !own) return notKnown
  if (!scope.has(key)) return `${short(key)} has no value in the project`
  const held = scope.get(key)
  if (held === null) return `${short(key)} is null in the project`
  return !scope.has(ROOT_SCOPE) &&
    typeof held === 'string' &&
    held.length <= MAX_TEXT &&
    GIVEN.test(held)
    ? `the call of this module gives ${short(key)} no value that pluvian knows`
    : notKnown
}

const ANY_NAME =
  /(?<![\w.-])(?:resource\.)?((?:data\.[A-Za-z_][\w-]*|[A-Za-z_][\w-]*)\.[A-Za-z_][\w-]*)/g

/** The names `a.b` in the code of a text: not in a comment, nor in a text in it
 *  that is outside of a `${…}`, as what is in an escaped one, `$${…}`. */
function* namesIn(text: string): Generator<string> {
  const read = expressionIn(text)
  if (!read) {
    const parts = splitText(text.replaceAll('$${', ''))
    for (const part of parts?.live ?? []) yield* namesIn(part)
    return
  }
  const code = withTexts({ code: read.mask, mask: read.mask }, () => '')
  for (const [, name = ''] of code.matchAll(ANY_NAME)) yield name
  const texts: string[] = []
  withTexts(read, (t) => {
    if (t.includes('${')) texts.push(t)
    return ''
  })
  for (const t of texts) yield* namesIn(t)
}

const MAX_NAMES = 3

/** The names in the code of a text that a reason can show, as one text. */
function namesShown(text: string, scope: Scope): string | undefined {
  const names = new Set<string>()
  if (text.length <= MAX_TEXT)
    for (const name of namesIn(text))
      if (/^(?:each\.(?:key|value)|count\.index)$/.test(name)) names.add(name)
      else if (declares(scope, name)) names.add(name)
  if (names.size === 0) return undefined
  const shown = [...names].slice(0, MAX_NAMES).map(short)
  if (names.size > MAX_NAMES) shown.push(`${names.size - MAX_NAMES} more`)
  const last = shown.pop()
  return `${shown.length > 0 ? `${shown.join(', ')} and ` : ''}${last}`
}

function sayExpression(text: string, scope: Scope): string {
  const names = namesShown(text, scope)
  return names ? `${NOT_WORKED_OUT}, with ${names}` : NOT_WORKED_OUT
}

/** The longest condition that a reason shows as it is written. */
const LONGEST_CONDITION = 80

/** What has no secret in it: the names, the signs and the empty values. */
const PLAIN_CODE =
  /(?<![\w.-])(?:var|local)\.[\w-]+|(?<![\w.-])(?:null|true|false|length|0)(?![\w.-])|""|[()!=<>&|\s]/g

/**
 * That a condition is known to hold, or not to: `var.on is false`. A text or a
 * number in it can be a secret, and so can a name that is not declared. Then only
 * the other names are said.
 */
export function sayCondition(
  code: string,
  answer: boolean,
  scope: Scope,
): string {
  const isShort = code.length <= LONGEST_CONDITION
  if (isShort && code.replace(PLAIN_CODE, '') === '') {
    const names = [...code.matchAll(ANY_NAME)].map(([, name = '']) => name)
    if (names.every((name) => declares(scope, name)))
      return `${code.replace(/\s+/g, ' ')} is ${answer}`
  }
  const names = namesShown(`\${${code}}`, scope)
  return `its condition${names ? ` on ${names}` : ''} is ${answer}`
}

/** A longer row of locals is not followed to its end: many values can share it. */
const MAX_LOCALS = 20

/**
 * What a local stands for, if a value is only that, through other locals too; and
 * the words that say so. For locals that go in a circle, the text as it is.
 */
function behindLocals(
  raw: string,
  scope: Scope,
): { text: string; through: string } {
  const seen = new Set<string>()
  let text = raw
  let through = ''
  if (!isOwn(raw, scope)) return { text, through }
  while (seen.size < MAX_LOCALS) {
    const ref = referenceIn(text)
    if (ref?.root !== 'local' || ref.name !== ref.key) break
    const held = scope.get(ref.key)
    if (!isLive(held)) break
    if (seen.has(ref.key)) return { text: raw, through: '' }
    seen.add(ref.key)
    through ||= ` (through ${short(ref.key)})`
    text = held
  }
  return { text, through }
}

/** Why a value is not known. */
export interface Why {
  readonly why: string
  /** Which local it is said of, and what that stands for. Without one, the text
   *  of the value. */
  readonly through: string
  readonly text: string
}

/** Why `raw`, as it is written, has no value that is known in `scope`. */
export function whyOfText(raw: unknown, scope: Scope): Why | undefined {
  if (!isLive(raw)) return undefined
  const said = saidIn(scope).why
  const had = said.get(raw)
  if (had) return had
  const { text, through } = behindLocals(raw, scope)
  const ref = referenceIn(text)
  const why = ref
    ? sayReference(ref, scope, isOwn(raw, scope))
    : sayExpression(text, scope)
  const now = { why, through, text }
  said.set(raw, now)
  return now
}

export function whyUnknown(raw: unknown, scope: Scope): string | undefined {
  const answer = whyOfText(raw, scope)
  return answer && answer.why + answer.through
}

const MAX_REASONS = 5

/** Several of them as one text, each once. `undefined` if there is none. */
export function joinReasons(
  reasons: Iterable<string | undefined>,
): string | undefined {
  const all = [...new Set(reasons)].filter((r) => r !== undefined)
  if (all.length === 0) return undefined
  const more = all.length - MAX_REASONS
  return (
    all.slice(0, MAX_REASONS).join('; ') +
    (more > 0 ? `; and ${more} more` : '')
  )
}
