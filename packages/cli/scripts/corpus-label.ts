/**
 * Label the gate corpus with OpenTofu (scripts/oracle/README.md).
 *
 *   npm run corpus:label                    label every case
 *   npm run corpus:label -- --only gate22/  only the cases whose id starts so
 *   npm run corpus:label -- --jobs 4        how many cases at once
 *
 * Writes tests/corpus/fixtures/labels.json (committed) and, for each rule left
 * without a label, why: tests/corpus/oracle-out/notes.json (not committed).
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { importSpecModule, loadSpec } from '../src/spec/load'
import type { Rule } from '../src/spec/rule'
import { CORPUS_DIR, LABELS, loadCorpus, specSource } from './corpus-lib'
import { labelArgs } from './oracle/args'
import { eachStep, stopAll } from './oracle/proc'
import { labelCase, type CaseLabel } from './oracle/run'
import { ensureTools, removeDownload } from './oracle/tools'

const OUT = path.join(CORPUS_DIR, 'oracle-out')

/** Each spec's validated rules, through the engine's own loader. */
async function rulesOf(
  imports: readonly string[],
  specs: Record<string, string>,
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

/** One case per line, sorted: a change reads as a list of cases. */
const oneCasePerLine = (entries: ReadonlyMap<string, unknown>): string =>
  `{\n${[...entries.keys()]
    .sort()
    .map((id) => `${JSON.stringify(id)}:${JSON.stringify(entries.get(id))}`)
    .join(',\n')}\n}\n`

async function main(): Promise<number> {
  const { only, jobs } = labelArgs(
    process.argv.slice(2),
    os.availableParallelism(),
  )
  const corpus = loadCorpus()
  const cases = corpus.cases.filter((c) => c.id.startsWith(only))
  // tofu runs in process groups of its own, which neither Ctrl-C nor a closed
  // terminal reaches: stop it, and remove the work folder and a download under
  // way, on each of them.
  // A holder, not the folder: a signal may come before there is one.
  const made: { work?: string } = {}
  process.on('exit', stopAll)
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)
    process.on(signal, () => {
      for (const why of eachStep([
        stopAll,
        removeDownload,
        () =>
          made.work && fs.rmSync(made.work, { recursive: true, force: true }),
      ]))
        console.error(`could not clean up: ${why}`)
      process.exit(code)
    })
  const tools = await ensureTools()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-oracle-'))
  made.work = work
  const results = new Map<string, CaseLabel>()
  const started = Date.now()
  try {
    const rules = await rulesOf(corpus.imports, corpus.specs, work)
    let next = 0
    const worker = async () => {
      while (next < cases.length) {
        const c = cases[next++]
        if (!c) break
        try {
          results.set(
            c.id,
            await labelCase(c, rules.get(c.spec) ?? [], tools, work),
          )
        } catch (e) {
          next = cases.length // the other workers take no new case
          throw e
        }
        if (results.size % 100 === 0)
          console.log(
            `  ${results.size}/${cases.length} (${((Date.now() - started) / 1000).toFixed(0)}s)`,
          )
      }
    }
    // Every worker ends before the work folder goes, even when one fails.
    const ended = await Promise.allSettled(Array.from({ length: jobs }, worker))
    const failed = ended.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }

  // Keep the labels and notes of cases outside --only.
  const NOTES = path.join(OUT, 'notes.json')
  const kept = <T>(file: string): Map<string, T> =>
    new Map(
      Object.entries(
        only && fs.existsSync(file)
          ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, T>)
          : {},
      ).filter(([id]) => !id.startsWith(only)),
    )
  const labels = kept<Record<string, string>>(LABELS)
  const notes = kept<unknown>(NOTES)
  for (const [id, r] of results) {
    if (Object.keys(r.labels).length > 0) labels.set(id, r.labels)
    if (Object.keys(r.notes).length > 0 || r.refused.length > 0)
      notes.set(id, {
        ...r.notes,
        ...(r.refused.length > 0 ? { refused: r.refused } : {}),
      })
  }
  fs.writeFileSync(LABELS, oneCasePerLine(labels))
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(NOTES, oneCasePerLine(notes))

  const ruleCount = [...results.values()].reduce(
    (n, r) => n + Object.keys(r.labels).length + Object.keys(r.notes).length,
    0,
  )
  const labelled = [...results.values()].reduce(
    (n, r) => n + Object.keys(r.labels).length,
    0,
  )
  console.log(
    `${cases.length} cases, ${labelled} of ${ruleCount} rules labelled with ${tools.versions} in ${((Date.now() - started) / 1000).toFixed(0)}s`,
  )
  console.log(`labels: ${LABELS}\nwhy the others have none: ${NOTES}`)
  return 0
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(2)
  },
)
