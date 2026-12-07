import { describe, it, expect } from 'vitest'
import { normalize, buildScope, RESERVED_UNKNOWN_VARIABLE } from './normalize'
import { evaluate } from '../engine/evaluate'
import type { Rule } from '../spec/rule'
import { AwsResource, AwsAttribute, Cidr, Effect, Port } from '../vocabulary'

const UNKNOWN = '$' + '{var.' + RESERVED_UNKNOWN_VARIABLE + '}'

// hcl2json shape (verified): `dynamic: { <name>: [ { content: [{ ... }],
// for_each, iterator? } ] }`. The default iterator is the block NAME, so
// content refs use `${<name>.value}` / `${<name>.value.<field>}` (NOT
// `each.*` unless `iterator = "each"` is declared).
describe('normalize — dynamic blocks (non-ingress/egress/tags) expanded into attributes', () => {
  const raw = `resource "azurerm_linux_function_app" "x" {
  dynamic "settings" {
    for_each = var.cfg
    content {
      enabled = settings.value
    }
  }
}`

  it('expands a resolvable list for_each: one content copy per element, iterator substituted', () => {
    const parsed = {
      variable: { cfg: [{ default: [true, false] }] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: '${var.cfg}',
                    content: [{ enabled: '${settings.value}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const x = res[0]!
    // Two elements → two `settings` blocks: both values are kept (7c quality
    // gate round 6 — the last element used to win). The block path
    // `settings` is recorded.
    expect(x.blocks).toContain('settings')
    expect(x.lists?.['settings.enabled']).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: true },
        { kind: 'literal', value: false },
      ],
    })
  })

  // 7c security gate round 24 (F2), the user's decision: content that names
  // the iterator in an expression pluvian cannot work out, one of whose
  // operands is a constant, may be that constant — never the plain unknown,
  // which reads as a reference and passed `denyLiteral`.
  it.each([
    ['user.value.admin ? var.pw : "S3cretDyn"', true],
    ['var.cc ? "S3cretDynU" : user.value.pw', true],
    ['user.value.admin ? var.pw : var.other', false],
  ])('content naming the iterator: %s may be a constant: %s', (expr, may) => {
    const D = '$' + '{'
    const parsed = {
      variable: { pw: [{}], cc: [{}], other: [{}] },
      resource: {
        aws_mq_broker: {
          b: [
            {
              dynamic: {
                user: [
                  {
                    for_each: [{ admin: true }, { admin: false }],
                    content: [{ password: D + expr + '}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const [b] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    const items = b?.lists?.['user.password']
    expect(items?.kind).toBe('resolved')
    if (items?.kind !== 'resolved') return
    for (const item of items.items)
      expect(
        item.kind === 'unresolved' && item.candidates?.constant === true,
      ).toBe(may)
  })

  it('expands a resolvable map for_each and substitutes <iterator>.value.<field>', () => {
    const parsed = {
      variable: {
        cfg: [{ default: { a: { flag: true }, b: { flag: false } } }],
      },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: '${var.cfg}',
                    content: [{ flag: '${settings.value.flag}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const x = res[0]!
    expect(x.blocks).toContain('settings')
    expect(x.lists?.['settings.flag']).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: true },
        { kind: 'literal', value: false },
      ],
    })
  })

  it('keeps content once with unresolved values when for_each is unresolvable (honest)', () => {
    // No default → for_each unresolvable → one content, values unresolved.
    const parsed = {
      variable: { cfg: [{}] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: '${var.cfg}',
                    content: [{ enabled: '${settings.value}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const x = res[0]!
    // Unresolvable for_each → block presence unknown → recorded as CONDITIONAL
    // (not `blocks`, which would mean definite presence and false-fire
    // denyBlockPresence). mustHaveBlock / denyBlockPresence degrade to CNE.
    expect(x.blocks).not.toContain('settings')
    expect(x.conditionalBlocks).toContain('settings')
    // The iterator names no resource (7c quality gate round 6): unknown.
    expect(x.attributes['settings.enabled']).toEqual({
      kind: 'unresolved',
      expr: UNKNOWN,
    })
  })

  it('does NOT record a dynamic block whose for_each resolves empty', () => {
    // for_each = [] (empty resolved collection) → the block is NOT created at
    // apply time → neither `blocks` nor `conditionalBlocks` records it. This
    // prevents denyBlockPresence from false-firing on a conditional dynamic
    // block that resolves to zero instances.
    const parsed = {
      variable: { cfg: [{ default: [] }] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: '${var.cfg}',
                    content: [{ enabled: '${settings.value}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res[0]?.blocks).not.toContain('settings')
    expect(res[0]?.conditionalBlocks ?? []).not.toContain('settings')
  })

  it('records the block path so mustHaveBlock/denyBlockPresence see a dynamic block', () => {
    const parsed = {
      variable: { cfg: [{ default: ['a'] }] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: '${var.cfg}',
                    content: [{ enabled: '${settings.value}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res[0]?.blocks).toContain('settings')
  })

  it('does NOT expand dynamic "ingress" into attributes (dedicated extractor handles it)', () => {
    // A dynamic ingress block must feed IngressRules (via dynamicBlocks),
    // NOT leak `ingress.*` attributes. Verifies no double-handling.
    const parsed = {
      variable: { cidrs: [{ default: ['10.0.0.0/8'] }] },
      resource: {
        aws_security_group: {
          x: [
            {
              dynamic: {
                ingress: [
                  {
                    for_each: '${var.cidrs}',
                    content: [
                      {
                        from_port: 22,
                        to_port: 22,
                        protocol: 'tcp',
                        cidr_blocks: ['${ingress.value}'],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const x = res[0]!
    // Ingress is produced as an IngressRule, not as attributes.
    expect(x.ingress).toHaveLength(1)
    expect(x.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '10.0.0.0/8',
    })
    // No ingress.* attributes leaked from the dynamic expansion.
    expect(x.attributes['ingress.from_port']).toBeUndefined()
    expect(x.attributes['ingress.protocol']).toBeUndefined()
    // And `ingress` is not recorded as a block path by collect.
    expect(x.blocks).not.toContain('ingress')
  })

  it('expands a dynamic block nested inside another block (prefix chains)', () => {
    // `network_interface { dynamic "access_config" { ... } }` → attributes
    // under `network_interface.access_config.*`.
    const parsed = {
      variable: { cfg: [{ default: [true] }] },
      resource: {
        google_compute_instance: {
          x: [
            {
              network_interface: [
                {
                  dynamic: {
                    access_config: [
                      {
                        for_each: '${var.cfg}',
                        content: [{ nat_ip: '${access_config.value}' }],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const x = res[0]!
    expect(x.blocks).toContain('network_interface')
    expect(x.blocks).toContain('network_interface.access_config')
    expect(x.attributes['network_interface.access_config.nat_ip']).toEqual({
      kind: 'literal',
      value: true,
    })
  })

  it('honors an explicit iterator = "each" (substitutes each.value)', () => {
    const parsed = {
      variable: { cfg: [{ default: ['on', 'off'] }] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    iterator: 'each',
                    for_each: '${var.cfg}',
                    content: [{ enabled: '${each.value}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res[0]?.lists?.['settings.enabled']).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: 'on' },
        { kind: 'literal', value: 'off' },
      ],
    })
  })
})

// Found by the 7b quality gate: the same own-property rule as `each.value`.
describe('normalize — dynamic block fields are the element’s own', () => {
  const raw = `resource "azurerm_linux_function_app" "x" {}`
  const expand = (content: Record<string, unknown>) => {
    const parsed = {
      variable: { cfg: [{ default: { a: { flag: true } } }] },
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [{ for_each: '${var.cfg}', content: [content] }],
              },
            },
          ],
        },
      },
    }
    return normalize(parsed, 'main.tf', raw, buildScope([parsed]))[0]!
  }

  // 7c quality gate round 4: an `optional(...)` field the element leaves out
  // was `undefined`, kept as a value whose `expr` was no string — and every
  // check that read it threw, ending the whole run. Round 5: it is not unset
  // either — the type's `optional(bool, true)` default is not read here, so
  // it stays the reference, unresolved; only an explicit `null` is unset.
  it('a field the element leaves out is unresolved, and no check fails on it', () => {
    const ref = '$' + '{settings.value.missing}'
    const x = expand({ missing: ref, ids: [ref] })
    expect(x.attributes['settings.missing']).toEqual({
      kind: 'unresolved',
      expr: UNKNOWN,
    })
    expect(x.lists?.['settings.ids']).toEqual({
      kind: 'resolved',
      items: [{ kind: 'unresolved', expr: UNKNOWN }],
    })
    const linkRule: Rule = {
      id: 'sse',
      target: { kind: 'resource', types: [AwsResource.S3Bucket] },
      conditions: [
        {
          kind: 'mustHaveAssociated',
          childType: AwsResource.S3BucketServerSideEncryptionConfiguration,
          via: AwsAttribute.Bucket,
        },
      ],
      effect: Effect.Block,
      message: 'm',
    }
    expect(() => evaluate([linkRule], [x])).not.toThrow()
  })

  it('a field the element sets to null is unset', () => {
    const parsed = {
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              dynamic: {
                settings: [
                  {
                    for_each: [{ off: null }],
                    content: [{ off: '$' + '{settings.value.off}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const x = normalize(parsed, 'main.tf', raw, buildScope([parsed]))[0]!
    expect(x.attributes['settings.off']).toBeUndefined()
  })

  // 7c quality gate round 6: a nested block is substituted too, and what
  // still names the iterator is unknown — never a resource `settings.value`.
  it('substitutes nested blocks; what still names the iterator is unknown', () => {
    const x = expand({
      inner: [{ on: '$' + '{settings.value.flag}' }],
      key: '$' + '{settings.key}',
      upper: '$' + '{upper(settings.value.name)}',
      text: 'settings.value (in plain text)',
    })
    expect(x.attributes['settings.inner.on']).toEqual({
      kind: 'literal',
      value: true,
    })
    for (const k of ['settings.key', 'settings.upper'])
      expect(x.attributes[k]).toEqual({ kind: 'unresolved', expr: UNKNOWN })
    expect(x.attributes['settings.text']).toEqual({
      kind: 'literal',
      value: 'settings.value (in plain text)',
    })
  })

  it('an inherited name (`constructor`) is not a field of the element', () => {
    const x = expand({ enabled: '${settings.value.constructor}' })
    expect(x.attributes['settings.enabled']?.kind).not.toBe('literal')
    expect(typeof x.attributes['settings.enabled']).not.toBe('function')
  })

  it('a `__proto__` attribute stays an attribute (no prototype change)', () => {
    // Assigned with `out[k] = …`, a scalar under `__proto__` was silently lost.
    const content = JSON.parse(
      '{"__proto__": "${settings.value.flag}", "enabled": "${settings.value.flag}"}',
    ) as Record<string, unknown>
    const x = expand(content)
    expect(x.attributes['settings.enabled']).toEqual({
      kind: 'literal',
      value: true,
    })
    expect(x.attributes['settings.__proto__']).toEqual({
      kind: 'literal',
      value: true,
    })
  })
})

// 7c gates round 25 (Q1/Q2, the user's decisions): content naming the
// iterator that does not settle may be a constant when a branch names one —
// a local, a variable's default — read where the content is written. Read
// as text alone, `local.fallback` passed `denyLiteral`.
describe('normalize — dynamic content naming the iterator, read where it is written', () => {
  const D = '$' + '{'
  const password = (forEach: unknown, value: string) => {
    const parsed = {
      variable: { users: [{}], c: [{}], pw: [{}], on: [{ default: true }] },
      locals: [{ fallback: 'S3cret', ref: D + 'var.pw}' }],
      resource: {
        aws_mq_broker: {
          b: [
            {
              dynamic: {
                user: [
                  {
                    for_each: forEach,
                    content: [{ username: 'u', password: value }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    return normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )[0]!.attributes['user.password']
  }

  it.each([
    ['an unknown collection', D + 'var.users}'],
    ['a known one', [{ pw: D + 'var.pw}' }]],
  ])(
    'a branch naming a local that holds a constant may be one, over %s',
    (_, forEach) => {
      const v = password(forEach, D + 'var.c ? user.value.pw : local.fallback}')
      expect(v?.kind === 'unresolved' && v.candidates?.constant).toBe(true)
    },
  )

  it('a branch naming a reference is unknown', () => {
    expect(
      password(D + 'var.users}', D + 'var.c ? user.value.pw : local.ref}'),
    ).toEqual({ kind: 'unresolved', expr: UNKNOWN })
  })

  it('content that settles where it is written is that value', () => {
    expect(
      password(
        D + 'var.users}',
        D + 'var.on ? local.fallback : user.value.pw}',
      ),
    ).toEqual({ kind: 'literal', value: 'S3cret' })
  })

  // An iterator named as the scope's own names (`dynamic "local"`): its
  // `local.value` is the element, never a `local` named `value` — read as
  // text alone.
  it('an iterator named as a scope name is read as text alone', () => {
    const parsed = {
      variable: { users: [{}], c: [{}], pw: [{}] },
      locals: [{ value: 'S3cret' }],
      resource: {
        aws_mq_broker: {
          b: [
            {
              dynamic: {
                local: [
                  {
                    for_each: D + 'var.users}',
                    content: [{ x: D + 'var.c ? local.value : var.pw}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const r = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )[0]!
    expect(r.attributes['local.x']).toEqual({
      kind: 'unresolved',
      expr: UNKNOWN,
    })
  })
})

// 7c quality gate round 5: an element the expansion cannot read (here a
// `local` named in the `for_each` list) has no known fields — a field read
// from it is unresolved, never unset (o3/o4: both checks passed).
describe('normalize — a dynamic element that is not a known object', () => {
  const el = '$' + '{local.net}'
  const field = (f: string) => '$' + '{' + f + '}'
  it('leaves an ECS field unresolved: denyWhenTrue cannot evaluate', () => {
    const parsed = {
      locals: [{ net: { public: true } }],
      resource: {
        aws_ecs_service: {
          s: [
            {
              dynamic: {
                network_configuration: [
                  {
                    for_each: [el],
                    content: [
                      {
                        assign_public_ip: field(
                          'network_configuration.value.public',
                        ),
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const rs = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    const report = evaluate(
      [
        {
          id: 'r',
          target: { kind: 'resource', types: [AwsResource.EcsService] },
          conditions: [
            { kind: 'denyWhenTrue', attrs: [AwsAttribute.AssignPublicIp] },
          ],
          effect: Effect.Block,
          message: 'm',
        },
      ],
      rs,
    )
    expect(report.passed).toBe(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
  })

  it('leaves dynamic ingress sources unresolved: denyIngress cannot evaluate', () => {
    const parsed = {
      locals: [{ admin: { cidrs: ['0.0.0.0/0'] } }],
      resource: {
        aws_security_group: {
          sg: [
            {
              dynamic: {
                ingress: [
                  {
                    for_each: ['$' + '{local.admin}'],
                    content: [
                      {
                        from_port: 22,
                        to_port: 22,
                        cidr_blocks: field('ingress.value.cidrs'),
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const rs = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    const report = evaluate(
      [
        {
          id: 'r',
          target: { kind: 'resource', types: [AwsResource.SecurityGroup] },
          conditions: [
            { kind: 'denyIngress', ports: [Port.SSH], from: [Cidr.Internet] },
          ],
          effect: Effect.Block,
          message: 'm',
        },
      ],
      rs,
    )
    expect(report.passed).toBe(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
  })
})
