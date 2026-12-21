/**
 * Which resources the text of a value names, and whether the value is one of
 * them for certain. `element(aws_subnet.a[*].id, 0)` is `aws_subnet.a`; a
 * conditional may be what either side of it names; `var.id` can be anything.
 *
 * Only syntax: no value is looked up here. What is not listed below can be anything,
 * and what is in it, perhaps: a form that nobody thought of is not known.
 */
import type { CodeMask } from './code-mask'
import {
  conditionalIn,
  expressionIn,
  inBrackets,
  inParentheses,
  matchBracket,
  partOf,
  partsOf,
  quotedText,
  topLevel,
} from './expression'

export interface ResourcesNamed {
  /** Those that it is, as `type.name`: one, or each one of a list. Also one of
   *  which it is another attribute, `aws_subnet.a.vpc_id`: see `attributeOf`. */
  readonly sure: ReadonlySet<string>
  /** Those that it may be. */
  readonly maybe: ReadonlySet<string>
  /** Those that are in a part of it that is not read: a text made of parts, a
   *  function that is not listed. It may be one of them, or only say something of
   *  them. */
  readonly mentioned: ReadonlySet<string>
  /** Those of which it is, or may be, another attribute, with the path of that one
   *  without its indexes, `logging.target_bucket`: undefined for more than one, and
   *  for one of another attribute. Such a one can say another resource, or the same:
   *  `aws_s3_bucket.a.bucket` is that bucket. */
  readonly attributeOf: ReadonlyMap<string, string | undefined>
  /** The texts that it can be, as they are written: `"sg-1"`. */
  readonly texts: ReadonlySet<string>
  /** Whether it may be something else, that its text does not name. */
  readonly unnamed: boolean
}

/** `maybe` can have one of `sure` here: in a list that has it in one entry, and
 *  perhaps in another one. */
interface Named extends ResourcesNamed {
  /** Whether it can be an entry that is there, with nothing in it. */
  readonly empty: boolean
  /** Whether it can be an error: a key or an index that is not there. */
  readonly fails: boolean
  /** Whether there is a map in it that was written here: a step into that can give
   *  one of its fields, and not that of each resource. */
  readonly fields: boolean
}

const NONE: ReadonlySet<string> = new Set()
const NO_ATTRIBUTES: Named['attributeOf'] = new Map()
const NOTHING: Named = {
  sure: NONE,
  maybe: NONE,
  mentioned: NONE,
  attributeOf: NO_ATTRIBUTES,
  texts: NONE,
  unnamed: false,
  empty: false,
  fails: false,
  fields: false,
}
const EMPTY: Named = { ...NOTHING, empty: true }
const UNNAMED: Named = { ...NOTHING, unnamed: true }
const textOf = (text: string): Named => ({ ...NOTHING, texts: new Set([text]) })

/** The names of the variables of a `for`, with what each is. */
type Variables = ReadonlyMap<string, Named>

/** A longer text is not read, and what is nested deeper: it would take long. */
const MOST_CHARACTERS = 50_000
const MOST_LEVELS = 50

const isLive = (text: string): boolean => /[$%]\{/.test(text)

export const resourcesNamed = (text: string): ResourcesNamed =>
  onceEach(inText(text, new Map(), 0))

function inText(text: string, variables: Variables, level: number): Named {
  if (text === '') return NOTHING
  if (text.length > MOST_CHARACTERS) return perhaps(text)
  const json = jsonIn(text)
  if (json !== undefined) return inJson(json, level + 1)
  if (!isLive(text)) return textOf(text)
  const expression = expressionIn(text)
  if (expression) return inExpression(expression, variables, level + 1)
  // More than one part: the text that it makes is no resource.
  return perhaps(text)
}

/** A list or a map that is one value has the text of its JSON. */
function jsonIn(text: string): unknown {
  if (!/^[[{]/.test(text)) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function inJson(value: unknown, level: number): Named {
  if (typeof value === 'string') return inText(value, new Map(), level)
  if (value === null) return NOTHING
  if (typeof value !== 'object') return textOf(String(value))
  if (level > MOST_LEVELS) return perhaps(JSON.stringify(value))
  return allOf(Object.values(value).map((v) => inJson(v, level + 1)))
}

/** A letter, a digit, `_` or `-`: what a name is made of. */
const IN_NAME = String.raw`[\p{ID_Continue}-]`
const NAME = String.raw`[\p{ID_Start}_]${IN_NAME}*`
/** The type and the name of a resource, as a pattern: with the flag `u`. A type
 *  has the name of its provider. */
export const RESOURCE = String.raw`[a-z][a-z\d]*_[a-z\d_]*\.${NAME}`

const FIRST_NAME = new RegExp(String.raw`\$\{\s*((${NAME})\.${NAME})`, 'u')

/** The first name in a text that is right after a `${`, and what it is a name of:
 *  `aws_vpc.a` of `aws_vpc`, `var.id` of `var`. */
export function firstNameIn(
  text: string,
): { readonly name: string; readonly of: string } | undefined {
  const [, name, of] = FIRST_NAME.exec(text) ?? []
  return name !== undefined && of !== undefined ? { name, of } : undefined
}

/** A resource, and the key of one instance of it right after that: `["x"]`, `[0]`, or
 *  `.0`. `a["id"]` is an attribute, and has nothing after it. */
const AN_INSTANCE = new RegExp(
  String.raw`(?<!${IN_NAME}|\.)(${RESOURCE})` +
    String.raw`(?:\s*\[\s*(?:(0|[1-9]\d*)|"([^"\\$%\p{Cc}]*)"(?=\s*\]\s*[.[]))\s*\]|\.(0|[1-9]\d*)(?!\d))?`,
  'gu',
)

/** The key of the instance that a text names of each resource. Undefined where it
 *  names more than one, or does not say which: `a[*]`, `a[var.k]`. */
export function instancesNamed(
  text: string,
): ReadonlyMap<string, string | undefined> {
  const keys = new Map<string, string | undefined>()
  for (const [, name, index, quoted, dotted] of text.matchAll(AN_INSTANCE)) {
    // HCL takes a letter and its accent for one letter.
    const key = index ?? quoted?.normalize('NFC') ?? dotted
    const same = !keys.has(name!) || keys.get(name!) === key
    keys.set(name!, same ? key : undefined)
  }
  return keys
}

const A_RESOURCE = new RegExp(`(?<!${IN_NAME}|\\.)${RESOURCE}`, 'gu')

/** What is not read: it can be anything, and each resource that it names. */
function perhaps(text: string): Named {
  const names = new Set(text.match(A_RESOURCE))
  return { ...UNNAMED, maybe: names, mentioned: names }
}

/** The same, of which none is certain. */
const weakened = (named: Named): Named => ({
  ...named,
  sure: NONE,
  maybe: new Set([...named.sure, ...named.maybe]),
})

/** The same, of which none is said to be perhaps what it is for certain. */
const onceEach = (named: Named): Named => ({
  ...named,
  maybe: new Set([...named.maybe].filter((name) => !named.sure.has(name))),
})

/** What a list has, of which each entry, or part of it, has one of these. */
const allOf = (parts: readonly Named[]): Named => ({
  sure: new Set(parts.flatMap((p) => [...p.sure])),
  maybe: new Set(parts.flatMap((p) => [...p.maybe])),
  ...restOf(parts),
})

/** What a value has that is one of these. */
function eitherOf(parts: readonly Named[]): Named {
  const [first, ...others] = parts
  const sure = new Set(first?.sure)
  for (const name of sure)
    if (!others.every((p) => p.sure.has(name))) sure.delete(name)
  const maybe = new Set(
    parts.flatMap((p) => [
      ...[...p.sure].filter((name) => !sure.has(name)),
      ...p.maybe,
    ]),
  )
  return { sure, maybe, ...restOf(parts) }
}

/** What none of these is, and one of them mentions. */
function onlyMentioned(parts: readonly Named[]): ReadonlySet<string> {
  const names = new Set(parts.flatMap((p) => [...p.mentioned]))
  if (names.size === 0) return NONE
  for (const { sure, maybe, mentioned } of parts)
    for (const name of [...sure, ...maybe])
      if (!mentioned.has(name)) names.delete(name)
  return names
}

const restOf = (parts: readonly Named[]): Omit<Named, 'sure' | 'maybe'> => ({
  mentioned: onlyMentioned(parts),
  attributeOf: attributesOf(parts),
  texts: new Set(parts.flatMap((p) => [...p.texts])),
  unnamed: parts.some((p) => p.unnamed),
  empty: parts.some((p) => p.empty),
  fails: parts.some((p) => p.fails),
  fields: parts.some((p) => p.fields),
})

function attributesOf(parts: readonly Named[]): Named['attributeOf'] {
  const all = new Map<string, string | undefined>()
  for (const [name, attribute] of parts.flatMap((p) => [...p.attributeOf]))
    all.set(
      name,
      all.has(name) && all.get(name) !== attribute ? undefined : attribute,
    )
  return all
}

/** One entry of a list. With one resource and nothing else in it, that one:
 *  which instance it is does not matter here. */
const oneOf = (list: Named): Named =>
  list.sure.size === 1 &&
  list.maybe.size === 0 &&
  !list.unnamed &&
  list.attributeOf.size === 0 &&
  list.texts.size === 0 &&
  !list.empty
    ? list
    : weakened(list)

const isNothing = (n: Named): boolean =>
  n.sure.size + n.maybe.size + n.texts.size === 0 && !n.unnamed && !n.empty

/** What there is by a key or an index, which may not be there. */
const orFails = (named: Named): Named => ({ ...named, fails: true })

type Read = (e: CodeMask) => Named

/** Whether an expression starts with a map that is written there. */
const isMap = ({ mask }: CodeMask): boolean => mask[0] === '{'

/** The functions that give all that their arguments have. */
const KEEP = new Set([
  'compact',
  'concat',
  'distinct',
  'flatten',
  'reverse',
  'sensitive',
  'nonsensitive',
  'setunion',
  'sort',
  'tolist',
  'tomap',
  'toset',
  'tostring',
  'values',
])

/** Those that give a part of the first one. */
const PART_OF_FIRST = new Set(['setintersection', 'setsubtract', 'slice'])

/** What a call gives, or undefined for a function that is not known here. */
function inCall(
  name: string,
  args: readonly CodeMask[],
  read: Read,
): Named | undefined {
  if (KEEP.has(name)) {
    const all = allOf(args.map(read))
    // Without the entries that are nothing, each one that there is has a name.
    return name === 'compact' ? { ...onceEach(all), empty: false } : all
  }
  // Of two entries with one key, the last one.
  if (name === 'merge') return weakened(allOf(args.map(read)))
  const [first, second, ...more] = args
  if (!first) return undefined
  if (PART_OF_FIRST.has(name)) return weakened(read(first))
  switch (name) {
    case 'one':
    case 'element':
      return oneOf(read(first))
    case 'lookup': {
      // `lookup(m, "k")` is `m["k"]`. A key that is not written here is taken for
      // that of an instance, as in `m[var.k]`.
      const key = { names: [second && quotedText(second.code)], hasAll: false }
      const ofMap = isMap(first) && inBrackets(first.mask)
      const found = afterSteps(read(first), key, ofMap)
      return more.length === 0
        ? orFails(found)
        : eitherOf([found, read(more[0]!)])
    }
    case 'join': {
      // `join("", x[*].id)`: x, if there is one of it. `join("", concat(x[*].id,
      // y[*].id))`: the one that there is. What else it joins is another text.
      if (!second) return undefined
      const list = read(second)
      const between = quotedText(first.code) !== ''
      const one = between ? weakened(list) : oneOf(list)
      const several = list.empty || one.maybe.size > 1
      return list.texts.size > 0 || (between && several)
        ? { ...one, texts: NONE, unnamed: true }
        : one
    }
    case 'try':
    case 'coalesce':
    case 'coalescelist': {
      const given = args.map(read)
      const something = given.filter((n) => !isNothing(n))
      // `try` stops at the first that is no error, also if it is nothing. An
      // instance that is not there is an error too, but then it is no question.
      return something.length === 1 &&
        (name !== 'try' || (something[0] === given[0] && !given[0]!.fails))
        ? something[0]
        : eitherOf(given)
    }
    default:
      return undefined
  }
}

const CALL = /^([a-z_][a-z0-9_]*)\s*\(/
const REFERENCE = new RegExp(`^${RESOURCE}`, 'u')
const VARIABLE = new RegExp(`^${NAME}`, 'u')
const STEP = new RegExp(String.raw`\s*\.\s*(${NAME}|\*|\d+)`, 'uy')
const SCALAR = /^(?:true|false|-?\d[\d.eE+-]*)$/

/** The attributes that say which resource it is, and no other one. */
const IS_THE_RESOURCE =
  /^(?:(?:qualified_)?arn|bucket_(?:regional_)?domain_name|dns_name|email|id|identifier|key_id|name|primary_network_interface_id|self_link)$/

/** The steps after a value: `.id`, `["id"]`, `[0]`, `[*]`. */
interface Steps {
  /** The name that each has, but for `[*]`: undefined for an index. */
  readonly names: readonly (string | undefined)[]
  readonly hasAll: boolean
}

/** The steps from `start` on, if there is nothing after them. */
function stepsFrom({ code, mask }: CodeMask, start: number): Steps | undefined {
  let at = start
  let hasAll = false
  const names: (string | undefined)[] = []
  let wasIndex = false
  while (at < mask.length) {
    if (mask[at] !== '[') {
      STEP.lastIndex = at
      const step = STEP.exec(mask)?.[1]
      if (step === undefined) return undefined
      at = STEP.lastIndex
      if (step === '*') hasAll = true
      else names.push(/^\d/.test(step) ? undefined : step)
      wasIndex = false
      continue
    }
    const end = matchBracket(mask, at)
    if (end === -1) return undefined
    const index = code.slice(at + 1, end).trim()
    at = end + 1
    if (index === '*') hasAll = true
    // After an index, what is in brackets is taken for an attribute.
    else names.push(quotedText(index) ?? (wasIndex ? index : undefined))
    wasIndex = index !== '*'
  }
  // The key of an instance is the first step, with an attribute after it.
  if (mask[start] === '[' && names.slice(1).some((n) => n !== undefined))
    names[0] = undefined
  return { names, hasAll }
}

/** What the steps after a value give. The first one into a map is a key of it. A
 *  key that is not known to be one is taken for an attribute: so what a map that is
 *  written there has in it is not known. */
function afterSteps(
  value: Named,
  { names, hasAll }: Steps,
  ofMap = false,
): Named {
  if (names.length === 0) return value
  // One of a list, or a field of a map. An index is of one also beside a `[*]`.
  const isAll = hasAll && !value.fields && !names.includes(undefined)
  const one = isAll ? value : oneOf(value)
  const attributes = ofMap ? names.slice(1) : names
  if (attributes.every((n) => n === undefined || IS_THE_RESOURCE.test(n)))
    return one
  const path = attributes.filter((n) => n !== undefined).join('.')
  const attributeOf = new Map(
    [...one.sure, ...one.maybe].map((name) => [
      name,
      one.attributeOf.has(name) ? undefined : path,
    ]),
  )
  const unnamed = one.unnamed || one.fields || attributeOf.size === 0
  return { ...one, attributeOf, unnamed }
}

function inExpression(e: CodeMask, variables: Variables, level: number): Named {
  const { code, mask } = e
  if (code === 'null') return NOTHING
  if (SCALAR.test(code)) return textOf(code)
  if (level > MOST_LEVELS) return perhaps(code)
  const read: Read = (part) => inExpression(part, variables, level + 1)
  if (inParentheses(mask)) return read(partOf(e, 1, -1))
  const text = quotedText(code)
  // What an escape stands for is not worked out: `"\u0061"` is `a`.
  if (text?.includes('\\')) return perhaps(text)
  if (text !== undefined) return inText(text, variables, level)
  const choice = conditionalIn(e)
  if (choice) return eitherOf([read(choice.yes), read(choice.no)])

  // A reference, or the variable of a `for`.
  const variable = VARIABLE.exec(mask)?.[0]
  const held = variable === undefined ? undefined : variables.get(variable)
  const ofHeld = held && stepsFrom(e, variable!.length)
  if (ofHeld) return afterVariable(held, ofHeld)
  const name = REFERENCE.exec(mask)?.[0]
  const ofName = name === undefined ? undefined : stepsFrom(e, name.length)
  if (ofName) return afterSteps({ ...NOTHING, sure: new Set([name!]) }, ofName)

  // A list, a map, a call, or what is in parentheses, and the steps after it.
  const call = CALL.exec(mask)
  const open = call ? call[0].length - 1 : 0
  const close = /[([{]/.test(mask[open] ?? '') ? matchBracket(mask, open) : -1
  const steps = close === -1 ? undefined : stepsFrom(e, close + 1)
  if (!steps) return perhaps(code)
  const inner = partOf(e, open + 1, close)
  const all = call
    ? inCall(call[1]!, argumentsOf(inner), read)
    : mask[0] === '('
      ? read(inner)
      : listOrMap(inner, isMap(e), variables, level)
  if (!all) return perhaps(code)
  const found = afterSteps(all, steps, isMap(e))
  return steps.names.length > 0 ? orFails(found) : found
}

/** The same for the variable of a `for`: it stands for each entry in turn, so
 *  what it gives of them is of all. */
function afterVariable(each: Named, { names }: Steps): Named {
  const found = afterSteps(each, { names, hasAll: true })
  return each.fields || names.includes(undefined) ? orFails(found) : found
}

/** What a list or a map has that is written here. */
function listOrMap(
  inner: CodeMask,
  ofMap: boolean,
  variables: Variables,
  level: number,
): Named {
  const all =
    inFor(inner, variables, level) ??
    allOf(
      entriesOf(inner, ofMap)
        .map((entry) => inExpression(entry, variables, level + 1))
        .map(anEntry),
    )
  return ofMap ? { ...all, fields: true } : all
}

const anEntry = (n: Named): Named => (isNothing(n) ? EMPTY : n)

/** The parts between the commas, without what is after the last one. */
const argumentsOf = (e: CodeMask): CodeMask[] =>
  partsOf(e, ',').filter((part) => part.code !== '')

/** What the entries of a list or a map are, without the keys of a map. */
function entriesOf(e: CodeMask, ofMap: boolean): CodeMask[] {
  if (!ofMap) return argumentsOf(e)
  const top = topLevel(e.mask)
  const entries: CodeMask[] = []
  let from = 0
  for (let at = 0; at <= top.length; at++) {
    if (at < top.length && top[at] !== ',' && top[at] !== '\n') continue
    const entry = partOf(e, from, at)
    from = at + 1
    if (entry.code === '') continue
    const sign = topLevel(entry.mask).search(/[=:]/)
    entries.push(sign === -1 ? entry : partOf(entry, sign + 1))
  }
  return entries
}

const FOR = new RegExp(
  String.raw`^for\s+(?:(${NAME})\s*,\s*)?(${NAME})\s+in(?!${IN_NAME})`,
  'u',
)

/** What the `for` expression in the brackets of a list or a map gives, or
 *  undefined if it is none. */
function inFor(
  e: CodeMask,
  variables: Variables,
  level: number,
): Named | undefined {
  const start = FOR.exec(e.mask)
  if (!start) return undefined
  const [head, key, value] = start
  const top = topLevel(e.mask)
  const colon = top.indexOf(':', head.length)
  // With a conditional there may be nothing to go over.
  if (colon === -1 || e.mask.slice(0, colon).includes('?'))
    return perhaps(e.code)
  const over = inExpression(partOf(e, head.length, colon), variables, level + 1)
  const filter = top.slice(colon).search(/\sif\s/)
  const arrow = top.indexOf('=>', colon)
  const given = partOf(
    e,
    arrow === -1 ? colon + 1 : arrow + 2,
    filter === -1 ? undefined : colon + filter,
  )
  const inside = new Map(variables).set(value!, over)
  if (key !== undefined) inside.set(key, UNNAMED)
  // `x...` puts all that has one key in a list.
  const each = anEntry(
    inExpression(
      given.mask.endsWith('...') ? partOf(given, 0, -3) : given,
      inside,
      level + 1,
    ),
  )
  // It has an entry if there is one to go over: a resource, and for each of those
  // that it gives. A list that a resource has in an attribute may be empty.
  const isOfAll =
    over.attributeOf.size === 0 &&
    [...each.sure].every((name) => over.sure.has(name))
  return filter === -1 && isOfAll ? each : weakened(each)
}
