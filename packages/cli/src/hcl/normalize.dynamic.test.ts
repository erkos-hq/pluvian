import { describe, it, expect } from 'vitest'
import { normalize, buildScope } from './normalize'

/** The values that two blocks have for one argument. */
const bothOf = (...values: (string | boolean)[]) => ({
  kind: 'resolved',
  items: values.map((value) => ({ kind: 'literal', value })),
})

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
    // Two elements → two blocks, each with its own value: `lists` has both, as
    // for two written blocks. The block path `settings` is recorded.
    expect(x.blocks).toContain('settings')
    expect(x.attributes['settings.enabled']).toBeUndefined()
    expect(x.lists?.['settings.enabled']).toEqual(bothOf(true, false))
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
    expect(x.lists?.['settings.flag']).toEqual(bothOf(true, false))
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
    const enabled = x.attributes['settings.enabled']
    expect(enabled?.kind).toBe('unresolved')
    if (enabled?.kind === 'unresolved')
      expect(enabled.expr).toBe('${settings.value}')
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
    // A dynamic ingress block must feed IngressRules (via ruleBlocks),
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

  it('gives a block in it the elements of its own, also by the same name', () => {
    const parsed = {
      resource: {
        azurerm_linux_function_app: {
          x: [
            {
              // `count` is an argument here, not that of the resource.
              written: [{ count: 2 }],
              dynamic: {
                outer: [
                  {
                    iterator: 'it',
                    for_each: ['one'],
                    content: [
                      {
                        name: '${it.value}',
                        dynamic: {
                          inner: [
                            {
                              iterator: 'it',
                              for_each: ['two'],
                              content: [{ name: '${it.value}' }],
                            },
                          ],
                        },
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
    const [res] = normalize(parsed, 'main.tf', raw, buildScope([parsed]))
    expect(res?.attributes).toEqual({
      'written.count': { kind: 'literal', value: 2 },
      'outer.name': { kind: 'literal', value: 'one' },
      'outer.inner.name': { kind: 'literal', value: 'two' },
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
    expect(res[0]?.lists?.['settings.enabled']).toEqual(bothOf('on', 'off'))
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
