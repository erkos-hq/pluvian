/**
 * Label one corpus case with OpenTofu (scripts/oracle/README.md).
 *
 * The case's root is called once per world by a wrapper module. The unknown
 * run leaves text and numbers unknown: OpenTofu's own answer for the value
 * rules, though a P from it is not given. The two sentinel runs give text a
 * sentinel: where a `denyLiteral` value comes from. The association
 * run gives each computed attribute one per instance: which parent a child's
 * value names.
 */
import { parse } from '@cdktf/hcl2json'
import * as fs from 'fs'
import * as path from 'path'
import type { Condition, Rule } from '../../src/spec/rule'
import {
  BRACKET,
  combine,
  instanceLabel,
  labelOf,
  sentinelsIn,
  withholdPass,
  type Allowed,
  type WorldVerdict,
} from './classify'
import { instancesOf, pairKey, type Instance } from './plan'
import {
  buildSchema,
  computedRefs,
  resourcesOf,
  rootVariables,
  stringsIn,
  type ParsedFile,
} from './schema'
import { runGroup as run } from './proc'
import { judgedTypes, namedLike } from './scope'
import type { Tools } from './tools'
import {
  associationLinks,
  associationVerdict,
  identifiedBy,
  literalVerdict,
  valueVerdict,
  type Parent,
} from './verdicts'
import {
  conditionVars,
  holdsForAnyValue,
  kindAttempts,
  literalDomains,
  overrideHcl,
  valueDomains,
  worldsOf,
  wrapper,
  type Override,
  type World,
} from './world'

export interface CaseInput {
  readonly id: string
  readonly root: string
  readonly files: Record<string, string>
}

export interface CaseLabel {
  /** Per rule id: `V`, `P`, `C`, `V|C`; a rule it cannot label is left out. */
  readonly labels: Record<string, string>
  /** Why a rule has no label. */
  readonly notes: Record<string, string>
  /** The worlds OpenTofu refused, and why: they are not in any label. */
  readonly refused: string[]
}

const VALUE_KINDS = new Set<Condition['kind']>([
  'denyIngress',
  'mustBeTrue',
  'denyWhenTrue',
  'mustBeAtLeast',
])

type Association = Extract<
  Condition,
  { kind: 'mustHaveAssociated' | 'denyIfAssociated' }
>

const isAssociation = (c: Condition): c is Association =>
  c.kind === 'mustHaveAssociated' || c.kind === 'denyIfAssociated'

/** Whether the oracle plans the case to judge a condition. */
const planned = (c: Condition): boolean =>
  c.kind === 'denyLiteral' || VALUE_KINDS.has(c.kind) || isAssociation(c)

/**
 * The one condition of a rule, or why the oracle labels none: a rule it
 * labels is on resource types, not scoped, with one condition.
 */
function scoped(rule: Rule): Condition | string {
  if (rule.target.kind !== 'resource') return 'not a rule on resource types'
  if (rule.environment || rule.providerAlias || rule.regions)
    return 'scoped to an environment, a provider or a region'
  if (rule.conditions.length !== 1) return 'more than one condition'
  return rule.conditions[0] as Condition
}

/** `module.a["k"].aws_s3_bucket.b[0]`: the resource's type and name. */
const RESOURCE_ADDRESS =
  /^(?:module\.[\w-]+(?:\[(?:"(?:[^"\\]|\\.)*"|\d+)\])?\.)*([\w-]+)\.([\w-]+)/

/** Per `type.name`, the attributes some block of that name sets. */
function setsByResource(
  parsed: readonly ParsedFile[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const f of parsed)
    for (const [type, name, body] of resourcesOf(f)) {
      const key = `${type}.${name}`
      const given = out.get(key) ?? new Set<string>()
      for (const k of Object.keys(body)) given.add(k)
      out.set(key, given)
    }
  return out
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The bodies of each block of one kind in a parsed file: `module`, `data` … */
const blocksOf = (f: ParsedFile, kind: string): unknown[] => {
  const by = f.json[kind]
  if (!isObject(by)) return []
  return Object.values(by).flatMap((b) => (Array.isArray(b) ? b : [b]))
}

/**
 * The name of a function that reads a file, anywhere in the case's text: a
 * path can come from a local or a template that reads another, so no pattern
 * on the argument keeps it inside the case; and OpenTofu skips a comment
 * between the name and its `(`, so no pattern on the call finds every one.
 * A name in a comment or a string refuses too: no case of the corpus has one.
 */
const READS_FILE =
  /\b(?:file\w*|templatefile|templatestring|abspath|pathexpand)\b/

/**
 * A local module source, written as a plain path. OpenTofu evaluates a source
 * built from a local, a variable or a function (`"./${local.p}"`), which
 * hcl2json leaves as written, and reads a backslash as a slash: either could
 * lead outside the case.
 */
const LOCAL_SOURCE = /^\.\.?\/[\w./-]*$/

/** The file the oracle writes in a folder of the case, beside its own. */
const OVERRIDE = 'zzzz_pluvian_oracle_override.tf'

/** A configuration file, as `parseCase` reads it. */
const CONFIGURATION = /\.tf(\.json)?$/

/** A step of a path the oracle takes: the letters a to z in either case, the
 *  digits 0 to 9, `.`, `_` and `-`. */
const PLAIN_STEP = /^[A-Za-z0-9._-]+$/

/**
 * Whether a path is plain: steps of `PLAIN_STEP` joined by one `/`, none of
 * them `.` or `..`. Writing a file drops a trailing `/` and resolves `.` and
 * `..`, so the disk would hold a name the oracle did not read as written
 * (`main.tf/` is no configuration file to `parseCase`, and is one to
 * OpenTofu); and OpenTofu applies override files in the order of their
 * names' UTF-8 bytes, which JavaScript's sort does not always follow outside
 * ASCII (an emoji against a full-width letter, for one).
 */
const plain = (p: string): boolean =>
  p.split('/').every((s) => s !== '.' && s !== '..' && PLAIN_STEP.test(s))

/**
 * A name as a disk that ignores case and Unicode form, as macOS's does, finds
 * it. Folding more than that disk does only leaves a case out.
 */
const fold = (name: string): string =>
  name.normalize('NFKD').toUpperCase().toLowerCase().normalize('NFKD')

/**
 * Whether two paths, or two of their folders, are one on such a disk: one
 * file would hide the other, where the gate's Linux reads both.
 */
function foldedTwice(names: readonly string[]): boolean {
  const seen = new Map<string, string>()
  for (const name of names) {
    const steps = path.posix.normalize(name).split('/')
    for (let i = 1; i <= steps.length; i++) {
      const at = steps.slice(0, i).join('/')
      const key = fold(at)
      const other = seen.get(key)
      if (other !== undefined && other !== at) return true
      seen.set(key, at)
    }
  }
  return false
}

/**
 * What the oracle does not model, or what would reach outside the workspace:
 * the whole case is left unlabelled. `tofu get` would fetch a module from a
 * registry or a Git host, so only a local module inside the case is taken; a
 * data source, also one in a `check` block, is read at plan time.
 */
export function unsupported(
  files: Record<string, string>,
  parsed: readonly ParsedFile[],
  root: string,
): string | undefined {
  if (foldedTwice(Object.keys(files)))
    return 'two files one name on a disk that ignores case or Unicode form'
  if (!plain(root) || !Object.keys(files).every(plain))
    return 'a path the oracle does not take: only the letters a to z in either case, the digits 0 to 9, ".", "_" and "-", in steps joined by one "/"'
  // OpenTofu keeps its own working files in `.terraform`, which the oracle
  // does not model: no folder of the case may start with a dot. A root's
  // folders are among its files' folders; a root with no file has nothing to
  // read.
  const folders = (name: string) => name.split('/').slice(0, -1)
  if (
    Object.keys(files).some((name) =>
      folders(name).some((s) => s.startsWith('.')),
    )
  )
    return 'a folder whose name starts with a dot (OpenTofu keeps its own files in .terraform)'
  const own = fold(OVERRIDE)
  for (const name of Object.keys(files)) {
    // The oracle's file would replace it, or find a folder in its place.
    if (name.split('/').some((s) => fold(s) === own))
      return 'a file named as the oracle’s own override file'
    if (name.endsWith('.tofu') || name.endsWith('.tofu.json'))
      return 'an OpenTofu file'
    // OpenTofu does not read it; `parseCase` would, for the variables' types.
    if (CONFIGURATION.test(name) && path.posix.basename(name).startsWith('.'))
      return 'a file OpenTofu skips'
    // In any case: a disk that ignores case finds `terraform.TFVARS` by the
    // name OpenTofu looks for, and its folder the same way.
    const at = path.posix.dirname(name).toLowerCase()
    if (/\.tfvars(\.json)?$/i.test(name) && at === root.toLowerCase())
      return 'a .tfvars file in the root'
  }
  for (const f of parsed) {
    if (blocksOf(f, 'data').length > 0) return 'a data source'
    if (blocksOf(f, 'ephemeral').length > 0) return 'an ephemeral resource'
    if (blocksOf(f, 'check').length > 0) return 'a check block'
    for (const body of blocksOf(f, 'module')) {
      const source = isObject(body) ? body.source : undefined
      const to =
        typeof source === 'string' && LOCAL_SOURCE.test(source)
          ? path.posix.normalize(path.posix.join(f.dir, source))
          : undefined
      if (to === undefined || to.startsWith('..'))
        return 'a module from outside the case'
    }
  }
  for (const text of Object.values(files)) {
    if (READS_FILE.test(text)) return 'the name of a function that reads a file'
    if (BRACKET.test(text)) return 'text shaped like the oracle’s sentinels'
  }
  return undefined
}

/**
 * Whether the case configures a provider more than once, or picks one: a
 * name may then be in another account or region, where it names nothing.
 */
function manyProviders(parsed: readonly ParsedFile[]): boolean {
  const count = new Map<string, number>()
  for (const f of parsed) {
    const by = isObject(f.json.provider) ? f.json.provider : {}
    for (const [name, b] of Object.entries(by))
      count.set(
        name,
        (count.get(name) ?? 0) + (Array.isArray(b) ? b.length : 1),
      )
    if (blocksOf(f, 'provider').some((b) => isObject(b) && 'alias' in b))
      return true
    if ([...resourcesOf(f)].some(([, , body]) => 'provider' in body))
      return true
    if (blocksOf(f, 'module').some((b) => isObject(b) && 'providers' in b))
      return true
  }
  return [...count.values()].some((n) => n > 1)
}

/** Every `.tf` and `.tf.json` file of the case, parsed. */
async function parseCase(
  files: Record<string, string>,
): Promise<ParsedFile[] | string> {
  const parsed: ParsedFile[] = []
  for (const [name, text] of Object.entries(files)) {
    if (!CONFIGURATION.test(name)) continue
    try {
      const json = (await parse(name, text)) as Record<string, unknown>
      parsed.push({ dir: path.dirname(name), name, json })
    } catch (e) {
      return `does not parse: ${e instanceof Error ? e.message.slice(0, 200) : e}`
    }
  }
  return parsed
}

/**
 * The first module `tofu get` installed outside the case's folder, from the
 * list it writes (`.terraform/modules/modules.json`, each folder relative to
 * the workspace); only the wrapper, the root, is the workspace itself. This
 * checks what OpenTofu did, where `unsupported` reads how the sources are
 * written: a list that cannot be read counts as outside.
 */
export function moduleOutside(list: unknown, ws: string): string | undefined {
  const modules = isObject(list) ? list.Modules : undefined
  if (!Array.isArray(modules)) return 'no module list'
  const caseDir = path.join(ws, 'case')
  for (const m of modules) {
    const key: unknown = isObject(m) ? m.Key : undefined
    const dir: unknown = isObject(m) ? m.Dir : undefined
    if (typeof key !== 'string' || typeof dir !== 'string')
      return 'no module list'
    const full = path.resolve(ws, dir)
    if (key === '' && full === ws) continue
    if (full !== caseDir && !full.startsWith(caseDir + path.sep)) return dir
  }
  return undefined
}

/** What `tofu get` wrote of the modules it installed, if it can be read. */
function readModuleList(ws: string): unknown {
  try {
    return JSON.parse(
      fs.readFileSync(
        path.join(ws, '.terraform', 'modules', 'modules.json'),
        'utf8',
      ),
    )
  } catch {
    return undefined
  }
}

/** A case file's path in the workspace, refusing one that leaves it. */
function inside(dir: string, rel: string): string {
  const full = path.resolve(dir, rel)
  if (path.isAbsolute(rel) || !full.startsWith(dir + path.sep))
    throw new Error(`refusing case file: ${rel}`)
  return full
}

/**
 * The most plans one case may take. When OpenTofu refuses the worlds planned
 * together, each is planned again alone, for each kind tried: a case with many
 * untyped variables could take thousands.
 */
export const PLAN_BUDGET = 100

/**
 * The most time one case may take: one plan of a case with thousands of
 * instances took up to 40 s here. Unlike the budget, this depends on the
 * machine; a rule it leaves without a label is compared with the baseline, so
 * a slower machine only makes the gate stricter.
 */
export const CASE_MS = 60_000

/**
 * Labelling a case stops: its budget or time is spent, `tofu get` failed, or a
 * plan failed without an error diagnostic. None is a world OpenTofu refused,
 * so no label may come of it.
 */
class Abandon extends Error {}

/** What is left of a case's budget of plans and time. */
interface Budget {
  left: number
  readonly until: number
}

/** Why a tofu run was cut short, if it was: its time ran out, or its output. */
export function cutShort(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined
  if ('killed' in e && e.killed === true) return `over ${CASE_MS / 1000} s`
  if ('truncated' in e && e.truncated === true) return 'output over the buffer'
  return undefined
}

type Planned =
  | { readonly ok: true; readonly plan: unknown }
  | { readonly ok: false; readonly error: string }

const stderrOf = (e: unknown): string =>
  typeof e === 'object' && e !== null && 'stderr' in e
    ? String(e.stderr)
    : String(e)

/** The error diagnostics of `plan -json`, one line each, if it gave any. */
export function diagnosticsOf(e: unknown): string | undefined {
  const out =
    typeof e === 'object' && e !== null && 'stdout' in e ? String(e.stdout) : ''
  const found: string[] = []
  for (const line of out.split('\n')) {
    try {
      const m = JSON.parse(line) as {
        '@level'?: string
        diagnostic?: {
          summary?: string
          detail?: string
          range?: { filename?: string; start?: { line?: number } }
        }
      }
      if (m['@level'] !== 'error' || !m.diagnostic) continue
      const d = m.diagnostic
      const at = d.range?.filename
        ? ` (${d.range.filename}:${d.range.start?.line ?? '?'})`
        : ''
      found.push(
        `${d.summary ?? ''}: ${(d.detail ?? '').replace(/\s+/g, ' ').slice(0, 300)}${at}`,
      )
    } catch {
      // Not a JSON line.
    }
  }
  return found.length > 0 ? [...new Set(found)].join(' | ') : undefined
}

/**
 * get, plan and show in the workspace, with nothing from the user's shell.
 * `get`, not `init`: init wants an installation source even for a provider
 * that `dev_overrides` replaces; the modules are all that need installing.
 */
async function plan(
  tools: Tools,
  ws: string,
  budget: Budget,
): Promise<Planned> {
  if (budget.left-- <= 0)
    throw new Abandon(`over the budget of ${PLAN_BUDGET} plans`)
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: ws,
    TMPDIR: ws,
    TF_CLI_CONFIG_FILE: tools.cliConfig,
    TF_IN_AUTOMATION: '1',
    CHECKPOINT_DISABLE: '1',
    TFCOREMOCK_DYNAMIC_RESOURCES_FILE: path.join(ws, 'dynamic_resources.json'),
  }
  // Each call gets what is left of the case's time, not the same again.
  const opts = () => {
    const timeout = budget.until - Date.now()
    if (timeout <= 0) throw new Abandon(`over ${CASE_MS / 1000} s`)
    return { cwd: ws, env, maxBuffer: 256 * 1024 * 1024, timeout }
  }
  const clean = (s: string) =>
    s
      .split(ws + path.sep)
      .join('')
      .split(ws)
      .join('')
  const abandon = (step: string, e: unknown) =>
    new Abandon(
      cutShort(e) ?? `${step} failed: ${clean(stderrOf(e)).slice(0, 400)}`,
    )
  try {
    await run(tools.tofu, ['get', '-no-color'], opts())
  } catch (e) {
    if (e instanceof Abandon) throw e
    // A module that cannot be installed is so for every world: not a refusal.
    throw abandon('get', e)
  }
  const outside = moduleOutside(readModuleList(ws), ws)
  if (outside !== undefined)
    throw new Abandon(`a module from outside the case: ${clean(outside)}`)
  try {
    await run(
      tools.tofu,
      [
        'plan',
        '-input=false',
        '-lock=false',
        '-no-color',
        '-json',
        '-out=plan.bin',
      ],
      opts(),
    )
  } catch (e) {
    if (e instanceof Abandon) throw e
    const refused = cutShort(e) ? undefined : diagnosticsOf(e)
    if (refused === undefined) throw abandon('plan', e)
    return { ok: false, error: clean(refused) }
  }
  try {
    const shown = await run(tools.tofu, ['show', '-json', 'plan.bin'], opts())
    return { ok: true, plan: JSON.parse(shown.stdout) }
  } catch (e) {
    if (e instanceof Abandon) throw e
    throw abandon('show', e)
  }
}

interface Planning {
  /** The instances of every world OpenTofu planned. */
  readonly instances: Instance[]
  /** Those worlds' names. */
  readonly worlds: string[]
  /** The worlds it refused, and why. */
  readonly refused: string[]
  /** Whether each world refused would be refused whatever its values. */
  readonly exact: boolean
}

/**
 * Plan every world at once; if OpenTofu refuses, plan each alone and keep
 * those it accepts. A world it refuses is left out, but it may stand for
 * inputs Terraform would run: a known value where the oracle gave an unknown,
 * another text than the sentinel. So a P could be given only when each
 * refusal holds whatever is given (`exact`, `holdsForAnyValue`); no plan
 * gives one for now (`withholdPass`).
 */
async function planWorlds(
  tools: Tools,
  ws: string,
  budget: Budget,
  root: string,
  worlds: readonly World[],
): Promise<Planning | string> {
  const names = worlds.map((_, i) => `w${i}`)
  fs.writeFileSync(path.join(ws, 'main.tf'), wrapper(root, worlds))
  const all = await plan(tools, ws, budget)
  if (all.ok)
    return {
      instances: instancesOf(all.plan),
      worlds: names,
      refused: [],
      exact: true,
    }
  if (worlds.length === 1) return all.error
  const instances: Instance[] = []
  const planned: string[] = []
  const refused: string[] = []
  let exact = true
  for (const [i, world] of worlds.entries()) {
    const name = names[i] as string
    fs.writeFileSync(path.join(ws, 'main.tf'), wrapper(root, [world], [name]))
    const one = await plan(tools, ws, budget)
    if (one.ok) {
      instances.push(...instancesOf(one.plan))
      planned.push(name)
    } else {
      refused.push(`${name} ${JSON.stringify(world)}: ${one.error}`)
      exact &&= holdsForAnyValue(one.error)
    }
  }
  if (planned.length === 0) return all.error
  return { instances, worlds: planned, refused, exact }
}

/** The rule's instances in one run: by world, then by paired address. */
function byWorld(
  instances: readonly Instance[],
  types: ReadonlySet<string>,
): Map<string, Map<string, Instance>> {
  const worlds = new Map<string, Map<string, Instance>>()
  for (const i of instances) {
    if (!types.has(i.type)) continue
    const w = worlds.get(i.world) ?? new Map<string, Instance>()
    w.set(pairKey(i.address), i)
    worlds.set(i.world, w)
  }
  return worlds
}

/** Fold instance labels into a rule label; one unknown instance spoils it. */
function ruleLabel(
  perInstance: Iterable<readonly WorldVerdict[]>,
): string | undefined {
  let allowed: Allowed = ['P']
  for (const worlds of perInstance) {
    const one = instanceLabel(worlds)
    if (!one) return undefined
    allowed = combine(allowed, one)
  }
  return labelOf(allowed)
}

/**
 * Each instance's verdict in every world: an instance a world does not plan
 * passes there.
 */
function acrossWorlds(
  worlds: readonly string[],
  runs: ReadonlyArray<Map<string, Map<string, Instance>>>,
  verdict: (
    found: ReadonlyArray<Instance | undefined>,
    world: string,
  ) => WorldVerdict,
): WorldVerdict[][] {
  const keys = new Set<string>()
  for (const r of runs)
    for (const w of r.values()) for (const k of w.keys()) keys.add(k)
  return [...keys].map((key) =>
    worlds.map((w) => {
      const found = runs.map((r) => r.get(w)?.get(key))
      return found.every((f) => !f) ? 'P' : verdict(found, w)
    }),
  )
}

/** Label every rule of one case. */
export async function labelCase(
  c: CaseInput,
  rules: readonly Rule[],
  tools: Tools,
  work: string,
): Promise<CaseLabel> {
  const labels: Record<string, string> = {}
  const notes: Record<string, string> = {}
  const refused: string[] = []
  // The oracle reads a rule by its id: two rules that share one would mix one's
  // types with the other's condition.
  const uses = new Map<string, number>()
  for (const r of rules) uses.set(r.id, (uses.get(r.id) ?? 0) + 1)
  const all = new Map<string, Condition>()
  for (const r of rules) {
    if ((uses.get(r.id) ?? 0) > 1) {
      notes[r.id] = 'two rules share this id: the oracle reads a rule by its id'
      continue
    }
    const cond = scoped(r)
    if (typeof cond === 'string') notes[r.id] = cond
    else all.set(r.id, cond)
  }
  const result = () => ({ labels, notes, refused })
  const skip = (why: string) => {
    for (const id of all.keys()) notes[id] = why
    return result()
  }
  if (all.size === 0) return result()
  const parsed = await parseCase(c.files)
  if (typeof parsed === 'string') return skip(parsed)
  const why = unsupported(c.files, parsed, c.root)
  if (why) return skip(why)

  const typesOf = (id: string): Set<string> => {
    const target = rules.find((r) => r.id === id)?.target
    return new Set(target?.kind === 'resource' ? target.types : [])
  }
  /** The attribute that, where it is true, leaves a resource out of the rule. */
  const leftOut = (id: string) => rules.find((r) => r.id === id)?.unlessTrue
  // A rule that judges resources, none of whose types the case declares, has
  // nothing to judge in any world: no input makes a resource of a type no
  // block names. A child it judges with them the oracle does not read, nor a
  // case with a type named like the rule's (`namedLike`), which the rule may
  // judge too. Only `resource` blocks count: a case with a data source is not
  // labelled (`unsupported`), so a rule on one never gets here.
  const declared = new Set(
    parsed.flatMap((f) => [...resourcesOf(f)].map(([type]) => type)),
  )
  const several = manyProviders(parsed)
  const conditions = new Map<string, Condition>()
  for (const [id, cond] of all) {
    const judged = judgedTypes(cond.kind, [...typesOf(id)])
    const child = judged?.children.find((t) => declared.has(t))
    if (child)
      notes[id] =
        `a rule on ${judged?.types.join(', ')} judges ${child} too, which the oracle does not read`
    else if (judged && !judged.types.some((t) => declared.has(t))) {
      const kin = namedLike(judged.types, declared)
      if (kin)
        notes[id] =
          `the case declares ${kin.type}, named like ${kin.like}: the oracle does not know whether the rule judges it`
      else labels[id] = 'P'
    } else if (leftOut(id))
      notes[id] =
        `left out where ${leftOut(id)} is true, which the oracle does not read`
    else if (!planned(cond))
      notes[id] = `${cond.kind} is not read by the oracle`
    else if (isAssociation(cond)) {
      const unknown = [...typesOf(id)].find(
        (t) => declared.has(t) && !identifiedBy(t, cond.childType, cond.via),
      )
      if (unknown)
        notes[id] =
          `what ${cond.childType}.${cond.via} names on ${unknown} is not known`
      else if (several)
        notes[id] =
          'names in more than one provider configuration: one may be in another account or region'
      else conditions.set(id, cond)
    } else conditions.set(id, cond)
  }
  if (conditions.size === 0) return result()

  const schema = buildSchema(parsed)
  const vars = rootVariables(parsed, c.root)
  const ws = fs.mkdtempSync(path.join(work, 'case-'))
  const budget: Budget = { left: PLAN_BUDGET, until: Date.now() + CASE_MS }
  try {
    const caseDir = path.join(ws, 'case')
    for (const [rel, text] of Object.entries(c.files)) {
      const file = inside(caseDir, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    fs.writeFileSync(
      path.join(ws, 'dynamic_resources.json'),
      JSON.stringify(schema),
    )

    // Value rules: the unknown run.
    const valueRules = [...conditions].filter(([, cond]) =>
      VALUE_KINDS.has(cond.kind),
    )
    if (valueRules.length > 0) {
      const worlds = worldsOf(valueDomains(vars))
      const u = worlds
        ? await planWorlds(tools, ws, budget, c.root, worlds)
        : 'too many worlds'
      if (typeof u !== 'string')
        refused.push(...u.refused.map((r) => `unknown run ${r}`))
      for (const [id, cond] of valueRules) {
        if (typeof u === 'string') {
          notes[id] = `unknown run: ${u}`
          continue
        }
        const label = ruleLabel(
          acrossWorlds(u.worlds, [byWorld(u.instances, typesOf(id))], ([i]) =>
            i ? valueVerdict(cond, i.type, i.value) : 'P',
          ),
        )
        const withheld = withholdPass(label, { exact: u.exact, planned: true })
        if (withheld) notes[id] = withheld
        else if (label) labels[id] = label
        else notes[id] = 'a value the oracle cannot read'
      }
    }

    // The sentinel runs' inputs: a number for each free variable, then for
    // each computed text attribute another block reads.
    const numbers = new Map<string, number>()
    const inputs = new Set<number>()
    for (const v of vars)
      if (v.free) {
        const n = numbers.size + 1
        numbers.set(v.name, n)
        inputs.add(n)
      }
    const overrides = new Map<string, Override[]>()
    for (const ref of computedRefs(parsed)) {
      // The mock gives `id` itself, as text; the schema does not declare it.
      const text =
        ref.attr === 'id' ||
        schema[ref.type]?.attributes[ref.attr]?.type === 'string'
      if (!text) continue
      const n = numbers.size + 1
      numbers.set(`\0${ref.dir}\0${ref.type}.${ref.name}.${ref.attr}`, n)
      overrides.set(ref.dir, [
        ...(overrides.get(ref.dir) ?? []),
        { type: ref.type, name: ref.name, attr: ref.attr, n, each: ref.each },
      ])
    }
    const texts = parsed.flatMap((f) => [...stringsIn(f.json)])
    const conds = conditionVars(texts)

    /**
     * Plan with sentinels, once per set. An untyped variable has no kind to
     * read; try them until every set plans. A P would need the first
     * (`first`): a kind given up on left inputs untried. None is given from
     * these runs for now (`withholdPass`: `sentinel`, `links`).
     */
    const sentinelRuns = async (
      name: string,
      sets: readonly (1 | 2)[],
      perInstance: boolean,
    ) => {
      let runs: Planning[] = []
      let bools = new Map<string, boolean>()
      let failed: string | undefined
      let first = true
      for (const [attempt, kinds] of kindAttempts(vars, conds).entries()) {
        first = attempt === 0
        runs = []
        failed = undefined
        for (const set of sets) {
          const worlds = worldsOf(literalDomains(vars, kinds, set, numbers))
          if (!worlds) {
            failed = 'too many worlds'
            break
          }
          for (const [dir, list] of overrides)
            fs.writeFileSync(
              inside(caseDir, path.join(dir, OVERRIDE)),
              overrideHcl(list, set, perInstance),
            )
          const p = await planWorlds(tools, ws, budget, c.root, worlds)
          if (typeof p === 'string') {
            failed = `${name} ${set}: ${p}`
            break
          }
          runs.push(p)
          bools = new Map(
            worlds.map((w, i) => [
              `w${i}`,
              Object.values(w).some((v) => v === 'true' || v === 'false'),
            ]),
          )
        }
        if (!failed) break
      }
      for (const [i, p] of runs.entries())
        refused.push(...p.refused.map((r) => `${name} ${sets[i]} ${r}`))
      return { runs, bools, failed, first }
    }

    // denyLiteral: the two sentinel runs.
    const literalRules = [...conditions].filter(
      ([, cond]) => cond.kind === 'denyLiteral',
    )
    if (literalRules.length > 0) {
      const {
        runs: [one, two],
        bools,
        failed,
        first,
      } = await sentinelRuns('sentinel run', [1, 2], false)
      // Only a world both runs planned: the same inputs, other sentinels.
      const worlds = one?.worlds.filter((w) => two?.worlds.includes(w)) ?? []
      for (const [id, cond] of literalRules) {
        if (failed || !one || !two) {
          notes[id] = failed ?? 'no sentinel run'
          continue
        }
        const attrs = (cond as Extract<Condition, { kind: 'denyLiteral' }>)
          .attrs
        const types = typesOf(id)
        const per = acrossWorlds(
          worlds,
          [byWorld(one.instances, types), byWorld(two.instances, types)],
          ([x, y], w) =>
            x && y
              ? literalVerdict(attrs, x.value, y.value, bools.get(w))
              : '?',
        )
        const label = ruleLabel(per)
        const withheld = withholdPass(label, {
          exact: first && one.exact && two.exact,
          sentinel: true,
        })
        if (withheld) notes[id] = withheld
        else if (label) labels[id] = label
        else notes[id] = 'a value one sentinel run did not know or did not plan'
      }
    }

    // Associations: the association run, each instance's computed text its
    // own, so a child's value names one parent.
    const associationRules = [...conditions].flatMap(([id, cond]) =>
      isAssociation(cond) ? [[id, cond] as const] : [],
    )
    if (associationRules.length > 0) {
      const {
        runs: [one],
        failed,
        first,
      } = await sentinelRuns('association run', [1], true)
      const fromInput = (text: string) =>
        sentinelsIn(text).some((s) => s.set === 1 && inputs.has(s.n))
      const sets = setsByResource(parsed)
      // What a child's value names on a parent of its type, and what its
      // block sets. A parent whose block the oracle cannot find sets every
      // attribute: an unknown there may be any name, not one the provider
      // makes.
      const parentOf = (i: Instance, cond: Association): Parent | undefined => {
        const m = RESOURCE_ADDRESS.exec(i.address)
        const attrs =
          m?.[1] === undefined
            ? undefined
            : identifiedBy(m[1], cond.childType, cond.via)
        if (!m || !attrs) return undefined
        const given = sets.get(`${m[1]}.${m[2]}`)
        return { value: i.value, sets: given ?? new Set(attrs), attrs }
      }
      for (const [id, cond] of associationRules) {
        if (failed || !one) {
          notes[id] = failed ?? 'no association run'
          continue
        }
        const parents = byWorld(one.instances, typesOf(id))
        const children = byWorld(one.instances, new Set([cond.childType]))
        // A parent it cannot read is `?`.
        const linksIn = (w: string) => {
          const read = new Map<string, Parent>()
          const unread: string[] = []
          for (const [k, i] of parents.get(w) ?? []) {
            const p = parentOf(i, cond)
            if (p) read.set(k, p)
            else unread.push(k)
          }
          const links = associationLinks(
            read,
            [...(children.get(w)?.values() ?? [])].map((i) => i.value),
            cond.via,
            fromInput,
          )
          for (const k of unread) links.set(k, '?')
          return links
        }
        const links = new Map(one.worlds.map((w) => [w, linksIn(w)]))
        const per = acrossWorlds(one.worlds, [parents], ([p], w) =>
          p
            ? associationVerdict(
                cond.kind,
                links.get(w)?.get(pairKey(p.address)) ?? '?',
              )
            : 'P',
        )
        const label = ruleLabel(per)
        const withheld = withholdPass(label, {
          exact: first && one.exact,
          links: true,
        })
        if (withheld) notes[id] = withheld
        else if (label) labels[id] = label
        else notes[id] = 'a parent or a child the association run cannot read'
      }
    }
  } catch (e) {
    if (!(e instanceof Abandon)) throw e
    // A rule the first run already gave a note keeps it.
    for (const id of conditions.keys())
      if (!(id in labels)) notes[id] ??= e.message
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
  return result()
}
