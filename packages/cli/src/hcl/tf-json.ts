/**
 * `.tf.json` files, and `.tfvars.json` (`readVarsJson`): Terraform's JSON syntax,
 * which CDKTF and other tools write.
 * hcl2json reads the native syntax only, so they are read here, into the shape it
 * gives. The rules are those of HCL (`json/structure.go` in hashicorp/hcl).
 */
import { parse as hcl2json } from '@cdktf/hcl2json'
import type { BlockHeader } from './block-lines'
import { codeMask } from './code-mask'
import { JsonEntry, JsonError, JsonNode, Place, readJson } from './json-text'
import type { Hcl2JsonRoot } from './normalize'

/** A `pluvian:ignore` in the `"//"` of a block, for that block. */
export interface JsonDirective {
  readonly line: number
  readonly ruleId: string | undefined
  readonly reason: string | undefined
}

export interface TfJson {
  readonly parsed: Hcl2JsonRoot
  /** In the order of the file, as `readBlocks` gives them. */
  readonly headers: readonly BlockHeader[]
  readonly directives: readonly JsonDirective[]
}

/**
 * How the value under a name is read. JSON does not say whether `"x": {…}` is a
 * block or an argument set to a map, so it goes by the place:
 *  - `value`: an argument;
 *  - `literal`: an argument Terraform reads word for word, `${…}` and all;
 *  - `reference`: an argument that takes a name, not text (`"aws.dr"`, for the
 *    native `aws.dr`), which hcl2json gives as `${aws.dr}`;
 *  - `either`: what a provider decides. An object is read as a block, whose
 *    arguments rules can see: a map taken for a block shows a rule more than it
 *    asks for, a block taken for a map would hide an open port. Tags and labels
 *    are the maps pluvian knows;
 *  - `map`: such a map. One that stands twice can only be blocks;
 *  - `dynamic`: blocks of that name, or a map's key, whichever it can be;
 *  - blocks, with a number of labels and a body.
 */
type Reading =
  | 'value'
  | 'literal'
  | 'reference'
  | 'either'
  | 'map'
  | 'dynamic'
  | BlockReading

interface BlockReading {
  readonly labels: number
  readonly body: Body
}

interface Body {
  readonly [name: string]: Reading
  /** Every other name. */
  readonly rest: Reading
}

const block = (body: Body, labels = 0): BlockReading => ({ labels, body })

const ARGUMENTS: Body = { rest: 'value' }
const NESTED: Body = {
  rest: 'either',
  tags: 'map',
  labels: 'map',
  dynamic: 'dynamic',
}
/** Its `iterator` is a name, not a reference: it stays as it is written. */
const DYNAMIC = block({ rest: 'value', content: 'either' }, 1)
const LIFECYCLE = block({
  rest: 'either',
  ignore_changes: 'reference',
  replace_triggered_by: 'reference',
})
const RESOURCE = block(
  {
    ...NESTED,
    tags: 'value',
    labels: 'value',
    dynamic: DYNAMIC,
    count: 'value',
    for_each: 'value',
    provider: 'reference',
    depends_on: 'reference',
    lifecycle: LIFECYCLE,
    provisioner: block(NESTED, 1),
  },
  2,
)

/** The blocks outside any other, as Terraform lists them (`configFileSchema`). */
const TOP_LEVEL: Record<string, BlockReading> = {
  terraform: block({
    rest: 'value',
    backend: block(NESTED, 1),
    state_store: block(NESTED, 1),
    provider_meta: block(NESTED, 1),
    cloud: block(NESTED),
    required_providers: block(ARGUMENTS),
  }),
  // The default labels of a Google provider are a map; the default tags of an
  // AWS one are a block with such a map in it.
  provider: block({ ...NESTED, default_labels: 'value' }, 1),
  variable: block(
    {
      rest: 'value',
      type: 'reference',
      default: 'literal',
      validation: block(ARGUMENTS),
    },
    1,
  ),
  locals: block(ARGUMENTS),
  output: block(
    { rest: 'value', depends_on: 'reference', precondition: block(ARGUMENTS) },
    1,
  ),
  module: block(
    { rest: 'value', providers: 'reference', depends_on: 'reference' },
    1,
  ),
  resource: RESOURCE,
  data: RESOURCE,
  ephemeral: RESOURCE,
  action: RESOURCE,
  check: block({ rest: 'value', data: RESOURCE, assert: block(ARGUMENTS) }, 1),
  import: block({ rest: 'value', to: 'reference', provider: 'reference' }),
  moved: block({ rest: 'reference' }),
  removed: block({
    rest: 'value',
    from: 'reference',
    lifecycle: LIFECYCLE,
    provisioner: block(NESTED, 1),
  }),
}

const isNull = (node: JsonNode): boolean =>
  node.kind === 'other' && node.value === null

/** What an object says, or an array of objects, which Terraform reads as one. */
function entriesOf(node: JsonNode): readonly JsonEntry[] {
  if (node.kind === 'object') return node.entries
  if (isNull(node)) return []
  if (node.kind === 'array')
    return node.items.flatMap((item) => {
      if (item.kind !== 'object') throw notAnObject(item)
      return item.entries
    })
  throw notAnObject(node)
}

/** The name is the file's own text: quoted, it cannot start a line. */
const setTwice = (name: string, at: Place): JsonError =>
  new JsonError(`${JSON.stringify(name)} is set twice.`, at)

const notAnObject = (node: JsonNode): JsonError =>
  new JsonError('A JSON object is expected here.', node)

/** The values under each name. `"//"` is a comment. */
function byName(entries: readonly JsonEntry[]): Map<string, JsonEntry[]> {
  const out = new Map<string, JsonEntry[]>()
  for (const entry of entries) {
    if (entry.name === '//') continue
    const same = out.get(entry.name)
    if (same) same.push(entry)
    else out.set(entry.name, [entry])
  }
  return out
}

const areObjects = (node: JsonNode): boolean =>
  node.kind === 'array' && node.items.every((item) => item.kind === 'object')

/** Whether a value can be one block among several. `null` and `[]` are blocks
 *  that say nothing. An array of objects is one too: Terraform puts what they
 *  say together. */
const isBlock = (node: JsonNode): boolean =>
  node.kind === 'object' || isNull(node) || areObjects(node)

/** Whether a value can be blocks: `{…}` or `[{…}, {…}]`. */
const areBlocks = (node: JsonNode): boolean =>
  node.kind === 'object' ||
  (node.kind === 'array' && node.items.length > 0 && node.items.every(isBlock))

/** Whether a value gives no block where blocks can stand. */
const isNone = (node: JsonNode): boolean =>
  isNull(node) || (node.kind === 'array' && node.items.length === 0)

/** Whether a value can be `dynamic` blocks: blocks under each label. If not, it
 *  is what a map has under a key of that name. */
const areDynamic = (node: JsonNode): boolean =>
  isBlock(node) &&
  entriesOf(node).every(
    ({ name, value }) => name === '//' || isNone(value) || areBlocks(value),
  )

/** What blocks can stand under a name in a nested block, if any. */
function nestedIn(
  same: readonly JsonEntry[],
  reading: Reading,
): BlockReading | undefined {
  if (reading === 'dynamic' && same.every(({ value }) => areDynamic(value)))
    return DYNAMIC
  const canNest =
    reading === 'either' ||
    reading === 'dynamic' ||
    (reading === 'map' && same.length > 1)
  return canNest &&
    (same.length > 1 || areBlocks(same[0]!.value)) &&
    same.every(({ value }) => areBlocks(value) || isNone(value))
    ? block(NESTED)
    : undefined
}

const isTemplate = (text: string): boolean => /[$%]\{/.test(text)

/** The texts of a file that hold a template, names in maps among them. */
function templatesIn(node: JsonNode, out = new Set<string>()): Set<string> {
  const add = (text: string): void => {
    if (isTemplate(text)) out.add(text)
  }
  if (node.kind === 'string') add(node.value)
  else if (node.kind === 'array')
    for (const item of node.items) templatesIn(item, out)
  else if (node.kind === 'object')
    for (const { name, value } of node.entries) {
      add(name)
      templatesIn(value, out)
    }
  return out
}

/**
 * What hcl2json makes of each text, read as the template it is: `${ var.x }` is
 * `${var.x}`, `${5}` is 5. One it cannot read is left out. Terraform may refuse
 * it; in a description it is only text.
 */
async function readTemplates(
  texts: readonly string[],
): Promise<Map<string, unknown>> {
  // One `${…}` and nothing else is the value in it, and no text: it is read as
  // the only element of a list.
  const expressions = new Map<string, string>()
  for (const text of texts) {
    const only = onlyExpression(text)
    if (only !== undefined) expressions.set(text, only)
  }
  const out = await readAll(
    [...expressions.keys()],
    (text) => `[\n${expressions.get(text)}\n]`,
  )
  for (const [text, value] of out)
    if (Array.isArray(value) && value.length === 1) out.set(text, value[0])
    else out.delete(text)

  // A heredoc has no escapes, like the JSON text once it is decoded. Its last
  // line break is not part of the text.
  const rest = texts.filter((text) => !out.has(text))
  const marker = unused(rest)
  const read = await readAll(rest, (text) => `<<${marker}\n${text}\n${marker}`)
  for (const [text, value] of read)
    out.set(text, typeof value === 'string' ? value.replace(/\n$/, '') : value)
  return out
}

/** What a text says that is one `${…}` from end to end, unlike `${a}-${b}`. */
function onlyExpression(text: string): string | undefined {
  if (!text.startsWith('${') || !text.endsWith('}')) return undefined
  // `${~ … ~}` is the same: there is nothing beside it to trim.
  const inside = text.slice(2, -1).replace(/^~|~$/g, '')
  // Where the mask cannot tell, the parser will.
  let open = 0
  for (const c of codeMask(inside)?.mask ?? '') {
    if (c === '{') open++
    if (c === '}' && --open < 0) return undefined
  }
  return open === 0 ? inside : undefined
}

/** A word that is in none of the texts. */
function unused(texts: readonly string[]): string {
  const used = new Set(texts.flatMap((text) => text.match(/TEXT\d+/g) ?? []))
  let n = 0
  while (used.has(`TEXT${n}`)) n++
  return `TEXT${n}`
}

/**
 * Reads texts at once, for speed, but not one in which a comment, a string or
 * the like is not known to end: it could run on into the next text, and that one
 * say how both are read.
 */
async function readAll(
  texts: readonly string[],
  hcl: (text: string) => string,
): Promise<Map<string, unknown>> {
  const ends = (text: string): boolean => codeMask(hcl(text)) !== null
  const out = await readTogether(texts.filter(ends), hcl)
  for (const text of texts)
    if (!ends(text))
      for (const [, value] of await readTogether([text], hcl))
        out.set(text, value)
  return out
}

/** Reads the texts in one go, and where that fails, each half of them. */
async function readTogether(
  texts: readonly string[],
  hcl: (text: string) => string,
): Promise<Map<string, unknown>> {
  if (texts.length === 0) return new Map()
  const source = texts.map((text, i) => `t${i} = ${hcl(text)}\n`).join('')
  const read = await hcl2json('template.tf', source).catch((e: unknown) => {
    // What the parser has to say about a text starts like this. Anything else,
    // such as a text nested too deep, can have stopped it for good: the next
    // call might never end, and the check with it.
    if (
      e instanceof Error &&
      /^(?:parse config|convert to HCL):/.test(e.message)
    )
      return undefined
    throw e
  })
  // One that closes its list, and opens another, says more than a value.
  if (
    read &&
    Object.keys(read).length === texts.length &&
    texts.every((_, i) => `t${i}` in read)
  )
    return new Map(texts.map((text, i) => [text, read[`t${i}`]]))
  if (texts.length === 1) return new Map()
  const half = Math.ceil(texts.length / 2)
  return new Map([
    ...(await readTogether(texts.slice(0, half), hcl)),
    ...(await readTogether(texts.slice(half), hcl)),
  ])
}

/** As in a native comment (`IGNORE_OWN_LINE_RE`), without the comment's mark. */
const IGNORE =
  /^\s*pluvian:ignore(?:\s+([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*))?(?::\s*(.*))?$/i

/** The texts of a `"//"`: the one it is, or those in it. CDKTF makes it an
 *  object, with what it wants to say about the block. */
const textsIn = (comment: JsonNode): readonly string[] =>
  comment.kind === 'object'
    ? comment.entries.flatMap(({ value }) => textsOf(value))
    : textsOf(comment)

const textsOf = (node: JsonNode): readonly string[] =>
  (node.kind === 'array' ? node.items : [node]).flatMap((item) =>
    item.kind === 'string' ? item.value.split(/\r?\n/) : [],
  )

/** The line and column of a place in a text, both from 1. */
function placesIn(
  text: string,
): (at: number) => { line: number; column: number } {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1))
    starts.push(i + 1)
  return (at) => {
    let from = 0
    let to = starts.length
    while (to - from > 1) {
      const middle = (from + to) >> 1
      if (starts[middle]! <= at) from = middle
      else to = middle
    }
    return { line: from + 1, column: at - starts[from]! + 1 }
  }
}

/** What is wrong with a file, with the place in the parser's own form. */
function placed(e: unknown, name: string, text: string): unknown {
  if (!(e instanceof JsonError)) return e
  const { at, end } = e.place
  const { line, column } = placesIn(text)(at)
  // Up to the end of its line, if it goes on after that.
  const length = text.slice(at, end).split('\n', 1)[0]!.length
  return new Error(`${name}:${line},${column}-${column + length}: ${e.message}`)
}

/** A file is an object, or a list of them. */
function readFile(text: string): JsonNode {
  const file = readJson(text)
  if (file.kind !== 'object' && file.kind !== 'array') throw notAnObject(file)
  return file
}

/**
 * Reads a `.tf.json` file. Throws, with the place, for what is not JSON, and for
 * what Terraform takes for no block where it wants one.
 */
export async function readTfJson(name: string, text: string): Promise<TfJson> {
  try {
    const file = readFile(text)
    const templates = await readTemplates([...templatesIn(file)])
    return convert(file, templates, placesIn(text))
  } catch (e) {
    throw placed(e, name, text)
  }
}

/** Reads a `.tfvars.json` file: the value of each variable, word for word. */
export function readVarsJson(
  name: string,
  text: string,
): Record<string, unknown> {
  try {
    const entries = entriesOf(readFile(text)).filter((e) => e.name !== '//')
    return objectOf(
      entries.map((entry) => [entry, valueOf(entry.value, literal)]),
      literal,
    )
  } catch (e) {
    throw placed(e, name, text)
  }
}

/** How a text is read: as a template, as a name, or word for word. */
type Text = (text: string) => unknown

const literal: Text = (text) => text.replace(/([$%])\{/g, '$1$1{')

/** An object as hcl2json gives it. A name in a map can be a template, and one
 *  that stands there already: the second would hide the first. */
function objectOf(
  fields: readonly (readonly [JsonEntry, unknown])[],
  text: Text,
): Record<string, unknown> {
  const out = new Map<string, unknown>()
  for (const [{ name, nameAt }, value] of fields) {
    const key = String(text(name) ?? name)
    if (out.has(key)) throw setTwice(name, nameAt)
    out.set(key, value)
  }
  return Object.fromEntries(out)
}

function valueOf(node: JsonNode, text: Text, names = text): unknown {
  if (node.kind === 'string') return text(node.value)
  if (node.kind === 'array')
    return node.items.map((item) => valueOf(item, text, names))
  if (node.kind === 'object')
    return objectOf(
      node.entries.map((entry) => [entry, valueOf(entry.value, text, names)]),
      names,
    )
  return node.value
}

function convert(
  file: JsonNode,
  templates: ReadonlyMap<string, unknown>,
  placeOf: (at: number) => { line: number; column: number },
): TfJson {
  const headers: BlockHeader[] = []
  const directives: JsonDirective[] = []

  const template: Text = (text) =>
    templates.has(text) ? templates.get(text) : text
  const reference: Text = (text) =>
    isTemplate(text) ? template(text) : `\${${text}}`

  const bodyOf = (entries: readonly JsonEntry[], body: Body): unknown =>
    objectOf(
      [...byName(entries)].flatMap(([name, same]) => {
        const reading = Object.hasOwn(body, name) ? body[name]! : body.rest
        const value = read(same, reading)
        return value === undefined ? [] : [[same[0]!, value] as const]
      }),
      template,
    )

  /** What stands under a name, `undefined` for no block. */
  function read(same: readonly JsonEntry[], reading: Reading): unknown {
    if (typeof reading === 'object') return blocksOf(same, reading)
    const [first, second] = same
    const { value } = first!
    const nested = nestedIn(same, reading)
    if (nested)
      try {
        return blocksOf(same, nested)
      } catch (e) {
        // Terraform would refuse such blocks, so it is a value: a list of lists
        // of objects that set the same argument.
        if (second || !(e instanceof JsonError)) throw e
        return valueOf(value, template)
      }
    if (second) throw setTwice(second.name, second.nameAt)
    if (reading === 'reference') return valueOf(value, reference, template)
    return valueOf(value, reading === 'literal' ? literal : template)
  }

  /** The blocks under a name, beneath their labels. */
  function blocksOf(
    same: readonly JsonEntry[],
    { labels, body }: BlockReading,
    /** Given for the blocks outside any other, whose places count. */
    path?: readonly string[],
  ): unknown {
    if (labels > 0) {
      const named = [
        ...byName(same.flatMap(({ value }) => entriesOf(value))),
      ].flatMap(([label, values]) => {
        const deeper = path && [...path, label]
        const blocks = blocksOf(values, { labels: labels - 1, body }, deeper)
        return blocks === undefined ? [] : [[label, blocks] as const]
      })
      return named.length > 0 ? Object.fromEntries(named) : undefined
    }
    const out = same.flatMap(({ value, nameAt }) => {
      if (isNull(value)) return []
      const bodies = value.kind === 'array' ? value.items : [value]
      return bodies.map((one) => {
        const entries = entriesOf(one)
        // A block without labels has no name of its own to go by.
        if (path) place(path, path.length > 1 ? nameAt.at : one.at, entries)
        return bodyOf(entries, body)
      })
    })
    return out.length > 0 ? out : undefined
  }

  function place(
    [keyword = '', ...labels]: readonly string[],
    at: number,
    entries: readonly JsonEntry[],
  ): void {
    const { line, column } = placeOf(at)
    headers.push({ keyword, labels, line, column: column - 1 })
    for (const { name, value } of entries)
      if (name === '//')
        for (const text of textsIn(value)) {
          const [directive, ruleId, reason] = IGNORE.exec(text) ?? []
          if (directive !== undefined)
            directives.push({
              line,
              ruleId,
              reason: reason?.trim() || undefined,
            })
        }
  }

  const parsed = Object.fromEntries(
    [...byName(entriesOf(file))].flatMap(([name, same]) => {
      const reading = Object.hasOwn(TOP_LEVEL, name)
        ? TOP_LEVEL[name]
        : undefined
      // Terraform refuses any other name.
      if (!reading) return []
      const blocks = blocksOf(same, reading, [name])
      return blocks === undefined ? [] : [[name, blocks]]
    }),
  ) as Hcl2JsonRoot

  // Findings are matched by line. On one where two blocks start, a directive
  // would silence both.
  const starts = new Map<number, number>()
  for (const { line } of headers) starts.set(line, (starts.get(line) ?? 0) + 1)
  return {
    parsed,
    headers,
    directives: directives.filter(({ line }) => starts.get(line) === 1),
  }
}
