import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { buildScope, normalize, Hcl2JsonRoot } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { AwsResource, AzureResource, GcpResource, Port } from '../vocabulary'

/**
 * Ping (ICMP) and a few other protocols have no ports, so a rule that only
 * allows one of them opens none. What such a rule says in the place of its ports
 * is a type and a code of ICMP, or every port because it has to say something.
 */

const VARIABLES = `
variable "unknown" {}
variable "ping" {
  default = "icmp"
}
variable "on" {
  default = true
}
`

/** What the rules on SSH say of the resources in `hcl`. */
async function verdicts(hcl: string): Promise<string[]> {
  const text = VARIABLES + hcl
  const root = (await hcl2json('main.tf', text)) as Hcl2JsonRoot
  const scope = buildScope([root])
  scope.set(ROOT_SCOPE, true)
  const on = () =>
    rule().resource(
      AwsResource.SecurityGroup,
      AwsResource.NetworkAcl,
      AwsResource.NetworkAclRule,
      AzureResource.NetworkSecurityGroup,
      AzureResource.NetworkSecurityRule,
      GcpResource.ComputeFirewall,
    )
  const rules = [on().denyIngress(Port.SSH), on().denyEgress(Port.SSH)].map(
    (r) => (r.message('m').validate(0) as { ok: true; value: Rule }).value,
  )
  const report = evaluate(rules, normalize(root, 'main.tf', text, scope))
  return [
    ...report.violations.map((v) => v.detail ?? ''),
    ...report.couldNotEvaluate.map((c) => `unknown: ${c.reason}`),
  ]
}

const OPEN = ['port 22 open to 0.0.0.0/0']
const ALL = ['port 22 open to 0.0.0.0/0 (all traffic)']
const MAYBE = [
  'unknown: it is not known whether there is such a rule for ingress, or whether its action and protocol open a port',
]

// --- AWS ---

const body = (protocol: string, ports = [0, 255]) =>
  `from_port = ${ports[0]}\n to_port = ${ports[1]}\n protocol = ${protocol}`
const ANY = 'cidr_blocks = ["0.0.0.0/0"]'
const group = (protocol: string, ports?: number[], kind = 'ingress') =>
  `resource "aws_security_group" "g" {
    ${kind} {
      ${body(protocol, ports)}
      ${ANY}
    }
  }`

// --- Azure ---

const azure = (protocol: string, port = '"*"') => `
  direction              = "Inbound"
  access                 = "Allow"
  protocol               = ${protocol}
  destination_port_range = ${port}
  source_address_prefix  = "*"`
const azureRule = (...args: Parameters<typeof azure>) =>
  `resource "azurerm_network_security_rule" "r" {${azure(...args)}\n}`

// --- GCP ---

const allow = (protocol: string, ports = '') =>
  `allow {\n protocol = ${protocol}\n ${ports}\n}`
const firewall = (...allows: string[]) =>
  `resource "google_compute_firewall" "f" {
    source_ranges = ["0.0.0.0/0"]
    ${allows.join('\n')}
  }`

describe('a rule for a protocol without ports', () => {
  it.each([
    '"icmp"',
    '"ICMP"',
    '"icmpv6"',
    '"ipv6-icmp"',
    '"esp"',
    '"ah"',
    '"gre"',
    '"ipip"',
    '1',
    '"1"',
    '4',
    '47',
    '50',
    '51',
    '58',
    '94',
    'var.ping',
    'var.on ? "icmp" : "tcp"',
  ])('opens no port when it is %s', async (protocol) => {
    expect(await verdicts(group(protocol))).toEqual([])
    expect(await verdicts(firewall(allow(protocol)))).toEqual([])
  })

  it('opens no port in any place of AWS', async () => {
    const all = [0, 65535]
    for (const hcl of [
      group('"icmp"', all, 'egress'),
      `resource "aws_security_group_rule" "r" {
        type = "ingress"
        ${body('"icmp"')}
        ${ANY}
      }`,
      `resource "aws_vpc_security_group_ingress_rule" "r" {
        ip_protocol = "icmp"
        from_port   = 0
        to_port     = 255
        cidr_ipv4   = "0.0.0.0/0"
      }`,
      `resource "aws_network_acl" "a" {
        ingress {
          rule_no    = 100
          action     = "allow"
          cidr_block = "0.0.0.0/0"
          ${body('"icmp"')}
        }
      }`,
      `resource "aws_network_acl_rule" "r" {
        rule_number = 100
        rule_action = "allow"
        cidr_block  = "0.0.0.0/0"
        ${body('1')}
      }`,
    ])
      expect([hcl, await verdicts(hcl)]).toEqual([hcl, []])
  })

  it('opens none when what it has for a port is not known', async () => {
    const hcl = group('"icmp"').replace(/= 0$/m, '= var.unknown')
    expect(hcl).toContain('from_port = var.unknown')
    expect(await verdicts(hcl)).toEqual([])
    expect(await verdicts(azureRule('"Icmp"', 'var.unknown'))).toEqual([])
  })

  it('closes none, in a network ACL', async () => {
    const entry = (no: number, action: string, protocol: string) =>
      `ingress {
        rule_no    = ${no}
        action     = "${action}"
        cidr_block = "0.0.0.0/0"
        ${body(protocol, [0, 0])}
      }`
    const acl = (first: string) =>
      `resource "aws_network_acl" "a" {
        ${entry(100, 'deny', first)}
        ${entry(200, 'allow', '"-1"')}
      }`
    expect(await verdicts(acl('"icmp"'))).toEqual(ALL)
    expect(await verdicts(acl('"-1"'))).toEqual([])
  })

  it('opens no port in Azure', async () => {
    for (const protocol of ['"Icmp"', '"Esp"', '"Ah"', 'var.ping'])
      for (const hcl of [
        azureRule(protocol),
        `resource "azurerm_network_security_group" "g" {
          security_rule {${azure(protocol)}\n}
        }`,
      ])
        expect([hcl, await verdicts(hcl)]).toEqual([hcl, []])
  })
})

describe('a rule for another protocol', () => {
  it('opens the ports it has, also beside one for ping', async () => {
    const ssh = allow('"tcp"', 'ports = ["22"]')
    expect(await verdicts(firewall(allow('"icmp"'), ssh))).toEqual(OPEN)
    expect(
      await verdicts(
        firewall(allow('"icmp"'), allow('"tcp"', 'ports = ["443"]')),
      ),
    ).toEqual([])
  })

  // CIS for AWS names UDP with TCP. A name pluvian does not know, or a typo, is
  // read by its ports too: that is not a pass.
  it.each(['"tcp"', '"udp"', '6', '17', '"sctp"', '132', '"tpc"'])(
    'opens every port when it is %s with no ports, or with all',
    async (protocol) => {
      expect(await verdicts(group(protocol, [0, 65535]))).toEqual(OPEN)
      expect(await verdicts(firewall(allow(protocol)))).toEqual(OPEN)
    },
  )

  it('opens every port when it is for all traffic', async () => {
    expect(await verdicts(firewall(allow('"all"')))).toEqual(ALL)
    expect(await verdicts(azureRule('"*"'))).toEqual(OPEN)
  })

  // In Azure, unlike in AWS, "*" is every protocol, on the ports that are named.
  it('opens only its own ports in Azure when it is "*"', async () => {
    expect(await verdicts(azureRule('"*"', '"443"'))).toEqual([])
    expect(await verdicts(azureRule('"*"', '"22"'))).toEqual(OPEN)
  })
})

describe('a rule for a protocol that is not known, in Azure and GCP', () => {
  it('may be for ping when it is for every port', async () => {
    expect(await verdicts(azureRule('var.unknown'))).toEqual(MAYBE)
    expect(await verdicts(azureRule('var.unknown', '"0-65535"'))).toEqual(MAYBE)
    const every = 'ports = ["0-65535"]'
    for (const ports of ['', every])
      expect(await verdicts(firewall(allow('var.unknown', ports)))).toEqual(
        MAYBE,
      )
  })

  // What `lower` gives is not worked out: an open port can stop failing here.
  it('is not known when an expression gives it that is not read', async () => {
    expect(await verdicts(azureRule('lower("TCP")'))).toEqual(MAYBE)
  })

  it('does not matter when the port is not known', async () => {
    const hcl = firewall(allow('var.unknown', 'ports = [var.unknown]'))
    expect(await verdicts(hcl)).toEqual([
      'unknown: ingress port or cidr is an unresolved reference',
    ])
  })

  it('opens the ports it names, and no others', async () => {
    const gcp = (port: number) =>
      firewall(allow('var.unknown', `ports = ["${port}"]`))
    expect(await verdicts(azureRule('var.unknown', '"22"'))).toEqual(OPEN)
    expect(await verdicts(azureRule('var.unknown', '"0-1024"'))).toEqual(OPEN)
    expect(await verdicts(azureRule('var.unknown', '"1-65535"'))).toEqual(OPEN)
    expect(await verdicts(azureRule('var.unknown', '"443"'))).toEqual([])
    expect(await verdicts(gcp(22))).toEqual(OPEN)
    expect(await verdicts(gcp(443))).toEqual([])
  })

  // Both providers want a protocol: without one, this is a part of a rule.
  it('opens its ports when the protocol is left out', async () => {
    const none = azureRule('"x"').replace(/^ *protocol .*$/m, '')
    expect(none).not.toContain('protocol')
    expect(await verdicts(none)).toEqual(OPEN)
  })
})
