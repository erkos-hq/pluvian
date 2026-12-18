import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { buildScope, normalize, Hcl2JsonRoot } from '../hcl/normalize'
import { bindCallArguments } from '../hcl/call-args'
import { AwsResource, Cidr, Port } from '../vocabulary'

const VARIABLES = `
variable "open" {
  default = ["OPEN"]
}
variable "one" {
  default = "OPEN"
}
variable "empty" {
  default = []
}
variable "unknown" {}
variable "left_out" {
  default = null
}
variable "passed" {
  default  = ["OPEN"]
  nullable = false
}
locals {
  call    = concat(["x"], ["OPEN"], ["y"])
  closed  = concat(["x"], ["y"])
  unknown = concat(["x"], [var.unknown])
  lists   = [local.closed, local.call]
}
`

/** What the rules say of one block of a security group, from real HCL. */
async function verdicts(
  block: string,
  open: string = Cidr.InternetV6,
  passed?: Record<string, unknown>,
): Promise<string[]> {
  const text = `${VARIABLES}resource "aws_security_group" "g" {\n${block}\n}\n`
  const hcl = text.replaceAll('OPEN', open)
  const root = (await hcl2json('main.tf', hcl)) as Hcl2JsonRoot
  const scope = buildScope([root])
  if (passed !== undefined)
    bindCallArguments(
      scope,
      Object.entries(passed),
      { key: '', value: undefined, unkeyed: true },
      new Map(),
    )
  const resources = normalize(root, 'main.tf', hcl, scope)
  const sg = () => rule().resource(AwsResource.SecurityGroup)
  const rules = [sg().denyIngress(Port.SSH), sg().denyEgress(Port.SSH)].map(
    (r) => (r.message('m').validate(0) as { ok: true; value: Rule }).value,
  )
  const report = evaluate(rules, resources)
  return [
    ...report.violations.map((v) => v.detail ?? ''),
    ...report.couldNotEvaluate.map((c) => `unknown: ${c.reason}`),
  ]
}

const ssh = (sources: string) => `from_port = 22\n to_port = 22\n ${sources}`
const ingress = (sources: string) => `ingress {\n ${ssh(sources)}\n}`

const OPEN_V6 = ['port 22 open to ::/0']
const UNKNOWN = ['unknown: ingress port or cidr is an unresolved reference']

describe('the IPv6 sources of an inline ingress or egress block', () => {
  it('open the port, in each place such a block can be', async () => {
    const open = ssh('ipv6_cidr_blocks = ["::/0"]')
    for (const block of [
      `ingress {\n ${open}\n}`,
      `egress {\n ${open}\n}`,
      `dynamic "ingress" {\n for_each = [1]\n content {\n ${open}\n}\n}`,
      'ingress = [{ from_port = 22, to_port = 22, cidr_blocks = [], ipv6_cidr_blocks = ["::/0"] }]',
    ])
      expect(await verdicts(block)).toEqual(OPEN_V6)
  })

  it('count beside IPv4 ones that are closed, or not known', async () => {
    const open = 'ipv6_cidr_blocks = ["::/0"]'
    for (const v4 of ['["10.0.0.0/8"]', '[]', 'null', 'var.unknown'])
      expect(await verdicts(ingress(`cidr_blocks = ${v4}\n ${open}`))).toEqual(
        OPEN_V6,
      )
  })

  it('do not hide an open IPv4 one', async () => {
    const v4 = 'cidr_blocks = ["0.0.0.0/0"]'
    for (const v6 of ['["2001:db8::/32"]', '[]', 'null', 'var.unknown'])
      expect(
        await verdicts(ingress(`${v4}\n ipv6_cidr_blocks = ${v6}`)),
      ).toEqual(['port 22 open to 0.0.0.0/0'])
  })

  it('pass when closed', async () => {
    for (const v6 of ['["2001:db8::/32"]', '[]'])
      expect(await verdicts(ingress(`ipv6_cidr_blocks = ${v6}`))).toEqual([])
  })
})

// The two arguments are read alike, whatever the list is written as.
describe.each([
  ['cidr_blocks', Cidr.Internet],
  ['ipv6_cidr_blocks', Cidr.InternetV6],
])('%s', (argument, open) => {
  it.each([
    ['["OPEN"]', 'open'],
    ['["OPEN", "x"]', 'open'],
    ['[var.one]', 'open'],
    ['var.open', 'open'],
    ['concat(var.open, var.empty)', 'open'],
    ['[]', 'closed'],
    ['var.empty', 'closed'],
    ['local.call', 'open'],
    ['local.closed', 'closed'],
    ['local.unknown', 'unknown'],
    ['null', 'closed'],
    ['var.unknown', 'unknown'],
    ['[var.unknown]', 'unknown'],
    ['concat(local.call, [])', 'unknown'],
    ['flatten(local.lists)', 'unknown'],
    ['try(var.unknown, null)', 'unknown'],
    ['var.unknown ? ["OPEN"] : null', 'unknown'],
    // `-var-file` may give it a value.
    ['var.left_out', 'unknown'],
    ['var.left_out == null ? ["OPEN"] : var.left_out', 'unknown'],
  ])('= %s is %s', async (value, what) => {
    const found = await verdicts(ingress(`${argument} = ${value}`), open)
    expect(found).toEqual(
      { open: [`port 22 open to ${open}`], closed: [], unknown: UNKNOWN }[what],
    )
  })

  it('reads a list that a module call builds', async () => {
    const block = ingress(`${argument} = var.passed`)
    const passed = { passed: '$' + `{concat(["x"], ["${open}"], ["y"])}` }
    expect(await verdicts(block, open, passed)).toEqual([
      `port 22 open to ${open}`,
    ])
  })

  // Terraform then takes the default of a variable with `nullable = false`,
  // and of an `optional(…, default)`: either can be open.
  it('is unknown where `null`, or nothing, comes from elsewhere', async () => {
    const passed = ingress(`${argument} = var.passed`)
    expect(await verdicts(passed, open, { passed: null })).toEqual(UNKNOWN)

    for (const element of ['{ list = null }', '{}'])
      expect(
        await verdicts(
          `dynamic "ingress" {
            for_each = [${element}]
            content {
              ${ssh(`${argument} = ingress.value.list`)}
            }
          }`,
          open,
        ),
      ).toEqual(UNKNOWN)
  })
})

describe('every IPv6 address, however it is written', () => {
  it.each(['::/0', '::0/0', '0::/0', '0:0:0:0:0:0:0:0/0'])(
    '%s',
    async (cidr) => {
      expect(await verdicts(ingress(`ipv6_cidr_blocks = ["${cidr}"]`))).toEqual(
        [`port 22 open to ${cidr}`],
      )
    },
  )

  it('is no network without public addresses, and no text that is no network', async () => {
    // `::/1` holds every public one: `evaluate.widesources.test.ts`.
    for (const cidr of ['8000::/1', 'fe80::/10', '::1/128', '0/0', '::'])
      expect(await verdicts(ingress(`ipv6_cidr_blocks = ["${cidr}"]`))).toEqual(
        [],
      )
  })
})
