/**
 * Which attributes of resources a value shows to whoever reads it, for the rule
 * on outputs: `try(aws_db_instance.a[0].password, "")` shows a password, and
 * `length(aws_db_instance.a) > 0 ? 1 : 0` shows none.
 *
 * Only syntax, but for a local and a variable, which stand for what they hold.
 * What is not known is said to be shown perhaps, and never left out: a function
 * that is not listed below can give all that is in its arguments.
 *
 * `resources-named.ts` reads the same expressions for which resource a value is.
 * There a condition says nothing and the attribute hardly matters. Here it is the
 * attribute that matters, also in a condition.
 */
import { codeInTemplate, type CodeMask } from './code-mask'
import {
  argumentsOf,
  conditionalIn,
  endOfText,
  entriesOf,
  forIn,
  type ForParts,
  IN_NAME,
  jsonIn,
  matchBracket,
  NAME,
  partOf,
  quotedText,
  readCode,
} from './expression'

export interface Shown {
  /** `aws_db_instance`, `data.aws_secretsmanager_secret_version`, `module`. */
  readonly type: string
  /** Undefined for the whole of the resource, with each attribute that it has. */
  readonly attribute: string | undefined
  /** `plain`: the value is this attribute, of one instance or of each.
   *  `unmarked`: it is that in a `nonsensitive()`.
   *  `part`: a larger value has it, or may have it, or is worked out with it. */
  readonly how: 'plain' | 'unmarked' | 'part'
}

/** What the locals and variables hold that a value can name (`local.x`), and
 *  `INSTANCES`: a `Scope`. */
type Names = ReadonlyMap<string, unknown>

/** Scope key: the resources and data sources with a `for_each` (`key`) or a `count`
 *  (`index`), by their address: a map. */
export const INSTANCES = 'pluvian:instances'

/** Of what all of a resource is: `key` and `index` as in `INSTANCES`, `one` for one
 *  instance, and `unknown` for any of these, in a text that the call of a module
 *  gives. An index into one instance gives any of its attributes. */
type Many = 'key' | 'index' | 'one' | 'unknown'

interface Item extends Shown {
  /** For the whole of a resource: how many lists it is in, and how many maps, whose
   *  keys come before its attributes. `maps` is `Infinity` if that is not known. */
  readonly lists: number
  readonly maps: number
  /** What a step after it picks: an instance, or an attribute. */
  readonly many: Many
}

interface Value {
  readonly items: readonly Item[]
  /** What is in it, if it is a list or a map that is written here. */
  readonly entries?: readonly Value[]
  /** The same by its key, for a map of which each key is known. */
  readonly fields?: ReadonlyMap<string, Value>
}

const NOTHING: Value = { items: [] }

interface Reader {
  /** What the variables of each `for` around are. */
  readonly variables: ReadonlyMap<string, Value>
  /** What the locals and variables are that the value names. */
  readonly held: ReadonlyMap<string, Value>
  /** The resources with instances (`INSTANCES`); undefined where it is not known. */
  readonly instances: ReadonlyMap<string, 'key' | 'index'> | undefined
  readonly level: number
}

/** A longer text is not read, and what is nested deeper: it would take long. */
const MOST_CHARACTERS = 50_000
const MOST_LEVELS = 50
const MOST_AROUND = 10
const NUMBER = /^\d+$/

/** The attribute in a key, apart from the whole, also where its name is empty. */
const attributeIn = (attribute: string | undefined): string =>
  attribute === undefined ? '*' : `.${attribute}`

/** The same with each item once. */
function once(items: readonly Item[]): readonly Item[] {
  const byAll = new Map<string, Item>()
  for (const item of items) {
    const { type, attribute, how, lists, maps, many } = item
    const key = `${type} ${how} ${lists} ${maps} ${many} ${attributeIn(attribute)}`
    byAll.set(key, item)
  }
  return [...byAll.values()]
}

/** What a larger value has that is made of these. */
const partsOfOne = (values: readonly Value[]): Value => ({
  items: once(
    values.flatMap(({ items }) =>
      items.map((item) => ({ ...item, how: 'part' as const })),
    ),
  ),
})

/** What a number or an answer has that is worked out with these. The whole of a
 *  resource can only be counted, or compared. */
const answerOf = (values: readonly Value[]): Value => ({
  items: partsOfOne(values).items.filter((i) => i.attribute !== undefined),
})

/** What a text has that is made of these. Only a function can make a text of the
 *  whole of a resource, and then it is not known what it is. */
const textOf = (values: readonly Value[]): Value => ({
  items: partsOfOne(values).items.filter(
    (i) => i.attribute !== undefined || i.maps === Infinity,
  ),
})

/** What is in as many more lists and maps (each caller has made it a part of a
 *  larger value). Beyond `MOST_AROUND` lists, or `MOST_AROUND` maps, around a
 *  resource, it is not known what a step picks out of it: so many are never
 *  written, and each count would be kept apart. */
const inside = ({ items }: Value, lists: number, maps: number): Value => ({
  items: items.map((item) => {
    const around = { lists: item.lists + lists, maps: item.maps + maps }
    return around.lists > MOST_AROUND || around.maps > MOST_AROUND
      ? { ...item, lists: 0, maps: Infinity }
      : { ...item, ...around }
  }),
})

const listOf = (entries: readonly Value[]): Value => ({
  ...inside(partsOfOne(entries), 1, 0),
  entries,
})
const mapOf = (entries: readonly Value[]): Value => ({
  ...inside(partsOfOne(entries), 0, 1),
  entries,
})

/** `.a`, `["a"]` (`quoted`), undefined for `[0]` and `[var.k]`, which one it is
 *  is not known, and `EACH` for `[*]`. */
type Step =
  { readonly name: string; readonly quoted: boolean } | undefined | typeof EACH
const EACH = '[*]'

/** What is at a step into a value. */
function at(value: Value, step: Step): Value {
  if (step === EACH && value.entries && !value.fields) return value
  if (typeof step === 'object' && value.fields)
    return value.fields.get(step.name) ?? NOTHING
  if (!step && value.entries) return partsOfOne(value.entries)
  return { items: value.items.flatMap((item) => within(item, step)) }
}

/** What a step picks out of the whole of a resource, or out of one of its
 *  attributes, which it does not go into. */
function within(item: Item, step: Step): readonly Item[] {
  const { lists, maps, many } = item
  if (item.attribute !== undefined) return [item]
  // A list of all that there is, of one, or of a map.
  if (step === EACH)
    return lists > 0 || (maps === 0 && many === 'index')
      ? [item]
      : [{ ...item, lists: lists + 1 }]
  if (!step) {
    if (lists > 0) return [{ ...item, lists: lists - 1 }]
    if (maps > 0) return [{ ...item, maps: maps - 1 }]
    // An instance, or any of the attributes of one, which is not known to be the
    // attribute that a step after it names.
    const instance: Item = { ...item, many: 'one' }
    const any: Item = { ...instance, how: 'part', maps: Infinity }
    if (many === 'one') return [any]
    return many === 'unknown' ? [instance, any] : [instance]
  }
  // A whole of which it is not known what it is: the key of a map, or the attribute.
  if (maps === Infinity) return [item, { ...item, attribute: step.name }]
  if (maps > 0) return [{ ...item, maps: maps - 1 }]
  // An instance by its key, or by its index in quotes.
  if (many === 'key' || (many === 'index' && NUMBER.test(step.name)))
    return [{ ...item, many: 'one' }]
  const attribute: Item = { ...item, attribute: step.name }
  // Or the key of an instance.
  return many === 'unknown'
    ? [attribute, { ...item, how: 'part', many: 'one' }]
    : [attribute]
}

/** The functions that give no more than what their arguments have, in as many
 *  maps as it is there. */
const KEEP = new Set([
  'coalesce',
  'coalescelist',
  'compact',
  'concat',
  'distinct',
  'merge',
  'reverse',
  'sensitive',
  'setintersection',
  'setsubtract',
  'setunion',
  'slice',
  'sort',
  'tolist',
  'tomap',
  'toset',
  'tostring',
  'try',
])

/** Those that say something of a value, and give nothing that is in it. */
const SAYS = new Set(['can', 'contains', 'keys', 'length'])

/** What is in a list that `flatten` gives: each that is in lists, and each instance
 *  of all of a resource with a `count`. */
function flattened(item: Item): Item {
  if (item.attribute !== undefined) return item
  const many = item.many === 'index' ? 'one' : item.many
  // Lists in a map are not taken apart, and it is not known which is in which.
  return item.maps > 0
    ? { ...item, maps: Infinity }
    : { ...item, lists: 1, many }
}

/** What a call gives. */
function inCall(name: string, args: readonly CodeMask[], r: Reader): Value {
  const given = args.map((arg) =>
    inExpression(arg.mask.endsWith('...') ? partOf(arg, 0, -3) : arg, r),
  )
  const [first = NOTHING, ...others] = given
  if (name === 'issensitive') return NOTHING
  if (name === 'nonsensitive')
    return {
      items: first.items.map((item) =>
        item.how === 'plain' ? { ...item, how: 'unmarked' } : item,
      ),
    }
  if (SAYS.has(name)) return answerOf(given)
  if (KEEP.has(name)) return partsOfOne(given)
  switch (name) {
    case 'element':
    case 'one':
      return partsOfOne([at(first, undefined)])
    case 'values':
      return listOf([at(first, undefined)])
    case 'flatten':
      return { items: partsOfOne(given).items.map(flattened) }
    case 'lookup': {
      const key = args[1] && quotedText(args[1].code)
      const step = key === undefined ? undefined : { name: key, quoted: true }
      return partsOfOne([at(first, step), ...others.slice(1)])
    }
    default:
      return inside(partsOfOne(given), 0, Infinity)
  }
}

const HEREDOC = new RegExp(
  String.raw`<<-?(${NAME})[^\n]*\n([^]*?)(?<!${IN_NAME})\1(?!${IN_NAME})`,
  'uy',
)
/** A name with what is in front of it: `provider::aws::f`. */
const HEAD = new RegExp(String.raw`(?:${NAME}\s*::\s*)*${NAME}`, 'uy')
const OPEN = /\s*\(/y
const STEP = new RegExp(String.raw`\s*\.\s*(${NAME}|\*|\d+)`, 'uy')
const INDEX = /\s*\[/y

/** Where the first match is that starts at `from`, and what it has in it. */
function matchAt(
  pattern: RegExp,
  text: string,
  from: number,
): RegExpExecArray | null {
  pattern.lastIndex = from
  return pattern.exec(text)
}

/** The steps from `from` on, and where they end. */
function stepsFrom({ code, mask }: CodeMask, from: number): [Step[], number] {
  const steps: Step[] = []
  let end = from
  for (;;) {
    const name = matchAt(STEP, mask, end)
    const index = name ? null : matchAt(INDEX, mask, end)
    if (name) {
      end += name[0].length
      const step = name[1]!
      steps.push(
        /^\d/.test(step)
          ? undefined
          : step === '*'
            ? EACH
            : { name: step, quoted: false },
      )
      continue
    }
    const close = index && matchBracket(mask, end + index[0].length - 1)
    if (!close || close === -1) return [steps, end]
    const inner = code.slice(end + index[0].length, close).trim()
    end = close + 1
    const key = quotedText(inner)
    steps.push(
      key !== undefined
        ? { name: key, quoted: true }
        : inner === '*'
          ? EACH
          : undefined,
    )
  }
}

/** What the reference is that starts with `root`. */
function reference(root: string, steps: readonly Step[], r: Reader): Value {
  const variable = r.variables.get(root)
  if (variable) return steps.reduce(at, variable)
  const [first, second, ...more] = steps
  if (typeof first !== 'object' || first.quoted) return NOTHING
  const isHeld = root === 'local' || root === 'var'
  const held = isHeld ? r.held.get(`${root}.${first.name}`) : undefined
  if (held && held.items.length > 0) return steps.slice(1).reduce(at, held)
  if (isHeld && typeof second !== 'object') return NOTHING
  const ofType = root === 'data' || root === 'ephemeral'
  // The name of a data source is a name too, and the type is not one of a resource.
  const named = ofType ? second : first
  if (typeof named !== 'object' || named.quoted) return NOTHING
  const after = ofType ? more : steps.slice(1)
  const type = ofType ? `${root}.${first.name}` : root
  const name = named.name
  const whole: Item = {
    ...{ type, attribute: undefined, how: 'plain' },
    ...{ lists: 0, maps: 0, many: manyOf(`${type}.${name}`, after, r) },
  }
  return after.reduce(at, { items: [whole] })
}

/** What a step right after the name of a resource picks: the `after` steps. */
function manyOf(address: string, after: readonly Step[], r: Reader): Many {
  const [step] = after
  const declared = r.instances ? (r.instances.get(address) ?? 'one') : 'unknown'
  // There, a number or an expression in brackets picks an instance, and a name is an
  // attribute. A text in brackets is the attribute of a resource without instances,
  // and else the key of one, as it most often is where that is not known.
  if (after.length > 0 && step !== EACH) {
    if (step === undefined || (step.quoted && NUMBER.test(step.name)))
      return 'index'
    return !step.quoted || declared === 'one' ? 'one' : 'key'
  }
  return declared
}

/** A key that is a name, and one that is that or a text with nothing to work out. */
const IS_NAME = new RegExp(`^${NAME}$`, 'u')
const IS_KEY = /^"?[^"$%()\\]*"?$/

/** A map, or what a `for` gives, with what else it is worked out with. */
const withKeys = (map: Value, keys: readonly Value[]): Value => ({
  ...map,
  items: once([...map.items, ...textOf(keys).items]),
})

/** What is in the brackets of a list or a map. */
function inList(inner: CodeMask, ofMap: boolean, r: Reader): Value {
  const parts = forIn(inner)
  if (parts) return inFor(parts, ofMap, r)
  if (!ofMap) return listOf(argumentsOf(inner).map((e) => inExpression(e, r)))
  const entries = entriesOf(inner)
  const fields = new Map<string, Value>()
  const keys: Value[] = []
  for (const { key, gives } of entries) {
    // A name is the key itself, as a text is that has no `${…}` in it.
    const name = key && (quotedText(key.code) ?? key.code)
    if (key && !IS_NAME.test(key.code)) keys.push(inExpression(key, r))
    fields.set(name ?? '', inExpression(gives, r))
  }
  const map = mapOf([...fields.values()])
  const areKnown = entries.every(({ key }) => key && IS_KEY.test(key.code))
  return areKnown ? { ...map, fields } : withKeys(map, keys)
}

/** What a `for` gives. */
function inFor(parts: ForParts, ofMap: boolean, r: Reader): Value {
  const over = inExpression(parts.over, r)
  const reader: Reader = { ...r, variables: withVariables(r, parts, over) }
  const each = inExpression(parts.gives, reader)
  const key = parts.givesKey ? [inExpression(parts.givesKey, reader)] : []
  const filter = parts.filter ? [inExpression(parts.filter, reader)] : []
  const given = withKeys(ofMap ? mapOf([each]) : listOf([each]), key)
  return { ...given, items: once([...given.items, ...answerOf(filter).items]) }
}

/** The variables in a `for`: the value is any entry of what it goes over. */
const withVariables = (
  { variables }: Reader,
  names: { readonly key: string | undefined; readonly value: string },
  over: Value,
): Reader['variables'] => {
  const more = new Map(variables).set(names.value, at(over, undefined))
  return names.key === undefined ? more : more.set(names.key, NOTHING)
}

/** What starts at `from`, without the steps after it, and where it ends. Undefined
 *  for one that does not end. */
function operandAt(
  e: CodeMask,
  from: number,
  r: Reader,
): [Value | string, number] | undefined {
  const { mask, code } = e
  const c = mask[from]!
  if (c === '"') {
    const close = endOfText(mask, from)
    return [inText(code.slice(from + 1, close), r), close + 1]
  }
  if (c === '<') {
    const heredoc = matchAt(HEREDOC, mask, from)
    if (!heredoc) return [NOTHING, from + 1]
    const end = from + heredoc[0].length
    const start = from + heredoc[0].indexOf('\n') + 1
    const text = code.slice(start, start + heredoc[2]!.length)
    return [textOf([inText(text, r)]), end]
  }
  const name = matchAt(HEAD, mask, from)?.[0] ?? ''
  const call = name === '' ? null : matchAt(OPEN, mask, from + name.length)
  if (name !== '' && !call) return [name, from + name.length]
  // A name, or what a bracket starts.
  const open = from + name.length + (call ? call[0].length - 1 : 0)
  const close = matchBracket(mask, open)
  if (close === -1) return undefined
  const inner = partOf(e, open + 1, close)
  const value = call
    ? inCall(name, argumentsOf(inner), r)
    : c === '('
      ? inExpression(inner, r)
      : inList(inner, c === '{', r)
  return [value, close + 1]
}

function inExpression(e: CodeMask, around: Reader): Value {
  if (around.level > MOST_LEVELS) return allNamed(e.code, around)
  const r: Reader = { ...around, level: around.level + 1 }
  const choice = conditionalIn(e)
  if (choice) {
    const { condition, yes, no } = choice
    const asked = answerOf([inExpression(condition, r)])
    return partsOfOne([asked, inExpression(yes, r), inExpression(no, r)])
  }
  const operands: Value[] = []
  let end = 0
  for (let from = 0; from < e.mask.length; from = end) {
    end = from + 1
    if (!/["<([{\p{ID_Start}_]/u.test(e.mask[from]!)) continue
    const operand = operandAt(e, from, r)
    if (!operand) return allNamed(e.code, r)
    const [head, start] = operand
    const [steps, after] = stepsFrom(e, start)
    end = after
    const value =
      typeof head === 'string'
        ? reference(head, steps, r)
        : steps.reduce(at, head)
    if (from === 0 && end === e.mask.length) return value
    operands.push(value)
  }
  return answerOf(operands)
}

/** What a text shows with what is in each `${…}` and `%{…}` of it. */
function inText(text: string, r: Reader): Value {
  if (!/[$%]\{/.test(text)) return NOTHING
  const mask = text.length > MOST_CHARACTERS ? null : codeInTemplate(text)
  if (mask === null) return allNamed(text, r)
  const values: Value[] = []
  let variables = r.variables
  let depth = 0
  let open = 0
  for (const { index } of mask.matchAll(/[{}]/g)) {
    if (mask[index] === '{' && depth++ === 0) open = index
    if (mask[index] !== '}' || --depth > 0) continue
    // The same reader has read it, as a part of the text.
    const e = readCode(text.slice(open + 1, index).replace(/^~|~$/g, ''))!
    const inner = partOf(e, 0)
    const reader: Reader = { ...r, variables }
    if (mask[open - 1] === '%') {
      const [value, more] = inDirective(inner, reader)
      values.push(value)
      variables = more
      continue
    }
    const value = inExpression(inner, reader)
    // All of the text is this one value.
    if (open === 1 && index === text.length - 1) return value
    values.push(value)
  }
  return textOf(values)
}

/** What a `%{…}` shows, and the variables for what is after it. */
function inDirective(e: CodeMask, r: Reader): [Value, Reader['variables']] {
  if (/^if\b/.test(e.mask))
    return [answerOf([inExpression(partOf(e, 2), r)]), r.variables]
  // That of a `for` in a list, without what it gives.
  const loop = forIn({ code: `${e.code} :`, mask: `${e.mask} :` })
  if (!loop) return [NOTHING, r.variables]
  return [NOTHING, withVariables(r, loop, inExpression(loop.over, r))]
}

const REFERENCE = new RegExp(
  String.raw`(?<!${IN_NAME}|\.)${NAME}` +
    String.raw`(?:\s*\.\s*(?:${NAME}|\*|\d+)|\s*\[[^[\]]{0,200}\])+`,
  'gu',
)

/** What is not read shows perhaps each thing that it names. */
function allNamed(text: string, r: Reader): Value {
  const named = (text.match(REFERENCE) ?? []).map((code) => {
    const root = matchAt(HEAD, code, 0)![0]
    const [steps] = stepsFrom({ code, mask: code }, root.length)
    return reference(root, steps, { ...r, variables: new Map() })
  })
  return inside(partsOfOne(named), 0, Infinity)
}

/** What a value has that hcl2json gives as a text, a list or a map. */
function inRaw(raw: unknown, r: Reader): Value {
  if (typeof raw === 'string') {
    const json = jsonIn(raw)
    return json === undefined ? inText(raw, r) : inRaw(json, r)
  }
  if (typeof raw !== 'object' || raw === null) return NOTHING
  if (r.level > MOST_LEVELS) return allNamed(JSON.stringify(raw), r)
  const inner: Reader = { ...r, level: r.level + 1 }
  if (Array.isArray(raw)) return listOf(raw.map((v) => inRaw(v, inner)))
  const fields = new Map(
    Object.entries(raw).map(([key, v]) => [key, inRaw(v, inner)] as const),
  )
  const map = mapOf([...fields.values()])
  const keys = [...fields.keys()].filter((key) => /[$%]\{/.test(key))
  if (keys.length === 0) return { ...map, fields }
  return withKeys(
    map,
    keys.map((key) => inText(key, inner)),
  )
}

const HELD = new RegExp(
  String.raw`(?<!${IN_NAME}|\.)(local|var)\s*\.\s*(${NAME})`,
  'gu',
)

/** The locals and variables in a value of which it is known what they hold. */
function heldIn(raw: unknown, names: Names): string[] {
  const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? '')
  const all = [...text.matchAll(HELD)].map(([, of, name]) => `${of}.${name}`)
  return [...new Set(all)].filter((name) => names.has(name))
}

const NO_NAMES: Names = new Map()
const read = new WeakMap<Names, Map<string, Value>>()

/** What each local and variable is that a value names, and each that those name:
 *  the last ones first, so a long chain of them is not deep. */
function heldBy(raw: unknown, names: Names): Map<string, Value> {
  const held = read.get(names) ?? new Map<string, Value>()
  read.set(names, held)
  const opened = new Set<string>()
  const open = heldIn(raw, names)
  for (let name = open.at(-1); name !== undefined; name = open.at(-1)) {
    // The text of a variable is one of the caller, who has locals of its own.
    const isCallers = name.startsWith('var.')
    const own = names.get(name)
    const more = isCallers || opened.has(name) ? [] : heldIn(own, names)
    const before = more.filter((n) => !held.has(n) && !opened.has(n))
    opened.add(name)
    if (!held.has(name) && before.length > 0) {
      open.push(...before)
      continue
    }
    open.pop()
    if (!held.has(name))
      held.set(
        name,
        inRaw(own, isCallers ? readerOf(NO_NAMES) : readerOf(names, held)),
      )
  }
  return held
}

const readerOf = (names: Names, held: Reader['held'] = new Map()): Reader => ({
  variables: new Map(),
  held,
  instances: names.get(INSTANCES) as Reader['instances'],
  level: 0,
})

/** Which attributes of resources a value shows. `names` has what the locals and
 *  variables hold that it can name. */
export function shownIn(raw: unknown, names: Names = NO_NAMES): Shown[] {
  const { items } = inRaw(raw, readerOf(names, heldBy(raw, names)))
  const shown = new Map<string, Shown>()
  for (const { type, attribute, how } of items)
    shown.set(`${type} ${how} ${attributeIn(attribute)}`, {
      type,
      attribute,
      how,
    })
  return [...shown.values()]
}
