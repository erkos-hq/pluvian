import { describe, it, expect } from 'vitest'
import { buildScope, normalize } from './normalize'
import { evaluate } from '../engine/evaluate'
import { Rule } from '../spec/rule'
import {
  AzureResource,
  AzureAttribute,
  Port,
  Cidr,
  Effect,
} from '../vocabulary'

// Minimal hcl2json-shaped input for an azurerm NSG with one inline rule.
const nsg = (rule: Record<string, unknown>) => ({
  resource: {
    azurerm_network_security_group: {
      app: [{ name: 'app-nsg', security_rule: [rule] }],
    },
  },
})

describe('normalize — Azure NSG ingress mapping', () => {
  it('maps an inbound Allow from "*" on port 22 to internet ingress', () => {
    const r = normalize(
      nsg({
        direction: 'Inbound',
        access: 'Allow',
        destination_port_range: '22',
        source_address_prefix: '*',
      }),
      'main.tf',
      '',
    )[0]!
    expect(r.ingress).toHaveLength(1)
    expect(r.ingress[0]?.fromPort).toEqual({ kind: 'literal', value: 22 })
    expect(r.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: Cidr.Internet,
    })
  })

  it('leaves an internal-source rule out of internet scope (denyIngress passes)', () => {
    const resources = normalize(
      nsg({
        direction: 'Inbound',
        access: 'Allow',
        destination_port_range: '22',
        source_address_prefix: '10.0.0.0/8',
      }),
      'main.tf',
      '',
    )
    const rule: Rule = {
      id: 'nsg',
      target: { kind: 'resource', types: [AzureResource.NetworkSecurityGroup] },
      conditions: [
        { kind: 'denyIngress', ports: [Port.SSH], from: [Cidr.Internet] },
      ],
      effect: Effect.Block,
      message: 'no ssh from internet',
    }
    expect(evaluate([rule], resources).violations).toHaveLength(0)
  })

  it('ignores Outbound and Deny rules for ingress', () => {
    const r = normalize(
      nsg({
        direction: 'Outbound',
        access: 'Allow',
        destination_port_range: '22',
        source_address_prefix: '*',
      }),
      'main.tf',
      '',
    )[0]!
    expect(r.ingress).toHaveLength(0)
  })
})

// 7c: before 2.5.0 an `access`/`direction` that was not the literal text
// "Allow"/"Inbound" skipped the rule — a `for_each` rule allowing SSH from
// anywhere passed silently.
describe('normalize — Azure NSG access/direction that need resolving', () => {
  const sshRule: Rule = {
    id: 'nsg',
    target: { kind: 'resource', types: [AzureResource.NetworkSecurityGroup] },
    conditions: [
      { kind: 'denyIngress', ports: [Port.SSH], from: [Cidr.Internet] },
    ],
    effect: Effect.Block,
    message: 'no ssh from internet',
  }
  const run = (
    rule: Record<string, unknown>,
    variables: Record<string, unknown> = {},
  ) => {
    const parsed = { ...nsg(rule), variable: variables } as never
    return evaluate(
      [sshRule],
      normalize(parsed, 'main.tf', '', buildScope([parsed])),
    )
  }
  const base = {
    direction: 'Inbound',
    destination_port_range: '22',
    source_address_prefix: '*',
  }

  it('a resolved access is read like a literal one', () => {
    const allow = { mode: [{ default: 'Allow' }] }
    const deny = { mode: [{ default: 'Deny' }] }
    expect(
      run({ ...base, access: '${var.mode}' }, allow).violations,
    ).toHaveLength(1)
    const r = run({ ...base, access: '${var.mode}' }, deny)
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('an unknown access on a matching port and source is could-not-evaluate', () => {
    const r = run({ ...base, access: '${var.mode}' })
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(1)
    expect(r.couldNotEvaluate[0]?.reason).toMatch(/access or direction/)
    const d = run({
      ...base,
      direction: '%{if true}Inbound%{endif}',
      access: 'Allow',
    })
    expect(d.couldNotEvaluate).toHaveLength(1)
  })

  // 7c test gate round 3: a definite violation is not hidden by an unknown.
  it('a definite violating rule beside an unknown one is a violation', () => {
    const parsed = {
      variable: { mode: [{}] },
      resource: {
        azurerm_network_security_group: {
          app: [
            {
              name: 'app-nsg',
              security_rule: [
                { ...base, access: '${var.mode}' },
                { ...base, access: 'Allow' },
              ],
            },
          ],
        },
      },
    } as never
    const r = evaluate(
      [sshRule],
      normalize(parsed, 'main.tf', '', buildScope([parsed])),
    )
    expect(r.violations).toHaveLength(1)
    expect(r.couldNotEvaluate).toHaveLength(0)
  })

  it('an unknown access on another port or a private source still passes', () => {
    for (const r of [
      run({ ...base, access: '${var.mode}', destination_port_range: '443' }),
      run({
        ...base,
        access: '${var.mode}',
        source_address_prefix: '10.0.0.0/8',
      }),
    ]) {
      expect(r.violations).toHaveLength(0)
      expect(r.couldNotEvaluate).toHaveLength(0)
    }
  })

  // 7c test gate: a port that does not resolve was only tested resolved.
  it('a port that does not resolve is could-not-evaluate', () => {
    const r = run({
      ...base,
      access: 'Allow',
      destination_port_range: '${var.port}',
    })
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('a rule without access or direction opens nothing (not valid Terraform)', () => {
    const { direction: _d, ...noDirection } = { ...base, access: 'Allow' }
    for (const r of [run(noDirection), run({ ...base })]) {
      expect(r.violations).toHaveLength(0)
      expect(r.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('a resolved port range is parsed like a literal one', () => {
    const port = { port: [{ default: '20-25' }] }
    expect(
      run(
        { ...base, access: 'Allow', destination_port_range: '${var.port}' },
        port,
      ).violations,
    ).toHaveLength(1)
  })
})

describe('normalize — Azure generic attribute extraction (no engine change)', () => {
  it('flags a hardcoded SQL admin password via the shared denyLiteral', () => {
    const resources = normalize(
      {
        resource: {
          azurerm_mssql_server: {
            bad: [{ administrator_login_password: 'P@ssw0rd!' }],
          },
        },
      },
      'main.tf',
      '',
    )
    const rule: Rule = {
      id: 'sql-pw',
      target: { kind: 'resource', types: [AzureResource.MssqlServer] },
      conditions: [
        {
          kind: 'denyLiteral',
          attrs: [AzureAttribute.AdministratorLoginPassword],
        },
      ],
      effect: Effect.Block,
      message: 'no hardcoded password',
    }
    expect(evaluate([rule], resources).violations).toHaveLength(1)
  })
})
