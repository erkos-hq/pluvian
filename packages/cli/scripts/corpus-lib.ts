/**
 * The gate corpus: the cases the step 7c gates wrote (tests/corpus/README.md),
 * each run through the real `check` and compared with a recorded baseline.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { check } from '../src/cli/check'
import { importSpecModule, loadSpec } from '../src/spec/load'
import type { Rule } from '../src/spec/rule'
import {
  checksRun,
  diffVerdicts,
  toVerdicts,
  type CaseResult,
  type Count,
} from './verdicts'

export const CORPUS_DIR = path.join(__dirname, '..', 'tests', 'corpus')
export const FIXTURES = path.join(CORPUS_DIR, 'fixtures')
export const BASELINE = path.join(FIXTURES, 'baseline.json')
export const LABELS = path.join(FIXTURES, 'labels.json')
export const HAND_LABELS = path.join(FIXTURES, 'hand-labels.json')

export interface CorpusCase {
  readonly id: string
  readonly spec: string
  /** The folder checked: `tf` or `env`. */
  readonly root: string
  /** Paths relative to the case folder, so modules beside the root travel. */
  readonly files: Record<string, string>
  /** The verdict the case's author expected (rounds 22–23): `V`, `P|C` … */
  readonly want?: string
  readonly note?: string
}

export interface Corpus {
  readonly imports: string[]
  readonly specs: Record<string, string>
  readonly cases: CorpusCase[]
}

const readJson = <T>(file: string): T =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as T

/**
 * A case with 2,000 brackets in each other, for which the parser has not enough
 * stack. Its runtime may then never finish the next text (ROADMAP), so it is the
 * last one.
 */
const TOO_DEEP = 'gate22/cases/g22p/p11-ternary-huge-paren-branch'

export function loadCorpus(dir: string = FIXTURES): Corpus {
  const { imports, specs } = readJson<Pick<Corpus, 'imports' | 'specs'>>(
    path.join(dir, 'specs.json'),
  )
  const cases = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('cases-') && f.endsWith('.json'))
    .sort()
    .flatMap((f) => readJson<CorpusCase[]>(path.join(dir, f)))
    .sort((a, b) => Number(a.id === TOO_DEEP) - Number(b.id === TOO_DEEP))
  return { imports, specs, cases }
}

/** The spec file for a case: the loader aliases the package to this engine. */
export function specSource(imports: readonly string[], body: string): string {
  const bad = imports.find((name) => !/^\w+$/.test(name))
  if (bad !== undefined) throw new Error(`refusing import name: ${bad}`)
  return `import { ${imports.join(', ')} } from '@erkos/pluvian'\n${body}`
}

/**
 * Each spec's validated rules, by the spec's key, through the engine's own
 * loader. The spec files are written to `work`.
 */
export async function rulesBySpec(
  { imports, specs }: Pick<Corpus, 'imports' | 'specs'>,
  work: string,
): Promise<Map<string, Rule[]>> {
  const out = new Map<string, Rule[]>()
  for (const [key, body] of Object.entries(specs)) {
    if (!/^\w+$/.test(key)) throw new Error(`refusing spec key: ${key}`)
    const file = path.join(work, `${key}.ts`)
    fs.writeFileSync(file, specSource(imports, body))
    const builders = await importSpecModule(file)
    if (!builders.ok) throw new Error(`spec ${key} does not load`)
    const rules = loadSpec(builders.value)
    if (!rules.ok) throw new Error(`spec ${key} is not valid`)
    out.set(key, rules.value)
  }
  return out
}

/** A case file's full path; the runner's own config is not the case's to set. */
function inside(project: string, rel: string): string {
  const full = path.resolve(project, rel)
  const first = path.relative(project, full).split(path.sep)[0]
  if (
    path.isAbsolute(rel) ||
    !full.startsWith(project + path.sep) ||
    first === 'pluvian.json' ||
    first === '.pluvian'
  )
    throw new Error(`refusing case file: ${rel}`)
  return full
}

const kindOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'kind' in error
    ? String(error.kind)
    : 'unknown'

/**
 * Write one case as a project under `workDir` and check it. An engine error or
 * an exception is a result (`error`), not a failure of the runner.
 */
export async function runCase(
  workDir: string,
  spec: string,
  root: string,
  files: Record<string, string>,
): Promise<CaseResult> {
  if (!/^[\w-]+$/.test(root)) throw new Error(`refusing case root: ${root}`)
  const project = fs.mkdtempSync(path.join(workDir, 'case-'))
  for (const [rel, content] of Object.entries(files)) {
    const file = inside(project, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  fs.mkdirSync(path.join(project, '.pluvian'))
  fs.writeFileSync(path.join(project, '.pluvian', 'spec.ts'), spec)
  fs.writeFileSync(
    path.join(project, 'pluvian.json'),
    JSON.stringify({
      spec: '.pluvian/spec.ts',
      terraform: [{ path: `./${root}`, environment: 'production' }],
    }),
  )
  try {
    const report = await check(project, '0.0.0', { enforcePin: false })
    if (!report.ok)
      return { error: kindOf(report.error), passed: 0, findings: {} }
    return toVerdicts(report.value)
  } catch (e) {
    const name = e instanceof Error ? e.name : 'unknown'
    return { error: `threw ${name}`, passed: 0, findings: {} }
  }
}

/** Run every case, in order, in a temp folder that is removed afterwards. */
export async function runCorpus(
  corpus: Corpus,
): Promise<Map<string, CaseResult>> {
  const ids = new Set<string>()
  for (const c of corpus.cases) {
    if (ids.has(c.id)) throw new Error(`duplicate case id: ${c.id}`)
    ids.add(c.id)
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-corpus-'))
  const results = new Map<string, CaseResult>()
  try {
    for (const c of corpus.cases) {
      const body = corpus.specs[c.spec]
      if (body === undefined) throw new Error(`no spec ${c.spec} for ${c.id}`)
      results.set(
        c.id,
        await runCase(work, specSource(corpus.imports, body), c.root, c.files),
      )
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  return results
}

export type Baseline = Record<string, CaseResult>

export const readBaseline = (file: string = BASELINE): Baseline =>
  fs.existsSync(file) ? readJson<Baseline>(file) : {}

/** One case per line, so a baseline change reads as a list of cases. */
export function serializeBaseline(
  results: ReadonlyMap<string, CaseResult>,
): string {
  const lines = [...results.keys()]
    .sort()
    .map((id) => `${JSON.stringify(id)}:${JSON.stringify(results.get(id))}`)
  return `{\n${lines.join(',\n')}\n}\n`
}

/** OpenTofu's verdict per case and rule: `V`, `P`, `C` or `V|C` (scripts/oracle). */
export type Labels = Record<string, Record<string, string>>

/** A label for a rule OpenTofu cannot answer, and why it holds. */
export interface HandLabel {
  readonly label: string
  readonly why: string
}

const SPELLINGS = new Set(['V', 'P', 'C', 'V|C'])

const isHandLabel = (x: unknown): x is HandLabel =>
  typeof x === 'object' &&
  x !== null &&
  typeof (x as HandLabel).label === 'string' &&
  SPELLINGS.has((x as HandLabel).label) &&
  typeof (x as HandLabel).why === 'string' &&
  (x as HandLabel).why.trim() !== ''

const isRules = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

/** A labels file: an object of cases, or none if there is no file. */
function readIf(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {}
  const data: unknown = readJson(file)
  if (!isRules(data))
    throw new Error(`${path.basename(file)}: needs an object of cases`)
  return data
}

/**
 * OpenTofu's labels, and a hand label for a rule it gives none
 * (tests/corpus/README.md). Each label is one the gate reads; a hand label
 * needs a reason, and none may stand where OpenTofu gives a label: when the
 * oracle learns a rule, its hand label goes.
 */
export function readLabels(
  file: string = LABELS,
  hand: string = HAND_LABELS,
): Labels {
  // A Map, so no key the files spell can reach an object's prototype.
  const out = new Map<string, Record<string, string>>()
  for (const [id, rules] of Object.entries(readIf(file))) {
    if (!isRules(rules))
      throw new Error(`label ${id}: needs an object of rules`)
    for (const [rule, label] of Object.entries(rules))
      if (typeof label !== 'string' || !SPELLINGS.has(label))
        throw new Error(
          `label ${id} ${rule}: ${JSON.stringify(label)} is not V, P, C or V|C`,
        )
    out.set(id, { ...(rules as Record<string, string>) })
  }
  for (const [id, rules] of Object.entries(readIf(hand))) {
    if (!isRules(rules))
      throw new Error(`hand label ${id}: needs an object of rules`)
    for (const [rule, entry] of Object.entries(rules)) {
      const where = `hand label ${id} ${rule}`
      if (!isHandLabel(entry))
        throw new Error(`${where}: needs a label (V, P, C or V|C) and why`)
      const given = out.get(id)
      if (given && Object.hasOwn(given, rule))
        throw new Error(
          `${where}: OpenTofu labels it ${given[rule]}, so the hand label goes`,
        )
      out.set(id, { ...given, [rule]: entry.label })
    }
  }
  return Object.fromEntries(out)
}

// The gate's own order, not the oracle's (scripts/oracle/classify.ts): the
// gate reads labels as data and does not load the oracle.
const RANK: Record<string, number> = { P: 0, C: 1, V: 2 }

/** The engine's verdict on one key: a violation of any effect, then could-not-evaluate. */
const verdictOf = (n: Count = {}): string =>
  n.v || n.a || n.w ? 'V' : n.c ? 'C' : 'P'

/**
 * Whether a rule's label lets a move toward unsafe stand: its verdict changed,
 * and the new one is no less than the label allows. A rule's label is the
 * strictest of its instances', so what it allows each of them allows too. A
 * move within one verdict (an effect, a count) is not the label's to judge.
 */
function labelAllows(label: string, before?: Count, after?: Count): boolean {
  const least = Math.min(
    ...label.split('|').map((l) => RANK[l] ?? Number.POSITIVE_INFINITY),
  )
  const is = verdictOf(after)
  return verdictOf(before) !== is && (RANK[is] ?? 0) >= least
}

export interface CaseChange {
  readonly id: string
  /**
   * Any move toward unsafe in this case, the case gone from the corpus, or a
   * new case that tests nothing.
   */
  readonly unsafe: boolean
  readonly detail: string
}

/** Whether any rule was evaluated; the engine's own notices are not rules. */
const evaluates = (result: CaseResult): boolean =>
  checksRun({
    ...result,
    findings: Object.fromEntries(
      Object.entries(result.findings).filter(
        ([key]) => !key.startsWith('pluvian.'),
      ),
    ),
  }) > 0

/** A case with no baseline. One that errors or checks nothing tests nothing. */
function newCase(id: string, result: CaseResult): CaseChange {
  const wrong = result.error
    ? `does not run (${result.error})`
    : !evaluates(result)
      ? 'checks nothing'
      : ''
  return wrong
    ? { id, unsafe: true, detail: `new case that ${wrong}` }
    : { id, unsafe: false, detail: 'new case, no baseline' }
}

/**
 * Each case whose verdicts moved. A move toward unsafe on a rule with a label
 * is judged against the label, any other against the baseline (DECISIONS
 * 2026-12-07, "the gate criterion").
 */
export function compareWithBaseline(
  baseline: Baseline,
  results: ReadonlyMap<string, CaseResult>,
  labels: Labels = {},
): CaseChange[] {
  const changes: CaseChange[] = []
  for (const [id, after] of results) {
    const before = baseline[id]
    if (!before) {
      changes.push(newCase(id, after))
      continue
    }
    const moves = diffVerdicts(before, after).map((m) => {
      const label = m.key.startsWith('(')
        ? undefined
        : labels[id]?.[m.key.split('|')[0] ?? '']
      if (!label) return { ...m, label: '' }
      const allowed = labelAllows(
        label,
        before.findings[m.key],
        after.findings[m.key],
      )
      return { ...m, unsafe: m.unsafe && !allowed, label: ` (label ${label})` }
    })
    if (moves.length === 0) continue
    changes.push({
      id,
      unsafe: moves.some((m) => m.unsafe),
      detail: moves
        .map(
          (m) =>
            `${m.unsafe ? 'UNSAFE ' : ''}${m.key}: ${m.before} -> ${m.after}${m.label}`,
        )
        .join('; '),
    })
  }
  for (const id of Object.keys(baseline))
    if (!results.has(id))
      changes.push({
        id,
        unsafe: true,
        detail: 'case removed from the corpus',
      })
  return changes.sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** Every unsafe change, then the first `limit` others. */
export function formatChanges(
  changes: readonly CaseChange[],
  limit = 40,
): string {
  const unsafe = changes.filter((c) => c.unsafe)
  const safe = changes.filter((c) => !c.unsafe)
  const head = `${changes.length} case(s) changed: ${unsafe.length} toward unsafe, ${safe.length} not`
  const lines = [...unsafe, ...safe.slice(0, limit)].map(
    (c) => `  ${c.id}: ${c.detail}`,
  )
  const more =
    safe.length > limit ? [`  … and ${safe.length - limit} more`] : []
  return [head, ...lines, ...more].join('\n')
}

export type Update =
  { readonly write: true } | { readonly write: false; readonly reason: string }

/** Whether `corpus:update` may overwrite the baseline. */
export function decideUpdate(
  baseline: Baseline,
  changes: readonly CaseChange[],
  args: readonly string[],
): Update {
  if (Object.keys(baseline).length === 0)
    return args.includes('--init')
      ? { write: true }
      : { write: false, reason: 'no baseline: --init records the first one' }
  if (changes.some((c) => c.unsafe) && !args.includes('--allow-unsafe'))
    return {
      write: false,
      reason:
        'verdicts moved toward unsafe (--allow-unsafe to record them anyway)',
    }
  return { write: true }
}
