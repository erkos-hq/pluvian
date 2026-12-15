// Every P the oracle committed must still be one it would give: it gives P only
// to a rule with nothing to judge, which it reads from the engine's tables
// (src/engine/scope.ts), so a table that gains an entry can make a committed P
// wrong. Runs with the gate (`npm run test:corpus`), without OpenTofu. A
// failure means the labels are older than what they were read from (the tables,
// most likely; a preset or the oracle itself): `npm run corpus:label`, then
// read the diff. A P that a change would add is not looked for.
import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  LABELS,
  loadCorpus,
  rulesBySpec,
  type CorpusCase,
  type Labels,
} from '../../scripts/corpus-lib'
import { labelCase } from '../../scripts/oracle/run'
import type { Tools } from '../../scripts/oracle/tools'
import type { Rule } from '../../src/spec/rule'

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-labels-'))
afterAll(() => fs.rmSync(work, { recursive: true, force: true }))

class NeedsPlan extends Error {}

/** The oracle gives P without a plan: a rule that asks for one gets none. */
const NO_TOOLS = new Proxy({} as Tools, {
  get: () => {
    throw new NeedsPlan()
  },
})

/** Why the oracle would not give the rule P now; nothing if it would. */
async function whyNotP(
  c: CorpusCase,
  rules: readonly Rule[],
  id: string,
): Promise<string | undefined> {
  const own = rules.filter((r) => r.id === id)
  if (own.length === 0) return 'the spec has no such rule'
  try {
    const { labels, notes } = await labelCase(c, own, NO_TOOLS, work)
    if (labels[id] === 'P') return undefined
    return notes[id] ?? `it gives ${labels[id] ?? 'no label'}`
  } catch (e) {
    if (e instanceof NeedsPlan) return 'it needs a plan'
    throw e
  }
}

describe('committed P labels', () => {
  it('are still those the oracle would give', async () => {
    const corpus = loadCorpus()
    const rules = await rulesBySpec(corpus, work)
    const cases = new Map(corpus.cases.map((c) => [c.id, c]))
    // The oracle's own labels: a hand label has its reason beside it.
    const labels = JSON.parse(fs.readFileSync(LABELS, 'utf8')) as Labels
    const passes = Object.entries(labels).flatMap(([id, given]) =>
      Object.keys(given)
        .filter((rule) => given[rule] === 'P')
        .map((rule) => [id, rule] as const),
    )
    expect(passes.length).toBeGreaterThan(17_000)
    const stale: string[] = []
    for (const [id, rule] of passes) {
      const c = cases.get(id)
      const why = c
        ? await whyNotP(c, rules.get(c.spec) ?? [], rule)
        : 'the corpus has no such case'
      if (why) stale.push(`${id} ${rule}: ${why}`)
    }
    expect(stale).toEqual([])
  }, 300_000)
})
