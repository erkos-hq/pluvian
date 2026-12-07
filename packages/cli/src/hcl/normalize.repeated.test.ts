import { describe, it, expect } from 'vitest'
import { buildScope, normalize } from './normalize'
import { evaluate } from '../engine/evaluate'
import type { Condition, Rule } from '../spec/rule'
import { Block, Effect, GcpAttribute, GcpResource } from '../vocabulary'

// 7c quality gate round 6: repeated blocks — a `dynamic` block's elements
// are blocks like the literal ones (the last element overwrote the others),
// a block that leaves a key out is part of the verdict, and what sits inside
// a repeated block (a list, a conditional block) is kept from every block.

const D = '$' + '{'

const verdictOf = (
  type: GcpResource,
  body: Record<string, unknown>,
  condition: Condition,
  variables: Record<string, unknown> = {},
) => {
  const parsed = {
    variable: variables,
    resource: { [type]: { x: [body] } },
  }
  const rs = normalize(
    parsed as never,
    'main.tf',
    '',
    buildScope([parsed as never]),
  )
  const rule: Rule = {
    id: 'r',
    target: { kind: 'resource', types: [type] },
    conditions: [condition],
    effect: Effect.Block,
    message: 'm',
  }
  const report = evaluate([rule], rs)
  return report.violations.length > 0
    ? 'violation'
    : report.couldNotEvaluate.length > 0
      ? 'cannot'
      : report.passed > 0
        ? 'pass'
        : 'none'
}

const publicAccess: Condition = {
  kind: 'denyValue',
  attr: GcpAttribute.AccessSpecialGroup,
  values: ['allAuthenticatedUsers'],
}

describe('a dynamic block’s elements are blocks', () => {
  const dynamicAccess = (groups: string[]) => ({
    access: [
      {
        for_each: groups,
        content: [{ special_group: D + 'access.value}' }],
      },
    ],
  })

  it('every element counts, not the last one (d1)', () => {
    const body = {
      dataset_id: 'd',
      dynamic: dynamicAccess(['allAuthenticatedUsers', 'projectReaders']),
    }
    expect(verdictOf(GcpResource.BigqueryDataset, body, publicAccess)).toBe(
      'violation',
    )
  })

  it('a dynamic block beside literal ones of the same name joins them (d6)', () => {
    const body = {
      dataset_id: 'd',
      access: [
        { special_group: 'allAuthenticatedUsers' },
        { special_group: 'projectOwners' },
      ],
      dynamic: dynamicAccess(['projectReaders']),
    }
    expect(verdictOf(GcpResource.BigqueryDataset, body, publicAccess)).toBe(
      'violation',
    )
  })

  it('one whose collection cannot be read is an unknown block beside them', () => {
    const body = {
      dataset_id: 'd',
      access: [{ special_group: 'projectOwners' }],
      dynamic: {
        access: [
          {
            for_each: D + 'var.groups}',
            content: [{ special_group: D + 'access.value}' }],
          },
        ],
      },
    }
    expect(
      verdictOf(GcpResource.BigqueryDataset, body, publicAccess, {
        groups: [{}],
      }),
    ).toBe('cannot')
  })
})

describe('a repeated block that leaves the key out', () => {
  const ownersOrReaders: Condition = {
    kind: 'mustBeOneOf',
    attr: GcpAttribute.AccessSpecialGroup,
    values: ['projectOwners', 'projectReaders'],
  }

  it('is part of the verdict (d4)', () => {
    const body = {
      dataset_id: 'd',
      access: [
        { special_group: 'projectOwners' },
        { special_group: 'projectReaders' },
        { user_by_email: 'a@example.com' },
      ],
    }
    expect(verdictOf(GcpResource.BigqueryDataset, body, ownersOrReaders)).toBe(
      'violation',
    )
  })

  it('one that may not exist is unknown, not absent', () => {
    const body = {
      dataset_id: 'd',
      access: [
        { special_group: 'projectOwners' },
        { special_group: 'projectReaders' },
      ],
      dynamic: {
        access: [
          {
            for_each: D + 'var.emails}',
            content: [{ user_by_email: D + 'access.value}' }],
          },
        ],
      },
    }
    expect(
      verdictOf(GcpResource.BigqueryDataset, body, ownersOrReaders, {
        emails: [{}],
      }),
    ).toBe('cannot')
  })

  it('every block setting an allowed value passes', () => {
    const body = {
      dataset_id: 'd',
      access: [
        { special_group: 'projectOwners' },
        { special_group: 'projectReaders' },
      ],
    }
    expect(verdictOf(GcpResource.BigqueryDataset, body, ownersOrReaders)).toBe(
      'pass',
    )
  })
})

describe('inside a repeated block', () => {
  it('a conditional block of any of them is kept (nb1)', () => {
    const body = {
      name: 'vm',
      network_interface: [
        { network: 'default' },
        {
          network: 'other',
          dynamic: {
            access_config: [
              {
                for_each: D + 'var.public ? [1] : []}',
                content: [{}],
              },
            ],
          },
        },
      ],
    }
    expect(
      verdictOf(
        GcpResource.ComputeInstance,
        body,
        {
          kind: 'denyBlockPresence',
          block: Block.NetworkInterfaceAccessConfig,
        },
        { public: [{}] },
      ),
    ).toBe('cannot')
  })

  it('a list keeps the items of every block', () => {
    const parsed = {
      resource: {
        google_compute_instance: {
          x: [
            {
              network_interface: [
                { alias_ip_range: [], tags: ['a'] },
                { alias_ip_range: [], tags: ['b'] },
              ],
            },
          ],
        },
      },
    }
    const r = normalize(parsed as never, 'main.tf', '', buildScope([]))[0]!
    expect(r.lists?.['network_interface.tags']).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: 'a' },
        { kind: 'literal', value: 'b' },
      ],
    })
  })
})

// 7c gates round 24: what each instance reads of a long value — a shared
// `local`, a conditional written in the resource — is read from its text
// once, not again for every instance (`count = 5000` reading a 100 KB
// conditional local took 14× as long as `main`, a 3000-instance conditional
// tree twice as long).
describe('one long value read by every instance', () => {
  const tree = (leaf: string, levels: number): string => {
    let t = '"' + leaf + '"'
    for (let i = 0; i < levels; i++) t = '(var.c ? ' + t + ' : ' + t + ')'
    return t
  }
  const instancesOf = (leaf: string) => ({
    variable: { b: [{ default: true }], c: [{ default: true }] },
    locals: [{ v: D + 'var.b ? "a" : "' + leaf + '"}' }],
    resource: {
      aws_security_group: {
        s: [
          {
            count: 1000,
            name: 'x-' + D + 'local.v}',
            description: D + 'var.b ? 5 : (var.c ? "' + leaf + '" : "y")}',
            name_prefix: D + 'var.b ? "' + leaf + '" : 5}',
            revoke_rules_on_delete: D + tree(leaf, 6) + '}',
          },
        ],
      },
    },
  })
  const read = (parsed: unknown) =>
    normalize(parsed as never, 'main.tf', '', buildScope([parsed as never]))

  it('each instance has the value', () => {
    const leaf = 'w'.repeat(4000)
    const rs = read(instancesOf(leaf))
    expect(rs).toHaveLength(1000)
    for (const r of rs) {
      expect(r.attributes['name']).toEqual({ kind: 'literal', value: 'x-a' })
      // Beside text, 5 is text.
      expect(r.attributes['description']).toEqual({
        kind: 'literal',
        value: '5',
      })
      expect(r.attributes['name_prefix']).toEqual({
        kind: 'literal',
        value: leaf,
      })
    }
  }, 60_000)

  // Long text costs about what short text costs; read again for each
  // instance, it cost 40–200× as much. The best of five runs on the wall and
  // on the CPU, the smaller ratio (a busy machine slows the wall clock).
  it('is read once, whatever its length', () => {
    const time = (f: () => void): { wall: number; cpu: number } => {
      const c0 = process.cpuUsage()
      const t0 = performance.now()
      f()
      const wall = performance.now() - t0
      const c = process.cpuUsage(c0)
      return { wall, cpu: (c.user + c.system) / 1000 }
    }
    const short = instancesOf('w')
    const long = instancesOf('w'.repeat(4000))
    const best = {
      short: { wall: Infinity, cpu: Infinity },
      long: { wall: Infinity, cpu: Infinity },
    }
    for (let k = 0; k < 5; k++)
      for (const [size, parsed] of [
        ['short', short],
        ['long', long],
      ] as const) {
        const t = time(() => read(parsed))
        best[size].wall = Math.min(best[size].wall, t.wall)
        best[size].cpu = Math.min(best[size].cpu, t.cpu)
      }
    const ratio = Math.min(
      best.long.wall / best.short.wall,
      best.long.cpu / Math.max(best.short.cpu, 0.001),
    )
    expect(ratio).toBeLessThan(4)
  }, 120_000)
})

// Copying the list once per block was quadratic: 20 000 blocks took 1.2 s.
describe('many repeated blocks', () => {
  // Four times the blocks take 2–4 times as long (measured); copying the list
  // for each block (quadratic) took 14–16 times as long. Timed as a ratio of
  // two sizes in one run, the best of three pairs: an absolute limit failed
  // on a loaded machine (7c test gate round 9).
  it('gather their lists in linear time', () => {
    const blocks = (n: number) => ({
      resource: {
        google_compute_instance: {
          x: [
            {
              network_interface: Array.from({ length: n }, (_, i) => ({
                tags: ['t' + i],
                ['nested_' + (i % 50)]: [{}],
              })),
            },
          ],
        },
      },
    })
    const read = (parsed: unknown) =>
      normalize(parsed as never, 'main.tf', '', buildScope([]))[0]!
    // Wall time and CPU time of one read, in ms.
    const time = (f: () => void): { wall: number; cpu: number } => {
      const c0 = process.cpuUsage()
      const t0 = performance.now()
      f()
      const wall = performance.now() - t0
      const c = process.cpuUsage(c0)
      return { wall, cpu: (c.user + c.system) / 1000 }
    }
    // Each size's best of seven runs, taken in turn so both see the same
    // load, timed on the wall and on the CPU: the smaller ratio is the
    // measure. A busy machine slows the wall clock (7c test gate round 11:
    // up to 14.5 with two suites beside it); CPU time is this process's own,
    // unless a pool shares it. Four times the blocks is ~4× linear; a
    // quadratic gather is ~22× on both clocks.
    const small = blocks(8000)
    const large = blocks(32000)
    const tags = read(large).lists?.['network_interface.tags']
    expect(tags?.kind === 'resolved' ? tags.items.length : 0).toBe(32000)
    const best = {
      small: { wall: Infinity, cpu: Infinity },
      large: { wall: Infinity, cpu: Infinity },
    }
    for (let k = 0; k < 7; k++)
      for (const [size, parsed] of [
        ['small', small],
        ['large', large],
      ] as const) {
        const t = time(() => read(parsed))
        best[size].wall = Math.min(best[size].wall, t.wall)
        best[size].cpu = Math.min(best[size].cpu, t.cpu)
      }
    const ratio = Math.min(
      best.large.wall / best.small.wall,
      best.large.cpu / Math.max(best.small.cpu, 0.001),
    )
    expect(ratio).toBeLessThan(10)
  }, 60_000)
})
