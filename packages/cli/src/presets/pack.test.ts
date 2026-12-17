import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { PRESET_NAMES } from '../cli/profiles'
import { importSpecModule, loadSpec } from '../spec/load'
import { pack, rule } from '../spec/rule'
import { AwsAttribute, Effect } from '../vocabulary'

// A spec can take the rules of a pack and change how they are reported. It is
// loaded as `check` loads it, since the calls below change the rules of a pack.

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true })
})

/** A spec of every rule of every pack, with these calls on each. */
const specOf = (calls: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-pack-'))
  made.push(dir)
  const file = path.join(dir, 'spec.ts')
  fs.writeFileSync(
    file,
    `import { ${PRESET_NAMES.join(', ')}, AwsResource, Effect, Environment } from '@erkos/pluvian'\n` +
      `const all = [${PRESET_NAMES.map((name) => `...${name}`).join(', ')}]\n` +
      `export const spec = all.map((r, i) => r${calls})\n`,
  )
  return file
}

const load = async (file: string) => {
  const imported = await importSpecModule(file)
  if (!imported.ok) throw new Error(JSON.stringify(imported.error))
  return loadSpec(imported.value)
}

/** What is wrong with the rules, each problem once. */
const problemsWith = async (calls: string): Promise<string[]> => {
  const r = await load(specOf(calls))
  if (r.ok) return []
  if (r.error.kind !== 'SpecInvalid') throw new Error(r.error.kind)
  return [...new Set(r.error.errors.map((e) => e.problem))]
}

describe('the rules of every pack', () => {
  it('can be given an effect, an id, a message and a rationale of the spec', async () => {
    const file = specOf(
      '.onViolation(Effect.Warn).id(`org-${i}`).message("m").rationale("why")',
    )
    // An editor loads the spec again in the same process.
    for (let time = 0; time < 2; time++) {
      const r = await load(file)
      expect(r.ok ? [] : r.error).toEqual([])
      if (!r.ok) continue
      expect(r.value.length).toBeGreaterThan(100)
      for (const [i, rule] of r.value.entries())
        expect(rule).toMatchObject({
          effect: Effect.Warn,
          id: `org-${i}`,
          message: 'm',
          rationale: 'why',
        })
    }
  })

  it('can be given each of them only once', async () => {
    expect(
      await problemsWith('.onViolation(Effect.Warn).onViolation(Effect.Block)'),
    ).toEqual(['.onViolation() is given twice: only the last one would count'])
  })

  // No pack has one yet: this is for the first that does.
  it('can be given another .onCouldNotEvaluate() than the pack gave', () => {
    const [r] = pack([
      rule()
        .allResources()
        .mustBeTrue(AwsAttribute.StorageEncrypted)
        .message('m')
        .onCouldNotEvaluate(Effect.Block),
    ])
    expect(
      r.onCouldNotEvaluate(Effect.RequireApproval).validate(0),
    ).toMatchObject({
      ok: true,
      value: { onCouldNotEvaluate: Effect.RequireApproval },
    })
  })

  it('can be given a filter, as they have none', async () => {
    expect(await problemsWith('.environment(Environment.Production)')).toEqual(
      [],
    )
  })

  it('cannot be given another target', async () => {
    expect(await problemsWith('.resource(AwsResource.S3Bucket)')).toEqual(
      expect.arrayContaining([
        '.resource() is given twice: only the last one would count. Give all of them in one call',
        '.resource() and .allResources() are both given: only the last one would count',
      ]),
    )
  })
})
