/**
 * Run the gate corpus against this engine.
 *
 *   npm run corpus:update               record the current verdicts
 *   npm run corpus:update -- --allow-unsafe
 *   npm run corpus:update -- --init     record the first baseline
 *   npx jiti scripts/corpus.ts          only compare (exit 1 on any change)
 *
 * Recording refuses a move toward unsafe unless `--allow-unsafe` is given
 * (DECISIONS 2026-12-07, "the gate criterion"): against OpenTofu's label for a
 * rule that has one (`npm run corpus:label`), against the baseline otherwise.
 */
import * as fs from 'fs'
import {
  BASELINE,
  compareWithBaseline,
  decideUpdate,
  formatChanges,
  loadCorpus,
  readBaseline,
  readLabels,
  runCorpus,
  serializeBaseline,
} from './corpus-lib'

const FLAGS = ['--update', '--allow-unsafe', '--init']

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.some((a) => !FLAGS.includes(a))) {
    console.error(`unknown argument; the flags are ${FLAGS.join(' ')}`)
    return 2
  }
  const corpus = loadCorpus()
  const started = Date.now()
  const results = await runCorpus(corpus)
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const baseline = readBaseline()
  const first = Object.keys(baseline).length === 0
  const changes = compareWithBaseline(baseline, results, readLabels())
  console.log(`${corpus.cases.length} cases in ${seconds}s`)
  if (first) console.log('no baseline yet; cases that test nothing:')
  console.log(formatChanges(first ? changes.filter((c) => c.unsafe) : changes))

  if (!args.includes('--update')) return changes.length > 0 ? 1 : 0
  const update = decideUpdate(baseline, changes, args)
  if (!update.write) {
    console.error(`baseline NOT written: ${update.reason}`)
    return 1
  }
  fs.writeFileSync(BASELINE, serializeBaseline(results))
  console.log(`baseline written: ${BASELINE}`)
  return 0
}

main().then((code) => process.exit(code))
