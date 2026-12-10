import { describe, it, expect } from 'vitest'
import { parse } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { lineFinder } from '../hcl/block-lines'
import { normalizeSettings as settingsOf } from '../hcl/normalize'
import { rule, Rule } from '../spec/rule'
import { Approver, Effect } from '../vocabulary'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.validate(0) as { ok: true; value: Rule }).value

/** The settings of a directory with one file. */
const normalizeSettings = (parsed: never, file: string, text: string) =>
  settingsOf([{ parsed, file, lineOf: lineFinder(text), override: false }])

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
    expect(s).toHaveLength(0)
    const r = evaluate([exactTf], [], [], [], s)
    // No settings → no settings-pass evaluation → no violation, no pass.
    expect(r.violations).toHaveLength(0)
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
          { name: 'aws', version: '~> 5.0' },
          { name: 'google', version: '4.2.0' },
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

  it('returns [] when there is no terraform block', () => {
    expect(normalizeSettings({} as never, 'main.tf', raw)).toEqual([])
  })
})

describe('settings pass — no terraform block (synthetic default)', () => {
  it('settings-surface rules fire even when no terraform block exists', () => {
    // A project with .tf files but no terraform{} block → settings is empty
    // from normalizeSettings. parseTf synthesizes a default entry (no
    // backend, no required_version) so settings-surface rules still fire.
    // Here we simulate that: pass a synthetic default directly to evaluate.
    const synthetic = [{ blocks: [], file: 'main.tf', line: 1 }]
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
  'required_providers {\naws = { version = "~> 5.0" }\ngoogle = { version = "= 4.2.0" }\n}'
const backend = (type: string, body = '') => `backend "${type}" {\n${body}\n}`
const S3 = backend('s3', 'encrypt = true')

/** What the rules say about a directory: `<rule>:<file>:<line>`, `?` when it is
 *  unknown. */
const saidOf = async (files: Record<string, string>) => {
  const parsed = await Promise.all(
    Object.entries(files).map(async ([file, text]) => ({
      file,
      parsed: (await parse(file, text)) as never,
      lineOf: lineFinder(text),
      override: file.endsWith('_override.tf'),
    })),
  )
  const r = evaluate(RULES, [], [], [], settingsOf(parsed))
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

describe('a settings finding carries what its rule says', () => {
  const none = [{ blocks: [], file: 'main.tf', line: 3 }]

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
