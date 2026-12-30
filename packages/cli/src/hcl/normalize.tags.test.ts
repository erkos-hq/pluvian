import { describe, it, expect } from 'vitest'
import { normalize, buildScope, providerDefaults } from './normalize'

const raw = `resource "aws_s3_bucket" "tagged" {}
resource "aws_s3_bucket" "untagged" {}
resource "aws_s3_bucket" "dynamic_tags" {}`

const parsed = {
  resource: {
    aws_s3_bucket: {
      tagged: [{ tags: { team: 'core', cost_center: 'cc1' } }],
      untagged: [{}],
      dynamic_tags: [{ tags: '${var.common_tags}' }],
    },
  },
}

describe('normalize — tags', () => {
  const res = normalize(parsed, 'main.tf', raw)
  const byName = (n: string) => res.find((r) => r.name === n)

  it('extracts present tag keys from a literal map', () => {
    expect(byName('tagged')?.tags).toEqual({
      kind: 'resolved',
      keys: ['team', 'cost_center'],
    })
  })

  it('treats an absent tags block as resolved-but-empty', () => {
    expect(byName('untagged')?.tags).toEqual({ kind: 'resolved', keys: [] })
  })

  it('treats an interpolated tags expression as unresolved', () => {
    expect(byName('dynamic_tags')?.tags).toMatchObject({ kind: 'unresolved' })
  })
})

describe('normalize — tags reference + merge resolution', () => {
  const norm = (parsed: object) =>
    normalize(parsed as never, 'main.tf', '', buildScope([parsed as never]))[0]!

  it('resolves a sole local ref to a plain map (complete)', () => {
    const r = norm({
      locals: [{ common: { team: 'a', cost_center: 'b' } }],
      resource: { aws_s3_bucket: { x: [{ tags: '${local.common}' }] } },
    })
    expect(r.tags).toEqual({ kind: 'resolved', keys: ['team', 'cost_center'] })
  })

  it('extracts literal keys from merge(<literal>, var.tags) as PARTIAL', () => {
    const r = norm({
      resource: {
        aws_s3_bucket: {
          x: [
            { tags: '${merge({ team = "a", cost_center = "b" }, var.tags)}' },
          ],
        },
      },
    })
    expect(r.tags.kind).toBe('partial')
    if (r.tags.kind === 'partial')
      expect(r.tags.keys.sort()).toEqual(['cost_center', 'team'])
  })

  it('follows a local ref INTO a merge and unions the keys (partial)', () => {
    const r = norm({
      locals: [{ common: '${merge({ Name = "n", team = "a" }, var.tags)}' }],
      resource: {
        aws_s3_bucket: {
          x: [{ tags: '${merge(local.common, { extra = "e" })}' }],
        },
      },
    })
    expect(r.tags.kind).toBe('partial')
    if (r.tags.kind === 'partial')
      expect(r.tags.keys.sort()).toEqual(['Name', 'extra', 'team'])
  })

  it('stays unresolved for a var ref with no known value', () => {
    const r = norm({
      resource: { aws_s3_bucket: { x: [{ tags: '${var.tags}' }] } },
    })
    expect(r.tags).toMatchObject({ kind: 'unresolved' })
  })
})

// When module-following threads a caller's concrete tag map into var.tags,
// merge(<literal>, var.tags) becomes fully knowable — so a genuinely missing
// required tag must be a provable RESOLVED set, not a partial one.
describe('normalize — merge() with a concrete threaded var.tags', () => {
  it('resolves merge(<literal>, var.tags) as COMPLETE when var.tags is a concrete map', () => {
    const parsed = {
      resource: {
        aws_db_instance: {
          x: [
            {
              tags: '${merge({ Ou = "cloud", Environment = "prod" }, var.tags)}',
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed as never])
    scope.set('var.tags', { apm_id: 'APM1', Application: 'pay' })
    const r = normalize(parsed as never, 'main.tf', '', scope)[0]!
    expect(r.tags.kind).toBe('resolved')
    if (r.tags.kind === 'resolved')
      expect(r.tags.keys.sort()).toEqual(
        ['Application', 'Environment', 'Ou', 'apm_id'].sort(),
      )
  })

  it('ignores refs inside object VALUES when judging completeness (the real module pattern)', () => {
    const parsed = {
      locals: [
        {
          common:
            '${merge(var.tags, { Ou = var.ou, Environment = var.environment })}',
        },
      ],
      resource: {
        aws_db_instance: { x: [{ tags: '${local.common}' }] },
      },
    }
    const scope = buildScope([parsed as never])
    scope.set('var.tags', { apm_id: 'APM1' })
    scope.set('var.ou', 'cloud')
    scope.set('var.environment', 'production')
    const r = normalize(parsed as never, 'main.tf', '', scope)[0]!
    expect(r.tags.kind).toBe('resolved')
    if (r.tags.kind === 'resolved')
      expect(r.tags.keys.sort()).toEqual(['Environment', 'Ou', 'apm_id'].sort())
  })

  it('stays PARTIAL when a merge arg is an unresolvable var ref', () => {
    const parsed = {
      resource: {
        aws_db_instance: {
          x: [{ tags: '${merge({ Ou = "cloud" }, var.tags)}' }],
        },
      },
    }
    // var.tags NOT set in scope → cannot prove completeness.
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', '', scope)[0]!
    expect(r.tags.kind).toBe('partial')
    if (r.tags.kind === 'partial') expect(r.tags.keys).toEqual(['Ou'])
  })

  it('stays PARTIAL when a merge arg is an opaque function call', () => {
    const parsed = {
      resource: {
        aws_db_instance: {
          x: [{ tags: '${merge({ Ou = "cloud" }, lookup(var.m, "k", {}))}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    scope.set('var.tags', { apm_id: 'APM1' })
    const r = normalize(parsed as never, 'main.tf', '', scope)[0]!
    expect(r.tags.kind).toBe('partial')
  })
})

// Provider default_tags / default_labels (AWS/Azure `default_tags`, GCP
// `default_labels`) are tags of every resource of that provider at apply time. pluvian
// threads them so a `mustHaveTags` rule does not flag a resource whose
// required tag is supplied by the provider rather than the resource block.
describe('normalize — provider default_tags / default_labels', () => {
  // Mirrors parseTf: build scope, compute provider defaults, thread to normalize.
  const norm = (parsed: object) => {
    const scope = buildScope([parsed as never])
    const pd = providerDefaults([parsed as never], scope)
    return normalize(parsed as never, 'main.tf', '', scope, undefined, pd)
  }

  it('upgrades an unresolved resource-tag map to PARTIAL with provider keys', () => {
    // Resource has tags = var.tags (unresolvable), but provider default_tags
    // supplies Env + Team → both are proven present → partial (not unresolved).
    const r = norm({
      provider: {
        aws: [{ default_tags: [{ tags: { Env: 'prod', Team: 'infra' } }] }],
      },
      resource: {
        aws_s3_bucket: { x: [{ tags: '${var.tags}' }] },
      },
    })[0]!
    expect(r.tags.kind).toBe('partial')
    if (r.tags.kind === 'partial')
      expect(r.tags.keys.sort()).toEqual(['Env', 'Team'])
  })

  it('unions provider keys with a resolved resource-tag map (complete)', () => {
    const r = norm({
      provider: {
        aws: [{ default_tags: [{ tags: { Env: 'prod' } }] }],
      },
      resource: {
        aws_s3_bucket: { x: [{ tags: { team: 'core' } }] },
      },
    })[0]!
    expect(r.tags.kind).toBe('resolved')
    if (r.tags.kind === 'resolved')
      expect(r.tags.keys.sort()).toEqual(['Env', 'team'])
  })

  it('unions provider keys with a PARTIAL merge() set', () => {
    const r = norm({
      provider: {
        aws: [{ default_tags: [{ tags: { Env: 'prod' } }] }],
      },
      resource: {
        aws_s3_bucket: {
          x: [{ tags: '${merge({ team = "core" }, var.tags)}' }],
        },
      },
    })[0]!
    expect(r.tags.kind).toBe('partial')
    if (r.tags.kind === 'partial')
      expect(r.tags.keys.sort()).toEqual(['Env', 'team'])
  })

  it('treats a tagless resource as resolved with the provider keys', () => {
    const r = norm({
      provider: {
        aws: [{ default_tags: [{ tags: { Env: 'prod' } }] }],
      },
      resource: { aws_s3_bucket: { x: [{}] } },
    })[0]!
    expect(r.tags.kind).toBe('resolved')
    if (r.tags.kind === 'resolved') expect(r.tags.keys).toEqual(['Env'])
  })

  it('reads GCP default_labels, which is an argument (not default_tags)', () => {
    const r = norm({
      provider: {
        google: [{ default_labels: { env: 'dev' } }],
      },
      resource: { google_storage_bucket: { x: [{}] } },
    })[0]!
    expect(r.tags).toEqual({ kind: 'resolved', keys: ['env'] })
  })

  it('omits provider keys whose value is an unresolvable reference', () => {
    // default_tags = var.base — var.base has no default → not statically
    // proven present → no keys contributed → resource stays unresolved.
    const r = norm({
      variable: { base: [{}] },
      provider: {
        aws: [{ default_tags: [{ tags: '${var.base}' }] }],
      },
      resource: {
        aws_s3_bucket: { x: [{ tags: '${var.tags}' }] },
      },
    })[0]!
    expect(r.tags).toMatchObject({ kind: 'unresolved' })
  })

  it('is partial, with no key, where only the default tags are not known', () => {
    const resources = norm({
      variable: { base: [{}] },
      provider: { aws: [{ default_tags: [{ tags: '${var.base}' }] }] },
      resource: { aws_s3_bucket: { x: [{}], y: [{ tags: { team: 'a' } }] } },
    })
    const because = 'var.base has no value in the project'
    expect(resources.map((r) => r.tags)).toEqual([
      { kind: 'partial', keys: [], because },
      { kind: 'partial', keys: ['team'], because },
    ])
  })

  it('resolves a provider default_tags that references a var with a default', () => {
    const r = norm({
      variable: { base: [{ default: { Env: 'prod', Team: 'infra' } }] },
      provider: {
        aws: [{ default_tags: [{ tags: '${var.base}' }] }],
      },
      resource: { aws_s3_bucket: { x: [{}] } },
    })[0]!
    expect(r.tags.kind).toBe('resolved')
    if (r.tags.kind === 'resolved')
      expect(r.tags.keys.sort()).toEqual(['Env', 'Team'])
  })

  it('gives a resource the keys of its own provider, and of no other', () => {
    const resources = norm({
      provider: {
        aws: [{ default_tags: [{ tags: { Env: 'prod' } }] }],
        google: [{ default_labels: { team: 'core' } }],
      },
      resource: {
        aws_s3_bucket: { x: [{}] },
        google_storage_bucket: { x: [{}] },
        azurerm_storage_account: { x: [{}] },
      },
    })
    expect(resources.map((r) => r.tags)).toEqual([
      { kind: 'resolved', keys: ['Env'] },
      { kind: 'resolved', keys: ['team'] },
      { kind: 'resolved', keys: [] },
    ])
  })

  it('leaves tags unresolved when no provider declares default_tags', () => {
    const r = norm({
      provider: { aws: [{ region: 'us-east-1' }] },
      resource: {
        aws_s3_bucket: { x: [{ tags: '${var.tags}' }] },
      },
    })[0]!
    expect(r.tags).toMatchObject({ kind: 'unresolved' })
  })
})

describe('a large map of tags that many resources add to', () => {
  it('is not gone through for each of them', () => {
    const names = Array.from({ length: 20_000 }, (_, i) => `k${i}`)
    const big = Object.fromEntries(names.map((name) => [name, 'x']))
    const times = <T>(of: (i: number) => T): T[] =>
      Array.from({ length: 200 }, (_, i) => of(i))
    const root = {
      locals: [{ big }],
      resource: {
        aws_db_instance: Object.fromEntries(
          times((i) => [
            `d${i}`,
            [{ tags: `\${merge(local.big, { own${i} = "x" })}` }],
          ]),
        ),
      },
    } as never
    // The fastest of three, in the CPU time of this process.
    const fastest = (work: () => void): number =>
      Math.min(
        ...[1, 2, 3].map(() => {
          const start = process.cpuUsage()
          work()
          const { user, system } = process.cpuUsage(start)
          return user + system
        }),
      )
    const read = fastest(() => {
      const all = normalize(root, 'main.tf', '', buildScope([root]))
      expect(all).toHaveLength(200)
      const { tags } = all[199]!
      expect(tags.kind === 'resolved' && tags.keys.length).toBe(20_001)
    })
    // Next to a set of the names for each resource: some 0.15, and more than 1
    // where such a set is made.
    const sets = fastest(() => {
      expect(times(() => new Set(names)).length).toBe(200)
    })
    expect(read / sets).toBeLessThan(0.6)
  })
})

describe('the keys of default tags', () => {
  it('are joined in one go, and those of one name once', () => {
    const many = (name: string, n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [name + i, 'x']))
    const merge = (names: string[]) => `\${merge(${names.join(', ')})}`
    const time = (locals: Record<string, unknown>) => {
      const roots = [
        {
          locals: [locals],
          provider: { aws: [{ default_tags: [{ tags: '${local.all}' }] }] },
        },
      ] as never[]
      const scope = buildScope(roots)
      const start = process.cpuUsage()
      const { keys } = providerDefaults(roots, scope).get('aws')!.keys
      return { ms: process.cpuUsage(start).user / 1000, keys: keys.length }
    }
    const repeated = time({
      a: many('k', 20_000),
      b: merge([...Array<string>(900).fill('local.a'), 'local.z']),
      // Another one, or there is nothing to join.
      z: { k0: 'x' },
      all: merge([...Array<string>(900).fill('local.b'), 'local.z']),
    })
    expect(repeated.keys).toBe(20_000)
    expect(repeated.ms).toBeLessThan(300)
    // The same for keys that are not known, of which only the start is.
    const open = time({
      a: Object.fromEntries(
        Object.keys(many('k', 20_000)).map((k) => [`${k}/\${var.k}`, 'x']),
      ),
      b: { 'z/${var.k}': 'x', known: 'x' },
      all: merge([...Array<string>(900).fill('local.a'), 'local.b']),
    })
    expect(open.keys).toBe(1)
    expect(open.ms).toBeLessThan(300)
    // 400 maps with 50 keys each: every key is put in one set, once.
    const maps = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`m${i}`, many(`k${i}_`, 50)]),
    )
    const apart = time({
      ...maps,
      all: merge(Object.keys(maps).map((name) => `local.${name}`)),
    })
    expect(apart.keys).toBe(20_000)
    expect(apart.ms).toBeLessThan(150)
  })
})
