/**
 * A `tfcoremock` schema for one case (`dynamic_resources.json`): each
 * resource type with the arguments and blocks the case gives it. Where the
 * real provider's type is known (`HINTS`), the attribute has it, so OpenTofu
 * converts a value as the real provider would (`"22"` to a port number). A
 * wrong guess elsewhere makes OpenTofu stop with an error: the case is then
 * not labelled, never labelled wrongly.
 */

/** One `.tf` file, as `@cdktf/hcl2json` gives it, and its folder in the case. */
export interface ParsedFile {
  readonly dir: string
  /** The file's path in the case, which says whether it is an override file. */
  readonly name?: string
  readonly json: Record<string, unknown>
}

/** Terraform's override files: merged into the other files' declarations. */
const isOverride = (f: ParsedFile): boolean =>
  /(^|\/|_)override\.tf(\.json)?$/.test(f.name ?? '')

export interface AttrDef {
  readonly type: string
  readonly optional?: boolean
  readonly computed?: boolean
  readonly list?: AttrDef
  readonly map?: AttrDef
  readonly object?: Record<string, AttrDef>
}

export interface BlockDef {
  readonly attributes: Record<string, AttrDef>
  readonly blocks: Record<string, BlockDef>
  readonly mode?: 'list'
}

export type Schema = Record<string, BlockDef>

const STRING: AttrDef = { type: 'string', optional: true }
const INT: AttrDef = { type: 'integer', optional: true }
const BOOL: AttrDef = { type: 'boolean', optional: true }
const STRINGS: AttrDef = {
  type: 'list',
  optional: true,
  list: { type: 'string' },
}
const STRING_MAP: AttrDef = {
  type: 'map',
  optional: true,
  map: { type: 'string' },
}
const BLOCK = 'block' as const

const ingressEntry = (prefix: string): Record<string, AttrDef> => ({
  [`${prefix}from_port`]: INT,
  [`${prefix}to_port`]: INT,
  [`${prefix}protocol`]: STRING,
  [`${prefix}cidr_blocks`]: STRINGS,
  [`${prefix}ipv6_cidr_blocks`]: STRINGS,
  [`${prefix}security_groups`]: STRINGS,
  [`${prefix}prefix_list_ids`]: STRINGS,
  [`${prefix}self`]: BOOL,
  [`${prefix}description`]: STRING,
})

/** The real providers' types, by `type.path`: those the corpus rules read. */
const HINTS: Record<string, AttrDef | typeof BLOCK> = {
  'aws_db_instance.password': STRING,
  'aws_db_instance.storage_encrypted': BOOL,
  'aws_db_instance.publicly_accessible': BOOL,
  'aws_db_instance.backup_retention_period': INT,
  'aws_db_instance.allocated_storage': INT,
  'aws_db_instance.port': INT,
  'aws_rds_cluster.master_password': STRING,
  'aws_rds_cluster.storage_encrypted': BOOL,
  'aws_secretsmanager_secret_version.secret_string': STRING,
  'aws_elasticache_replication_group.auth_token': STRING,
  'aws_security_group.ingress': BLOCK,
  'aws_security_group.egress': BLOCK,
  ...ingressEntry('aws_security_group.ingress.'),
  ...ingressEntry('aws_security_group.egress.'),
  ...ingressEntry('aws_security_group_rule.'),
  'aws_security_group_rule.type': STRING,
  'random_password.length': INT,
  'random_password.special': BOOL,
  'random_password.upper': BOOL,
  'random_password.lower': BOOL,
  'random_password.numeric': BOOL,
  'random_password.result': STRING,
  'random_password.keepers': STRING_MAP,
  'aws_lambda_function.environment': BLOCK,
  'aws_lambda_function.environment.variables': STRING_MAP,
}

/** Any resource type's `tags`. */
const hintFor = (type: string, path: readonly string[]) =>
  HINTS[`${type}.${path.join('.')}`] ??
  (path.length === 1 && (path[0] === 'tags' || path[0] === 'tags_all')
    ? STRING_MAP
    : undefined)

/** Meta-arguments and meta-blocks of a resource: not in its schema. */
const META = new Set([
  'count',
  'for_each',
  'depends_on',
  'provider',
  'lifecycle',
  'provisioner',
  'connection',
])

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** hcl2json writes a block as a list of objects. */
const isBlockList = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.length > 0 && v.every(isObject)

const scalarType = (v: unknown): string =>
  typeof v === 'number'
    ? 'number'
    : typeof v === 'boolean'
      ? 'boolean'
      : 'string'

/** A type from a written value: an expression (`${…}`) is taken for text. */
function guess(v: unknown): AttrDef {
  if (Array.isArray(v)) {
    const first = v.find((x) => x !== null)
    return { type: 'list', optional: true, list: { type: scalarType(first) } }
  }
  if (isObject(v)) {
    const values = Object.values(v)
    if (values.every((x) => !isObject(x) && !Array.isArray(x)))
      return STRING_MAP
    return {
      type: 'object',
      optional: true,
      object: Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, guess(x)]),
      ),
    }
  }
  return { type: scalarType(v), optional: true }
}

/** A block written as an attribute: a list of objects, its fields from HINTS. */
function blockAsAttribute(type: string, path: readonly string[]): AttrDef {
  const prefix = `${type}.${path.join('.')}.`
  const object: Record<string, AttrDef> = {}
  for (const [key, hint] of Object.entries(HINTS))
    if (key.startsWith(prefix) && hint !== BLOCK)
      object[key.slice(prefix.length)] = hint
  return { type: 'list', optional: true, list: { type: 'object', object } }
}

const emptyBlock = (nested: boolean): BlockDef =>
  nested
    ? { attributes: {}, blocks: {}, mode: 'list' }
    : { attributes: {}, blocks: {} }

/** Add what one body (a resource, a block, `dynamic` content) gives. */
function addBody(
  def: BlockDef,
  body: Record<string, unknown>,
  type: string,
  path: readonly string[],
): void {
  for (const [key, value] of Object.entries(body)) {
    // The mock gives every resource an `id`, and refuses one declared.
    if (path.length === 0 && (META.has(key) || key === 'id')) continue
    if (key === 'dynamic' && isObject(value)) {
      for (const [name, entries] of Object.entries(value))
        for (const entry of Array.isArray(entries) ? entries : [])
          for (const content of isObject(entry) && Array.isArray(entry.content)
            ? entry.content
            : [])
            if (isObject(content)) addBlock(def, name, content, type, path)
      continue
    }
    const hint = hintFor(type, [...path, key])
    // A block may be written as an attribute (`ingress = local.rules`).
    if (hint === BLOCK && !isBlockList(value)) {
      def.attributes[key] ??= blockAsAttribute(type, [...path, key])
      continue
    }
    if (hint === BLOCK || (hint === undefined && isBlockList(value))) {
      for (const el of Array.isArray(value) ? value : [])
        if (isObject(el)) addBlock(def, key, el, type, path)
      continue
    }
    def.attributes[key] ??= hint ?? guess(value)
  }
}

function addBlock(
  def: BlockDef,
  name: string,
  body: Record<string, unknown>,
  type: string,
  path: readonly string[],
): void {
  def.blocks[name] ??= emptyBlock(true)
  addBody(def.blocks[name], body, type, [...path, name])
}

/** Every resource block of a file: its type, name and body. */
export function* resourcesOf(
  f: ParsedFile,
): Generator<[string, string, Record<string, unknown>]> {
  const byType = isObject(f.json.resource) ? f.json.resource : {}
  for (const [type, byName] of Object.entries(byType))
    for (const [name, bodies] of Object.entries(isObject(byName) ? byName : {}))
      for (const body of Array.isArray(bodies) ? bodies : [bodies])
        if (isObject(body)) yield [type, name, body]
}

export interface ComputedRef {
  readonly dir: string
  readonly type: string
  readonly name: string
  readonly attr: string
  /** How the resource repeats, if it does. */
  readonly each?: 'count' | 'for_each'
}

/** `type.name.attr`, also through an index or a splat. */
const REF =
  /(?<![\w.-])([a-z][a-z0-9_]*)\.([A-Za-z_][\w-]*)(?:\[[^\]]*\]|\.\*)*\.([A-Za-z_][\w-]*)/g

/** Every text in a parsed file: values and keys. */
export function* stringsIn(v: unknown): Generator<string> {
  if (typeof v === 'string') yield v
  else if (Array.isArray(v)) for (const x of v) yield* stringsIn(x)
  else if (isObject(v))
    for (const [k, x] of Object.entries(v)) {
      yield k
      yield* stringsIn(x)
    }
}

/**
 * Every attribute read from a resource of the same folder that its block does
 * not set: the provider computes it, so it is not written in the files.
 */
export function computedRefs(files: readonly ParsedFile[]): ComputedRef[] {
  const sets = new Map<string, Set<string>>()
  const repeats = new Map<string, 'count' | 'for_each'>()
  for (const f of files)
    for (const [type, name, body] of resourcesOf(f)) {
      const key = `${f.dir}\0${type}\0${name}`
      if (body.count !== undefined) repeats.set(key, 'count')
      else if (body.for_each !== undefined) repeats.set(key, 'for_each')
      const given = sets.get(key) ?? new Set<string>()
      for (const k of Object.keys(body)) given.add(k)
      if (isObject(body.dynamic))
        for (const k of Object.keys(body.dynamic)) given.add(k)
      sets.set(key, given)
    }
  const found = new Map<string, ComputedRef>()
  for (const f of files)
    for (const text of stringsIn(f.json))
      for (const m of text.matchAll(REF)) {
        const [, type, name, attr] = m as unknown as [
          string,
          string,
          string,
          string,
        ]
        const key = `${f.dir}\0${type}\0${name}`
        const given = sets.get(key)
        if (!given || given.has(attr)) continue
        const each = repeats.get(key)
        found.set(`${key}\0${attr}`, {
          dir: f.dir,
          type,
          name,
          attr,
          ...(each ? { each } : {}),
        })
      }
  return [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, ref]) => ref)
}

/** The schema of every resource type the case declares. */
export function buildSchema(files: readonly ParsedFile[]): Schema {
  const schema: Schema = {}
  for (const f of files)
    for (const [type, , body] of resourcesOf(f)) {
      schema[type] ??= emptyBlock(false)
      addBody(schema[type], body, type, [])
    }
  for (const ref of computedRefs(files)) {
    const def = schema[ref.type]
    if (!def || ref.attr === 'id') continue
    if (def.attributes[ref.attr] || def.blocks[ref.attr]) continue
    const hint = hintFor(ref.type, [ref.attr])
    def.attributes[ref.attr] = {
      ...(hint && hint !== BLOCK ? hint : STRING),
      computed: true,
    }
  }
  return schema
}

export interface RootVariable {
  readonly name: string
  /** The declared `type`, as written: `bool`, `map(string)`. */
  readonly type: string | undefined
  /** No default: a plain plan has no value for it. */
  readonly free: boolean
}

/** The variables of the root folder `root`. */
export function rootVariables(
  files: readonly ParsedFile[],
  root: string,
): RootVariable[] {
  const vars = new Map<string, RootVariable>()
  // The override files last, in the order of their names, as Terraform reads them.
  const inRoot = files.filter((f) => f.dir === root)
  const overrides = inRoot
    .filter(isOverride)
    .sort((a, b) => ((a.name ?? '') < (b.name ?? '') ? -1 : 1))
  for (const f of [...inRoot.filter((f) => !isOverride(f)), ...overrides]) {
    if (!isObject(f.json.variable)) continue
    for (const [name, bodies] of Object.entries(f.json.variable)) {
      const body = (Array.isArray(bodies) ? bodies[0] : bodies) as unknown
      const b = isObject(body) ? body : {}
      const was = vars.get(name)
      const type =
        typeof b.type === 'string'
          ? b.type.replace(/^\$\{(.*)\}$/s, '$1').trim()
          : was?.type
      const free = !Object.hasOwn(b, 'default') && (was?.free ?? true)
      vars.set(name, { name, type, free })
    }
  }
  return [...vars.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}
