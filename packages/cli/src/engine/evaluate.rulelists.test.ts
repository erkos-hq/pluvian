import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from '../hcl/parse'
import { buildScope, normalize } from '../hcl/normalize'
import { rule, type RuleBuilder } from '../spec/rule'
import { loadSpec } from '../spec/load'
import { AwsResource, AzureResource, Port } from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * Terraform takes some lists of blocks as one value: `ingress = var.rules` in
 * place of `ingress { … }`, the `security_rule` of an Azure group, the `route`
 * of a route table. Such a list is read as the blocks it holds, if that is
 * known, and could not be evaluated if it is not. It is never left out.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

type Files = Record<string, string>

async function reportOf(
  files: string | Files,
  ...builders: RuleBuilder[]
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-lists-'))
  dirs.push(dir)
  const all = typeof files === 'string' ? { 'env/main.tf': files } : files
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  const parsed = await parseTf(path.join(dir, 'env'), dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  const rules = loadSpec(builders)
  if (!rules.ok) throw new Error(JSON.stringify(rules.error))
  return evaluate(rules.value, parsed.value.resources)
}

/** Which resources have a violation, and which could not be evaluated. */
const verdict = (r: CheckReport) => ({
  violations: r.violations.map((v) => v.resource),
  unknown: r.couldNotEvaluate.map((u) => u.resource),
})

const UNRESOLVED = 'ingress port or cidr is an unresolved reference'

// ── AWS security groups ─────────────────────────────────────────────────────

/** One rule of a security group, as Terraform takes it in a list. */
const sgRule = (cidr = '0.0.0.0/0', port: number | string = 22) =>
  `{ from_port = ${port}, to_port = ${port}, protocol = "tcp", cidr_blocks = ["${cidr}"], ipv6_cidr_blocks = [], prefix_list_ids = [], security_groups = [], self = false, description = "" }`
const OPEN = sgRule()

/** Port 443 open to the internet, for all traffic if the caller's `var.on`. */
const CALLERS_PROTOCOL =
  '{ from_port = 443, to_port = 443, protocol = var.on ? "-1" : "tcp", cidr_blocks = ["0.0.0.0/0"], ipv6_cidr_blocks = [] }'

const group = (value: string, type = 'aws_security_group') =>
  `resource "${type}" "g" {\n  ingress = ${value}\n}\n`

const noSsh = () =>
  rule()
    .id('no-ssh')
    .resource(AwsResource.SecurityGroup, AwsResource.DefaultSecurityGroup)
    .denyIngress(Port.SSH)
    .message('No SSH from the internet')

describe('a list of security group rules given as one value', () => {
  it.each([
    [
      'a variable with a default',
      `variable "rules" { default = [${OPEN}] }\n${group('var.rules')}`,
    ],
    ['a local', `locals { rules = [${OPEN}] }\n${group('local.rules')}`],
    [
      'a function of lists that are known',
      `variable "extra" { default = [] }\nlocals { rules = [${OPEN}] }\n${group('concat(local.rules, var.extra)')}`,
    ],
    [
      'a list of references',
      `locals { one = ${OPEN} }\n${group('[local.one]')}`,
    ],
  ])('%s: the open port is a violation', async (_, tf) => {
    expect(verdict(await reportOf(tf, noSsh()))).toEqual({
      violations: ['aws_security_group.g'],
      unknown: [],
    })
  })

  it('the default security group too', async () => {
    const tf = `variable "rules" { default = [${OPEN}] }\n${group('var.rules', 'aws_default_security_group')}`
    expect(verdict(await reportOf(tf, noSsh()))).toEqual({
      violations: ['aws_default_security_group.g'],
      unknown: [],
    })
  })

  it('a variable that a .tfvars file sets', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `variable "rules" {}\n${group('var.rules')}`,
        'env/terraform.tfvars': `rules = [${OPEN}]`,
      },
      noSsh(),
    )
    expect(verdict(r)).toEqual({
      violations: ['aws_security_group.g'],
      unknown: [],
    })
  })

  it('the list that a module is given', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `module "sg" {\n  source = "../sg"\n  rules  = [${OPEN}]\n}`,
        'sg/main.tf': `variable "rules" {}\n${group('var.rules')}`,
      },
      noSsh(),
    )
    expect(verdict(r).violations).toHaveLength(1)
    expect(verdict(r).violations[0]).toMatch(/aws_security_group\.g$/)
    expect(r.couldNotEvaluate).toEqual([])
  })

  it.each([
    ['a security group', 'aws_security_group'],
    ['the default security group', 'aws_default_security_group'],
  ])('%s: egress too', async (_, type) => {
    const tf = `variable "rules" { default = [${OPEN}] }\nresource "${type}" "g" {\n  egress = var.rules\n}\n`
    const r = await reportOf(
      tf,
      rule()
        .id('no-ssh-out')
        .resource(AwsResource.SecurityGroup, AwsResource.DefaultSecurityGroup)
        .denyEgress(Port.SSH)
        .message('No SSH to the internet'),
    )
    expect(verdict(r)).toEqual({ violations: [`${type}.g`], unknown: [] })
  })

  it.each([
    [
      'private addresses',
      `locals { rules = [${sgRule('10.0.0.0/8')}] }\n${group('local.rules')}`,
    ],
    [
      'another port',
      `locals { rules = [${sgRule('0.0.0.0/0', 443)}] }\n${group('local.rules')}`,
    ],
    [
      'an empty list',
      `variable "rules" { default = [] }\n${group('var.rules')}`,
    ],
    [
      'a list of references',
      `locals { one = ${sgRule('10.0.0.0/8')} }\n${group('[local.one]')}`,
    ],
  ])('%s: passes', async (_, tf) => {
    const r = await reportOf(tf, noSsh())
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
    expect(r.passed).toBe(1)
  })

  it('a variable with no value could not be evaluated, and the detail names it', async () => {
    const r = await reportOf(
      `variable "rules" {}\n${group('var.rules')}`,
      noSsh(),
    )
    expect(verdict(r)).toEqual({
      violations: [],
      unknown: ['aws_security_group.g'],
    })
    expect(r.couldNotEvaluate[0]!.reason).toBe(UNRESOLVED)
    expect(r.couldNotEvaluate[0]!.detail).toBe(
      'var.rules has no value in the project',
    )
  })

  it.each([
    [
      'a for expression',
      `variable "ports" { default = [22] }\n${group(`[for p in var.ports : ${sgRule('0.0.0.0/0', 'p')}]`)}`,
    ],
    [
      'a conditional',
      `variable "on" { default = true }\nvariable "rules" { default = [${OPEN}] }\n${group('var.on ? var.rules : []')}`,
    ],
  ])(
    '%s, which pluvian does not work out, could not be evaluated',
    async (_, tf) => {
      const r = await reportOf(tf, noSsh())
      expect(verdict(r)).toEqual({
        violations: [],
        unknown: ['aws_security_group.g'],
      })
      expect(r.couldNotEvaluate[0]!.reason).toBe(UNRESOLVED)
    },
  )

  it.each([
    [
      'a variable that is null',
      `variable "rules" { default = null }\n${group('var.rules')}`,
      'var.rules is null in the project',
    ],
    [
      'a local that holds a reference with no value',
      `variable "x" {}\nlocals { rules = [var.x] }\n${group('local.rules')}`,
      'var.x has no value in the project',
    ],
  ])(
    '%s could not be evaluated, and the detail says why',
    async (_, tf, detail) => {
      const r = await reportOf(tf, noSsh())
      expect(verdict(r)).toEqual({
        violations: [],
        unknown: ['aws_security_group.g'],
      })
      expect(r.couldNotEvaluate[0]!.detail).toBe(detail)
    },
  )

  it('a reference with no value in a list could not be evaluated, and the detail names it', async () => {
    const r = await reportOf(`variable "r" {}\n${group('[var.r]')}`, noSsh())
    expect(verdict(r)).toEqual({
      violations: [],
      unknown: ['aws_security_group.g'],
    })
    expect(r.couldNotEvaluate[0]!.detail).toBe(
      'var.r has no value in the project',
    )
  })

  // Terraform takes neither: no detail says that pluvian does not know them.
  it.each([
    ['a map', `locals { rules = { a = ${OPEN} } }\n${group('local.rules')}`],
    ['a list of null', `locals { rules = [null] }\n${group('local.rules')}`],
  ])(
    '%s, which is known, is no list of rules: could not be evaluated',
    async (_, tf) => {
      const r = await reportOf(tf, noSsh())
      expect(verdict(r)).toEqual({
        violations: [],
        unknown: ['aws_security_group.g'],
      })
      expect(r.couldNotEvaluate[0]!.reason).toBe(UNRESOLVED)
      expect(r.couldNotEvaluate[0]!.detail).toBeUndefined()
    },
  )

  // What the caller wrote is the caller's: the module's own `var.on` is false.
  it('a conditional of the caller in a list that a function gives is not decided by the module', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `variable "on" {}\nmodule "sg" {\n  source = "../sg"\n  rules  = [${sgRule('0.0.0.0/0', 'var.on ? 22 : 80')}]\n}`,
        'sg/main.tf': `variable "on" { default = false }\nvariable "rules" {}\n${group('concat(var.rules, [])')}`,
      },
      noSsh(),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  // Also with no function between: the caller's conditional is not known.
  it.each([
    [
      'a list',
      `module "sg" {\n  source = "../sg"\n  rules  = [${CALLERS_PROTOCOL}]\n}`,
      `variable "rules" {}\n${group('var.rules')}`,
    ],
    [
      'a list of references',
      `module "sg" {\n  source = "../sg"\n  one    = ${CALLERS_PROTOCOL}\n}`,
      `variable "one" {}\n${group('[var.one]')}`,
    ],
  ])(
    'a protocol that the caller chooses in %s could not be evaluated',
    async (_, caller, module) => {
      const r = await reportOf(
        {
          'env/main.tf': `variable "on" {}\n${caller}`,
          'sg/main.tf': `variable "on" { default = false }\n${module}`,
        },
        noSsh(),
      )
      expect(r.violations).toEqual([])
      expect(r.couldNotEvaluate).toHaveLength(1)
    },
  )

  // The module wrote these: what its caller gives decides them.
  it.each([
    [
      'the sources of a list of references',
      'open = true',
      `variable "open" {}\nlocals { one = ${sgRule('${var.open ? "0.0.0.0/0" : "10.0.0.0/8"}')} }\n${group('[local.one]')}`,
    ],
    [
      'the ports of a list',
      'ssh = true',
      `variable "ssh" {}\nlocals { rules = [${sgRule('0.0.0.0/0', 'var.ssh ? 22 : 80')}] }\n${group('local.rules')}`,
    ],
  ])(
    'a conditional of the module in %s is decided by what its caller gives',
    async (_, given, module) => {
      const r = await reportOf(
        {
          'env/main.tf': `module "sg" {\n  source = "../sg"\n  ${given}\n}`,
          'sg/main.tf': module,
        },
        noSsh(),
      )
      expect(verdict(r).violations).toHaveLength(1)
      expect(r.couldNotEvaluate).toEqual([])
    },
  )

  it('in a module whose caller gives no list that is known', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `variable "mine" {}\nmodule "sg" {\n  source = "../sg"\n  rules  = var.mine\n}`,
        'sg/main.tf': `variable "rules" {}\n${group('var.rules')}`,
      },
      noSsh(),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(1)
    expect(r.couldNotEvaluate[0]!.detail).toBe(
      'the call of this module gives var.rules no value that pluvian knows',
    )
  })
})

// ── AWS network ACLs ────────────────────────────────────────────────────────

const aclEntry = (number: number, action: string, cidr = '0.0.0.0/0') =>
  `{ rule_no = ${number}, action = "${action}", from_port = 22, to_port = 22, protocol = "tcp", cidr_block = "${cidr}", ipv6_cidr_block = "", icmp_code = 0, icmp_type = 0 }`

const acl = (value: string) =>
  `resource "aws_network_acl" "n" {\n  vpc_id  = "vpc-1"\n  ingress = ${value}\n}\n`

const defaultAcl = (value: string) =>
  `resource "aws_default_network_acl" "n" {\n  default_network_acl_id = "acl-1"\n  ingress                = ${value}\n}\n`

const aclNoSsh = () =>
  rule()
    .id('acl-no-ssh')
    .resource(AwsResource.NetworkAcl, AwsResource.DefaultNetworkAcl)
    .denyIngress(Port.SSH)
    .message('No SSH through the network ACL')

describe('the entries of a network ACL given as one value', () => {
  it('an entry that allows SSH from the internet is a violation', async () => {
    const tf = `variable "rules" { default = [${aclEntry(100, 'allow')}] }\n${acl('var.rules')}`
    expect(verdict(await reportOf(tf, aclNoSsh()))).toEqual({
      violations: ['aws_network_acl.n'],
      unknown: [],
    })
  })

  it('an entry of the list that denies first closes it', async () => {
    const tf = `locals { rules = [${aclEntry(50, 'deny')}, ${aclEntry(100, 'allow')}] }\n${acl('local.rules')}`
    const r = await reportOf(tf, aclNoSsh())
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
    expect(r.passed).toBe(1)
  })

  // AWS says not to mix the two, and the list may hold a `deny` numbered lower.
  it('an entry of its own that is not known may close what a rule resource opens', async () => {
    const tf = `variable "rules" {}\n${acl('var.rules')}
resource "aws_network_acl_rule" "r" {
  network_acl_id = aws_network_acl.n.id
  rule_number    = 100
  rule_action    = "allow"
  protocol       = "tcp"
  from_port      = 22
  to_port        = 22
  cidr_block     = "0.0.0.0/0"
}
`
    const r = await reportOf(
      tf,
      rule()
        .id('acl-no-ssh')
        .resource(AwsResource.NetworkAcl, AwsResource.NetworkAclRule)
        .denyIngress(Port.SSH)
        .message('No SSH through the network ACL'),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate.map((u) => [u.resource, u.reason])).toEqual([
      ['aws_network_acl.n', UNRESOLVED],
      [
        'aws_network_acl_rule.r',
        'a `deny` entry of the network ACL may close the port first',
      ],
    ])
  })

  it.each([
    ['a network ACL', acl, 'aws_network_acl.n'],
    ['the default network ACL', defaultAcl, 'aws_default_network_acl.n'],
  ])(
    '%s: a variable with no value could not be evaluated',
    async (_, make, resource) => {
      const r = await reportOf(
        `variable "rules" {}\n${make('var.rules')}`,
        aclNoSsh(),
      )
      expect(verdict(r)).toEqual({ violations: [], unknown: [resource] })
      expect(r.couldNotEvaluate[0]!.detail).toBe(
        'var.rules has no value in the project',
      )
    },
  )

  it('the default network ACL: an entry that allows SSH from the internet is a violation', async () => {
    const tf = `variable "rules" { default = [${aclEntry(100, 'allow')}] }\n${defaultAcl('var.rules')}`
    expect(verdict(await reportOf(tf, aclNoSsh()))).toEqual({
      violations: ['aws_default_network_acl.n'],
      unknown: [],
    })
  })

  it('an action that the caller chooses could not be evaluated', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `variable "on" {}\nmodule "n" {\n  source = "../n"\n  rules  = [${aclEntry(100, 'allow').replace('"allow"', 'var.on ? "allow" : "deny"')}]\n}`,
        'n/main.tf': `variable "on" { default = false }\nvariable "rules" {}\n${acl('var.rules')}`,
      },
      aclNoSsh(),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(1)
  })
})

// ── Azure network security groups ───────────────────────────────────────────

const nsgRule = (source = '*') =>
  `{ name = "ssh", priority = 100, direction = "Inbound", access = "Allow", protocol = "Tcp", source_port_range = "*", destination_port_range = "22", source_address_prefix = "${source}", destination_address_prefix = "*", description = "", source_port_ranges = [], destination_port_ranges = [], source_address_prefixes = [], destination_address_prefixes = [], source_application_security_group_ids = [], destination_application_security_group_ids = [] }`

const nsg = (value: string) =>
  `resource "azurerm_network_security_group" "n" {\n  name                = "n"\n  location            = "westeurope"\n  resource_group_name = "rg"\n  security_rule       = ${value}\n}\n`

const nsgNoSsh = () =>
  rule()
    .id('nsg-no-ssh')
    .resource(AzureResource.NetworkSecurityGroup)
    .denyIngress(Port.SSH)
    .message('No SSH from the internet')

describe('the security rules of an Azure group given as one value', () => {
  it('a rule that allows SSH from anywhere is a violation', async () => {
    const tf = `variable "rules" { default = [${nsgRule()}] }\n${nsg('var.rules')}`
    expect(verdict(await reportOf(tf, nsgNoSsh()))).toEqual({
      violations: ['azurerm_network_security_group.n'],
      unknown: [],
    })
  })

  it('a rule from private addresses passes', async () => {
    const tf = `locals { rules = [${nsgRule('10.0.0.0/8')}] }\n${nsg('local.rules')}`
    const r = await reportOf(tf, nsgNoSsh())
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
    expect(r.passed).toBe(1)
  })

  it('an access that the caller chooses could not be evaluated', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `variable "on" {}\nmodule "z" {\n  source = "../z"\n  rules  = [${nsgRule().replace('"Allow"', 'var.on ? "Allow" : "Deny"')}]\n}`,
        'z/main.tf': `variable "on" { default = false }\nvariable "rules" {}\n${nsg('var.rules')}`,
      },
      nsgNoSsh(),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('a variable with no value could not be evaluated', async () => {
    const r = await reportOf(
      `variable "rules" {}\n${nsg('var.rules')}`,
      nsgNoSsh(),
    )
    expect(verdict(r)).toEqual({
      violations: [],
      unknown: ['azurerm_network_security_group.n'],
    })
    expect(r.couldNotEvaluate[0]!.detail).toBe(
      'var.rules has no value in the project',
    )
  })
})

// ── A field that an element leaves out ──────────────────────────────────────

// Terraform wants every field of an element. One that is left out comes from the
// type of a variable, `optional(…, <default>)`, and that can open the port.
const typed = (fields: string, element: string, value = 'var.rules') =>
  `variable "rules" {\n  type    = list(object({ ${fields} }))\n  default = [${element}]\n}\n${value}`

describe('a field that an element of the list leaves out', () => {
  it.each([
    [
      'the protocol, which may be all of them',
      typed(
        'from_port = number, to_port = number, protocol = optional(string, "-1"), cidr_blocks = list(string), ipv6_cidr_blocks = list(string)',
        '{ from_port = 0, to_port = 0, cidr_blocks = ["0.0.0.0/0"], ipv6_cidr_blocks = [] }',
        group('var.rules'),
      ),
    ],
    [
      'the sources',
      typed(
        'from_port = number, to_port = number, protocol = string, cidr_blocks = optional(list(string), ["0.0.0.0/0"]), ipv6_cidr_blocks = optional(list(string), [])',
        '{ from_port = 22, to_port = 22, protocol = "tcp" }',
        group('var.rules'),
      ),
    ],
    [
      'the IPv4 sources alone',
      typed(
        'from_port = number, to_port = number, protocol = string, cidr_blocks = optional(list(string), ["0.0.0.0/0"]), ipv6_cidr_blocks = list(string)',
        '{ from_port = 22, to_port = 22, protocol = "tcp", ipv6_cidr_blocks = [] }',
        group('var.rules'),
      ),
    ],
    [
      'the IPv6 sources, beside private ones',
      typed(
        'from_port = number, to_port = number, protocol = string, cidr_blocks = list(string), ipv6_cidr_blocks = optional(list(string), ["::/0"])',
        '{ from_port = 22, to_port = 22, protocol = "tcp", cidr_blocks = ["10.0.0.0/8"] }',
        group('var.rules'),
      ),
    ],
    [
      'the IPv6 sources, in a list of references',
      `variable "one" {\n  type    = object({ from_port = number, to_port = number, protocol = string, cidr_blocks = list(string), ipv6_cidr_blocks = optional(list(string), ["::/0"]) })\n  default = { from_port = 22, to_port = 22, protocol = "tcp", cidr_blocks = ["10.0.0.0/8"] }\n}\n${group('[var.one]')}`,
    ],
  ])('a security group: %s could not be evaluated', async (_, tf) => {
    expect(verdict(await reportOf(tf, noSsh()))).toEqual({
      violations: [],
      unknown: ['aws_security_group.g'],
    })
  })

  it('a security group in a module whose caller leaves the sources out', async () => {
    const r = await reportOf(
      {
        'env/main.tf': `module "sg" {\n  source = "../sg"\n  rules  = [{ from_port = 22, to_port = 22, protocol = "tcp" }]\n}`,
        'sg/main.tf': `variable "rules" {\n  type = list(object({ from_port = number, to_port = number, protocol = string, cidr_blocks = optional(list(string), ["0.0.0.0/0"]) }))\n}\n${group('var.rules')}`,
      },
      noSsh(),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('a source that is open is a violation all the same', async () => {
    const tf = typed(
      'from_port = number, to_port = number, protocol = string, cidr_blocks = list(string), ipv6_cidr_blocks = optional(list(string), [])',
      '{ from_port = 22, to_port = 22, protocol = "tcp", cidr_blocks = ["0.0.0.0/0"] }',
      group('var.rules'),
    )
    expect(verdict(await reportOf(tf, noSsh()))).toEqual({
      violations: ['aws_security_group.g'],
      unknown: [],
    })
  })

  it.each([
    [
      'the IPv6 source, beside a private one',
      'protocol = string, cidr_block = string, ipv6_cidr_block = optional(string, "::/0")',
      'protocol = "tcp", cidr_block = "10.0.0.0/8"',
    ],
    [
      'the IPv4 source alone',
      'protocol = string, cidr_block = optional(string, "0.0.0.0/0"), ipv6_cidr_block = string',
      'protocol = "tcp", ipv6_cidr_block = ""',
    ],
    [
      'the protocol, which may be all of them',
      'protocol = optional(string, "-1"), cidr_block = string, ipv6_cidr_block = string',
      'cidr_block = "0.0.0.0/0", ipv6_cidr_block = ""',
    ],
  ])('a network ACL: %s could not be evaluated', async (_, fields, given) => {
    const ports = given.startsWith('protocol') ? 22 : 0
    const tf = typed(
      `rule_no = number, action = string, from_port = number, to_port = number, ${fields}`,
      `{ rule_no = 100, action = "allow", from_port = ${ports}, to_port = ${ports}, ${given} }`,
      acl('var.rules'),
    )
    expect(verdict(await reportOf(tf, aclNoSsh()))).toEqual({
      violations: [],
      unknown: ['aws_network_acl.n'],
    })
  })

  const AZURE_TYPE =
    'name = string, priority = number, direction = string, access = string, protocol = string, destination_port_range = optional(string), destination_port_ranges = optional(list(string), ["22"]), source_address_prefix = optional(string), source_address_prefixes = optional(list(string), ["*"])'

  it.each([
    [
      'the list of sources, beside a private one',
      AZURE_TYPE,
      'protocol = "Tcp", destination_port_range = "22", source_address_prefix = "10.0.0.0/8"',
    ],
    [
      'the list of sources alone',
      AZURE_TYPE,
      'protocol = "Tcp", destination_port_range = "22", destination_port_ranges = [], source_address_prefix = "10.0.0.0/8"',
    ],
    [
      'the list of ports, beside another port',
      AZURE_TYPE,
      'protocol = "Tcp", destination_port_range = "443", source_address_prefix = "*"',
    ],
    [
      'the one source alone',
      'name = string, priority = number, direction = string, access = string, protocol = string, destination_port_range = string, destination_port_ranges = list(string), source_address_prefix = optional(string, "*"), source_address_prefixes = list(string)',
      'protocol = "Tcp", destination_port_range = "22", destination_port_ranges = [], source_address_prefixes = []',
    ],
    [
      'the one port alone',
      'name = string, priority = number, direction = string, access = string, protocol = string, destination_port_range = optional(string, "22"), destination_port_ranges = list(string), source_address_prefix = string, source_address_prefixes = list(string)',
      'protocol = "Tcp", destination_port_ranges = ["80"], source_address_prefix = "*", source_address_prefixes = []',
    ],
    // Every port, but maybe only for a protocol without ports.
    [
      'the protocol, beside every port',
      'name = string, priority = number, direction = string, access = string, protocol = optional(string, "Icmp"), destination_port_range = string, destination_port_ranges = list(string), source_address_prefix = string, source_address_prefixes = list(string)',
      'destination_port_range = "*", destination_port_ranges = [], source_address_prefix = "*", source_address_prefixes = []',
    ],
  ])('an Azure group: %s could not be evaluated', async (_, fields, given) => {
    const tf = typed(
      fields,
      `{ name = "ssh", priority = 100, direction = "Inbound", access = "Allow", ${given} }`,
      nsg('var.rules'),
    )
    expect(verdict(await reportOf(tf, nsgNoSsh()))).toEqual({
      violations: [],
      unknown: ['azurerm_network_security_group.n'],
    })
  })
})

// ── The rule that a list that is not known gives ────────────────────────────

describe('a list of rules that is not known', () => {
  // Every part of it is the value that is not known, with why; there may be none.
  it('is one rule of which nothing is known, which may not be there', () => {
    const parsed = {
      variable: { rules: [{}] },
      resource: {
        aws_security_group: { g: [{ ingress: '${var.rules}' }] },
        aws_network_acl: { n: [{ ingress: '${var.rules}' }] },
        azurerm_network_security_group: {
          z: [{ security_rule: '${var.rules}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const resources = normalize(parsed, 'main.tf', '', scope)
    const ingress = (name: string) =>
      resources.find((r) => r.name === name)!.ingress
    const U = expect.objectContaining({
      kind: 'unresolved',
      because: 'var.rules has no value in the project',
    })
    const unknown = { fromPort: U, toPort: U, cidrBlocks: [U], maybe: true }
    expect(ingress('g')).toEqual([unknown])
    expect(ingress('n')).toEqual([{ ...unknown, ruleNumber: U }])
    expect(ingress('z')).toEqual([unknown])
  })
})

// ── The routes of a route table (graph layer) ───────────────────────────────

const ROUTE =
  '{ cidr_block = "0.0.0.0/0", gateway_id = aws_internet_gateway.igw.id, ipv6_cidr_block = "", egress_only_gateway_id = "", nat_gateway_id = "", network_interface_id = "", transit_gateway_id = "", vpc_endpoint_id = "", vpc_peering_connection_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", local_gateway_id = "" }'

/** A mount target in a subnet whose route table is `table`, named `rt`. */
const network = (table: string, type = 'aws_route_table') => `
resource "aws_vpc" "main" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "public" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
}
resource "aws_internet_gateway" "igw" { vpc_id = aws_vpc.main.id }
${table}
resource "aws_route_table_association" "a" {
  subnet_id      = aws_subnet.public.id
  route_table_id = ${type}.rt.id
}
resource "aws_efs_file_system" "fs" {}
resource "aws_efs_mount_target" "mt" {
  file_system_id = aws_efs_file_system.fs.id
  subnet_id      = aws_subnet.public.id
}
`

const table = (routes: string) =>
  `resource "aws_route_table" "rt" {\n  vpc_id = aws_vpc.main.id\n  route  = ${routes}\n}`

const defaultTable = (routes: string) =>
  `resource "aws_default_route_table" "rt" {\n  default_route_table_id = aws_vpc.main.default_route_table_id\n  route                  = ${routes}\n}`

/** A route to another network, which is not the internet. */
const PEERING =
  '{ cidr_block = "10.9.0.0/16", vpc_peering_connection_id = "pcx-1", gateway_id = "", ipv6_cidr_block = "", egress_only_gateway_id = "", nat_gateway_id = "", network_interface_id = "", transit_gateway_id = "", vpc_endpoint_id = "", carrier_gateway_id = "", core_network_arn = "", destination_prefix_list_id = "", local_gateway_id = "" }'

const efsPrivate = () =>
  rule()
    .id('efs-private')
    .resource(AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('EFS mount targets must not be in a public subnet')

describe('the routes of a route table given as one value', () => {
  it('a route to the internet gateway from a local reaches it', async () => {
    const tf = `locals { routes = [${ROUTE}] }\n${network(table('local.routes'))}`
    expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
      violations: ['aws_efs_mount_target.mt'],
      unknown: [],
    })
  })

  it('in the default route table too', async () => {
    const tf = `locals { routes = [${ROUTE}] }\n${network(defaultTable('local.routes'), 'aws_default_route_table')}`
    expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
      violations: ['aws_efs_mount_target.mt'],
      unknown: [],
    })
  })

  it('no route passes', async () => {
    const tf = `variable "routes" { default = [] }\n${network(table('var.routes'))}`
    const r = await reportOf(tf, efsPrivate())
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
    expect(r.passed).toBe(1)
  })

  it('a list of references to routes', async () => {
    const tf = `locals { one = ${ROUTE} }\n${network(table('[local.one]'))}`
    expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
      violations: ['aws_efs_mount_target.mt'],
      unknown: [],
    })
  })

  it('a route that is known is read beside one that is not', async () => {
    const tf = `variable "u" {}\nlocals { one = ${ROUTE} }\n${network(table('[local.one, var.u]'))}`
    expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
      violations: ['aws_efs_mount_target.mt'],
      unknown: [],
    })
  })

  it.each([
    ['alone', '[var.u]', ''],
    ['beside a route to another network', '[local.peering, var.u]', ''],
    ['as null in a local', 'local.routes', 'locals { routes = [null] }\n'],
  ])(
    'a route that is not known, %s, could not be evaluated',
    async (_, routes, more) => {
      const tf = `variable "u" {}\nlocals { peering = ${PEERING} }\n${more}${network(table(routes))}`
      expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
        violations: [],
        unknown: ['aws_efs_mount_target.mt'],
      })
    },
  )

  it('no route argument passes', async () => {
    const r = await reportOf(
      network(
        `resource "aws_route_table" "rt" {\n  vpc_id = aws_vpc.main.id\n}`,
      ),
      efsPrivate(),
    )
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
    expect(r.passed).toBe(1)
  })

  it('a dynamic route to the internet gateway, with no route argument, reaches it', async () => {
    const tf = network(
      `resource "aws_route_table" "rt" {\n  vpc_id = aws_vpc.main.id\n  dynamic "route" {\n    for_each = ["x"]\n    content {\n      cidr_block = "0.0.0.0/0"\n      gateway_id = aws_internet_gateway.igw.id\n    }\n  }\n}`,
    )
    expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
      violations: ['aws_efs_mount_target.mt'],
      unknown: [],
    })
  })

  it('the other arguments of a route table whose routes are not known stay', () => {
    const parsed = {
      variable: { routes: [{}] },
      resource: {
        aws_route_table: {
          rt: [
            { vpc_id: 'vpc-1', propagating_vgws: 'x', route: '${var.routes}' },
          ],
        },
      },
    }
    const [table] = normalize(parsed, 'main.tf', '', buildScope([parsed]))
    expect(table!.attributes).toMatchObject({
      vpc_id: { kind: 'literal', value: 'vpc-1' },
      propagating_vgws: { kind: 'literal', value: 'x' },
    })
  })

  it('no route, as null, passes', async () => {
    const r = await reportOf(network(table('null')), efsPrivate())
    expect(verdict(r)).toEqual({ violations: [], unknown: [] })
  })

  it.each([
    ['a route table', (routes: string) => table(routes), 'aws_route_table'],
    ['the default route table', defaultTable, 'aws_default_route_table'],
  ])(
    '%s: routes from a variable with no value could not be evaluated',
    async (_, make, type) => {
      const tf = `variable "routes" {}\n${network(make('var.routes'), type)}`
      expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
        violations: [],
        unknown: ['aws_efs_mount_target.mt'],
      })
    },
  )

  it.each([
    ['a route table', (routes: string) => table(routes), 'aws_route_table'],
    ['the default route table', defaultTable, 'aws_default_route_table'],
  ])(
    '%s: routes that are known and a variable with no value could not be evaluated',
    async (_, make, type) => {
      const tf = `variable "more" {}\nlocals { routes = [${PEERING}] }\n${network(make('concat(local.routes, var.more)'), type)}`
      expect(verdict(await reportOf(tf, efsPrivate()))).toEqual({
        violations: [],
        unknown: ['aws_efs_mount_target.mt'],
      })
    },
  )
})
