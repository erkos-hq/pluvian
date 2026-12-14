/**
 * Label one corpus case with OpenTofu (scripts/oracle/README.md).
 *
 * The case's root is called once per world by a wrapper module. The unknown
 * run leaves text and numbers unknown: OpenTofu's own answer for the value
 * rules. The two sentinel runs give text a sentinel: where a `denyLiteral`
 * value comes from.
 */
import { parse } from '@cdktf/hcl2json'
import * as fs from 'fs'
import * as path from 'path'
import type { Condition, Rule } from '../../src/spec/rule'
import {
  combine,
  instanceLabel,
  labelOf,
  withholdPass,
  type Allowed,
  type WorldVerdict,
} from './classify'
import { instancesOf, pairKey, type Instance } from './plan'
import {
  buildSchema,
  computedRefs,
  rootVariables,
  stringsIn,
  type ParsedFile,
} from './schema'
import { runGroup as run } from './proc'
import type { Tools } from './tools'
import { literalVerdict, valueVerdict } from './verdicts'
import {
  branchesOnValue,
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

/** The one condition the oracle reads on a rule, or why it reads none. */
function readable(rule: Rule): Condition | string {
  if (rule.target.kind !== 'resource') return 'not a rule on resource types'
  if (rule.environment || rule.providerAlias || rule.regions)
    return 'scoped to an environment, a provider or a region'
  if (rule.conditions.length !== 1) return 'more than one condition'
  const [c] = rule.conditions as [Condition]
  if (c.kind !== 'denyLiteral' && !VALUE_KINDS.has(c.kind))
    return `${c.kind} is not read by the oracle`
  return c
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
  for (const name of Object.keys(files)) {
    if (name.endsWith('.tofu') || name.endsWith('.tofu.json'))
      return 'an OpenTofu file'
    // As OpenTofu writes it, and as a disk that ignores case finds it.
    const at = path.posix.dirname(path.posix.normalize(name)).toLowerCase()
    if (/\.tfvars(\.json)?$/.test(name) && at === root.toLowerCase())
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
  for (const text of Object.values(files))
    if (READS_FILE.test(text)) return 'the name of a function that reads a file'
  return undefined
}

/** Every `.tf` and `.tf.json` file of the case, parsed. */
async function parseCase(
  files: Record<string, string>,
): Promise<ParsedFile[] | string> {
  const parsed: ParsedFile[] = []
  for (const [name, text] of Object.entries(files)) {
    if (!/\.tf(\.json)?$/.test(name)) continue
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

const OVERRIDE = 'zzzz_pluvian_oracle_override.tf'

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
 * another text than the sentinel. So a P is given only when each refusal
 * holds whatever is given (`exact`, `holdsForAnyValue`).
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
  const conditions = new Map<string, Condition>()
  for (const r of rules) {
    const cond = readable(r)
    if (typeof cond === 'string') notes[r.id] = cond
    else conditions.set(r.id, cond)
  }
  const result = () => ({ labels, notes, refused })
  const skip = (why: string) => {
    for (const id of conditions.keys()) notes[id] = why
    return result()
  }
  if (conditions.size === 0) return result()
  const parsed = await parseCase(c.files)
  if (typeof parsed === 'string') return skip(parsed)
  const why = unsupported(c.files, parsed, c.root)
  if (why) return skip(why)

  const schema = buildSchema(parsed)
  const vars = rootVariables(parsed, c.root)
  const typesOf = (id: string): Set<string> => {
    const target = rules.find((r) => r.id === id)?.target
    return new Set(target?.kind === 'resource' ? target.types : [])
  }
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
    const valueRules = [...conditions].filter(
      ([, cond]) => cond.kind !== 'denyLiteral',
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
        const per = acrossWorlds(
          u.worlds,
          [byWorld(u.instances, typesOf(id))],
          ([i]) => (i ? valueVerdict(cond, i.type, i.value) : 'P'),
        )
        const label = ruleLabel(per)
        const withheld = withholdPass(label, {
          exact: u.exact,
          branches: false,
        })
        if (withheld) notes[id] = withheld
        else if (label) labels[id] = label
        else notes[id] = 'a value the oracle cannot read'
      }
    }

    // denyLiteral: the two sentinel runs.
    const literalRules = [...conditions].filter(
      ([, cond]) => cond.kind === 'denyLiteral',
    )
    if (literalRules.length > 0) {
      const numbers = new Map<string, number>()
      for (const v of vars) if (v.free) numbers.set(v.name, numbers.size + 1)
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
          { type: ref.type, name: ref.name, attr: ref.attr, n },
        ])
      }
      const texts = parsed.flatMap((f) => [...stringsIn(f.json)])
      const conds = conditionVars(texts)
      const branches = branchesOnValue(texts)
      // An untyped variable has no kind to read; try them until both plan.
      // A P needs the first: a kind given up on left inputs untried.
      let runs: Planning[] = []
      let bools = new Map<string, boolean>()
      let failed: string | undefined
      let first = true
      for (const [attempt, kinds] of kindAttempts(vars, conds).entries()) {
        first = attempt === 0
        runs = []
        failed = undefined
        for (const set of [1, 2] as const) {
          const worlds = worldsOf(literalDomains(vars, kinds, set, numbers))
          if (!worlds) {
            failed = 'too many worlds'
            break
          }
          for (const [dir, list] of overrides)
            fs.writeFileSync(
              inside(caseDir, path.join(dir, OVERRIDE)),
              overrideHcl(list, set),
            )
          const p = await planWorlds(tools, ws, budget, c.root, worlds)
          if (typeof p === 'string') {
            failed = `sentinel run ${set}: ${p}`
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
      for (const [set, p] of runs.entries())
        refused.push(...p.refused.map((r) => `sentinel run ${set + 1} ${r}`))
      const [one, two] = runs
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
          branches,
        })
        if (withheld) notes[id] = withheld
        else if (label) labels[id] = label
        else notes[id] = 'a value one sentinel run did not know or did not plan'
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
