import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from '../hcl/parse'
import { rule, type RuleBuilder } from '../spec/rule'
import { loadSpec } from '../spec/load'
import {
  AwsAttribute,
  AwsResource,
  AzureAttribute,
  AzureResource,
  Block,
  GcpAttribute,
  GcpResource,
  IamMember,
  Port,
} from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * `dynamic "access_logs" { for_each = var.enabled ? [1] : [] … }` makes no block
 * when the variable is false, whatever is written in it. Where pluvian knows the
 * condition, a rule goes by the blocks that Terraform makes.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-optional-'))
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

type Verdict = 'violation' | 'unknown' | 'pass'

const verdictOf = (r: CheckReport): Verdict =>
  r.violations.length > 0
    ? 'violation'
    : r.couldNotEvaluate.length > 0
      ? 'unknown'
      : 'pass'

const says = async (
  files: string | Files,
  asked: RuleBuilder,
): Promise<Verdict> => verdictOf(await reportOf(files, asked.message('m')))

const VARIABLES = `
variable "on" { default = true }
variable "off" { default = false }
variable "unknown" {}
variable "bucket" { default = "" }
variable "name" { default = "logs" }
variable "unset" { default = null }
variable "none" { default = [] }
variable "some" { default = ["a"] }
locals {
  is_off = var.env == "prod"
  also_on = !var.off
}
variable "env" { default = "dev" }
`

const dynamic = (name: string, forEach: string, content: string): string =>
  `  dynamic "${name}" {\n    for_each = ${forEach}\n    content {\n${content}\n    }\n  }\n`

const resource = (type: string, body: string): string =>
  `${VARIABLES}resource "${type}" "r" {\n${body}}\n`

const lb = (forEach: string, content = 'enabled = true'): string =>
  resource('aws_lb', dynamic('access_logs', forEach, content))

const OFF = 'var.off ? [1] : []'
const ON = 'var.on ? [1] : []'
const NOT_KNOWN = 'var.unknown ? [1] : []'

const LOGS = AwsAttribute.AccessLogsEnabled
const mustLog = () =>
  rule().resource(AwsResource.Lb).mustBeTrue(AwsAttribute.AccessLogsEnabled)

describe('a dynamic block that a condition switches off', () => {
  it.each<[string, RuleBuilder, string, string]>([
    ['mustBeTrue', mustLog(), 'aws_lb', 'access_logs { enabled = true }'],
    [
      'mustEqual',
      rule()
        .resource(AwsResource.Instance)
        .mustEqual(AwsAttribute.HttpTokens, 'required'),
      'aws_instance',
      'metadata_options { http_tokens = "required" }',
    ],
    [
      'mustBeOneOf',
      rule()
        .resource(AzureResource.StorageAccount)
        .mustBeOneOf(AzureAttribute.NetworkRulesDefaultAction, 'Deny'),
      'azurerm_storage_account',
      'network_rules { default_action = "Deny" }',
    ],
    [
      'mustHaveBlock',
      rule()
        .resource(GcpResource.ContainerCluster)
        .mustHaveBlock(Block.WorkloadIdentityConfig),
      'google_container_cluster',
      'workload_identity_config { workload_pool = "p" }',
    ],
  ])(
    'has nothing that a rule asks for: %s',
    async (_, asked, type, written) => {
      const [, name, content] = /^(\w+) \{ (.*) \}$/.exec(written)!
      const made = (forEach: string) =>
        says(resource(type, dynamic(name!, forEach, content!)), asked)
      expect(await says(resource(type, `${written}\n`), asked)).toBe('pass')
      expect(await made(ON)).toBe('pass')
      expect(await made(OFF)).toBe('violation')
      expect(await made('[]')).toBe('violation')
    },
  )

  it.each<[string, RuleBuilder, string, string]>([
    [
      'denyBlockPresence',
      rule()
        .resource(AwsResource.EksNodeGroup)
        .denyBlockPresence(Block.RemoteAccess),
      'aws_eks_node_group',
      'remote_access { ec2_ssh_key = "k" }',
    ],
    [
      'denyWhenTrue',
      rule()
        .resource(AwsResource.EcsService)
        .denyWhenTrue(AwsAttribute.AssignPublicIp),
      'aws_ecs_service',
      'network_configuration { assign_public_ip = true }',
    ],
    [
      'denyValue',
      rule()
        .resource(AzureResource.StorageAccount)
        .denyValue(AzureAttribute.NetworkRulesDefaultAction, 'Allow'),
      'azurerm_storage_account',
      'network_rules { default_action = "Allow" }',
    ],
  ])('has nothing that a rule denies: %s', async (_, asked, type, written) => {
    const [, name, content] = /^(\w+) \{ (.*) \}$/.exec(written)!
    const made = (forEach: string) =>
      says(resource(type, dynamic(name!, forEach, content!)), asked)
    expect(await made(ON)).toBe('violation')
    expect(await made(OFF)).toBe('pass')
    expect(await made('[]')).toBe('pass')
  })

  it('says nothing of the blocks after it', async () => {
    const noAccess = rule()
      .resource(AwsResource.EksNodeGroup)
      .denyBlockPresence(Block.RemoteAccess)
    const group = resource(
      'aws_eks_node_group',
      dynamic('launch_template', OFF, 'version = 1') +
        dynamic('remote_access', ON, 'ec2_ssh_key = "k"'),
    )
    expect(await says(group, noAccess)).toBe('violation')
    const logs = (first: string, second: string) =>
      resource(
        'aws_lb',
        dynamic('access_logs', first, 'enabled = false') +
          dynamic('access_logs', second, 'enabled = true'),
      )
    expect(await says(logs(OFF, ON), mustLog())).toBe('pass')
    expect(await says(logs(ON, OFF), mustLog())).toBe('violation')
  })

  it('has no route that the graph follows', async () => {
    const reachable = rule()
      .resource(AwsResource.Instance)
      .denyIfReachable(AwsResource.InternetGateway)
    const dynamicRoute = (forEach: string) =>
      dynamic(
        'route',
        forEach,
        'cidr_block = "0.0.0.0/0"\ngateway_id = aws_internet_gateway.g.id',
      )
    const network = (routes: string) =>
      `${VARIABLES}
resource "aws_internet_gateway" "g" {}
resource "aws_subnet" "s" {}
resource "aws_route_table" "t" {
${routes}}
resource "aws_route_table_association" "a" {
  subnet_id      = aws_subnet.s.id
  route_table_id = aws_route_table.t.id
}
resource "aws_instance" "i" {
  subnet_id = aws_subnet.s.id
}
`
    expect(await says(network(dynamicRoute(ON)), reachable)).toBe('violation')
    expect(await says(network(dynamicRoute(OFF)), reachable)).toBe('pass')
    // The same as one value. One that is there is not worked out yet.
    const one =
      '[{ cidr_block = "0.0.0.0/0", gateway_id = aws_internet_gateway.g.id }]'
    for (const [value, expected] of [
      [one, 'violation'],
      [`var.off ? ${one} : []`, 'pass'],
      [`var.on ? ${one} : []`, 'unknown'],
      [`var.unknown ? ${one} : []`, 'unknown'],
    ] as const)
      expect([
        value,
        await says(network(`  route = ${value}\n`), reachable),
      ]).toEqual([value, expected])
  })

  it('is no block in a block either', async () => {
    const noPublicIp = rule()
      .resource(GcpResource.ComputeInstance)
      .denyBlockPresence(Block.NetworkInterfaceAccessConfig)
    const inside = (forEach: string) =>
      resource(
        'google_compute_instance',
        `network_interface {\n network = "n"\n${dynamic('access_config', forEach, '')}}\n`,
      )
    expect(await says(inside(ON), noPublicIp)).toBe('violation')
    expect(await says(inside(OFF), noPublicIp)).toBe('pass')
    expect(await says(inside(NOT_KNOWN), noPublicIp)).toBe('unknown')
    const two = (forEach: string) =>
      resource(
        'google_compute_instance',
        `network_interface {\n network = "n"\n}\nnetwork_interface {\n${dynamic('access_config', forEach, '')}}\n`,
      )
    expect(await says(two(ON), noPublicIp)).toBe('violation')
    expect(await says(two(OFF), noPublicIp)).toBe('pass')
    expect(await says(two(NOT_KNOWN), noPublicIp)).toBe('unknown')
    const publicIp = rule()
      .resource(GcpResource.ComputeInstance)
      .mustHaveBlock(Block.NetworkInterfaceAccessConfig)
    expect(await says(two(ON), publicIp)).toBe('pass')
    expect(await says(two(OFF), publicIp)).toBe('violation')
    expect(await says(two(NOT_KNOWN), publicIp)).toBe('unknown')
  })
})

describe('whether a dynamic block is there', () => {
  const noAccess = rule()
    .resource(AwsResource.EksNodeGroup)
    .denyBlockPresence(Block.RemoteAccess)
  const seen = async (forEach: string) => [
    forEach,
    verdictOf(
      await reportOf(
        resource(
          'aws_eks_node_group',
          dynamic('remote_access', forEach, 'ec2_ssh_key = "k"'),
        ),
        noAccess.message('m'),
      ),
    ),
  ]

  it.each([
    ON,
    'var.off ? [] : [1]',
    'var.on ? toset(["a"]) : toset([])',
    'var.on ? { a = 1 } : {}',
    'var.on ? [var.unknown] : []',
    '(var.on ? [1] : [])',
    '(var.on) ? ([1]) : []',
    'var.off ? [] : var.on ? [1] : []',
    'var.on ? var.some : []',
    'var.on ? concat(var.none, var.some) : []',
    'var.name != "" ? [1] : []',
    'var.on && var.env == "dev" ? [1] : []',
    'length(var.some) > 0 ? [var.some[0]] : []',
    'local.also_on ? [1] : []',
    'toset(["a"])',
    'concat(var.none, ["a"])',
  ])('is known, and it is: %s', async (forEach) => {
    expect(await seen(forEach)).toEqual([forEach, 'violation'])
  })

  it.each([
    OFF,
    'var.on ? [] : [1]',
    'var.off ? toset(["a"]) : toset([])',
    'var.off ? { a = 1 } : {}',
    'var.off ? tomap({ a = 1 }) : tomap({})',
    'var.off ? [var.unknown] : []',
    '(var.off ? [1] : [])',
    'var.off ? [1] : ([])',
    'var.off ? [1] : [\n # none\n ]',
    'var.on ? (var.off ? [1] : []) : [1]',
    'var.on ? var.none : [1]',
    'var.on ? concat(var.none, []) : [1]',
    'var.bucket != "" ? [1] : []',
    'var.unknown && var.off ? [1] : []',
    'length(var.none) > 0 ? [1] : []',
    'local.is_off ? [1] : []',
    'var.none',
    'toset([])',
    'concat(var.none, [])',
  ])('is known, and it is not: %s', async (forEach) => {
    expect(await seen(forEach)).toEqual([forEach, 'pass'])
  })

  it.each([
    NOT_KNOWN,
    'var.unknown == "x" ? [1] : []',
    'var.unknown',
    'var.on ? var.unknown : []',
    'var.on ? (var.unknown ? [1] : []) : []',
    'var.on ? [for x in var.none : x] : []',
    'var.on ? { for x in var.none : x => x } : {}',
    'var.on ? compact([""]) : []',
    'var.on ? { a = [1], b = [] }["b"] : []',
    'var.on ? [[]][0] : []',
    'var.on ? null : [1]',
    'var.on ? var.name : []',
    'toset(var.unknown)',
    // With `nullable = false` a variable has its default, not the `null`.
    'var.unset != null ? [1] : []',
    'try(var.off, true) ? [1] : []',
  ])('is not known: %s', async (forEach) => {
    expect(await seen(forEach)).toEqual([forEach, 'unknown'])
  })

  // What OpenTofu 1.13 gives, or `unknown` where pluvian does not say. It converts
  // a value to the type of its variable, and two values of different types are
  // never equal.
  it.each([
    ['string', 'true', 'var.x == true', 'unknown'],
    ['string', 'true', 'var.x != true', 'unknown'],
    ['string', 'true', 'var.x == "true"', 'violation'],
    ['bool', '"true"', 'var.x == "true"', 'unknown'],
    ['bool', '"false"', 'var.x == true', 'pass'],
    ['string', '1', 'var.x == 1', 'unknown'],
    ['number', '"1"', 'var.x == "1"', 'unknown'],
    ['number', '"1"', 'var.x == 1', 'violation'],
    ['number', '1', 'var.x == 2', 'pass'],
    // Texts that are numbers, which pluvian does not read as such.
    ['number', '"1e3"', 'var.x == "1e3"', 'unknown'],
    ['number', '"1e3"', 'var.x != "1e3"', 'unknown'],
    ['number', '"1e3"', '!(local.x == "1e3")', 'unknown'],
    ['number', '"5.0000000000000001"', 'var.x == "x"', 'unknown'],
    ['string', '-0', 'var.x == "0"', 'unknown'],
    ['string', '"1e3"', 'var.x == "1e3"', 'violation'],
    ['any', 'true', 'var.x == true', 'violation'],
    ['string', 'true', 'local.x == true', 'unknown'],
    // The sign of the kelvin is a K.
    ['string', '"\u212a"', 'var.x == "K"', 'violation'],
    ['string', '"K"', 'var.x == "\u212a"', 'violation'],
    ['string', '"\u00e9"', 'var.x == "e\u0301"', 'violation'],
    ['string', '"\u00e9"', 'var.x != "e\u0301"', 'pass'],
  ])(
    'goes by the type of a variable: %s, %s, %s',
    async (type, value, condition, expected) => {
      const variable = (given: string) =>
        `variable "x" {\n  type = ${type}\n${given}}\nlocals {\n  x = var.x\n}\n`
      const group = `resource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `${condition} ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`
      const defaulted = variable(`  default = ${value}\n`) + group
      expect(await says(defaulted, noAccess)).toBe(expected)
      const module = {
        'env/main.tf': `module "m" {\n  source = "../m"\n  x = ${value}\n}\n`,
        'm/main.tf': variable('') + group,
      }
      expect(await says(module, noAccess)).toBe(expected)
    },
  )

  it('does not take an object for empty that may have more in it', async () => {
    const files = (type: string, forEach: string) =>
      `variable "on" {\n  default = true\n}\nvariable "x" {\n  type = ${type}\n  default = {}\n}\nlocals {\n  x = var.x\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', forEach, 'ec2_ssh_key = "k"')}}\n`
    for (const forEach of [
      'length(var.x) > 0 ? [1] : []',
      'length(local.x) == 0 ? [] : [1]',
      'var.on ? var.x : {}',
      'var.on ? local.x : {}',
      'var.x',
    ]) {
      const optional = 'object({ a = optional(string) })'
      expect([
        forEach,
        await says(files(optional, forEach), noAccess),
        await says(files('map(string)', forEach), noAccess),
      ]).toEqual([forEach, 'unknown', 'pass'])
    }
  })

  it('does not take a part for empty that may have more in it', async () => {
    const group = (forEach: string, own = '') =>
      `resource "aws_eks_node_group" "r" {\n${own}${dynamic('remote_access', forEach, 'ec2_ssh_key = "k"')}}\n`
    const some = (attribute: string) =>
      `variable "on" {\n  default = true\n}\nvariable "l" {\n  type = map(object({ a = ${attribute} }))\n  default = { k = {} }\n}\nlocals {\n  one = { k = var.l }\n}\n`
    const call = (args: string) => `module "m" {\n  source = "../m"\n${args}}\n`
    const each = (value: string) => call(`  for_each = var.l\n  x = ${value}\n`)
    const asked = 'variable "x" {}\n' + group('length(var.x) > 0 ? [1] : []')
    const inner = 'variable "x" {}\nmodule "n" {\n  source = "../n"\n'
    for (const [name, files] of Object.entries<Files>({
      'in a call': { 'env/main.tf': each('each.value'), 'm/main.tf': asked },
      'by another condition': {
        'env/main.tf': each('each.value'),
        'm/main.tf':
          'variable "x" {}\nvariable "on" {\n  default = true\n}\n' +
          group('var.on ? var.x : {}'),
      },
      'through two calls': {
        'env/main.tf': call('  x = var.l\n'),
        'm/main.tf': `${inner}  for_each = var.x\n  x = each.value\n}\n`,
        'n/main.tf': asked,
      },
      'as a part of what a call gives': {
        'env/main.tf': `${call('  x = local.one\n')}`,
        'm/main.tf': `${inner}  for_each = var.x\n  x = each.value.k\n}\n`,
        'n/main.tf': asked,
      },
      'beside a call that is given another map': {
        'env/main.tf': `module "other" {\n  source = "../m"\n  x = { k = {} }\n}\n${call('  x = { k = var.l }\n')}`,
        'm/main.tf': `${inner}  for_each = var.x\n  x = each.value.k\n}\n`,
        'n/main.tf': asked,
      },
      'in the resource': {
        'env/main.tf': group(
          'var.on ? each.value : {}',
          '  for_each = var.l\n',
        ),
      },
    })) {
      const main = files['env/main.tf']!
      const all = (attribute: string): Files => ({
        ...files,
        'env/main.tf': some(attribute) + main,
      })
      expect([name, await says(all('optional(string)'), noAccess)]).toEqual([
        name,
        'unknown',
      ])
    }
    // The whole of a map is empty if it says so, and so is a part without a type.
    const whole = some('optional(string)').replace('{ k = {} }', '{}')
    expect(
      await says(whole + group('length(var.l) > 0 ? [1] : []'), noAccess),
    ).toBe('pass')
    const plain = {
      'env/main.tf':
        'module "m" {\n  source = "../m"\n  for_each = { k = {} }\n  x = each.value\n}\n',
      'm/main.tf': asked,
    }
    expect(await says(plain, noAccess)).toBe('pass')
    // Nor does a module have such a map because it is given a text of one.
    const text = {
      'env/main.tf':
        some('optional(string)').replace('k = {}', 'k = { a = "a" }') +
        each('each.value.a'),
      'm/main.tf':
        'variable "x" {}\nvariable "on" {\n  default = true\n}\n' +
        group('var.on ? each.value : {}', '  for_each = { k = {} }\n'),
    }
    expect(await says(text, noAccess)).toBe('pass')
  })

  it('is not of its type for a module that it is passed on to', async () => {
    const files = (value: string) => ({
      'env/main.tf': `variable "x" {\n  type = number\n  default = "2"\n}\nmodule "m" {\n  source = "../m"\n  x = var.x\n}\n`,
      'env/terraform.tfvars': `x = "${value}"\n`,
      'm/main.tf': `variable "x" {}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `var.x == "${value}" ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`,
    })
    expect(await says(files('1e3'), noAccess)).toBe('unknown')
    // A value that is one replaces a default that is none.
    const replaced = {
      ...files('3'),
      'env/main.tf': files('3')['env/main.tf'].replace('"2"', '"1e3"'),
      'm/main.tf': files('3')['m/main.tf'].replace('== "3"', '== 4'),
    }
    expect(await says(replaced, noAccess)).toBe('pass')
  })

  it('goes by the part of a condition that decides, beside an argument that is not known', async () => {
    const files = (type: string, condition: string) => ({
      'env/main.tf':
        'variable "unknown" {}\nmodule "m" {\n  source = "../m"\n  n = var.unknown\n}\n',
      'm/main.tf': `variable "n" {\n  type = ${type}\n}\nvariable "on" {\n  default = true\n}\nvariable "off" {\n  default = false\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `${condition} ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`,
    })
    for (const type of ['number', 'string', 'any'])
      for (const [condition, expected] of [
        ['var.n == 1 || var.on', 'violation'],
        ['var.off && var.n > 0', 'pass'],
        ['var.on && var.n == 1', 'unknown'],
      ] as const)
        expect([
          type,
          condition,
          await says(files(type, condition), noAccess),
        ]).toEqual([type, condition, expected])
  })

  // What a type makes of the parts of a map is not followed (ROADMAP).
  it.each([
    ['map(number)', '"1e3"', 'string', 'var.x == "1e3"', 'unknown'],
    ['map(number)', '"1E3"', 'string', 'var.x == "1E3"', 'unknown'],
    ['map(number)', '"5"', 'any', 'var.x == "5"', 'unknown'],
    ['map(string)', '5', 'any', 'var.x == 5', 'unknown'],
    ['map(bool)', '"true"', 'any', 'var.x == "true"', 'unknown'],
    ['map(bool)', '"1"', 'string', 'var.x == "1"', 'unknown'],
    ['map(bool)', '"0"', 'string', 'var.x == "0"', 'unknown'],
    ['map(number)', '"1p3"', 'string', 'var.x == "1p3"', 'unknown'],
    ['map(number)', '"Inf"', 'any', 'var.x == "Inf"', 'unknown'],
    ['map(string)', '5', 'any', 'local.is_five', 'unknown'],
    ['map(string)', '"5"', 'any', 'var.on || local.is_five', 'unknown'],
    // The type of the variable decides, or there is one reading.
    ['map(number)', '"5"', 'string', 'var.x == "5"', 'violation'],
    ['map(string)', '5', 'number', 'var.x == 5', 'violation'],
    ['map(string)', '1', 'string', 'var.x == "1"', 'violation'],
    ['map(string)', '"a"', 'any', 'var.x == "a"', 'violation'],
    ['map(string)', '"true"', 'string', 'var.x != "true"', 'pass'],
    // Nothing is compared: a switch is a bool, whatever it is written as.
    ['map(bool)', 'true', 'any', 'var.x', 'violation'],
    ['map(bool)', 'true', 'any', 'var.x && var.on == true', 'violation'],
  ])(
    'goes by an element of a call as far as its type is known: %s of %s, given as %s, %s',
    async (map, value, type, condition, expected) => {
      const files = {
        'env/main.tf': `variable "m" {\n  type = ${map}\n  default = { a = ${value} }\n}\nmodule "m" {\n  source = "../m"\n  for_each = var.m\n  x = each.value\n}\n`,
        'm/main.tf': `variable "x" {\n  type = ${type}\n}\nvariable "on" {\n  default = true\n}\nlocals {\n  is_five = var.x == 5\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `${condition} ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`,
      }
      expect(await says(files, noAccess)).toBe(expected)
    },
  )

  it.each([
    // "443", from the text in the other branch: not equal.
    ['var.o ? 443 : ""', 'any', 'var.x == 443', 'unknown'],
    ['local.choice', 'any', 'var.x == 443', 'unknown'],
    ['var.o ? true : "a"', 'any', 'var.x == true', 'unknown'],
    ['!var.o ? "none" : 443', 'any', 'var.x != 443', 'unknown'],
    ['var.o ? -5 : ""', 'any', 'var.x == -5', 'unknown'],
    ['var.o ? 1.5 : ""', 'any', 'var.x == 1.5', 'unknown'],
    ['var.o ? 0.5 : ""', 'any', 'local.on && var.x == 0.5', 'unknown'],
    // "0", and then false: no number is a bool in Terraform.
    ['var.o ? 0 : ""', 'bool', 'var.x != 0', 'unknown'],
    ['var.o ? 0 : ""', 'bool', 'var.x == true', 'pass'],
    ['var.o ? 1 : ""', 'bool', 'var.x', 'violation'],
    ['var.o ? "true" : ""', 'bool', 'var.x == true', 'violation'],
    ['var.o ? 443 : ""', 'number', 'var.x == 443', 'violation'],
    ['var.o ? "a" : "b"', 'any', 'var.x == "a"', 'violation'],
    // As it is written, or by the type of the variable that it is.
    ['443', 'any', 'var.x == 443', 'violation'],
    ['var.o ? 443 : ""', 'any', 'local.on', 'violation'],
    ['var.port', 'any', 'var.x == 443', 'violation'],
    ['local.port', 'any', 'var.x == 443', 'violation'],
    ['local.circle', 'any', 'var.x == 443', 'unknown'],
  ])(
    'goes by what a call gives as far as its type is known: %s, given as %s, %s',
    async (given, type, condition, expected) => {
      const files = {
        'env/main.tf': `variable "o" {\n  default = true\n}\nvariable "port" {\n  type = number\n  default = "443"\n}\nlocals {\n  choice = var.o ? 443 : ""\n  port = var.port\n  circle = local.circle\n}\nmodule "m" {\n  source = "../m"\n  x = ${given}\n}\n`,
        'm/main.tf': `variable "x" {\n  type = ${type}\n}\nlocals {\n  on = true\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `${condition} ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`,
      }
      expect(await says(files, noAccess)).toBe(expected)
    },
  )

  it.each([
    ['var.o ? var.port : ""', 'any', 'var.x == "443"', 'unknown'],
    ['var.o ? var.port : ""', 'any', 'var.x != "443"', 'unknown'],
    ['var.o ? var.port : ""', 'any', 'local.is_443', 'unknown'],
    ['var.o ? 443 : ""', 'any', 'var.x == "443"', 'unknown'],
    ['var.o ? 443 : ""', 'any', 'var.x == 443', 'violation'],
    ['var.o ? 1.5 : ""', 'any', 'var.x == "1.5"', 'unknown'],
    ['var.o ? "443" : 1', 'any', 'var.x == 443', 'unknown'],
    // Of any type, it is another one.
    ['var.o ? 443 : ""', 'any', 'var.x == "80"', 'pass'],
    ['var.o ? 443 : ""', 'any', 'var.x != "80"', 'violation'],
    ['var.o ? 443 : ""', 'string', 'var.x == "443"', 'violation'],
    ['var.port', 'any', 'var.x == "443"', 'pass'],
    // Terraform writes this one with all of its digits.
    ['1e21', 'string', 'var.x != "1e+21"', 'violation'],
  ])(
    'and so does a value that is chosen by it: %s, given as %s, %s',
    async (given, type, condition, expected) => {
      const files = {
        'env/main.tf': `variable "o" {\n  default = true\n}\nvariable "port" {\n  type = number\n  default = "443"\n}\nmodule "m" {\n  source = "../m"\n  x = ${given}\n}\n`,
        'm/main.tf': `variable "x" {\n  type = ${type}\n}\nlocals {\n  is_443 = var.x == "443"\n}\nresource "aws_db_instance" "d" {\n  publicly_accessible = ${condition} ? true : false\n}\n`,
      }
      const notPublic = rule()
        .resource(AwsResource.DbInstance)
        .denyWhenTrue(AwsAttribute.PubliclyAccessible)
      expect(await says(files, notPublic)).toBe(expected)
    },
  )

  it('is there by a number that two modules make a text of', async () => {
    const files = (condition: string) => ({
      'env/main.tf':
        'variable "o" {\n  default = true\n}\nmodule "m" {\n  source = "../m"\n  x = var.o ? 1 : ""\n}\n',
      'm/main.tf':
        'variable "x" {\n  type = bool\n}\nmodule "k" {\n  source = "../k"\n  y = var.x\n}\n',
      'k/main.tf': `variable "y" {\n  type = string\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', `${condition} ? [1] : []`, 'ec2_ssh_key = "k"')}}\n`,
    })
    expect(await says(files('var.y == "true"'), noAccess)).toBe('violation')
    expect(await says(files('var.y == "1"'), noAccess)).toBe('pass')
  })

  it('is there by a switch that is a text, in a module too', async () => {
    const module = (type: string, given: string) => ({
      'env/main.tf': `variable "t" {\n  type = string\n  default = true\n}\nmodule "m" {\n  source = "../m"\n${given}}\n`,
      'm/main.tf': `variable "x" {\n  ${type}\n  default = true\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', 'var.x ? [1] : []', 'ec2_ssh_key = "k"')}}\nresource "aws_db_instance" "d" {\n  publicly_accessible = var.x ? true : false\n}\n`,
    })
    const notPublic = rule()
      .resource(AwsResource.DbInstance)
      .denyWhenTrue(AwsAttribute.PubliclyAccessible)
    for (const [type, given] of [
      ['type = string', ''],
      ['type = "string"', ''],
      ['type = string', '  x = true\n'],
      ['', '  x = var.t\n'],
      ['', '  x = "true"\n'],
    ] as const) {
      const files = module(type, given)
      expect([
        type,
        given,
        await says(files, noAccess),
        await says(files, notPublic),
      ]).toEqual([type, given, 'violation', 'violation'])
    }
  })

  it('is not off where OpenTofu can have another value for it', async () => {
    // pluvian does not read `.tofu` files, which replace what `.tf` files say.
    const switched = (forEach: string) =>
      `variable "x" {\n  default = false\n}\nresource "aws_eks_node_group" "r" {\n${dynamic('remote_access', forEach, 'ec2_ssh_key = "k"')}}\n`
    const module = 'module "m" {\n  source = "../m"\n}\n'
    for (const [forEach, expected] of [
      ['var.x ? [1] : []', 'unknown'],
      ['var.x ? [] : [1]', 'unknown'],
    ] as const) {
      const main = switched(forEach)
      const tofu = 'variable "x" {\n  default = true\n}\n'
      for (const files of [
        { 'env/main.tf': main, 'env/override.tofu': tofu },
        {
          'env/main.tf': module,
          'm/main.tf': main,
          'm/override.tofu': tofu,
        },
        {
          'env/main.tf':
            'variable "x" {\n  default = false\n}\n' +
            'module "m" {\n  source = "../m"\n  x = var.x\n}\n',
          'env/override.tofu': tofu,
          'm/main.tf': main,
        },
      ] as Files[])
        expect([forEach, await says(files, noAccess)]).toEqual([
          forEach,
          expected,
        ])
    }
  })

  it('is there for a port that is open by what pluvian reads', async () => {
    const noSsh = rule()
      .resource(AwsResource.SecurityGroup)
      .denyIngress(Port.SSH)
    const open = (forEach: string) =>
      `resource "aws_security_group" "r" {\n${dynamic('ingress', forEach, 'from_port = 22\nto_port = 22\nprotocol = "tcp"\ncidr_blocks = ["0.0.0.0/0"]')}}\n`
    const tofu = {
      'env/main.tf': VARIABLES + open(ON),
      'env/other.tofu': '',
    }
    expect(await says(tofu, noSsh)).toBe('violation')
    // A number in the map would be another text, but this is one.
    const element = {
      'env/main.tf':
        'module "m" {\n  source = "../m"\n  for_each = { a = { version = "8.0" } }\n  x = each.value.version\n}\n',
      'm/main.tf':
        'variable "x" {\n  type = string\n}\n' +
        open('var.x == "8.0" ? [1] : []'),
    }
    expect(await says(element, noSsh)).toBe('violation')
  })

  it('opens no port, and closes none, when it is switched off', async () => {
    const ports = 'from_port = 22\nto_port = 22\nprotocol = "tcp"\n'
    const anyone = 'cidr_blocks = ["0.0.0.0/0"]'
    const nsg = `name = "ssh"
      priority = 100
      direction = "Inbound"
      access = "Allow"
      protocol = "Tcp"
      source_port_range = "*"
      destination_port_range = "22"
      source_address_prefix = "*"
      destination_address_prefix = "*"`
    const no22 = (type: AwsResource | AzureResource | GcpResource) =>
      rule().resource(type).denyIngress(Port.SSH)
    const opens: Record<string, [RuleBuilder, (each: string) => string]> = {
      group: [
        no22(AwsResource.SecurityGroup),
        (each) =>
          resource(
            'aws_security_group',
            dynamic('ingress', each, ports + anyone),
          ),
      ],
      nsg: [
        no22(AzureResource.NetworkSecurityGroup),
        (each) =>
          resource(
            'azurerm_network_security_group',
            dynamic('security_rule', each, nsg),
          ),
      ],
      firewall: [
        no22(GcpResource.ComputeFirewall),
        (each) =>
          resource(
            'google_compute_firewall',
            `source_ranges = ["0.0.0.0/0"]\n${dynamic('allow', each, 'protocol = "tcp"\nports = ["22"]')}`,
          ),
      ],
    }
    for (const [name, [asked, make]] of Object.entries(opens))
      expect([
        name,
        await says(make(ON), asked),
        await says(make(OFF), asked),
        await says(make(NOT_KNOWN), asked),
        // Another file, which pluvian does not read, can switch it on.
        await says({ 'env/main.tf': make(OFF), 'env/other.tofu': '' }, asked),
      ]).toEqual([name, 'violation', 'pass', 'unknown', 'unknown'])
    // A block beside it counts as before.
    const both = resource(
      'aws_security_group',
      `${dynamic('ingress', OFF, ports + anyone)}ingress {\n${ports}${anyone}\n}\n`,
    )
    expect(await says(both, opens.group![0])).toBe('violation')
    // A `deny` that is switched off closes nothing.
    const entry = (action: string, no: number) =>
      `action = "${action}"\nrule_no = ${no}\n${ports}cidr_block = "0.0.0.0/0"`
    const acl = (each: string) =>
      resource(
        'aws_network_acl',
        `${dynamic('ingress', each, entry('deny', 1))}ingress {\n${entry('allow', 2)}\n}\n`,
      )
    const denied = rule().resource(AwsResource.NetworkAcl).denyIngress(Port.SSH)
    expect([
      await says(acl(ON), denied),
      await says(acl(OFF), denied),
      await says(acl(NOT_KNOWN), denied),
    ]).toEqual(['pass', 'violation', 'unknown'])
  })

  it('is no part of a policy when it is switched off', async () => {
    const policy = (body: string) =>
      `resource "aws_s3_bucket_policy" "r" {\n  policy = data.aws_iam_policy_document.d.json\n}\ndata "aws_iam_policy_document" "d" {\n${body}}\n`
    const everyone = `actions = ["s3:GetObject"]\nresources = ["*"]\nprincipals {\ntype = "*"\nidentifiers = ["*"]\n}\n`
    const denyAll = `effect = "Deny"\nactions = ["s3:*"]\nresources = ["*"]\nprincipals {\ntype = "*"\nidentifiers = ["*"]\n}\n`
    const overHttp =
      'test = "Bool"\nvariable = "aws:SecureTransport"\nvalues = ["false"]'
    const encrypted = rule()
      .resource(AwsResource.S3BucketPolicy)
      .requireSslOnlyPolicy()
    const notPublic = rule()
      .resource(AwsResource.S3BucketPolicy)
      .denyPublicPrincipal()
    const role = (each: string) =>
      `resource "aws_iam_role" "r" {\nassume_role_policy = "{}"\n${dynamic('inline_policy', each, 'name = "p"\npolicy = jsonencode({})')}}\n`
    const binding = (each: string) =>
      `resource "google_storage_bucket_iam_policy" "r" {\n  bucket = "b"\n  policy_data = data.google_iam_policy.d.policy_data\n}\ndata "google_iam_policy" "d" {\n${dynamic('binding', each, 'role = "roles/storage.objectViewer"\nmembers = ["allUsers"]')}}\n`
    const notAllUsers = rule()
      .resource(GcpResource.StorageBucketIamMember)
      .denyValue(GcpAttribute.Member, IamMember.AllUsers)
    const noInline = rule()
      .resource(AwsResource.IamRole)
      .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role)
    for (const [name, asked, make, expected] of [
      [
        'statement',
        notPublic,
        (each: string) => policy(dynamic('statement', each, everyone)),
        ['violation', 'pass', 'unknown'],
      ],
      [
        'condition',
        encrypted,
        (each: string) =>
          policy(
            `statement {\n${denyAll}${dynamic('condition', each, overHttp)}}\n`,
          ),
        ['pass', 'violation', 'unknown'],
      ],
      [
        'principals',
        notPublic,
        (each: string) =>
          policy(
            `statement {\nactions = ["s3:GetObject"]\nresources = ["*"]\n${dynamic('principals', each, 'type = "*"\nidentifiers = ["*"]')}}\n`,
          ),
        ['violation', 'pass', 'unknown'],
      ],
      ['inline_policy', noInline, role, ['violation', 'pass', 'unknown']],
      ['binding', notAllUsers, binding, ['violation', 'pass', 'unknown']],
    ] as const)
      expect([
        name,
        [
          await says(VARIABLES + make(ON), asked),
          await says(VARIABLES + make(OFF), asked),
          await says(VARIABLES + make(NOT_KNOWN), asked),
        ],
      ]).toEqual([name, expected])
  })

  it('is no rule in a list given as one value either', async () => {
    const noSsh = rule()
      .resource(AwsResource.SecurityGroup)
      .denyIngress(Port.SSH)
    const open =
      '[{ from_port = 22, to_port = 22, protocol = "tcp", cidr_blocks = ["0.0.0.0/0"] }]'
    const group = (value: string) =>
      `${VARIABLES}resource "aws_security_group" "r" {\n  ingress = ${value}\n}\n`
    for (const [value, expected] of [
      [`var.off ? ${open} : []`, 'pass'],
      [`(var.off ? ${open} : var.none)`, 'pass'],
      [`var.unknown ? ${open} : []`, 'unknown'],
      ['var.unknown ? [] : []', 'unknown'],
    ] as const)
      expect([value, await says(group(value), noSsh)]).toEqual([
        value,
        expected,
      ])
    const tofu = {
      'env/main.tf': group(`var.off ? ${open} : []`),
      'env/other.tofu': '',
    }
    expect(await says(tofu, noSsh)).toBe('unknown')
  })

  it('closes nothing if it is there only by what pluvian reads', async () => {
    const denied = rule().resource(AwsResource.NetworkAcl).denyIngress(Port.SSH)
    const entry = (action: string, no: number) =>
      `action = "${action}"\nrule_no = ${no}\nprotocol = "tcp"\nfrom_port = 22\nto_port = 22\ncidr_block = "0.0.0.0/0"`
    const acl = (forEach: string) =>
      `resource "aws_network_acl" "r" {\n${dynamic('ingress', forEach, entry('deny', 1))}ingress {\n${entry('allow', 2)}\n}\n}\n`
    const encrypted = rule()
      .resource(AwsResource.S3BucketPolicy)
      .requireSslOnlyPolicy()
    const policy = (statement: string) =>
      `resource "aws_s3_bucket_policy" "r" {\n  policy = data.aws_iam_policy_document.d.json\n}\ndata "aws_iam_policy_document" "d" {\n${statement}}\n`
    const HTTP =
      'test = "Bool"\nvariable = "aws:SecureTransport"\nvalues = ["false"]'
    const deny = (principals: string, condition: string) =>
      `effect = "Deny"\nactions = ["s3:*"]\nresources = ["*"]\n${principals}\n${condition}`
    const ALL = 'type = "*"\nidentifiers = ["*"]'
    const written = (name: string, body: string) => `${name} {\n${body}\n}\n`
    const of = {
      acl: (each: string) => [denied, acl(each)],
      statement: (each: string) => [
        encrypted,
        policy(
          dynamic(
            'statement',
            each,
            deny(written('principals', ALL), written('condition', HTTP)),
          ),
        ),
      ],
      condition: (each: string) => [
        encrypted,
        policy(
          written(
            'statement',
            deny(written('principals', ALL), dynamic('condition', each, HTTP)),
          ),
        ),
      ],
    } satisfies Record<string, (each: string) => [RuleBuilder, string]>
    const typed = 'variable "n" {\n  type = number\n  default = "1e3"\n}\n'
    for (const [name, make] of Object.entries(of)) {
      const [asked, on] = make('(var.on ? [1] : [])')
      expect([name, await says(VARIABLES + on, asked)]).toEqual([name, 'pass'])
      const [, compared] = make('(var.n == "1e3" ? [1] : [])')
      expect([name, await says(typed + compared, asked)]).toEqual([
        name,
        'unknown',
      ])
      const replaced = {
        'env/main.tf': VARIABLES + on,
        'env/override.tofu': 'variable "on" {\n  default = false\n}\n',
      }
      expect([name, await says(replaced, asked)]).toEqual([name, 'unknown'])
    }
    // What opens is there all the same.
    const notPublic = rule()
      .resource(AwsResource.S3BucketPolicy)
      .denyPublicPrincipal()
    for (const effect of ['', 'effect = "Allow"\n', 'effect = "allow"\n']) {
      const open = policy(
        dynamic(
          'statement',
          '(var.n == "1e3" ? [1] : [])',
          `${effect}actions = ["*"]\nresources = ["*"]\n${written('principals', ALL)}`,
        ),
      )
      expect([effect, await says(typed + open, notPublic)]).toEqual([
        effect,
        'violation',
      ])
    }
    const allowed = `resource "aws_network_acl" "r" {\n${dynamic('ingress', '(var.n == "1e3" ? [1] : [])', entry('allow', 1))}}\n`
    expect(await says(typed + allowed, denied)).toBe('violation')
  })

  it('goes by an override file, which Terraform reads last', async () => {
    const group = `resource "aws_eks_node_group" "r" {\n${dynamic('remote_access', 'var.x && local.x ? [1] : []', 'ec2_ssh_key = "k"')}}\n`
    const declared = (value: string) =>
      `variable "x" {\n  type = bool\n  default = ${value}\n}\n`
    const main = `${group}locals {\n  x = true\n}\n`
    for (const [name, content] of [
      ['override.tf', 'variable "x" {\n  default = true\n}\n'],
      ['a_override.tf', 'variable "x" {\n  default = true\n}\n'],
      ['a_override.tf.json', '{ "variable": { "x": { "default": true } } }'],
    ] as const) {
      const files = (dir: string) => ({
        [`${dir}/z.tf`]: main,
        [`${dir}/variables.tf`]: declared('false'),
        [`${dir}/${name}`]: content,
      })
      expect([name, await says(files('env'), noAccess)]).toEqual([
        name,
        'violation',
      ])
      const inModule = {
        'env/main.tf': 'module "m" {\n  source = "../m"\n}\n',
        ...files('m'),
      }
      expect([name, await says(inModule, noAccess)]).toEqual([
        name,
        'violation',
      ])
    }
    const off = {
      'env/z.tf': main + declared('true'),
      'env/override.tf': 'locals {\n  x = false\n}\n',
    }
    expect(await says(off, noAccess)).toBe('pass')
    // By the override it cannot be null: Terraform takes the default then.
    const nullable = {
      'env/main.tf': `variable "x" {\n  default = true\n  nullable = true\n}\n${main}`,
      'env/a_override.tf': 'variable "x" {\n  nullable = false\n}\n',
      'env/terraform.tfvars': 'x = null\n',
    }
    expect(await says(nullable, noAccess)).toBe('violation')
    // The type is that of the first file, also for a value of a `.tfvars` file.
    const typed = {
      'env/main.tf':
        'variable "x" {\n  type = bool\n}\n' +
        `resource "aws_eks_node_group" "r" {\n${dynamic('remote_access', 'var.x == true ? [1] : []', 'ec2_ssh_key = "k"')}}\n`,
      'env/z_override.tf': 'variable "x" {\n  default = false\n}\n',
      'env/terraform.tfvars': 'x = "true"\n',
    }
    expect(await says(typed, noAccess)).toBe('violation')
  })

  it('is not known where conditionals go on for too long', async () => {
    const nested = (times: number) => 'var.off ? [1] : '.repeat(times) + '[]'
    expect((await seen(nested(20)))[1]).toBe('pass')
    const start = performance.now()
    expect((await seen(nested(1_000)))[1]).toBe('unknown')
    expect(performance.now() - start).toBeLessThan(2_000)
  })

  it('goes by a `.tfvars` file that Terraform loads by itself', async () => {
    const files = (value: string) => ({
      'env/main.tf': lb('var.off ? [1] : []'),
      'env/terraform.tfvars': `off = ${value}\n`,
    })
    expect(await says(files('true'), mustLog())).toBe('pass')
    expect(await says(files('false'), mustLog())).toBe('violation')
  })

  it('goes by what the call of a module gives', async () => {
    const files = (argument: string) => ({
      'env/main.tf': `${VARIABLES}module "m" {\n  source = "../m"\n  ${argument}\n}\n`,
      'm/main.tf': `variable "logs" {\n  default = false\n}\nvariable "on" {\n  default = true\n}\nresource "aws_lb" "r" {\n${dynamic('access_logs', 'var.logs ? [1] : []', 'enabled = true')}}\n`,
    })
    expect(await says(files(''), mustLog())).toBe('violation')
    expect(await says(files('logs = true'), mustLog())).toBe('pass')
    expect(await says(files('logs = var.on'), mustLog())).toBe('pass')
    expect(await says(files('logs = var.off'), mustLog())).toBe('violation')
    // The caller's `var.unknown`, which the module does not have.
    const denies = rule()
      .resource(AwsResource.Lb)
      .denyBlockPresence('access_logs' as Block)
    expect(await says(files('logs = var.unknown'), denies)).toBe('unknown')
    // The caller's condition: its names are not those of the module.
    expect(await says(files('logs = var.unknown && var.on'), denies)).toBe(
      'unknown',
    )
  })
})

describe('a secret in a dynamic block that is switched off', () => {
  const asked = () =>
    rule()
      .resource(AwsResource.MqBroker)
      .denyLiteral('user.password' as AwsAttribute)
  const broker = (forEach: string, password = '"S3cretPassw0rd"') =>
    resource(
      'aws_mq_broker',
      dynamic('user', forEach, `username = "u"\npassword = ${password}`),
    )

  it('is still written in the file', async () => {
    for (const forEach of [ON, OFF, NOT_KNOWN])
      expect([forEach, await says(broker(forEach), asked())]).toEqual([
        forEach,
        'violation',
      ])
    for (const forEach of [ON, OFF, NOT_KNOWN])
      expect([
        forEach,
        await says(broker(forEach, 'var.unknown'), asked()),
      ]).toEqual([forEach, 'pass'])
  })

  it('counts in a `connection` too', async () => {
    const connection = (forEach: string) =>
      resource(
        'aws_instance',
        dynamic('connection', forEach, 'password = "S3cretPassw0rd"'),
      )
    const deny = rule()
      .resource(AwsResource.Instance)
      .denyPlaintextConnectionSecret()
    expect(await says(connection(OFF), deny)).toBe('violation')
  })

  it('counts in a block of which there are two', async () => {
    const written = 'user {\n username = "a"\n password = var.unknown\n}\n'
    const nested = resource(
      'aws_mq_broker',
      `block {\n}\nblock {\n${dynamic('user', OFF, 'password = "S3cretPassw0rd"')}}\n${written}`,
    )
    const inBlock = rule()
      .resource(AwsResource.MqBroker)
      .denyLiteral('block.user.password' as AwsAttribute)
    expect(await says(nested, inBlock)).toBe('violation')
  })

  it('counts whatever a `.tfvars` file switches', async () => {
    for (const value of ['true', 'false'])
      expect([
        value,
        await says(
          {
            'env/main.tf': broker(OFF),
            'env/terraform.tfvars': `off = ${value}\n`,
          },
          asked(),
        ),
      ]).toEqual([value, 'violation'])
  })

  it('is not the value of a `.tfvars` file', async () => {
    const files = {
      'env/main.tf': broker(OFF, 'var.unknown'),
      'env/terraform.tfvars': 'unknown = "S3cretPassw0rd"\n',
    }
    expect(await says(files, asked())).toBe('pass')
  })

  it('says nothing for another rule', async () => {
    const other = rule()
      .resource(AwsResource.MqBroker)
      .denyValue('user.username' as AwsAttribute, 'u')
    expect(await says(broker(OFF), other)).toBe('pass')
  })
})

describe('the detail of a violation for a block that is not there', () => {
  const detailOf = async (files: string | Files, asked: RuleBuilder) =>
    (await reportOf(files, asked.message('m'))).violations[0]?.detail

  it('says which condition is not met', async () => {
    const start = 'must be true: access_logs.enabled'
    for (const [forEach, why] of [
      [OFF, 'var.off is false'],
      ['var.on ? [] : [1]', 'var.on is true'],
      ['var.bucket  !=  ""  ? [1] : []', 'var.bucket != "" is false'],
      ['length(var.none) > 0 ? [1] : []', 'length(var.none) > 0 is false'],
      [
        'var.on ? (var.off ? [1] : []) : []',
        'var.on is true and var.off is false',
      ],
      ['[]', 'its for_each is empty'],
      ['var.none', 'its for_each is empty'],
      ['var.on ? var.none : [1]', 'its for_each is empty'],
      ['toset([])', 'its for_each is empty'],
    ] as const)
      expect([forEach, await detailOf(lb(forEach), mustLog())]).toEqual([
        forEach,
        `${start} (no access_logs block: ${why})`,
      ])
  })

  it.each<[string, RuleBuilder]>([
    ['mustBeTrue', rule().resource(AwsResource.Lb).mustBeTrue(LOGS)],
    ['mustBeFalse', rule().resource(AwsResource.Lb).mustBeFalse(LOGS)],
    ['mustBeSet', rule().resource(AwsResource.Lb).mustBeSet(LOGS)],
    ['mustEqual', rule().resource(AwsResource.Lb).mustEqual(LOGS, 'x')],
    ['mustBeOneOf', rule().resource(AwsResource.Lb).mustBeOneOf(LOGS, 'x')],
    ['mustBeAtLeast', rule().resource(AwsResource.Lb).mustBeAtLeast(LOGS, 1)],
    ['mustBeAtMost', rule().resource(AwsResource.Lb).mustBeAtMost(LOGS, 1)],
    [
      'listMustInclude',
      rule().resource(AwsResource.Lb).listMustInclude(LOGS, 'x'),
    ],
  ])('says it for each rule that asks for a value: %s', async (_, asked) => {
    expect(await detailOf(lb(OFF), asked)).toMatch(
      / \(no access_logs block: var\.off is false\)$/,
    )
  })

  it('is no reason why a rule could not be evaluated', async () => {
    const asked = rule()
      .resource(AwsResource.Lb)
      .mustEqual(LOGS, 'true')
      .couldNotEvaluateWhenLeftOut('the provider decides')
    const report = await reportOf(lb(OFF), asked.message('m'))
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate).toMatchObject([
      { reason: 'access_logs.enabled is left out: the provider decides' },
    ])
    expect(report.couldNotEvaluate[0]).not.toHaveProperty('detail')
  })

  it('says it for a block in each of two', async () => {
    const outer = `outer {\n${dynamic('access_logs', OFF, 'enabled = true')}}\n`
    const asked = rule()
      .resource(AwsResource.Lb)
      .mustBeTrue('outer.access_logs.enabled' as AwsAttribute)
    expect(await detailOf(resource('aws_lb', outer + outer), asked)).toBe(
      'must be true: outer.access_logs.enabled (left out in the 1st of 2 outer blocks) (no outer.access_logs block: var.off is false)',
    )
  })

  it('shows no text and no number of a condition, which can be a secret', async () => {
    for (const [forEach, why] of [
      ['var.env == "S3cret" ? [1] : []', 'its condition on var.env is false'],
      [
        'var.env == "S3cret" && var.name != "" ? [1] : []',
        'its condition on var.env and var.name is false',
      ],
      ['var.three == 4711 ? [1] : []', 'its condition on var.three is false'],
      [
        'var.on ? (var.env == "S3cret" ? [1] : []) : []',
        'var.on is true and its condition on var.env is false',
      ],
      // One that is not declared, which Terraform refuses.
      ['var.S3cret && var.off ? [1] : []', 'its condition on var.off is false'],
    ] as const)
      expect([
        forEach,
        await detailOf(
          lb(forEach) + 'variable "three" {\n  default = 3\n}\n',
          mustLog(),
        ),
      ]).toEqual([
        forEach,
        `must be true: access_logs.enabled (no access_logs block: ${why})`,
      ])
  })

  it('does not repeat a long condition', async () => {
    const long = Array.from({ length: 30 }, () => 'var.off').join(' || ')
    const start = 'must be true: access_logs.enabled (no access_logs block: '
    expect(await detailOf(lb(`${long} ? [1] : []`), mustLog())).toBe(
      `${start}its condition on var.off is false)`,
    )
    const nested = 'var.off ? [1] : '.repeat(31) + '[]'
    expect(await detailOf(lb(nested), mustLog())).toBe(
      `${start}the conditions of its for_each give none)`,
    )
  })

  it('says it of each block', async () => {
    const two = resource(
      'aws_lb',
      dynamic('a', OFF, 'x = true') + dynamic('b', '[]', 'x = true'),
    )
    const asked = rule()
      .resource(AwsResource.Lb)
      .mustBeTrue(
        ...(['z', 'a.x', 'b.x'] as string[] as [AwsAttribute, AwsAttribute]),
      )
    expect(await detailOf(two, asked)).toBe(
      'must be true: z, a.x, b.x (no a block: var.off is false; no b block: its for_each is empty)',
    )
  })

  it('says it for a block that a rule asks for', async () => {
    const cluster = resource(
      'google_container_cluster',
      dynamic('workload_identity_config', OFF, 'workload_pool = "p"'),
    )
    const asked = rule()
      .resource(GcpResource.ContainerCluster)
      .mustHaveBlock(Block.WorkloadIdentityConfig)
    expect(await detailOf(cluster, asked)).toBe(
      'missing workload_identity_config block (var.off is false)',
    )
  })

  it('says it for a block in another one that is not there', async () => {
    const inner = resource(
      'aws_lb',
      dynamic('outer', OFF, 'access_logs {\n enabled = true\n}'),
    )
    const asked = rule()
      .resource(AwsResource.Lb)
      .mustBeTrue('outer.access_logs.enabled' as AwsAttribute)
    expect(await detailOf(inner, asked)).toBe(
      'must be true: outer.access_logs.enabled (no outer block: var.off is false)',
    )
  })

  it('does not say it where a block is there', async () => {
    const asIs = 'must be true: access_logs.enabled'
    // Written, and without the argument.
    const both = resource(
      'aws_lb',
      `access_logs {\n bucket = "b"\n}\n${dynamic('access_logs', OFF, 'enabled = true')}`,
    )
    expect(await detailOf(both, mustLog())).toBe(asIs)
    // Another one that may be there.
    const maybe = resource(
      'aws_lb',
      dynamic('access_logs', NOT_KNOWN, 'bucket = "b"') +
        dynamic('access_logs', OFF, 'enabled = true'),
    )
    expect(await detailOf(maybe, mustLog())).toBe(asIs)
    expect(await detailOf(lb(ON, 'enabled = false'), mustLog())).toBe(asIs)
    expect(await detailOf(resource('aws_lb', ''), mustLog())).toBe(asIs)
  })

  it('says it once for two arguments of a block', async () => {
    const asked = rule()
      .resource(AwsResource.Lb)
      .mustBeTrue(
        AwsAttribute.AccessLogsEnabled,
        'access_logs.other' as AwsAttribute,
        'drop' as AwsAttribute,
      )
    expect(await detailOf(lb(OFF), asked)).toBe(
      'must be true: access_logs.enabled, access_logs.other, drop (no access_logs block: var.off is false)',
    )
  })
})
