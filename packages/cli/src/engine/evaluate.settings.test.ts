import { describe, it, expect } from 'vitest'
import { parse } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { normalizeSettings } from '../hcl/normalize'
import { rule, Rule } from '../spec/rule'
import { Approver, Effect } from '../vocabulary'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.validate(0) as { ok: true; value: Rule }).value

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
        line: 1,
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

// Terraform accepts several `terraform` blocks in a file and reads them as one:
// every `required_version` must be met, the backend and `required_providers`
// can be in any of them. Only the first was read.
describe('several `terraform` blocks in one file', () => {
  const rules = [
    valid(
      rule()
        .id('tf')
        .allResources()
        .requireExactTerraformVersion()
        .message('x'),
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
  // What the rules say about a file: `<rule>:<line>`, `?` when it is unknown.
  const said = async (text: string) => {
    const s = normalizeSettings(
      (await parse('main.tf', text)) as never,
      'main.tf',
      text,
    )
    const r = evaluate(rules, [], [], [], s)
    return {
      found: [
        ...r.violations.map((v) => `${v.ruleId}:${v.line}`),
        ...r.couldNotEvaluate.map((c) => `${c.ruleId}:${c.line}?`),
      ],
      details: r.violations.map((v) => v.detail),
      passed: r.passed,
    }
  }
  const tf = (...lines: string[]) => `terraform {\n${lines.join('\n')}\n}\n`
  const VERSION = 'required_version = "= 1.7.5"'
  const PROVIDERS =
    'required_providers {\naws = { version = "~> 5.0" }\ngoogle = { version = "= 4.2.0" }\n}'
  const backend = (type: string, body = '') => `backend "${type}" {\n${body}\n}`
  const S3 = backend('s3', 'encrypt = true')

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
    expect(evaluate(rules, [], [], [], s).violations).toHaveLength(3)
    // Milliseconds; about 10 s when each one copied those before it.
    expect(performance.now() - start).toBeLessThan(2000)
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
