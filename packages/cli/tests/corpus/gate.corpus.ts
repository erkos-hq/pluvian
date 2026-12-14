// Every gate case must give the recorded verdict. Run with `npm run test:corpus`
// (its own config, so it neither inflates coverage nor slows the unit suite).
// A change is deliberate: record it with `npm run corpus:update` and read the
// baseline diff.
import { describe, it, expect } from 'vitest'
import {
  compareWithBaseline,
  formatChanges,
  loadCorpus,
  readBaseline,
  readLabels,
  runCorpus,
} from '../../scripts/corpus-lib'

describe('gate corpus', () => {
  it('gives the recorded verdicts', async () => {
    const corpus = loadCorpus()
    // No cases and no baseline would otherwise agree with each other.
    expect(corpus.cases.length).toBeGreaterThan(3000)
    const changes = compareWithBaseline(
      readBaseline(),
      await runCorpus(corpus),
      readLabels(),
    )
    expect(changes.length, formatChanges(changes)).toBe(0)
  }, 900_000)
})
