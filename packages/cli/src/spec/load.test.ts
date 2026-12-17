import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { loadSpec, importSpecModule } from './load'
import { rule } from './rule'
import { AwsResource, Port } from '../vocabulary'

// The real one, which also counts what is transpiled.
const transpiled = vi.hoisted(() => [] as (string | undefined)[])
vi.mock('./transpile', async (original) => {
  const { remembering } = await original<typeof import('./transpile')>()
  const counted: typeof remembering = (transpile) =>
    remembering((options) => {
      transpiled.push(options.filename)
      return transpile(options)
    })
  return { remembering: counted }
})

describe('loadSpec', () => {
  it('returns validated rules when all builders are valid', () => {
    const r = loadSpec([
      rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH)
        .message('m'),
    ])
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toHaveLength(1)
  })

  it('accumulates SpecInvalid errors across every bad rule', () => {
    const r = loadSpec([
      rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH)
        .message('ok'),
      rule(), // invalid: no message, no target, no conditions
    ])
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('SpecInvalid')
      if (r.error.kind === 'SpecInvalid') {
        expect(r.error.errors.length).toBe(3)
        expect(r.error.errors.every((e) => e.ruleIndex === 1)).toBe(true)
      }
    }
  })

  it('reports the arguments of every rule together, with the id of each', () => {
    const r = loadSpec([
      rule().id('first').allResources().denyWhenTrue().message('m'),
      rule()
        .resource(undefined as unknown as AwsResource)
        .denyIngress(Port.SSH)
        .message('m'),
    ])
    expect(r).toEqual({
      ok: false,
      error: {
        kind: 'SpecInvalid',
        errors: [
          {
            ruleIndex: 0,
            ruleId: 'first',
            problem: '.denyWhenTrue() needs at least one attribute',
          },
          {
            ruleIndex: 1,
            problem:
              '.resource(): argument 1 is undefined. Is an enum member misspelled, or no longer there?',
          },
        ],
      },
    })
  })

  const ssh = () =>
    rule()
      .resource(AwsResource.SecurityGroup)
      .denyIngress(Port.SSH)
      .message('m')

  const NOTHING =
    'is undefined, not a rule. Is a name misspelled, or a comma too many?'

  it.each([
    ['a list', [ssh()], 'is a list, not a rule. Is "..." missing?'],
    ['undefined', undefined, NOTHING],
    ['null', null, 'is not a rule (got null)'],
    ['an object', { id: 'x' }, 'is not a rule (got an object)'],
    ['a function', rule, 'is not a rule (got a function)'],
    ['a number', 5, 'is not a rule (got 5)'],
    ['text', 'no ssh', 'is not a rule (got "no ssh")'],
  ])('names an entry that is %s, not a rule', (_, entry, problem) => {
    expect(loadSpec([ssh(), entry, ssh()])).toEqual({
      ok: false,
      error: { kind: 'SpecInvalid', errors: [{ ruleIndex: 1, problem }] },
    })
  })

  it('names an entry that is left out by a comma too many', () => {
    expect(loadSpec([ssh(), , ssh()])).toEqual({
      ok: false,
      error: {
        kind: 'SpecInvalid',
        errors: [{ ruleIndex: 1, problem: NOTHING }],
      },
    })
  })

  it('reports what is not a rule with the problems of the rules', () => {
    const r = loadSpec([undefined, ssh().id('Not Valid'), [ssh()]])
    expect(r.ok).toBe(false)
    if (!r.ok && r.error.kind === 'SpecInvalid')
      expect(r.error.errors.map((e) => e.ruleIndex)).toEqual([0, 1, 2])
  })
})

describe('importSpecModule', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('returns ConfigNotFound for a missing spec path', async () => {
    const r = await importSpecModule('does/not/exist/spec.ts')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('ConfigNotFound')
  })

  // Regression: a scaffolded spec imports the bare `@erkos/pluvian`
  // specifier, which under `npx` isn't installed in the user's project. The
  // loader must alias it to the running engine so the spec still resolves.
  it('resolves a spec that imports "@erkos/pluvian" (the npx flow)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    const specPath = path.join(dir, 'spec.ts')
    fs.writeFileSync(
      specPath,
      "import { rule, AwsResource, Port } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH).message("m"),\n' +
        ']\n',
    )
    try {
      const r = await importSpecModule(specPath)
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs nothing when it is not clear which file an import means, and names them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    const specPath = path.join(dir, 'spec.ts')
    const ran = path.join(dir, 'ran')
    const write = (name: string, text: string): void =>
      fs.writeFileSync(path.join(dir, name), text)
    write(
      'spec.ts',
      "import './first'\nexport { spec } from './rules'\nimport './data'\n",
    )
    write('data.json', '[]')
    write(
      'first.ts',
      `import { writeFileSync } from 'fs'\nwriteFileSync(${JSON.stringify(ran)}, '')\n`,
    )
    write('rules.ts', 'export const spec = []\n')
    write('rules.js', 'export const spec = []\n')
    try {
      const r = await importSpecModule(specPath)
      expect(r).toEqual({
        ok: false,
        error: {
          kind: 'SpecLoadFailed',
          path: specPath,
          detail:
            'it is not clear which file an import means.\n' +
            '"./rules" in spec.ts can be rules.js or rules.ts: delete or rename what is not meant.\n' +
            '"./data" in spec.ts is found only as data.json: if it is an import, write that name in full.',
        },
      })
      expect(fs.existsSync(ran)).toBe(false)
      fs.rmSync(path.join(dir, 'rules.js'))
      fs.writeFileSync(
        specPath,
        fs.readFileSync(specPath, 'utf8').replace('/data', '/data.json'),
      )
      expect((await importSpecModule(specPath)).ok).toBe(true)
      expect(fs.existsSync(ran)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('asks what would run for each file by itself, by its own list of extensions', async () => {
    vi.stubEnv('JITI_EXTENSIONS', '[".json",".js"]')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    fs.mkdirSync(path.join(dir, 'more'))
    const write = (name: string, text: string): void =>
      fs.writeFileSync(path.join(dir, name), text)
    write('spec.ts', "export { spec } from './more/rules'\n")
    write('more/rules.ts', "export { spec } from './all.js'\n")
    write('more/all.ts', 'export const spec = []\n')
    try {
      const load = () => importSpecModule(path.join(dir, 'spec.ts'))
      expect(await load()).toEqual({ ok: true, value: [] })
      write('more/all.js.json', '{"spec":[]}')
      expect(await load()).toMatchObject({
        error: {
          detail: expect.stringContaining('can be all.js.json or all.ts'),
        },
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'names an import once, also if the spec is read by two paths',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
      const folder = path.join(dir, 'real')
      const linked = path.join(dir, 'linked')
      fs.mkdirSync(folder)
      fs.symlinkSync(folder, linked)
      const write = (name: string, text: string): void =>
        fs.writeFileSync(path.join(folder, name), text)
      write('spec.ts', "import './a'\nimport './rules'\n")
      write('a.ts', "import './spec'\n")
      write('rules.ts', '')
      write('rules.js', '')
      try {
        const r = await importSpecModule(path.join(linked, 'spec.ts'))
        expect(r).toMatchObject({ error: { kind: 'SpecLoadFailed' } })
        if (!r.ok && r.error.kind === 'SpecLoadFailed')
          expect(r.error.detail.match(/"\.\/rules"/g)).toHaveLength(1)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('takes a folder with an index file for a spec', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export const spec = []\n')
    try {
      expect(await importSpecModule(dir)).toEqual({ ok: true, value: [] })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // An editor keeps one process and imports the spec again after each save
  // (spec 11: "spec edits must reflect immediately"). Each import reads the
  // files as they are now: the spec, and a TypeScript file it imports, here
  // from outside `.pluvian/` as a project's shared code may be.
  it('reads the spec, and what it imports, again on each import', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    fs.mkdirSync(path.join(dir, '.pluvian'))
    fs.mkdirSync(path.join(dir, 'shared'))
    const specPath = path.join(dir, '.pluvian', 'spec.ts')
    const whoPath = path.join(dir, 'shared', 'who.ts')
    const writeSpec = (message: string): void =>
      fs.writeFileSync(
        specPath,
        "import { rule, AwsResource, LifecycleAttribute, Effect } from '@erkos/pluvian'\n" +
          "import { who } from '../shared/who'\n" +
          'export const spec = [\n' +
          '  rule()\n' +
          '    .resource(AwsResource.DbInstance)\n' +
          '    .mustBeTrue(LifecycleAttribute.PreventDestroy)\n' +
          '    .onViolation(Effect.RequireApproval)\n' +
          '    .approvers(...who)\n' +
          `    .message('${message}'),\n` +
          ']\n',
      )
    const writeWho = (approvers: string): void =>
      fs.writeFileSync(
        whoPath,
        "import { Approver } from '@erkos/pluvian'\n" +
          `export const who = [${approvers}]\n`,
      )
    const read = async (): Promise<unknown> => {
      const r = await importSpecModule(specPath)
      if (!r.ok) return r.error
      const v = r.value[0]?.validate(0)
      return v?.ok
        ? { message: v.value.message, approvers: v.value.approvers }
        : v?.error
    }
    try {
      writeWho('Approver.SRE')
      writeSpec('first')
      expect(await read()).toEqual({ message: 'first', approvers: ['sre'] })

      writeSpec('second')
      expect(await read()).toEqual({ message: 'second', approvers: ['sre'] })

      writeWho('Approver.SRE, Approver.PlatformTeam')
      expect(await read()).toEqual({
        message: 'second',
        approvers: ['sre', 'platform-team'],
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // Node's own loader keeps a `.cjs` file, so the rules in it stay the same
  // objects, and the spec makes its calls on them again.
  it('takes a rule that Node keeps between two checks in one process', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    const specPath = path.join(dir, 'spec.ts')
    fs.writeFileSync(
      path.join(dir, 'house.cjs'),
      'module.exports = { rules: [] }\n',
    )
    fs.writeFileSync(
      specPath,
      "import { rule, AwsResource, Effect, Environment, Port } from '@erkos/pluvian'\n" +
        "import { rules } from './house.cjs'\n" +
        'if (rules.length === 0)\n' +
        '  rules.push(rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH).message("m"))\n' +
        'export const spec = rules.map((r) =>\n' +
        '  r.environment(Environment.Production).onViolation(Effect.Warn),\n' +
        ')\n',
    )
    try {
      let before: unknown
      for (let time = 0; time < 3; time++) {
        const r = await importSpecModule(specPath)
        if (!r.ok) throw new Error(JSON.stringify(r.error))
        if (time > 0) expect(r.value[0]).toBe(before)
        before = r.value[0]
        const loaded = loadSpec(r.value)
        expect(loaded.ok ? [] : loaded.error).toEqual([])
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([undefined, 'true'])(
    'leaves no file behind, with the settings of jiti for that: %s',
    async (setting) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
      const temp = path.join(dir, 'temp')
      fs.mkdirSync(temp)
      fs.writeFileSync(path.join(dir, 'rules.ts'), 'export const rules = []\n')
      const specPath = path.join(dir, 'spec.ts')
      fs.writeFileSync(
        specPath,
        "import '@erkos/pluvian'\n" +
          "export { rules as spec } from './rules'\n" +
          'export const here = import.meta\n',
      )
      for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, temp)
      vi.stubEnv('JITI_FS_CACHE', setting)
      vi.stubEnv('JITI_ESM_EVAL_TEMP_FILE', setting)
      try {
        expect(await importSpecModule(specPath)).toEqual({
          ok: true,
          value: [],
        })
        expect(fs.readdirSync(temp)).toEqual([])
        expect(fs.readdirSync(dir).sort()).toEqual([
          'rules.ts',
          'spec.ts',
          'temp',
        ])
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('transpiles nothing again for a spec that did not change', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    const specPath = path.join(dir, 'spec.ts')
    fs.writeFileSync(specPath, 'export const spec = []\n')
    try {
      transpiled.length = 0
      await importSpecModule(specPath)
      expect(transpiled).toEqual([specPath])
      expect((await importSpecModule(specPath)).ok).toBe(true)
      expect(transpiled).toEqual([specPath])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads a spec that imports a file with a top-level await', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    fs.writeFileSync(
      path.join(dir, 'rules.ts'),
      'export const rules = await Promise.resolve([])\n',
    )
    const specPath = path.join(dir, 'spec.ts')
    fs.writeFileSync(specPath, "export { rules as spec } from './rules'\n")
    try {
      expect(await importSpecModule(specPath)).toEqual({ ok: true, value: [] })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
