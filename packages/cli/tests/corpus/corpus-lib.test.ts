import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  runCase,
  specSource,
  loadCorpus,
  compareWithBaseline,
  decideUpdate,
  formatChanges,
  runCorpus,
  readBaseline,
  readLabels,
  serializeBaseline,
} from '../../scripts/corpus-lib'
import type { CaseResult } from '../../scripts/verdicts'

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-corpus-test-'))
afterAll(() => fs.rmSync(work, { recursive: true, force: true }))

const imports = ['AwsAttribute', 'AwsResource', 'rule']
const body =
  "export const spec = [ rule().resource(AwsResource.DbInstance).denyLiteral(AwsAttribute.Password).message('x') ]\n"
const db = (name: string, pw: string) =>
  `resource "aws_db_instance" "${name}" {\n  password = ${pw}\n}\n`

describe('specSource', () => {
  it('imports from the package name, which the spec loader aliases to the engine', () => {
    expect(specSource(imports, body)).toBe(
      `import { AwsAttribute, AwsResource, rule } from '@erkos/pluvian'\n${body}`,
    )
  })
})

describe('runCase', () => {
  const run = (files: Record<string, string>, root = 'tf') =>
    runCase(work, specSource(imports, body), root, files)

  it('runs the real check on the case and reduces it to verdicts', async () => {
    const r = await run({
      'tf/main.tf': db('bad', '"hunter2"') + db('ok', 'var.pw'),
    })
    expect(r).toEqual({
      passed: 1,
      findings: { 'rule-1|aws_db_instance.bad|tf/main.tf': { v: 1 } },
    })
  })

  it('checks the named root and follows a module beside it', async () => {
    const r = await run(
      {
        'env/main.tf':
          'module "m" {\n  source = "../modules/db"\n  pw = "hunter2"\n}\n',
        'modules/db/main.tf': 'variable "pw" {}\n' + db('x', 'var.pw'),
      },
      'env',
    )
    expect(Object.values(r.findings)).toEqual([{ v: 1 }])
  })

  it('records an engine error instead of throwing', async () => {
    const r = await run({ 'tf/main.tf': 'resource "aws_db_instance" "x" {' })
    expect(r.error).toMatch(/ParseFailed/)
    expect(r.findings).toEqual({})
  })

  // The names are pasted into TypeScript that CI executes.
  it('refuses an import that is not a plain name', () => {
    expect(() =>
      specSource(['rule } from "fs"; process.exit(1) //'], body),
    ).toThrow(/import/)
  })

  it('refuses a root that is not a plain folder name', async () => {
    await expect(run({ 'tf/main.tf': '' }, '../x')).rejects.toThrow(/root/)
  })

  it.each([
    '../escape.tf',
    '/etc/escape.tf',
    'tf/../../escape.tf',
    'pluvian.json',
    '.pluvian/spec.ts',
  ])('refuses a case file at %s', async (name) => {
    await expect(run({ [name]: 'x' })).rejects.toThrow(/refusing case file/)
  })
})

describe('runCorpus', () => {
  const one = {
    id: 'a',
    spec: 's',
    root: 'tf',
    files: { 'tf/main.tf': db('x', 'var.pw') },
  }

  it('refuses two cases with one id — the second would hide the first', async () => {
    await expect(
      runCorpus({ imports, specs: { s: body }, cases: [one, one] }),
    ).rejects.toThrow(/duplicate case id/)
  })
})

describe('the committed corpus', () => {
  const corpus = loadCorpus()

  it('has every case with a spec that exists', () => {
    expect(corpus.cases.length).toBeGreaterThan(3000)
    for (const c of corpus.cases) expect(corpus.specs[c.spec]).toBeDefined()
  })

  // A root with no Terraform directly in it is an error, so the case would test
  // nothing (step 8a: 21 cases did, and passed).
  it('has Terraform directly in every case’s root', () => {
    const hollow = corpus.cases.filter(
      (c) =>
        !Object.keys(c.files).some(
          (f) => path.posix.dirname(f) === c.root && f.endsWith('.tf'),
        ),
    )
    expect(hollow.map((c) => c.id)).toEqual([])
  })

  // Specs are TypeScript that CI executes. A tripwire for review, not a sandbox.
  it('has specs that only declare rules', () => {
    for (const [id, spec] of Object.entries(corpus.specs)) {
      expect(spec.startsWith('export const spec = ['), id).toBe(true)
      expect(spec, id).not.toMatch(
        /\b(import|require|process|globalThis|eval|Function|fetch)\b/,
      )
    }
  })
})

describe('compareWithBaseline', () => {
  const k = 'rule-1|a.x|tf/main.tf'
  type C = { v?: number; w?: number; c?: number }
  const ran = (f?: C, passed = 0): CaseResult => {
    const findings: Record<string, C> = {}
    if (f) findings[k] = f
    return { passed, findings }
  }
  const run = (o: Record<string, ReturnType<typeof ran>>) =>
    new Map(Object.entries(o))

  it('lists only the cases that moved, with what moved', () => {
    const changes = compareWithBaseline(
      { a: ran({ v: 1 }), b: ran(undefined, 1) },
      run({ a: ran({ c: 1 }), b: ran(undefined, 1) }),
    )
    expect(changes.map((c) => c.id)).toEqual(['a'])
    expect(changes[0]?.unsafe).toBe(true)
  })

  it('reports a case with no baseline as new, and safe', () => {
    expect(compareWithBaseline({}, run({ a: ran({ v: 1 }) }))).toEqual([
      { id: 'a', unsafe: false, detail: 'new case, no baseline' },
    ])
  })

  it.each([
    ['checks nothing', ran()],
    ['does not run', { error: 'ParseFailed', passed: 0, findings: {} }],
  ])('flags a new case that %s', (_name, result) => {
    const [change] = compareWithBaseline({}, new Map([['a', result]]))
    expect(change?.unsafe).toBe(true)
  })

  it('flags a new case that only reports a module it did not follow', () => {
    const result: CaseResult = {
      passed: 0,
      findings: { 'pluvian.module-following|module.m|tf/main.tf': { c: 1 } },
    }
    const [change] = compareWithBaseline({}, new Map([['a', result]]))
    expect(change?.unsafe).toBe(true)
  })

  it('treats a baseline case that no longer exists as unsafe (coverage shrank)', () => {
    expect(compareWithBaseline({ gone: ran() }, new Map())).toEqual([
      { id: 'gone', unsafe: true, detail: 'case removed from the corpus' },
    ])
  })

  // DECISIONS 2026-12-07, "the gate criterion": a labelled rule moves toward
  // unsafe against its label; an unlabelled one against the baseline.
  describe('with OpenTofu labels', () => {
    const moved = (before: C, after: C | undefined, label?: string) =>
      compareWithBaseline(
        { a: ran(before) },
        run({ a: ran(after, after ? 0 : 1) }),
        label ? { a: { 'rule-1': label } } : {},
      )[0]

    it.each([
      ['V|C', { v: 1 }, { c: 1 }],
      ['C', { v: 1 }, { c: 1 }],
      ['P', { v: 1 }, undefined],
      ['P', { c: 1 }, undefined],
    ])('lets a rule labelled %s move from %j to %j', (label, before, after) => {
      const change = moved(before, after, label)
      expect(change?.unsafe).toBe(false)
      expect(change?.detail).toContain(`(label ${label})`)
    })

    it.each([
      ['V', { v: 1 }, { c: 1 }],
      ['V', { v: 1 }, undefined],
      ['V|C', { v: 1 }, undefined],
      ['C', { c: 1 }, undefined],
      // A label says V, C or P: a weaker effect is judged by the baseline.
      ['V|C', { v: 1 }, { w: 1 }],
    ])('flags a rule labelled %s that moves from %j to %j', (label, b, a) => {
      const change = moved(b, a, label)
      expect(change?.unsafe).toBe(true)
      expect(change?.detail).toMatch(/^UNSAFE .*\(label /)
    })

    it('compares a rule the case has no label for with the baseline', () => {
      const change = compareWithBaseline(
        { a: ran({ v: 1 }) },
        run({ a: ran({ c: 1 }) }),
        { a: { 'rule-2': 'V|C' }, b: { 'rule-1': 'V|C' } },
      )[0]
      expect(change?.unsafe).toBe(true)
      expect(change?.detail).not.toContain('label')
    })

    it('still flags checks that stop running', () => {
      const change = compareWithBaseline(
        { a: ran({ v: 1 }, 2) },
        run({ a: ran({ c: 1 }) }),
        { a: { 'rule-1': 'V|C' } },
      )[0]
      expect(change?.unsafe).toBe(true)
    })
  })
})

describe('readLabels', () => {
  it('reads the committed labels: per case, per rule, a label', () => {
    const labels = readLabels()
    expect(Object.keys(labels).length).toBeGreaterThan(1000)
    for (const rules of Object.values(labels))
      for (const label of Object.values(rules))
        expect(['V', 'P', 'C', 'V|C']).toContain(label)
  })

  it('reads no labels when there is no file', () => {
    expect(readLabels(path.join(work, 'none.json'))).toEqual({})
  })
})

describe('decideUpdate', () => {
  const change = (unsafe: boolean) => [{ id: 'a', unsafe, detail: '' }]
  const existing = { a: { passed: 1, findings: {} } }

  it('writes safe changes', () => {
    expect(decideUpdate(existing, change(false), [])).toEqual({ write: true })
  })

  it('refuses unsafe changes unless allowed', () => {
    expect(decideUpdate(existing, change(true), []).write).toBe(false)
    expect(decideUpdate(existing, change(true), ['--allow-unsafe']).write).toBe(
      true,
    )
  })

  // Deleting baseline.json must not be a way around the refusal.
  it('records a first baseline only when told to', () => {
    expect(decideUpdate({}, change(false), []).write).toBe(false)
    expect(decideUpdate({}, change(false), ['--allow-unsafe']).write).toBe(
      false,
    )
    expect(decideUpdate({}, change(false), ['--init']).write).toBe(true)
  })
})

describe('formatChanges', () => {
  it('lists every unsafe change, however many, and caps the rest', () => {
    const make = (n: number, unsafe: boolean) =>
      Array.from({ length: n }, (_, i) => ({
        id: `${unsafe ? 'u' : 's'}${i}`,
        unsafe,
        detail: 'd',
      }))
    const text = formatChanges([...make(50, true), ...make(50, false)], 10)
    expect(text).toContain('u49')
    expect(text).toContain('s9:')
    expect(text).not.toContain('s10:')
    expect(text).toContain('and 40 more')
  })
})

describe('the baseline file', () => {
  it('round-trips, one case per line, sorted', () => {
    const results = new Map<string, CaseResult>([
      ['b', { passed: 1, findings: {} }],
      ['a', { passed: 0, findings: { k: { v: 1 } } }],
    ])
    const text = serializeBaseline(results)
    expect(text.split('\n')).toHaveLength(5)
    const file = path.join(work, 'baseline.json')
    fs.writeFileSync(file, text)
    expect(Object.keys(readBaseline(file))).toEqual(['a', 'b'])
    expect(readBaseline(file).a).toEqual(results.get('a'))
  })
})
