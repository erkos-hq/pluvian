import { describe, it, expect } from 'vitest'
import { parse } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { lineFinder } from '../hcl/block-lines'
import { normalizeSettings as settingsOf } from '../hcl/normalize'
import { NormalizedRootSettings } from '../hcl/model'
import { providersIn } from '../hcl/providers'
import { rule, Rule } from '../spec/rule'
import { Approver, Effect } from '../vocabulary'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.validate(0) as { ok: true; value: Rule }).value

const ROOT_DIR = { file: 'root', line: 1 }
/** Both are in use: a provider that is not needs no version. */
const USED = new Set(['aws', 'google'])

/** The settings of a root with one file. */
const normalizeSettings = (parsed: never, file: string, text: string) => {
  const files = [{ parsed, file, lineOf: lineFinder(text), override: false }]
  const root = settingsOf(files, { ...ROOT_DIR, providers: USED })
  return [{ ...root, modules: [] }]
}

const exactTf = valid(
  rule()
    .allResources()
    .requireExactTerraformVersion()
    .message('terraform required_version must be an exact pin'),
)
const pinnedProviders = valid(
  rule()
    .allResources()
    .denyFloatingProviderVersion('aws', 'google')
    .message('providers must be version-pinned (= or ~>)'),
)

const raw = `terraform {
  required_version = "1.7.5"
}`

const settings = (overrides?: {
  requiredVersion?: string
  requiredProviders?: { name: string; version: string }[]
}) => {
  const parsed: {
    terraform?: unknown[]
  } = {
    terraform: [
      {
        required_version: overrides?.requiredVersion,
        required_providers: overrides?.requiredProviders
          ? [
              Object.fromEntries(
                overrides.requiredProviders.map((p) => [
                  p.name,
                  { source: 'x/' + p.name, version: p.version },
                ]),
              ),
            ]
          : undefined,
      },
    ],
  }
  return normalizeSettings(parsed as never, 'main.tf', raw)
}

describe('evaluate (requireExactTerraformVersion) — #11', () => {
  it('passes an exact pin (= X.Y.Z)', () => {
    const s = settings({ requiredVersion: '= 1.7.5' })
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('flags a floating bare version (X.Y.Z = >= X.Y.Z)', () => {
    const s = settings({ requiredVersion: '1.7.5' })
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations).toHaveLength(1)
    expect(r.violations[0]?.resource).toBe('terraform')
    // The evaluator's detail reaches the violation (the terminal prints it).
    expect(r.violations[0]?.detail).toBe(
      'terraform.required_version "1.7.5" is not an exact pin (use "= X.Y.Z")',
    )
  })

  it('flags a pessimistic ~> constraint (not exact)', () => {
    const s = settings({ requiredVersion: '~> 1.7' })
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags a >= constraint (not exact)', () => {
    const s = settings({ requiredVersion: '>= 1.0' })
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags an absent required_version', () => {
    const s = settings({ requiredVersion: undefined })
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags a dir with no terraform block at all', () => {
    const s = normalizeSettings({} as never, 'main.tf', raw)
    const r = evaluate([exactTf], [], [], [], s)
    expect(r.violations.map((v) => `${v.file}:${v.line}`)).toEqual(['root:1'])
    expect(r.passed).toBe(0)
  })
})

describe('evaluate (denyFloatingProviderVersion) — #11', () => {
  it('passes providers pinned with = and ~>', () => {
    const s = settings({
      requiredProviders: [
        { name: 'aws', version: '= 5.3.1' },
        { name: 'google', version: '~> 4.0' },
      ],
    })
    const r = evaluate([pinnedProviders], [], [], [], s)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('flags a floating bare provider version', () => {
    const s = settings({
      requiredProviders: [{ name: 'aws', version: '5.0' }],
    })
    const r = evaluate([pinnedProviders], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags a >= provider version', () => {
    const s = settings({
      requiredProviders: [{ name: 'aws', version: '>= 4.0' }],
    })
    const r = evaluate([pinnedProviders], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags a provider absent from required_providers (not pinned at all)', () => {
    const s = settings({
      requiredProviders: [{ name: 'aws', version: '= 5.0' }],
    })
    const r = evaluate([pinnedProviders], [], [], [], s)
    // aws is pinned; google is absent → flagged.
    expect(r.violations).toHaveLength(1)
  })

  it('flags multiple floating/absent providers in one violation', () => {
    const s = settings({
      requiredProviders: [{ name: 'aws', version: '>= 4.0' }],
    })
    const r = evaluate([pinnedProviders], [], [], [], s)
    // aws floating + google absent → one violation (one condition eval).
    expect(r.violations).toHaveLength(1)
    expect(r.violations[0]?.message).toMatch(/providers must be version-pinned/)
  })
})

describe('normalizeSettings — extraction', () => {
  it('extracts required_version and required_providers entries', () => {
    const parsed = {
      terraform: [
        {
          required_version: '= 1.7.5',
          required_providers: [
            {
              aws: { source: 'hashicorp/aws', version: '~> 5.0' },
              google: { source: 'hashicorp/google', version: '4.2.0' },
            },
          ],
        },
      ],
    }
    const s = normalizeSettings(parsed as never, 'main.tf', raw)[0]!
    expect(s.blocks).toEqual([
      {
        requiredVersion: '= 1.7.5',
        requiredProviders: [
          { name: 'aws', source: 'hashicorp/aws', version: '~> 5.0' },
          { name: 'google', source: 'hashicorp/google', version: '4.2.0' },
        ],
        backends: [],
        file: 'main.tf',
        line: 1,
        override: false,
      },
    ])
  })

  it('finds the terraform block line', () => {
    const raw2 = `# leading\nterraform {\n  required_version = "= 1.7.5"\n}`
    const parsed = { terraform: [{ required_version: '= 1.7.5' }] }
    const s = normalizeSettings(parsed as never, 'main.tf', raw2)[0]!
    expect(s.line).toBe(2)
  })

  it('has no blocks, and the place it is given, without a terraform block', () => {
    expect(normalizeSettings({} as never, 'main.tf', raw)[0]).toMatchObject({
      blocks: [],
      ...ROOT_DIR,
    })
  })
})

describe('settings pass — no terraform block (synthetic default)', () => {
  it('settings-surface rules fire even when no terraform block exists', () => {
    // A root without a terraform{} block has an entry without blocks (no
    // backend, no required_version), so settings-surface rules still fire.
    const synthetic = [
      { blocks: [], providers: USED, file: 'main.tf', line: 1, modules: [] },
    ]
    const encRule = valid(
      rule()
        .allResources()
        .requireEncryptedBackend()
        .message('state must be encrypted'),
    )
    const verRule = valid(
      rule()
        .allResources()
        .requireExactTerraformVersion()
        .message('must pin tf version'),
    )
    const r = evaluate([encRule, verRule], [], [], [], synthetic)
    // requireEncryptedBackend passes on absence (module-repo semantic); only
    // requireExactTerraformVersion fires (no required_version pinned).
    expect(r.violations).toHaveLength(1)
    expect(r.violations.every((v) => v.resource === 'terraform')).toBe(true)
  })
})

describe('evaluate (requireEncryptedBackend) — #17', () => {
  const encRule = valid(
    rule()
      .allResources()
      .requireEncryptedBackend()
      .message('state backend must be encrypted'),
  )

  const settingsWith = (backend?: {
    type: string
    encrypt?: unknown
    dynamodb_table?: string
  }) =>
    normalizeSettings(
      {
        terraform: [
          {
            required_version: '= 1.7.5',
            ...(backend
              ? {
                  backend: {
                    [backend.type]: [
                      {
                        encrypt: backend.encrypt,
                        dynamodb_table: backend.dynamodb_table,
                      },
                    ],
                  },
                }
              : {}),
          },
        ],
      } as never,
      'main.tf',
      raw,
    )

  it('passes an s3 backend with encrypt = true', () => {
    const s = settingsWith({ type: 's3', encrypt: true, dynamodb_table: 'l' })
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('flags an s3 backend with encrypt absent (defaults to false)', () => {
    const s = settingsWith({ type: 's3' })
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('flags an s3 backend with encrypt = false', () => {
    const s = settingsWith({ type: 's3', encrypt: false })
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })

  it('degrades to could-not-evaluate when encrypt is a var ref', () => {
    const s = settingsWith({ type: 's3', encrypt: '${var.enc}' })
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('passes when no backend is declared (module repo — absence is pass)', () => {
    // A module repo intentionally declares no backend — the backend is the
    // env/layer consumer's concern, not the module's. requireEncryptedBackend
    // fires only when a backend IS declared but unencrypted; the "must
    // declare a backend" concern is denyLocalBackend's job (opt-in).
    // (Dogfood round 2: the old absence=violation semantic caused a 40-60x
    // false-positive storm on every module repo's versions.tf files.)
    const s = settingsWith(undefined)
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('flags a local backend (declared, no encrypt concept)', () => {
    const s = settingsWith({ type: 'local' })
    const r = evaluate([encRule], [], [], [], s)
    expect(r.violations).toHaveLength(1)
  })
})

describe('evaluate (denyLocalBackend) — #17', () => {
  const noLocal = valid(
    rule()
      .allResources()
      .denyLocalBackend()
      .message('local state is forbidden — use a remote backend'),
  )
  const settingsWith = (backendType?: string) =>
    normalizeSettings(
      {
        terraform: [
          {
            required_version: '= 1.7.5',
            ...(backendType
              ? { backend: { [backendType]: [{ encrypt: true }] } }
              : {}),
          },
        ],
      } as never,
      'main.tf',
      raw,
    )

  it('passes a remote (s3) backend', () => {
    const r = evaluate([noLocal], [], [], [], settingsWith('s3'))
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('flags an explicit local backend', () => {
    const r = evaluate([noLocal], [], [], [], settingsWith('local'))
    expect(r.violations).toHaveLength(1)
  })

  it('flags when no backend is declared (defaults to local)', () => {
    const r = evaluate([noLocal], [], [], [], settingsWith(undefined))
    expect(r.violations).toHaveLength(1)
  })
})

const RULES = [
  valid(
    rule().id('tf').allResources().requireExactTerraformVersion().message('x'),
  ),
  valid(
    rule()
      .id('providers')
      .allResources()
      .denyFloatingProviderVersion('aws', 'google')
      .message('x'),
  ),
  valid(
    rule()
      .id('encrypted')
      .allResources()
      .requireEncryptedBackend()
      .message('x'),
  ),
  valid(rule().id('remote').allResources().denyLocalBackend().message('x')),
]
const tf = (...lines: string[]) => `terraform {\n${lines.join('\n')}\n}\n`
const VERSION = 'required_version = "= 1.7.5"'
const PROVIDERS =
  'required_providers {\naws = { version = "~> 5.0" }\ngoogle = { source = "hashicorp/google", version = "= 4.2.0" }\n}'
const backend = (type: string, body = '') => `backend "${type}" {\n${body}\n}`
const S3 = backend('s3', 'encrypt = true')

type Files = Record<string, string>
const settingsIn = async (files: Files) => {
  const parsed = await Promise.all(
    Object.entries(files).map(async ([file, text]) => ({
      file,
      parsed: (await parse(file, text)) as never,
      lineOf: lineFinder(text),
      override: file.endsWith('_override.tf'),
    })),
  )
  return settingsOf(parsed, { ...ROOT_DIR, providers: providersIn(parsed) })
}

/** What the rules say about a root and the modules it calls, each a directory:
 *  `<rule>:<file>:<line>`, `?` when it is unknown. */
const saidOf = async (files: Files, ...modules: Files[]) => {
  const inUse = async (f: Files) => ({
    ...(await settingsIn(f)),
    providers: USED,
  })
  const called = await Promise.all(modules.map(inUse))
  return report({ ...(await inUse(files)), modules: called })
}
const report = (root: NormalizedRootSettings) => {
  const r = evaluate(RULES, [], [], [], [root])
  return {
    found: [
      ...r.violations.map((v) => `${v.ruleId}:${v.file}:${v.line}`),
      ...r.couldNotEvaluate.map((c) => `${c.ruleId}:${c.file}:${c.line}?`),
    ],
    details: r.violations.map((v) => v.detail),
    passed: r.passed,
  }
}

// Terraform accepts several `terraform` blocks in a file and reads them as one:
// every `required_version` must be met, the backend and `required_providers`
// can be in any of them. Only the first was read.
describe('several `terraform` blocks in one file', () => {
  // `<rule>:<line>`: there is one file.
  const said = async (text: string) => {
    const r = await saidOf({ 'main.tf': text })
    return { ...r, found: r.found.map((f) => f.replace(':main.tf', '')) }
  }

  it('settings spread over them pass as they do in one block', async () => {
    const passes = { found: [], details: [], passed: 4 }
    expect(await said(tf(VERSION, PROVIDERS, S3))).toEqual(passes)
    expect(await said(tf(VERSION) + tf(PROVIDERS) + tf(S3))).toEqual(passes)
    expect(await said(tf(S3) + tf('') + tf(PROVIDERS, VERSION))).toEqual(passes)
  })

  it.each([
    ['not encrypted', 's3', 'encrypt = false', ['encrypted:6']],
    ['encrypted or not, unknown', 's3', 'encrypt = var.e', ['encrypted:6?']],
    ['local', 'local', '', ['encrypted:6', 'remote:6']],
  ])(
    'a backend in the second, %s, is on its line',
    async (_, type, body, found) => {
      const text = `${tf(VERSION)}\n\n${tf(PROVIDERS, backend(type, body))}`
      expect((await said(text)).found).toEqual(found)
    },
  )

  it('one exact version pins it, in whichever block', async () => {
    const loose = tf('required_version = ">= 1.5"', PROVIDERS, S3)
    expect((await said(loose)).found).toEqual(['tf:1'])
    expect((await said(loose + tf(VERSION))).found).toEqual([])
    expect((await said(tf(VERSION) + loose)).found).toEqual([])
  })

  // Each on its own line: an ignore comment on one block covers that block only.
  it('every loose version is reported', async () => {
    const r = await said(
      tf('required_version = ">= 1.5"', PROVIDERS, S3) +
        tf('') +
        tf('required_version = "~> 1.7"'),
    )
    expect(r.found).toEqual(['tf:1', 'tf:14'])
    expect(r.details).toEqual([
      'terraform.required_version ">= 1.5" is not an exact pin (use "= X.Y.Z")',
      'terraform.required_version "~> 1.7" is not an exact pin (use "= X.Y.Z")',
    ])
  })

  it('an exact version may start with a space', async () => {
    const r = await said(tf('required_version = " = 1.7.5"', PROVIDERS, S3))
    expect(r.found).toEqual([])
  })

  it('a loose version is on the line of the block that has it', async () => {
    const r = await said(
      tf(PROVIDERS, S3) + tf('required_version = "~> 1.7"') + tf(''),
    )
    expect(r.found).toEqual(['tf:10'])
    expect(r.details).toEqual([
      'terraform.required_version "~> 1.7" is not an exact pin (use "= X.Y.Z")',
    ])
  })

  it('providers are on the line of the block that lists them', async () => {
    const r = await said(
      tf(VERSION, S3) +
        tf('required_providers {\naws = { version = ">= 4.0" }\n}'),
    )
    expect(r.found).toEqual(['providers:7'])
    expect(r.details).toEqual([
      'floating/absent provider version constraints: aws (">= 4.0"), google (not pinned in required_providers)',
    ])
    // Also when the list says no version at all.
    expect(
      (
        await said(
          tf(VERSION, S3) +
            tf('required_providers {\naws = { source = "hashicorp/aws" }\n}'),
        )
      ).found,
    ).toEqual(['providers:7'])
  })

  it('what no block says is on the line of the first', async () => {
    expect((await said(`\n${tf('')}${tf('')}`)).found).toEqual([
      'tf:2',
      'providers:2',
      'remote:2',
    ])
  })

  // Terraform refuses a second backend or `required_providers`: each is
  // looked at, so none hides another.
  it('a second backend does not hide behind the first', async () => {
    const bad = backend('s3', 'encrypt = false')
    expect((await said(tf(VERSION, PROVIDERS, S3) + tf(bad))).found).toEqual([
      'encrypted:11',
    ])
    expect((await said(tf(VERSION, PROVIDERS, S3, bad))).found).toEqual([
      'encrypted:1',
    ])
    expect(
      (await said(tf(VERSION, PROVIDERS, S3, backend('local')))).found,
    ).toEqual(['encrypted:1', 'remote:1'])
    // The parser sorts the types by name: the good one comes first.
    expect(
      (await said(tf(VERSION, PROVIDERS, bad, backend('gcs')))).found,
    ).toEqual(['encrypted:1'])
  })

  it('a second provider list does not hide behind the first', async () => {
    const loose = (name: string) =>
      `required_providers {\n${name} = { version = ">= 4.0" }\n}`
    const found = async (text: string) => (await said(text)).found
    expect(await found(tf(VERSION, S3, PROVIDERS) + tf(loose('aws')))).toEqual([
      'providers:11',
    ])
    expect(await found(tf(VERSION, S3, loose('aws')) + tf(PROVIDERS))).toEqual([
      'providers:1',
    ])
    expect(await found(tf(VERSION, S3, PROVIDERS, loose('aws')))).toEqual([
      'providers:1',
    ])
    expect(await found(tf(VERSION, S3, loose('aws'), PROVIDERS))).toEqual([
      'providers:1',
    ])
    expect(
      await found(tf(VERSION, S3) + tf(loose('aws')) + tf(loose('google'))),
    ).toEqual(['providers:7', 'providers:12'])
    // A provider in neither list is on the first one.
    const r = await said(tf(VERSION, S3) + tf(loose('a')) + tf(loose('b')))
    expect(r.found).toEqual(['providers:7'])
  })

  it('many provider lists do not slow it down', () => {
    const list = { aws: { version: '>= 4.0' } }
    const s = normalizeSettings(
      {
        terraform: [{ required_providers: Array(100_000).fill(list) }],
      } as never,
      'main.tf',
      raw,
    )
    const start = performance.now()
    expect(evaluate(RULES, [], [], [], s).violations).toHaveLength(3)
    // Milliseconds; about 10 s when each one copied those before it.
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

// A directory is one module for Terraform. Each file was judged alone: with the
// version in `versions.tf` and the backend in `backend.tf`, each was reported
// for what the other has.
describe('`terraform` blocks in several files of a directory', () => {
  const loose = 'required_version = ">= 1.5"'

  it('count together', async () => {
    const passes = { found: [], details: [], passed: 4 }
    expect(
      await saidOf({
        'backend.tf': tf(S3),
        'main.tf': 'locals {\n}\n',
        'providers.tf': tf(PROVIDERS),
        'versions.tf': tf(VERSION),
      }),
    ).toEqual(passes)
    // Terraform checks the version of every file.
    expect(
      await saidOf({
        'main.tf': tf(loose, PROVIDERS, S3),
        'versions.tf': tf(VERSION),
      }),
    ).toEqual(passes)
  })

  it('a finding is in the file it is about', async () => {
    const r = await saidOf({
      'backend.tf': `\n${tf(backend('local'))}`,
      'providers.tf': `\n\n${tf('required_providers {\naws = { version = ">= 4.0" }\n}')}`,
      'versions.tf': tf('') + tf(loose),
    })
    expect(r.found).toEqual([
      'tf:versions.tf:4',
      'providers:providers.tf:3',
      'encrypted:backend.tf:2',
      'remote:backend.tf:2',
    ])
  })

  it('so is what cannot be evaluated', async () => {
    const r = await saidOf({
      'a.tf': tf(VERSION, PROVIDERS),
      'backend.tf': `\n${tf(backend('s3', 'encrypt = var.e'))}`,
    })
    expect(r.found).toEqual(['encrypted:backend.tf:2?'])
  })

  it('every loose version is reported, each in its file', async () => {
    const r = await saidOf({
      'a.tf': tf(loose, PROVIDERS, S3),
      'b.tf': tf('required_version = "~> 1.7"'),
    })
    expect(r.found).toEqual(['tf:a.tf:1', 'tf:b.tf:1'])
  })

  // Not once: an ignore comment in one file, left from when the setting was in
  // another, would hide that it is now in none.
  it('what no file has is reported in each, on its first block', async () => {
    const r = await saidOf({
      'a.tf': 'locals {\n}\n',
      'b.tf': `\n${tf('')}${tf('')}`,
      'c.tf': tf(''),
    })
    expect(r.found).toEqual([
      'tf:b.tf:2',
      'tf:c.tf:1',
      'providers:b.tf:2',
      'providers:c.tf:1',
      'remote:b.tf:2',
      'remote:c.tf:1',
    ])
    expect(r.passed).toBe(1)
  })

  it.each(['null', '""'])('a version set to %s is none', async (value) => {
    const r = await saidOf({
      'a.tf': tf(PROVIDERS, S3),
      'b.tf': tf(`required_version = ${value}`),
    })
    expect(r.found).toEqual(['tf:a.tf:1', 'tf:b.tf:1'])
  })

  it('a provider missing from the list is reported on the list only', async () => {
    const r = await saidOf({
      'backend.tf': tf(S3),
      'versions.tf': tf(
        VERSION,
        'required_providers {\naws = { version = "~> 5.0" }\n}',
      ),
    })
    expect(r.found).toEqual(['providers:versions.tf:1'])
    expect(r.details).toEqual([
      'floating/absent provider version constraints: google (not pinned in required_providers)',
    ])
  })

  // Its settings replace those of the other files, so theirs cannot excuse it.
  // And it can be local to one machine, so it cannot excuse them.
  describe('an override file', () => {
    const rest = { 'main.tf': tf(VERSION, PROVIDERS, S3) }

    it.each([
      ['a loose version', tf(loose), ['tf:x_override.tf:1']],
      [
        'a loose provider version',
        tf('required_providers {\naws = { version = ">= 4.0" }\n}'),
        ['providers:x_override.tf:1'],
      ],
      [
        'a provider without a version',
        tf('required_providers {\naws = { source = "hashicorp/aws" }\n}'),
        ['providers:x_override.tf:1'],
      ],
      [
        'a backend that is not encrypted',
        tf(backend('s3', 'encrypt = false')),
        ['encrypted:x_override.tf:1'],
      ],
      // Terraform takes the version of the other files away.
      [
        'a version set to null',
        tf('required_version = null'),
        ['tf:x_override.tf:1'],
      ],
      ['settings that are fine', tf(VERSION, PROVIDERS, S3), []],
      ['only a backend', tf(S3), []],
    ])('%s', async (_, text, found) => {
      const r = await saidOf({ ...rest, 'x_override.tf': text })
      expect(r.found).toEqual(found)
    })

    it('does not excuse the other files, nor another override file', async () => {
      const bad = { 'main.tf': tf(loose, PROVIDERS, S3) }
      expect(
        (await saidOf({ ...bad, 'x_override.tf': tf(VERSION) })).found,
      ).toEqual(['tf:main.tf:1'])
      expect(
        (
          await saidOf({
            ...rest,
            'x_override.tf': tf(VERSION),
            'y_override.tf': tf(loose),
          })
        ).found,
      ).toEqual(['tf:y_override.tf:1'])
      expect(
        (
          await saidOf({
            ...rest,
            'x_override.tf': tf(VERSION),
            'y_override.tf': tf('required_version = null'),
          })
        ).found,
      ).toEqual(['tf:y_override.tf:1'])
    })

    it('does not give the other files what they lack', async () => {
      const r = await saidOf({
        'main.tf': `\n${tf('')}`,
        'x_override.tf': tf(VERSION, PROVIDERS, S3),
        'y_override.tf': tf(''),
      })
      expect(r.found).toEqual([
        'tf:main.tf:2',
        'tf:y_override.tf:1',
        'providers:main.tf:2',
        'providers:y_override.tf:1',
        'remote:main.tf:2',
        'remote:y_override.tf:1',
      ])
    })

    it('does not take a finding about the list of the other files', async () => {
      const aws = (v: string) =>
        `required_providers {\naws = { version = "${v}" }\n}`
      const google = 'required_providers {\ngoogle = { version = "~> 5.0" }\n}'
      const main = { 'main.tf': tf(VERSION, S3, aws('~> 5.0')) }
      expect(
        (await saidOf({ 'a_override.tf': tf(aws('>= 4.0')), ...main })).found,
      ).toEqual(['providers:a_override.tf:1', 'providers:main.tf:1'])
      expect(
        (await saidOf({ 'a_override.tf': tf(google), ...main })).found,
      ).toEqual(['providers:main.tf:1'])
    })

    it('is reported on the block it is about, whichever that is', async () => {
      const aws = (v: string) =>
        `required_providers {\naws = { version = "${v}" }\n}`
      // The list lacks `google`, as `main.tf` does.
      expect(
        (
          await saidOf({
            'main.tf': tf(VERSION, S3),
            'x_override.tf': tf(S3) + tf(aws('~> 5.0')),
          })
        ).found,
      ).toEqual(['providers:main.tf:1', 'providers:x_override.tf:6'])
      const nothing = await saidOf({
        ...rest,
        'x_override.tf': tf('') + tf('required_version = null'),
      })
      expect(nothing.found).toEqual(['tf:x_override.tf:4'])
      expect(nothing.details).toEqual([
        'terraform.required_version is not set — the TF engine is not pinned',
      ])
    })

    it('is reported beside what the other files lack', async () => {
      const found = async (override: string) =>
        (
          await saidOf({
            'main.tf': tf(PROVIDERS, S3),
            'x_override.tf': override,
          })
        ).found
      const both = ['tf:main.tf:1', 'tf:x_override.tf:1']
      expect(await found(tf(loose))).toEqual(both)
      expect(await found(tf('required_version = null'))).toEqual(both)
      expect(await found(tf('') + tf(VERSION))).toEqual(['tf:main.tf:1'])
    })

    it('is judged as any file when no other has a `terraform` block', async () => {
      const passes = { found: [], details: [], passed: 4 }
      const main = { 'main.tf': 'locals {\n}\n' }
      expect(
        await saidOf({ ...main, 'x_override.tf': tf(VERSION, PROVIDERS, S3) }),
      ).toEqual(passes)
      expect(
        await saidOf({
          ...main,
          'x_override.tf': tf(VERSION, PROVIDERS),
          'y_override.tf': tf(S3),
        }),
      ).toEqual(passes)
    })
  })
})

// Terraform reads a root and the modules it calls as one configuration. Each
// module was judged as if it were a root.
describe('a root and the modules it calls', () => {
  const ROOT = { 'main.tf': tf(VERSION, PROVIDERS, S3) }
  const loose = 'required_version = ">= 1.5"'
  const aws = (entry: string) => `required_providers {\naws = { ${entry} }\n}`
  const said = async (root: Files, ...modules: Files[]) =>
    (await saidOf(root, ...modules)).found

  describe('the backend is that of the root', () => {
    it.each([
      ['no backend', ''],
      ['one that is not encrypted', backend('s3', 'encrypt = false')],
      ['one that may not be encrypted', backend('s3', 'encrypt = var.e')],
      ['a local one', backend('local')],
    ])('a module with %s is no finding', async (_, its) => {
      const r = await saidOf(ROOT, { 'm.tf': tf(VERSION, PROVIDERS, its) })
      expect(r).toEqual({ found: [], details: [], passed: 6 })
    })

    it('that of a module does not count for the root', async () => {
      const module = { 'm.tf': tf(VERSION, PROVIDERS, S3) }
      expect(await said({ 'main.tf': tf(VERSION, PROVIDERS) }, module)).toEqual(
        ['remote:main.tf:1'],
      )
      // Also when the root has no `terraform` block: its state is local.
      expect(await said({}, module)).toEqual(['remote:root:1'])
    })
  })

  describe('an exact version in the root counts for its modules', () => {
    it.each([
      ['a loose one', loose],
      ['none', ''],
      ['one set to null', 'required_version = null'],
    ])('with %s', async (_, its) => {
      const module = { 'm.tf': tf(its), 'm_override.tf': tf(its) }
      const r = await saidOf(ROOT, module, module)
      expect(r).toEqual({ found: [], details: [], passed: 8 })
    })

    it('only if nothing in the root is loose', async () => {
      const module = { 'm.tf': tf(loose, PROVIDERS) }
      const root = (version: string) => ({
        'main.tf': tf(version, PROVIDERS, S3),
      })
      expect(await said(root(loose), module)).toEqual([
        'tf:main.tf:1',
        'tf:m.tf:1',
      ])
      expect(await said(root(''), module)).toEqual([
        'tf:main.tf:1',
        'tf:m.tf:1',
      ])
      expect(
        await said({ ...ROOT, 'x_override.tf': tf(loose) }, module),
      ).toEqual(['tf:x_override.tf:1', 'tf:m.tf:1'])
      expect(
        await said({ ...root(loose), 'x_override.tf': tf(VERSION) }, module),
      ).toEqual(['tf:main.tf:1', 'tf:m.tf:1'])
    })

    it('one in a module does not count for the others', async () => {
      const exact = { 'a.tf': tf(VERSION, PROVIDERS) }
      const module = { 'm.tf': tf(loose, PROVIDERS) }
      const root = { 'main.tf': tf(PROVIDERS, S3) }
      expect(await said(root, exact, module)).toEqual([
        'tf:main.tf:1',
        'tf:m.tf:1',
      ])
    })
  })

  describe('a provider pinned in the root is pinned in its modules', () => {
    it.each([
      ['a loose version', aws('version = ">= 4.0"')],
      ['no version', aws('source = "hashicorp/aws"')],
      ['no entry', 'required_providers {\n}'],
      ['no list', ''],
      [
        'the source written in full',
        aws('source = "registry.terraform.io/HashiCorp/aws", version = "5.0"'),
      ],
      [
        'the host in capitals',
        aws('source = "Registry.Terraform.IO/hashicorp/aws", version = "5.0"'),
      ],
      ['a short source', aws('source = "aws", version = "5.0"')],
    ])('with %s', async (_, its) => {
      const r = await saidOf(ROOT, { 'm.tf': tf(VERSION, its) })
      expect(r).toEqual({ found: [], details: [], passed: 6 })
    })

    it.each([
      ['of another owner', 'acme/aws'],
      ['of another registry', 'registry.opentofu.org/hashicorp/aws'],
    ])('unless it is a provider %s', async (_, source) => {
      const google = 'google = { version = "~> 5.0" }'
      const list = (its: string, version: string) =>
        `required_providers {\naws = { source = "${its}", version = "${version}" }\n${google}\n}`
      const found = ['providers:m.tf:1']
      const root = (its: string) => ({
        'main.tf': tf(VERSION, S3, list(its, '~> 5.0')),
      })
      const module = (its: string) => ({ 'm.tf': tf(list(its, '>= 4.0')) })
      expect(await said(root('hashicorp/aws'), module(source))).toEqual(found)
      expect(await said(root(source), module('hashicorp/aws'))).toEqual(found)
      expect(await said(root(source), module(source))).toEqual([])
    })

    // Terraform refuses such a source. It was a crash that named no file.
    it.each(['{ toString = 1 }', '[{ toString = 1 }]', 'null', '1'])(
      'a source that is no text, %s, is no provider',
      async (source) => {
        const its = aws(`source = ${source}, version = ">= 4.0"`)
        expect(await said(ROOT, { 'm.tf': tf(its) })).toEqual([
          'providers:m.tf:1',
        ])
        // Nor the same one as another of those.
        const root = {
          'main.tf': tf(VERSION, S3, aws('source = 2, version = "~> 5.0"')),
        }
        const r = await saidOf(root, { 'm.tf': tf(its) })
        expect(r.details[1]).toContain('aws (">= 4.0")')
      },
    )

    it('unless it is another provider of that name', async () => {
      const other = aws('source = "acme/aws", version = ">= 4.0"')
      const r = await saidOf(ROOT, { 'm.tf': tf(other) })
      expect(r.found).toEqual(['providers:m.tf:1'])
      expect(r.details).toEqual([
        'floating/absent provider version constraints: aws (">= 4.0")',
      ])
      // Without an entry, a module's `aws` is HashiCorp's.
      const fork = {
        'main.tf': tf(
          VERSION,
          S3,
          'required_providers {\naws = { source = "acme/aws", version = "~> 5.0" }\ngoogle = { version = "~> 5.0" }\n}',
        ),
      }
      expect(await said(fork, { 'm.tf': tf('') })).toEqual(['providers:m.tf:1'])
      expect(await said(fork, { 'm.tf': tf(other) })).toEqual([])
    })

    it('only that one', async () => {
      const root = { 'main.tf': tf(VERSION, S3, aws('version = "~> 5.0"')) }
      const r = await saidOf(root, {
        'm.tf': tf(
          'required_providers {\naws = { version = ">= 4.0" }\ngoogle = { version = ">= 3.0" }\n}',
        ),
      })
      expect(r.found).toEqual(['providers:main.tf:1', 'providers:m.tf:1'])
      expect(r.details).toEqual([
        'floating/absent provider version constraints: google (not pinned in required_providers)',
        'floating/absent provider version constraints: google (">= 3.0")',
      ])
    })

    it('only if nothing in the root says otherwise', async () => {
      const module = { 'm.tf': tf(aws('version = ">= 4.0"'), '') }
      const google = 'google = { version = "~> 5.0" }'
      const both = (entry: string) =>
        `required_providers {\naws = { ${entry} }\n${google}\n}`
      const root = (entry: string) => ({
        'main.tf': tf(VERSION, S3, both(entry)),
      })
      expect(await said(root('version = ">= 5.0"'), module)).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
      ])
      const replaced = (entry: string) => ({
        ...root('version = "~> 5.0"'),
        'x_override.tf': tf(aws(entry)),
      })
      expect(await said(replaced('version = ">= 5.0"'), module)).toEqual([
        'providers:x_override.tf:1',
        'providers:m.tf:1',
      ])
      expect(
        await said(replaced('source = "acme/aws", version = "= 5.0"'), module),
      ).toEqual(['providers:m.tf:1'])
      expect(
        await said(
          {
            'main.tf': tf(VERSION, S3, `required_providers {\n${google}\n}`),
            'x_override.tf': tf(aws('version = "~> 5.0"')),
          },
          module,
        ),
      ).toEqual(['providers:main.tf:1', 'providers:m.tf:1'])
    })

    it('one pinned in a module is not pinned in the root', async () => {
      const root = { 'main.tf': tf(VERSION, S3) }
      const module = { 'm.tf': tf(PROVIDERS) }
      expect(await said(root, module)).toEqual(['providers:main.tf:1'])
    })
  })

  // It says nothing about versions: those of its modules are in force.
  it('a root without a `terraform` block is judged on the backend only', async () => {
    const r = await saidOf(
      {},
      { 'a.tf': tf(VERSION, PROVIDERS) },
      { 'b.tf': tf(loose, aws('version = ">= 4.0"')) },
    )
    expect(r.found).toEqual(['tf:b.tf:1', 'providers:b.tf:1', 'remote:root:1'])
    expect(r.passed).toBe(4)
  })

  it('asks no version of a module without a `terraform` block', async () => {
    const root = { 'a.tf': tf(S3) }
    expect((await saidOf(root, { 'b.tf': '' })).found).toEqual([
      'tf:a.tf:1',
      'providers:a.tf:1',
    ])
    expect((await saidOf({ 'a.tf': '' }, { 'b.tf': '' })).found).toEqual([
      'tf:root:1',
      'providers:root:1',
      'remote:root:1',
    ])
  })

  it('one in an override file is a `terraform` block', async () => {
    const root = { 'main.tf': '', 'x_override.tf': tf(loose, S3) }
    const module = { 'm.tf': tf(VERSION, PROVIDERS) }
    expect(await said(root, module)).toEqual([
      'tf:x_override.tf:1',
      'providers:x_override.tf:1',
    ])
  })

  it('a root without any is judged on all', async () => {
    const r = await saidOf({}, { 'a.tf': 'locals {\n}\n' })
    expect(r.found).toEqual(['tf:root:1', 'providers:root:1', 'remote:root:1'])
    expect(r.passed).toBe(1)
  })
})

// `soc2` names the providers of three clouds: a project on one of them was
// reported for the other two.
describe('a provider that is not in use needs no version', () => {
  const AWS = 'resource "aws_s3_bucket" "b" {\n}\n'
  const GOOGLE = 'resource "google_storage_bucket" "b" {\n}\n'
  const pins = (...names: string[]) =>
    `required_providers {\n${names.map((n) => `${n} = { version = "~> 5.0" }`).join('\n')}\n}`
  const FULL = tf(VERSION, S3, pins('aws'))
  const said = async (root: Files, ...modules: Files[]) =>
    report({
      ...(await settingsIn(root)),
      modules: await Promise.all(modules.map(settingsIn)),
    })

  it('nor does one of which there is nothing at all', async () => {
    const r = await said({ 'main.tf': FULL + AWS })
    expect(r).toEqual({ found: [], details: [], passed: 4 })
    expect((await said({ 'main.tf': tf(VERSION, S3) })).found).toEqual([])
  })

  it.each([
    ['a resource', GOOGLE],
    ['a data source', 'data "google_project" "p" {\n}\n'],
    [
      'a data source in a check',
      'check "c" {\ndata "google_project" "p" {\n}\n}\n',
    ],
    ['an ephemeral resource', 'ephemeral "google_secret" "s" {\n}\n'],
    ['an action', 'action "google_x" "a" {\n}\n'],
    ['a `provider` block', 'provider "google" {\n}\n'],
    [
      'a resource that names it',
      'resource "x_y" "z" {\nprovider = google\n}\n',
    ],
    [
      'one that names its alias',
      'resource "x_y" "z" {\nprovider = google.eu\n}\n',
    ],
    [
      'one that names it in quotes',
      'resource "x_y" "z" {\nprovider = "google.eu"\n}\n',
    ],
    [
      'one that picks an alias',
      'resource "x_y" "z" {\nprovider = google.by_region[each.key]\n}\n',
    ],
    [
      'a resource whose provider has another name',
      'resource "google_x" "y" {\nprovider = google-beta\n}\n',
    ],
    ['an import', 'import {\nto = google_storage_bucket.b\nid = "b"\n}\n'],
    [
      'an import that names it',
      'import {\nto = x_y.z\nid = "b"\nprovider = google\n}\n',
    ],
    [
      'a resource that was removed',
      'removed {\nfrom = google_storage_bucket.b\n}\n',
    ],
    [
      'a module that is given it',
      'module "m" {\nsource = "a/b/c"\nproviders = {\nx = google.eu\n}\n}\n',
    ],
  ])('%s puts it in use', async (_, text) => {
    const r = await said({ 'main.tf': FULL, 'z.tf': text })
    expect(r.found).toEqual(['providers:main.tf:1'])
    expect(r.details).toEqual([
      'floating/absent provider version constraints: google (not pinned in required_providers)',
    ])
  })

  it.each([
    ['another provider', 'resource "googleworkspace_user" "u" {\n}\n'],
    ['a name that contains it', 'resource "x_google" "google" {\n}\n'],
    [
      'one whose name starts with it',
      'resource "x_y" "z" {\nprovider = google-beta\n}\n',
    ],
    [
      'an import into a module',
      'import {\nto = module.google_x.x_y.z\nid = "b"\n}\n',
    ],
    ['text', '# resource "google_x" "y" {}\nlocals {\na = "google_x.y"\n}\n'],
  ])('%s does not', async (_, text) => {
    expect((await said({ 'main.tf': FULL, 'z.tf': text })).found).toEqual([])
  })

  it('an entry in `required_providers` does, as Terraform installs it', async () => {
    const list = 'required_providers {\ngoogle = { version = ">= 4.0" }\n}'
    const r = await said({ 'main.tf': tf(VERSION, S3, list) })
    expect(r.details).toEqual([
      'floating/absent provider version constraints: google (">= 4.0")',
    ])
  })

  // `gcp = { source = "hashicorp/google" }`: Terraform goes by the source.
  describe('one with another name in `required_providers`', () => {
    const gcp = (version: string) =>
      `required_providers {\ngcp = {\nsource = "hashicorp/google"\nversion = "${version}"\n}\n}`
    const GCP = 'resource "google_x" "y" {\nprovider = gcp\n}\n'

    it('is asked for a pinned version by its source', async () => {
      const root = (version: string) => ({
        'main.tf': tf(VERSION, S3, gcp(version)) + GCP,
      })
      expect((await said(root('~> 5.0'))).found).toEqual([])
      const r = await said(root('>= 4.0'))
      expect(r.found).toEqual(['providers:main.tf:1'])
      expect(r.details).toEqual([
        'floating/absent provider version constraints: gcp (">= 4.0")',
      ])
    })

    it('is pinned by a root for a module that calls it `google`', async () => {
      const list = 'required_providers {\ngoogle = { version = ">= 4.0" }\n}'
      const m = { 'm.tf': tf(list) + GOOGLE }
      const found = async (version: string) =>
        (await said({ 'main.tf': tf(VERSION, S3, gcp(version)) }, m)).found
      expect(await found('~> 5.0')).toEqual([])
      expect(await found('>= 4.0')).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
      ])
    })

    it('is pinned by a module for itself', async () => {
      const m = (version: string) => ({ 'm.tf': tf(gcp(version)) + GCP })
      const root = { 'main.tf': FULL }
      expect((await said(root, m('~> 5.0'))).found).toEqual([])
      expect((await said(root, m('>= 4.0'))).found).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
      ])
    })
  })

  // Terraform joins what all entries of a provider say about its version.
  it('two names for one provider are pinned if one of them is', async () => {
    const list = (google: string, gcp: string) =>
      `required_providers {\ngoogle = { version = "${google}" }\ngcp = { source = "hashicorp/google", version = "${gcp}" }\n}`
    const found = async (google: string, gcp: string) => {
      const entries = list(google, gcp)
      const root = await said({ 'main.tf': tf(VERSION, S3, entries) })
      const m = await said({ 'main.tf': FULL }, { 'm.tf': tf(entries) })
      return [...root.found, ...m.found]
    }
    expect(await found('~> 5.0', '>= 4.0')).toEqual([])
    expect(await found('>= 4.0', '~> 5.0')).toEqual([])
    expect(await found('>= 4.0', '>= 4.0')).toEqual([
      'providers:main.tf:1',
      'providers:main.tf:1',
      'providers:m.tf:1',
    ])
  })

  it('another provider with the same last name is another one', async () => {
    const list =
      'required_providers {\nx = { source = "acme/google", version = ">= 4" }\n}'
    expect((await said({ 'main.tf': tf(VERSION, S3, list) })).found).toEqual([])
  })

  it('an entry is named once in a finding', async () => {
    const twice = valid(
      rule()
        .allResources()
        .denyFloatingProviderVersion('google', 'google', 'gcp')
        .message('m'),
    )
    const list =
      'required_providers {\ngcp = { source = "hashicorp/google" }\n}'
    const root = await settingsIn({ 'main.tf': tf(list) })
    const r = evaluate([twice], [], [], [], [{ ...root, modules: [] }])
    expect(r.violations.map((v) => v.detail)).toEqual([
      'floating/absent provider version constraints: gcp (not pinned in required_providers)',
    ])
  })

  // Its own settings are not judged, as no rule looks at a module that is off.
  it('a module that is off asks the root, unless it pins it', async () => {
    const found = async (root: string, text: string) => {
      const modules = [{ ...(await settingsIn({ 'm.tf': text })), off: true }]
      return report({ ...(await settingsIn({ 'r.tf': root })), modules }).found
    }
    expect(await found(FULL, GOOGLE)).toEqual(['providers:r.tf:1'])
    expect(await found(FULL, tf('') + GOOGLE)).toEqual(['providers:r.tf:1'])
    expect(await found(FULL, tf(pins('google')) + GOOGLE)).toEqual([])
    expect(await found(FULL, tf(pins('aws')) + GOOGLE)).toEqual([
      'providers:r.tf:1',
    ])
    const acme = 'google = { source = "acme/google", version = "~> 1.0" }'
    const gcp = 'gcp = { source = "hashicorp/google", version = ">= 4.0" }'
    const list = (...entries: string[]) =>
      tf(`required_providers {\n${entries.join('\n')}\n}`)
    expect(await found(FULL, list(acme) + GOOGLE)).toEqual([])
    expect(await found(FULL, list(gcp))).toEqual(['providers:r.tf:1'])
    expect(await found(FULL, list(acme, gcp))).toEqual(['providers:r.tf:1'])
    const over = await settingsIn({
      'm.tf': list(acme),
      'x_override.tf': list(gcp),
    })
    const root = await settingsIn({ 'r.tf': FULL })
    const modules = [{ ...over, off: true }]
    expect(report({ ...root, modules }).found).toEqual(['providers:r.tf:1'])
    expect(await found('', tf('') + GOOGLE)).toEqual([
      'tf:root:1',
      'providers:root:1',
      'remote:root:1',
    ])
  })

  describe('a module that uses it', () => {
    const root = { 'main.tf': FULL + AWS }

    it('in any of its blocks, also in an override file', async () => {
      const loose = 'required_providers {\ngoogle = { version = ">= 4.0" }\n}'
      const both = ['providers:main.tf:1', 'providers:m.tf:4']
      const two = { 'm.tf': `${tf('')}${tf(loose)}` }
      expect((await said(root, two)).found).toEqual(both)
      const over = { 'm.tf': tf(''), 'x_override.tf': tf(loose) }
      expect((await said(root, over)).found).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
        'providers:x_override.tf:1',
      ])
    })

    it('asks the root for a version, unless it has one', async () => {
      const found = async (m: string) => (await said(root, { 'm.tf': m })).found
      expect(await found(GOOGLE)).toEqual(['providers:main.tf:1'])
      expect(await found(tf('') + GOOGLE)).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
      ])
      expect(await found(tf(pins('google')) + GOOGLE)).toEqual([])
      expect(await found(tf('') + AWS)).toEqual([])
      const loose = 'required_providers {\ngoogle = { version = ">= 4.0" }\n}'
      expect(await found(tf(loose))).toEqual([
        'providers:main.tf:1',
        'providers:m.tf:1',
      ])
    })

    it('does not pin it for a root that uses it too', async () => {
      const r = await said(
        { 'main.tf': FULL + GOOGLE },
        { 'm.tf': tf(pins('google')) },
      )
      expect(r.found).toEqual(['providers:main.tf:1'])
    })

    // The module with a `terraform` block was reported for it: it has no use
    // for it. Nothing else would say that the version floats.
    it('asks a root without a `terraform` block, if no other is asked', async () => {
      const found = async (main: string, ...modules: string[]) =>
        (
          await said(
            { 'main.tf': main },
            ...modules.map((m) => ({ 'm.tf': m })),
          )
        ).found.filter((f) => f.startsWith('providers'))
      const aws = tf(pins('aws')) + AWS
      expect(await found(GOOGLE, aws)).toEqual(['providers:root:1'])
      expect(await found('', aws, GOOGLE)).toEqual(['providers:root:1'])
      expect(await found(AWS, aws)).toEqual([])
      expect(await found(AWS, tf('') + AWS)).toEqual(['providers:m.tf:1'])
      expect(await found(AWS)).toEqual(['providers:root:1'])
    })
  })
})

describe('a settings finding carries what its rule says', () => {
  const none = [
    { blocks: [], providers: USED, file: 'main.tf', line: 3, modules: [] },
  ]

  it('its effect and rationale', () => {
    const warns = valid(
      rule()
        .id('tf')
        .allResources()
        .requireExactTerraformVersion()
        .onViolation(Effect.Warn)
        .message('pin it')
        .rationale('why'),
    )
    expect(evaluate([warns], [], [], [], none).violations).toEqual([
      {
        ruleId: 'tf',
        message: 'pin it',
        rationale: 'why',
        effect: Effect.Warn,
        resource: 'terraform',
        file: 'main.tf',
        line: 3,
        approvers: undefined,
        detail:
          'terraform.required_version is not set — the TF engine is not pinned',
      },
    ])
  })

  it('its approvers', () => {
    const asks = valid(
      rule()
        .allResources()
        .denyLocalBackend()
        .onViolation(Effect.RequireApproval)
        .approvers(Approver.SecurityArchitect)
        .message('ask'),
    )
    const [found] = evaluate([asks], [], [], [], none).violations
    expect(found?.effect).toBe(Effect.RequireApproval)
    expect(found?.approvers).toEqual([Approver.SecurityArchitect])
  })
})
