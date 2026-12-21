import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from '../hcl/parse'
import { rule, type RuleBuilder } from '../spec/rule'
import { loadSpec } from '../spec/load'
import {
  Acl,
  AwsAttribute,
  AwsResource,
  AzureResource,
  GcpAttribute,
  GcpResource,
  LifecycleAttribute,
  Port,
  Tag,
} from '../vocabulary'
import { evaluate, type Unevaluable } from './evaluate'

/**
 * What a could-not-evaluate finding says of WHY (`detail`): the names of the
 * references behind it, from the `.tf` files to the finding.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

type Files = Record<string, string>

async function outcomeOf(files: string | Files, ...builders: RuleBuilder[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-why-'))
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

const unknownsOf = async (
  files: string | Files,
  ...builders: RuleBuilder[]
): Promise<Unevaluable[]> =>
  (await outcomeOf(files, ...builders)).couldNotEvaluate

const noSsh = () =>
  rule()
    .id('no-ssh')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('No SSH from the internet')

const group = (sources: string, port = '22') => `
resource "aws_security_group" "g" {
  ingress {
    from_port   = ${port}
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ${sources}
  }
}
`

/** The one detail that the rule on SSH gives. */
async function sshDetail(files: string | Files): Promise<string | undefined> {
  const found = await unknownsOf(files, noSsh())
  expect(found).toHaveLength(1)
  expect(found[0]!.reason).toBe(
    'ingress port or cidr is an unresolved reference',
  )
  return found[0]!.detail
}

describe('why a value is not known — one reference, in a root', () => {
  it('a variable without a value', async () => {
    expect(
      await sshDetail(`variable "admin_cidr" {}${group('[var.admin_cidr]')}`),
    ).toBe('var.admin_cidr has no value in the project')
  })

  it('a variable without a value that is the whole list', async () => {
    expect(
      await sshDetail(`variable "admin_cidrs" {}${group('var.admin_cidrs')}`),
    ).toBe('var.admin_cidrs has no value in the project')
  })

  it('a variable that is null', async () => {
    expect(
      await sshDetail(
        `variable "cidr" {
           default = null
         }${group('[var.cidr]')}`,
      ),
    ).toBe('var.cidr is null in the project')
  })

  it.each([
    ['a variable', 'var.admn_cidr', 'var.admn_cidr'],
    ['a local', 'local.admn_cidr', 'local.admn_cidr'],
    ['a misspelled prefix', 'xdfdw.admin_cidr', 'xdfdw.admin_cidr'],
    ['a resource', 'aws_vpc.mian.cidr_block', 'aws_vpc.mian'],
    ['a resource, by index', 'aws_vpc.mian[0].cidr_block', 'aws_vpc.mian'],
    ['a data source', 'data.aws_vpc.mian.cidr_block', 'data.aws_vpc.mian'],
    ['a module', 'module.nework.cidr', 'module.nework'],
  ])('%s that is not declared', async (_, written, named) => {
    const declared = `
      variable "admin_cidr" {}
      resource "aws_vpc" "main" {}
      data "aws_vpc" "main" {}
    `
    expect(await sshDetail(declared + group(`[${written}]`))).toBe(
      `${named} is not declared in this folder`,
    )
  })

  it.each([
    ['a resource', 'aws_vpc.main.cidr_block'],
    ['a resource that pluvian does not know', 'acme_network.main.cidr'],
    ['a data source', 'data.aws_vpc.main.cidr_block'],
    ['an output of a module', 'module.net.cidr'],
    ['a field of a variable', 'var.net.cidr'],
    ['the folder of the module', 'path.module'],
    ['the workspace', 'terraform.workspace'],
  ])('%s that is declared', async (_, written) => {
    const files = {
      'env/main.tf': group(`[${written}]`),
      // Declarations are looked for in every file of the folder.
      'env/other.tf': `
        variable "net" {
          default = { cidr = "10.0.0.0/8" }
        }
        resource "aws_vpc" "main" {}
        resource "acme_network" "main" {}
        data "aws_vpc" "main" {}
        module "net" {
          source = "../net"
        }
      `,
      'net/main.tf': 'output "cidr" { value = "10.0.0.0/8" }',
    }
    expect(await sshDetail(files)).toBe(
      `pluvian does not know the value of ${written}`,
    )
  })

  it.each([
    ['a field of a local', 'local.net.cidr', 'local.net.cidr'],
    ['all of a resource', 'aws_vpc.main.*.cidr_block', 'aws_vpc.main'],
  ])('%s', async (_, written, named) => {
    expect(
      await sshDetail(`
        resource "aws_vpc" "main" {}
        locals {
          net = merge(var.a, var.b)
        }
        ${group(`[${written}]`)}`),
    ).toBe(`pluvian does not know the value of ${named}`)
  })

  it('reads the `resource.` prefix, which Terraform takes too', async () => {
    const vpc = 'resource "aws_vpc" "main" {}'
    expect(
      await sshDetail(vpc + group('[resource.aws_vpc.main.cidr_block]')),
    ).toBe('pluvian does not know the value of aws_vpc.main.cidr_block')
    expect(
      await sshDetail(vpc + group('[resource.aws_vpc.mian.cidr_block]')),
    ).toBe('aws_vpc.mian is not declared in this folder')
  })

  it('a declaration in JSON counts', async () => {
    expect(
      await sshDetail({
        'env/main.tf': group('[var.admin_cidr]'),
        'env/variables.tf.json': '{"variable": {"admin_cidr": {}}}',
      }),
    ).toBe('var.admin_cidr has no value in the project')
  })

  it('follows a local to the reference it stands for', async () => {
    expect(
      await sshDetail(`
        locals {
          outer = local.inner
          inner = var.admn_cidr
        }
        ${group('[local.outer]')}`),
    ).toBe('var.admn_cidr is not declared in this folder (through local.outer)')
  })

  it('stops in a long row of locals', async () => {
    const row = Array.from({ length: 50 }, (_, i) => `l${i} = local.l${i + 1}`)
    expect(
      await sshDetail(`
        locals {
          ${row.join('\n')}
          l50 = var.admin_cidr
        }
        ${group('[local.l0]')}`),
    ).toBe('pluvian does not know the value of local.l20 (through local.l0)')
  })

  it('an item of a list that a local holds', async () => {
    expect(
      await sshDetail(`
        variable "admin" {}
        locals {
          admins = ["10.0.0.0/8", var.admin]
        }
        ${group('local.admins')}`),
    ).toBe('var.admin has no value in the project')
  })

  it.each([
    ['data.keycloak_realm.main.id', 'data.keycloak_realm.main'],
    ['resource.keycloak_realm.main.id', 'keycloak_realm.main'],
  ])('%s is of a type, not of an iterator', async (written, named) => {
    expect(await sshDetail(group(`[${written}]`))).toBe(
      `${named} is not declared in this folder`,
    )
  })

  it('ends for locals that go in a circle', async () => {
    expect(
      await sshDetail(`
        locals {
          a = local.b
          b = local.a
        }
        ${group('[local.a]')}`),
    ).toBe('pluvian does not know the value of local.a')
  })

  it('an element of a `for_each` and of a `dynamic` block', async () => {
    const found = await unknownsOf(
      `
      variable "groups" {}
      variable "rules" {}
      resource "aws_security_group" "each" {
        for_each = var.groups
        ingress {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = [each.value.cidr]
        }
      }
      resource "aws_security_group" "dynamic" {
        dynamic "ingress" {
          for_each = var.rules
          content {
            from_port   = 22
            to_port     = 22
            protocol    = "tcp"
            cidr_blocks = [ingress.value.cidr]
          }
        }
      }`,
      noSsh(),
    )
    expect(found.map((f) => [f.resource, f.detail]).sort()).toEqual([
      [
        'aws_security_group.dynamic',
        'pluvian does not know the value of ingress.value.cidr',
      ],
      [
        'aws_security_group.each',
        'pluvian does not know the value of each.value.cidr',
      ],
    ])
  })
})

describe('why a value is not known — it never says more than is certain', () => {
  const inDynamic = (iterator: string, written: string) => `
    variable "rules" {}
    resource "aws_security_group" "g" {
      dynamic "ingress" {
        for_each = var.rules
        iterator = ${iterator}
        content {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = [${written}]
        }
      }
    }`

  it.each([
    ['rule', 'rule.key'],
    ['data', 'data.value.cidr'],
    ['data', 'data.key'],
    ['resource', 'resource.value.cidr'],
    ['var', 'var.value'],
  ])('an iterator with the name `%s` is declared', async (name, written) => {
    const found = await unknownsOf(inDynamic(name, written), noSsh())
    expect(found.map((f) => f.detail)).toEqual([
      `pluvian does not know the value of ${written}`,
    ])
  })

  it('but a variable can have the name of a part of one', async () => {
    expect(await sshDetail(`variable "value" {}${group('[var.value]')}`)).toBe(
      'var.value has no value in the project',
    )
  })

  it.each([
    ['count.index', 'count.index'],
    ['tofu.workspace', 'tofu.workspace'],
    ['ephemeral.acme_secret.a.text', 'ephemeral.acme_secret.a.text'],
  ])('%s needs no declaration that pluvian reads', async (written, named) => {
    expect(await sshDetail(group(`[${written}]`))).toBe(
      `pluvian does not know the value of ${named}`,
    )
  })

  it('a data source in a `check` block is declared', async () => {
    expect(
      await sshDetail(`
        check "up" {
          data "http" "home" {}
        }
        ${group('[data.http.home.body]')}`),
    ).toBe('pluvian does not know the value of data.http.home.body')
  })

  it('a data source in an expression', async () => {
    expect(
      await sshDetail(`
        data "aws_vpc" "main" {}
        ${group('[cidrsubnet(data.aws_vpc.main.cidr_block, 4, 1)]')}`),
    ).toBe(
      'an expression that pluvian does not work out, with data.aws_vpc.main',
    )
  })

  it('cuts a long name in an expression, and that of a local', async () => {
    const long = 'x'.repeat(3_000)
    const cut = `${'x'.repeat(196)}…`
    expect(
      await sshDetail(`
        variable "${long}" {}
        locals {
          ${long} = trimspace(var.${long})
        }
        ${group(`[local.${long}]`)}`),
    ).toBe(
      `an expression that pluvian does not work out, with var.${cut} (through local.${cut.slice(2)})`,
    )
  })

  it('a default can have the text of a reference, with no module', async () => {
    expect(
      await sshDetail(`
        variable "text" {
          default = "$\${x}"
        }
        ${group('[var.text]')}`),
    ).toBe('pluvian does not know the value of var.text')
  })

  it('an OpenTofu file, which pluvian does not read, may declare it', async () => {
    expect(
      await sshDetail({
        'env/main.tf': group('[var.admin_cidr]'),
        'env/variables.tofu': 'variable "admin_cidr" {}',
      }),
    ).toBe('pluvian does not know the value of var.admin_cidr')
    expect(
      await sshDetail({
        'env/main.tf': group('[var.admin_cidr]'),
        'env/variables.tofu.json': '{"variable": {"admin_cidr": {}}}',
      }),
    ).toBe('pluvian does not know the value of var.admin_cidr')
  })

  it('in a module: what the call gives, and no claim on declarations', async () => {
    const files = (written: string) => ({
      'env/main.tf': `
        module "sg" {
          source = "../sg"
          cidr   = var.admn_cidr
        }`,
      'sg/main.tf': `variable "cidr" {}\n${group(`[${written}]`)}`,
    })
    expect(await sshDetail(files('var.cidr'))).toBe(
      'the call of this module gives var.cidr no value that pluvian knows',
    )
    expect(await sshDetail(files('var.cdir'))).toBe(
      'pluvian does not know the value of var.cdir',
    )
  })

  // The text of an argument can be the caller's, who has other variables. In
  // each, the variable `other` of the module is null, and has nothing to do
  // with what the caller gives.
  const called = (argument: string, body: string) => ({
    'env/main.tf': `
      variable "admin" {}
      variable "other" {
        default = { cidr = "10.0.0.0/8" }
      }
      module "sg" {
        source = "../sg"
        given  = ${argument}
      }`,
    'sg/main.tf': `
      variable "given" {}
      variable "other" {
        default = null
      }
      ${body}`,
  })
  const ofGiven = 'pluvian does not know the value of var.given'

  it.each([
    ['a list with an unknown item', '[var.admin]', 'var.given', ofGiven],
    ['a list with a field', '[var.other.cidr]', 'var.given', ofGiven],
    [
      'an unknown item in a function',
      '[var.admin]',
      'concat(var.given, ["10.0.0.0/8"])',
      'an expression that pluvian does not work out, with var.given',
    ],
    ['a field', 'var.other.cidr', '[var.given]', undefined],
    ['an item of a list', '[var.admin]', '[var.given[0]]', ofGiven],
  ])(
    'in a module, of %s: only what is in its own files',
    async (_, argument, written, detail) => {
      expect(await sshDetail(called(argument, group(written)))).toBe(
        detail ??
          'the call of this module gives var.given no value that pluvian knows',
      )
    },
  )

  it('in a module, of a variable that gives a policy document too', async () => {
    const body = `
      data "aws_iam_policy_document" "d" {
        source_policy_documents = [var.given]
      }
      ${group('[var.given]')}`
    expect(await sshDetail(called('lookup(var.admin, "x")', body))).toBe(
      'the call of this module gives var.given no value that pluvian knows',
    )
  })

  it('in a module, behind a local with the list of the caller', async () => {
    const body = `
      locals {
        all = var.given
      }
      ${group('local.all')}`
    expect(await sshDetail(called('[var.admin]', body))).toBe(
      `${ofGiven} (through local.all)`,
    )
  })

  it('in a module, behind a local with a field of what is given', async () => {
    const body = `
      locals {
        all = var.given.cidr
      }
      ${group('[local.all]')}`
    expect(await sshDetail(called('lookup(var.admin, "x")', body))).toBe(
      'the call of this module gives var.given no value that pluvian knows (through local.all)',
    )
  })

  it.each([
    [
      'the placeholder for what the caller does not know',
      '[{ cidr = var.admin }]',
      'the call of this module gives a value that pluvian does not know',
    ],
    [
      'the names of the caller',
      '[{ cidr = var.other.cidr }]',
      'pluvian does not know the value of var.other.cidr',
    ],
    [
      'the locals of the caller',
      '[{ cidr = local.other.cidr }]',
      'pluvian does not know the value of local.other.cidr',
    ],
  ])(
    'in a `dynamic` block of a module: not %s',
    async (_, argument, detail) => {
      const body = `
      resource "aws_security_group" "g" {
        dynamic "ingress" {
          for_each = var.given
          content {
            from_port   = 22
            to_port     = 22
            protocol    = "tcp"
            cidr_blocks = [ingress.value.cidr]
          }
        }
      }`
      expect(await sshDetail(called(argument, body))).toBe(detail)
    },
  )

  it('in a module, a default with the text of a reference', async () => {
    const files = called(
      '[]',
      `variable "text" {
        default = "$\${x}"
      }
      ${group('[var.text]')}`,
    )
    expect(await sshDetail(files)).toBe(
      'pluvian does not know the value of var.text',
    )
  })

  it('cuts a name that is very long', async () => {
    expect(await sshDetail(group(`[foo.${'a'.repeat(5_000)}]`))).toBe(
      `foo.${'a'.repeat(196)}… is not declared in this folder`,
    )
  })
})

describe('why a value is not known — an expression', () => {
  it('names the declared references in it', async () => {
    expect(
      await sshDetail(`
        variable "admin" {}
        variable "region" {}
        resource "aws_vpc" "main" {}
        ${group('[lookup(var.admin, var.region, aws_vpc.main.cidr_block)]')}`),
    ).toBe(
      'an expression that pluvian does not work out, with var.admin, var.region and aws_vpc.main',
    )
  })

  it('never shows the text of it: that can be a secret', async () => {
    const detail = await sshDetail(`
      variable "admin" {}
      ${group('[lookup(var.admin, "hunter2", "local.hunter2", "var.hunter2")]')}`)
    expect(detail).toBe(
      'an expression that pluvian does not work out, with var.admin',
    )
  })

  it.each([
    ['a comment', 'trimspace(var.admin /* local.region */)'],
    ['a text', 'lookup({ "a" = "b" }, var.admin, "local.region")'],
    ['the text around a `${…}`', '"local.region-${var.admin}-x"'],
    ['an escaped `$${…}`', 'format("$${local.region}", var.admin)'],
    ['a text with such an escape', '"$${local.region}${var.admin}-x"'],
  ])('a name in %s is no reference', async (_, written) => {
    expect(
      await sshDetail(`
        variable "admin" {}
        locals {
          region = "x"
        }
        ${group(`[${written}]`)}`),
    ).toBe('an expression that pluvian does not work out, with var.admin')
  })

  it.each([
    '(var.admin)',
    '(var.admin /* local.region */)',
    'var . admin',
    'var /* the list */ .admin',
  ])('%s is the reference alone, and no expression', async (written) => {
    expect(await sshDetail(`variable "admin" {}${group(`[${written}]`)}`)).toBe(
      'var.admin has no value in the project',
    )
  })

  it.each([
    ['a `${…}` in a text', 'trimspace("${var.admin}/${local.region}")'],
    ['a condition', 'var.admin == "x" ? "10.0.0.0/8" : local.region'],
    [
      'a long one',
      `trimspace("${'x'.repeat(200)}\${var.admin}\${local.region}")`,
    ],
  ])('names the references in %s', async (_, written) => {
    expect(
      await sshDetail(`
        variable "admin" {}
        locals {
          region = trimspace(var.admin)
        }
        ${group(`[${written}]`)}`),
    ).toBe(
      'an expression that pluvian does not work out, with var.admin and local.region',
    )
  })

  it('names an element, and a resource with its prefix', async () => {
    expect(
      await sshDetail(`
        resource "aws_vpc" "main" {}
        ${group('[trimspace("${each.value}${count.index}${resource.aws_vpc.main.cidr}")]')}`),
    ).toBe(
      'an expression that pluvian does not work out, with each.value, count.index and aws_vpc.main',
    )
  })

  it('does not read a very long one', async () => {
    const long = `[trimspace("${'x'.repeat(20_000)}\${var.admin}")]`
    expect(await sshDetail(`variable "admin" {}${group(long)}`)).toBe(
      'an expression that pluvian does not work out',
    )
  })

  it('never shows a name in it that is declared nowhere', async () => {
    expect(
      await sshDetail(group('[trimspace("${hunter2.secret}${var.hunter2}")]')),
    ).toBe('an expression that pluvian does not work out')
  })

  it('never shows an index: that can be a secret too', async () => {
    expect(
      await sshDetail(
        `variable "admin" {}${group('[var.admin["hunter2"].cidr]')}`,
      ),
    ).toBe('var.admin has no value in the project')
  })

  it('names three at most, each once', async () => {
    expect(
      await sshDetail(`
        variable "a" {}
        variable "b" {}
        variable "c" {}
        variable "d" {}
        variable "e" {}
        ${group('["${var.a}${var.a}${var.b}${var.c}${var.d}${var.e}"]')}`),
    ).toBe(
      'an expression that pluvian does not work out, with var.a, var.b, var.c and 2 more',
    )
  })

  it('names none if none is declared', async () => {
    expect(await sshDetail(group('[cidrsubnet("10.0.0.0/8", 8, 1)]'))).toBe(
      'an expression that pluvian does not work out',
    )
  })

  it('behind a local', async () => {
    expect(
      await sshDetail(`
        variable "admin" {}
        locals {
          cidr = trimspace(var.admin)
        }
        ${group('[local.cidr]')}`),
    ).toBe(
      'an expression that pluvian does not work out, with var.admin (through local.cidr)',
    )
  })
})

describe('why a value is not known — where it is shown', () => {
  const VARS = 'variable "a" {}\nvariable "b" {}\n'

  it('a port', async () => {
    expect(await sshDetail(VARS + group('["0.0.0.0/0"]', 'var.a'))).toBe(
      'var.a has no value in the project',
    )
  })

  it('the last port, and both ports of a rule by itself', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "aws_security_group" "g" {
        ingress {
          from_port   = 22
          to_port     = var.a
          protocol    = "tcp"
          cidr_blocks = ["0.0.0.0/0"]
        }
      }
      resource "aws_vpc_security_group_ingress_rule" "r" {
        from_port   = var.a
        to_port     = var.b
        ip_protocol = "tcp"
        cidr_ipv4   = "0.0.0.0/0"
      }`,
      rule()
        .resource(
          AwsResource.SecurityGroup,
          AwsResource.VpcSecurityGroupIngressRule,
        )
        .denyIngress(Port.SSH)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
      'var.a has no value in the project; var.b has no value in the project',
    ])
  })

  it('an entry of a network ACL that may close the port', async () => {
    const entry = (n: number, action: string, source: string) => `
      ingress {
        rule_no    = ${n}
        action     = "${action}"
        protocol   = "tcp"
        from_port  = 22
        to_port    = 22
        cidr_block = ${source}
      }`
    const [found, ...others] = await unknownsOf(
      `${VARS}
      resource "aws_network_acl" "n" {
        ${entry(100, 'deny', 'var.a')}
        ${entry(200, 'allow', '"0.0.0.0/0"')}
        ${entry(300, 'deny', 'var.b')}
      }`,
      rule()
        .resource(AwsResource.NetworkAcl)
        .denyIngress(Port.SSH)
        .message('m'),
    )
    expect(others).toEqual([])
    expect(found).toMatchObject({
      reason: 'a `deny` entry of the network ACL may close the port first',
      detail: 'var.a has no value in the project',
    })
  })

  const written = (given: Record<string, string>) =>
    Object.entries(given)
      .map(([k, v]) => `${k} = ${v}`)
      .join('\n')
  const OPEN = {
    protocol: '"tcp"',
    from_port: '22',
    to_port: '22',
    cidr_block: '"0.0.0.0/0"',
  }
  const entry = (given: Record<string, string>) =>
    `ingress {\n${written({ ...OPEN, ...given })}\n}\n`
  const aclRule = (name: string, given: Record<string, string>) =>
    `resource "aws_network_acl_rule" "${name}" {
      ${written({ network_acl_id: '"acl-1"', ...OPEN, ...given })}
    }\n`
  const onAcl = () =>
    rule()
      .resource(AwsResource.NetworkAcl, AwsResource.NetworkAclRule)
      .denyIngress(Port.SSH)
      .message('m')
  const MAY_CLOSE = 'a `deny` entry of the network ACL may close the port first'

  it.each(['rule_no', 'protocol', 'from_port', 'to_port', 'cidr_block'])(
    'the %s of an entry of a network ACL that may close the port',
    async (argument) => {
      const deny = { rule_no: '100', action: '"deny"', [argument]: 'var.a' }
      const found = await unknownsOf(
        `${VARS}resource "aws_network_acl" "n" {
          ${entry(deny)}
          ${entry({ rule_no: '200', action: '"allow"' })}
        }`,
        onAcl(),
      )
      expect(found).toMatchObject([
        { reason: MAY_CLOSE, detail: 'var.a has no value in the project' },
      ])
    },
  )

  it.each(['rule_number', 'protocol'])(
    'the %s of the entry that opens the port',
    async (argument) => {
      const allow = { rule_number: '200', rule_action: '"allow"' }
      const found = await unknownsOf(
        VARS +
          aclRule('open', { ...allow, [argument]: 'var.a' }) +
          aclRule('closed', { rule_number: '100', rule_action: '"deny"' }),
        onAcl(),
      )
      expect(found).toMatchObject([
        { reason: MAY_CLOSE, detail: 'var.a has no value in the project' },
      ])
    },
  )

  it.each(['rule_number', 'protocol', 'from_port', 'to_port', 'cidr_block'])(
    'not the %s of an entry that another resource has',
    async (argument) => {
      const closed = aclRule('closed', {
        network_acl_id: 'var.acl',
        rule_number: '100',
        rule_action: '"deny"',
        [argument]: 'var.given',
      })
      const found = await unknownsOf(
        {
          'env/main.tf': `
            variable "unset" {}
            variable "given" {
              default = "10.0.0.0/8"
            }
            resource "aws_network_acl" "main" {
              ${entry({ rule_no: '200', action: '"allow"' })}
            }
            module "deny" {
              source = "../deny"
              acl    = aws_network_acl.main.id
              given  = var.unset
            }`,
          'deny/main.tf': `
            variable "acl" {}
            variable "given" {}
            ${closed}`,
        },
        onAcl(),
      )
      expect(found).toMatchObject([{ reason: MAY_CLOSE }])
      expect(found[0]).not.toHaveProperty('detail')
    },
  )

  it.each([
    ['a list in a list', '[["0.0.0.0/0"]]', 'local.lists'],
    ['a list that a function gives', '[concat(local.one, [])]', 'local.lists'],
    ['a local in a list', '[local.one]', 'local.one'],
  ])('%s, by a name', async (_, lists, name) => {
    const locals = `locals {
      one   = ["0.0.0.0/0"]
      lists = ${lists}
    }`
    expect(await sshDetail(locals + group('local.lists'))).toBe(
      `pluvian does not know the value of ${name}`,
    )
  })

  it('a very long list, and an ACL with very many entries', async () => {
    const list = Array(130_000).fill('var.a').join(', ')
    expect(await sshDetail(VARS + group(`[${list}]`))).toBe(
      'var.a has no value in the project',
    )
    const many = (given: Record<string, string>) => entry(given).repeat(200)
    const found = await unknownsOf(
      `${VARS}resource "aws_network_acl" "n" {
        ${many({ rule_no: 'var.a', action: '"deny"' })}
        ${many({ rule_no: '200', action: '"allow"' })}
      }`,
      onAcl(),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
    ])
  }, 120_000)

  it('five reasons at most, and how many more there are', async () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `var.x${n}`)
    const not = 'is not declared in this folder'
    expect(await sshDetail(group(`[${six.join(', ')}]`))).toBe(
      `var.xa ${not}; var.xb ${not}; var.xc ${not}; var.xd ${not}; var.xe ${not}; and 1 more`,
    )
  })

  it('every unknown source of every rule, each once', async () => {
    const rules = (...sources: string[]) =>
      `resource "aws_security_group" "g" {${sources
        .map(
          (s) => `
        ingress {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = [${s}]
        }`,
        )
        .join('')}
      }`
    expect(
      await sshDetail(VARS + rules('var.a, var.b', 'var.a', 'var.c')),
    ).toBe(
      'var.a has no value in the project; var.b has no value in the project; var.c is not declared in this folder',
    )
  })

  it('a protocol that may be all traffic', async () => {
    const [found] = await unknownsOf(
      `${VARS}
      resource "aws_security_group" "g" {
        ingress {
          from_port   = 443
          to_port     = 443
          protocol    = var.a
          cidr_blocks = ["0.0.0.0/0"]
        }
      }`,
      noSsh(),
    )
    expect(found).toMatchObject({
      reason:
        'ingress protocol is an unresolved reference: it may be all traffic',
      detail: 'var.a has no value in the project',
    })
  })

  it('such a protocol and the source', async () => {
    const [found] = await unknownsOf(
      `${VARS}
      resource "aws_security_group" "g" {
        ingress {
          from_port   = 443
          to_port     = 443
          protocol    = var.a
          cidr_blocks = [var.b]
        }
      }`,
      noSsh(),
    )
    expect(found?.detail).toBe(
      'var.a has no value in the project; var.b has no value in the project',
    )
  })

  it('only the values behind the reason that is given', async () => {
    const [found] = await unknownsOf(
      `${VARS}
      resource "aws_security_group" "g" {
        ingress {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = [var.a]
        }
        ingress {
          from_port   = 443
          to_port     = 443
          protocol    = var.b
          cidr_blocks = ["0.0.0.0/0"]
        }
      }`,
      noSsh(),
    )
    expect(found).toMatchObject({
      reason: 'ingress port or cidr is an unresolved reference',
      detail: 'var.a has no value in the project',
    })
  })

  it('a rule of Azure and one of GCP', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "azurerm_network_security_rule" "r" {
        direction              = "Inbound"
        access                 = "Allow"
        protocol               = "Tcp"
        destination_port_range = "22"
        source_address_prefix  = var.b
      }
      resource "google_compute_firewall" "f" {
        source_ranges = [var.a]
        allow {
          protocol = "tcp"
          ports    = ["22"]
        }
      }`,
      rule()
        .resource(
          AzureResource.NetworkSecurityRule,
          GcpResource.ComputeFirewall,
        )
        .denyIngress(Port.SSH)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.b has no value in the project',
      'var.a has no value in the project',
    ])
  })

  it('attributes: the name of each, where the reason does not give it', async () => {
    const [found] = await unknownsOf(
      `${VARS}
      resource "aws_db_instance" "d" {
        storage_encrypted   = var.a
        deletion_protection = var.c
      }`,
      rule()
        .resource(AwsResource.DbInstance)
        .mustBeTrue(
          AwsAttribute.StorageEncrypted,
          AwsAttribute.DeletionProtection,
        )
        .message('m'),
    )
    expect(found).toMatchObject({
      reason: 'attribute is an unresolved reference',
      detail:
        'storage_encrypted: var.a has no value in the project; deletion_protection: var.c is not declared in this folder',
    })
  })

  const onDb = () => rule().resource(AwsResource.DbInstance).message('m')
  it.each([
    [
      'mustBeFalse',
      onDb().mustBeFalse(AwsAttribute.PubliclyAccessible),
      'publicly_accessible',
      'publicly_accessible: ',
    ],
    [
      'denyWhenTrue',
      onDb().denyWhenTrue(AwsAttribute.PubliclyAccessible),
      'publicly_accessible',
      'publicly_accessible: ',
    ],
    [
      'mustBeAtLeast',
      onDb().mustBeAtLeast(AwsAttribute.BackupRetentionPeriod, 7),
      'backup_retention_period',
      '',
    ],
    [
      'mustBeAtMost',
      onDb().mustBeAtMost(AwsAttribute.BackupRetentionPeriod, 7),
      'backup_retention_period',
      '',
    ],
    [
      'mustEqual',
      onDb().mustEqual(AwsAttribute.KmsKeyId, 'mysql'),
      'kms_key_id',
      '',
    ],
    [
      'mustBeOneOf',
      onDb().mustBeOneOf(AwsAttribute.KmsKeyId, 'x'),
      'kms_key_id',
      '',
    ],
    [
      'denyValue',
      onDb().denyValue(AwsAttribute.KmsKeyId, 'x'),
      'kms_key_id',
      '',
    ],
  ])('%s', async (_, built, attribute, prefix) => {
    const found = await unknownsOf(
      `${VARS}resource "aws_db_instance" "d" { ${attribute} = var.a }`,
      built,
    )
    expect(found.map((f) => f.detail)).toEqual([
      `${prefix}var.a has no value in the project`,
    ])
  })

  it('a secret that may be written in the files', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "aws_db_instance" "d" {
        password = lookup(var.a, "hunter2")
        kms_key_id = var.a
      }
      resource "aws_instance" "i" {
        connection {
          password = var.b ? "hunter2" : "x"
        }
      }`,
      rule()
        .resource(AwsResource.DbInstance)
        .denyLiteral(AwsAttribute.Password, AwsAttribute.KmsKeyId)
        .message('m'),
      onConnection(),
    )
    const say = 'an expression that pluvian does not work out, with'
    expect(found.map((f) => f.detail)).toEqual([
      `${say} var.a`,
      `connection.password: ${say} var.b`,
    ])
  })

  it('two secrets that may be written in the files', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "aws_db_instance" "d" {
        password   = lookup(var.a, "x")
        kms_key_id = lookup(var.b, "x")
      }`,
      rule()
        .resource(AwsResource.DbInstance)
        .denyLiteral(AwsAttribute.Password, AwsAttribute.KmsKeyId)
        .message('m'),
    )
    const say = 'an expression that pluvian does not work out, with'
    expect(found.map((f) => f.detail)).toEqual([`${say} var.a; ${say} var.b`])
  })

  const onConnection = () =>
    rule()
      .resource(AwsResource.Instance)
      .denyPlaintextConnectionSecret()
      .message('m')

  it('a secret of a connection, which a file with values sets too', async () => {
    const found = await unknownsOf(
      {
        'env/main.tf': `
          variable "b" {}
          resource "aws_instance" "i" {
            connection {
              password = var.b ? "hunter2" : "x"
            }
          }`,
        'env/terraform.tfvars': 'b = true',
      },
      onConnection(),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'connection.password: an expression that pluvian does not work out, with var.b',
    ])
  })

  it.each(['a\\npassword', '[password](http://x)', 'password ::error::x'])(
    'not the name of an attribute that is none: %s',
    async (name) => {
      const found = await unknownsOf(
        {
          'env/variables.tf': VARS,
          'env/main.tf.json': `{"resource": {"aws_instance": {"i": {
            "connection": {"${name}": "\${var.b ? \\"hunter2\\" : \\"x\\"}"}
          }}}}`,
        },
        onConnection(),
      )
      expect(found.map((f) => f.detail)).toEqual([
        'an expression that pluvian does not work out, with var.b',
      ])
    },
  )

  it('an access control list', async () => {
    const found = await unknownsOf(
      `${VARS}resource "aws_s3_bucket_acl" "b" { acl = var.a }`,
      rule()
        .resource(AwsResource.S3Bucket)
        .denyAcl(Acl.PublicRead)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
    ])
  })

  it('a listener', async () => {
    const found = await unknownsOf(
      `${VARS}resource "aws_lb_listener" "l" { protocol = var.a }`,
      rule()
        .resource(AwsResource.LbListener)
        .denyPlaintextListener()
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
    ])
  })

  it.each([
    ['an item of a list', '["x", var.a]'],
    ['a whole list', 'var.a'],
  ])('%s', async (_, written) => {
    const onLogs = () => rule().resource(AwsResource.EksCluster).message('m')
    const found = await unknownsOf(
      `${VARS}resource "aws_eks_cluster" "c" { enabled_cluster_log_types = ${written} }`,
      onLogs().listMustInclude(AwsAttribute.EnabledClusterLogTypes, 'audit'),
      onLogs().listContains(AwsAttribute.EnabledClusterLogTypes, 'audit'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
      'var.a has no value in the project',
    ])
  })

  it('an attribute that repeated blocks have', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "google_bigquery_dataset" "d" {
        access {
          special_group = "x"
        }
        access {
          special_group = var.a
        }
      }`,
      rule()
        .resource(GcpResource.BigqueryDataset)
        .denyValue(GcpAttribute.AccessSpecialGroup, 'allAuthenticatedUsers')
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.a has no value in the project',
    ])
  })

  it('of repeated blocks, only the values that may break the rule', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "google_bigquery_dataset" "d" {
        access {
          special_group = "\${var.a}-team"
        }
        access {
          special_group = lookup(var.b, "x")
        }
      }`,
      rule()
        .resource(GcpResource.BigqueryDataset)
        .denyValue(GcpAttribute.AccessSpecialGroup, 'allAuthenticatedUsers')
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'an expression that pluvian does not work out, with var.b',
    ])
  })

  it('of a secret in repeated blocks, only the values that may be written', async () => {
    const found = await unknownsOf(
      `${VARS}
      resource "google_bigquery_dataset" "d" {
        access {
          special_group = var.a
        }
        access {
          special_group = lookup({ x = "hunter2" }, var.b)
        }
      }`,
      rule()
        .resource(GcpResource.BigqueryDataset)
        .denyLiteral(GcpAttribute.AccessSpecialGroup)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([
      'an expression that pluvian does not work out, with var.b',
    ])
  })

  it('a name in `lifecycle` can be an attribute: nothing is said of it', async () => {
    const found = await unknownsOf(
      `resource "aws_db_instance" "d" {
        lifecycle {
          ignore_changes = [tags.Name]
        }
      }`,
      rule()
        .resource(AwsResource.DbInstance)
        .listContains(LifecycleAttribute.IgnoreChanges as never, 'x')
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([undefined])
  })
})

describe('why tags are not known', () => {
  const tagged = (tags: string) => `
    variable "extra" {}
    locals {
      common = { team = "a" }
      more   = merge(local.common, var.extra)
      typo   = var.etxra
    }
    resource "aws_s3_bucket" "b" {
      tags = ${tags}
    }`

  it.each([
    ['a variable', 'var.extra', 'var.extra has no value in the project'],
    ['a typo', 'var.etxra', 'var.etxra is not declared in this folder'],
    [
      'behind a local',
      'local.typo',
      'var.etxra is not declared in this folder (through local.typo)',
    ],
    [
      'the arguments of `merge` that are not known, and only these',
      'merge(local.common, { Name = var.name }, var.extra, var.etxra)',
      'var.extra has no value in the project; var.etxra is not declared in this folder',
    ],
    [
      'a `merge` behind a local',
      'local.more',
      'var.extra has no value in the project (through local.more)',
    ],
    [
      'another function',
      'zipmap(["environment"], [var.extra])',
      'an expression that pluvian does not work out, with var.extra',
    ],
  ])('%s', async (_, tags, detail) => {
    const found = await unknownsOf(
      tagged(tags),
      rule()
        .resource(AwsResource.S3Bucket)
        .mustHaveTags(Tag.Environment)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([detail])
  })

  const noEnvironment = rule()
    .resource(AwsResource.S3Bucket)
    .mustHaveTags(Tag.Environment)
    .message('m')

  it('a `merge` in a `merge` counts as its arguments do, five in all', async () => {
    const found = await unknownsOf(
      `locals {
        more = merge(var.c, merge(var.d, var.e, var.a))
      }
      resource "aws_s3_bucket" "b" {
        tags = merge(var.a, merge(var.b), local.more, var.f, var.g)
      }`,
      noEnvironment,
    )
    const not = 'is not declared in this folder'
    expect(found.map((f) => f.detail)).toEqual([
      `var.a ${not}; var.b ${not}; var.c ${not} (through local.more); ` +
        `var.d ${not} (through local.more); var.e ${not} (through local.more); ` +
        'and 2 more',
    ])
  })

  it.each([
    [
      'a key that is not known',
      'merge({ (var.a) = "x" }, { team = "a" })',
      'a key that pluvian does not work out',
    ],
    [
      'the start of a key that is not known',
      'merge({ "x-${var.a}" = "x" }, { team = "a" })',
      'a key that pluvian does not work out',
    ],
    [
      'locals in a circle in a `merge`',
      'merge(local.a, { team = "a" })',
      'pluvian does not know the value of local.a',
    ],
    [
      'locals in a circle in a `merge` behind a local',
      'local.circle',
      'pluvian does not know the value of local.a (through local.circle)',
    ],
  ])('%s', async (_, tags, detail) => {
    const found = await unknownsOf(
      `locals {
        a = local.b
        b = local.a
        circle = merge(local.a, { team = "a" })
      }
      ${tagged(tags)}`,
      rule()
        .resource(AwsResource.S3Bucket)
        .mustHaveTags('x-a' as never)
        .message('m'),
    )
    expect(found.map((f) => f.detail)).toEqual([detail])
  })

  const bucket = (name: string, tags: string) =>
    `resource "aws_s3_bucket" "${name}" {
      tags = ${tags}
    }\n`
  const row = (n: number, first: string) => `locals {
    base   = { team = "a" }
    common = local.base
    l0     = ${first}
    ${Array.from({ length: n }, (_, i) => `l${i + 1} = merge(local.l${i}, { k${i} = "x" })`).join('\n')}
  }\n`

  it('a long row of `merge` calls says nothing false of what it starts with', async () => {
    const found = await unknownsOf(
      `variable "extra" {}
      ${row(8, 'merge(local.common, {})')}
      ${bucket('a', 'merge(local.l8, var.extra)')}
      ${bucket('b', 'merge(local.l3, var.extra)')}
      ${bucket('c', 'merge(local.common, var.extra)')}`,
      noEnvironment,
    )
    const why = 'var.extra has no value in the project'
    expect(found.map((f) => f.detail)).toEqual([why, why, why])
  })

  it('nothing false either where a row is not followed to its end', async () => {
    for (const n of [247, 248, 249]) {
      const found = await unknownsOf(
        `variable "extra" {}
        ${row(n, 'merge(local.common, {})')}
        locals {
          top = local.l${n}
        }
        ${bucket('a', 'merge(local.top, var.extra)')}
        ${bucket('b', 'merge(local.common, var.extra)')}`,
        noEnvironment,
      )
      expect(found[1]!.detail).toBe('var.extra has no value in the project')
    }
  })

  it.each([
    ['very many `merge` calls', 30, '{ a = "x" }'],
    ['much text', 2, `{ a = "${'x'.repeat(11_000)}" }`],
  ])('says nothing of a `merge` with %s', async (_, calls, map) => {
    const nested = `${'merge('.repeat(calls)}${map}${', var.other)'.repeat(calls)}`
    const found = await unknownsOf(
      `variable "extra" {}
      variable "other" {}
      locals {
        nested = ${nested}
      }
      ${bucket('a', 'merge(var.extra, local.nested)')}`,
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.extra has no value in the project',
    ])
  })

  it('counts the calls, and not the names with `merge` in them', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `merged_${i}`)
    const found = await unknownsOf(
      `variable "extra" {}
      locals {
        ${names.map((n) => `${n} = { a = "x" }`).join('\n')}
      }
      ${bucket('b', `merge({}, merge(${names.map((n) => `local.${n}`).join(', ')}, var.extra))`)}`,
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.extra has no value in the project',
    ])
  })

  it('a row of `merge` calls that is too long to work out', async () => {
    const found = await unknownsOf(
      row(8, 'local.base') + bucket('a', 'local.l8'),
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      'an expression that pluvian does not work out, with local.l7 (through local.l8)',
    ])
  })

  it('a row of very many `merge` calls, and calls in a circle', async () => {
    const all = Array.from({ length: 12 }, (_, i) => `local.c${i}`).join(', ')
    const found = await unknownsOf(
      `${row(20_000, 'local.base')}
      locals {
        ${Array.from({ length: 12 }, (_, i) => `c${i} = merge(${all})`).join('\n')}
      }
      ${bucket('a', 'merge(local.l20000, {})')}
      ${bucket('b', 'local.c0')}`,
      noEnvironment,
    )
    expect(found).toHaveLength(2)
    for (const f of found)
      expect(f.detail).toContain('an expression that pluvian does not work out')
  }, 120_000)

  it.each<[string, string, string?]>([
    ['a known map in a `merge` in it', 'merge({ a = "1" }, var.extra)'],
    ['a variable that is null', 'var.none', 'var.none is null in the project'],
    ['a list', 'local.list', 'pluvian does not know the value of local.list'],
  ])('a `merge` with %s', async (_, arg, why) => {
    const found = await unknownsOf(
      `variable "extra" {}
      variable "none" {
        default = null
      }
      locals {
        list = ["a"]
      }
      ${bucket('b', `merge({ team = "a" }, ${arg})`)}`,
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      why ?? 'var.extra has no value in the project',
    ])
  })

  it('beside the default tags of the provider', async () => {
    const found = await unknownsOf(
      `provider "aws" {
        default_tags {
          tags = { team = "a" }
        }
      }
      ${tagged('var.extra')}`,
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.extra has no value in the project',
    ])
  })

  it('is not slow for a large local that many resources have', async () => {
    const started = Date.now()
    const found = await unknownsOf(
      `variable "name" {}
      locals {
        large = lookup({ a = "${'x'.repeat(500_000)}" }, var.name)
      }
      resource "aws_s3_bucket" "b" {
        count = 1000
        tags  = merge(local.large, { team = "a" })
      }`,
      noEnvironment,
    )
    expect(found).toHaveLength(1000)
    expect(found[0]!.detail).toBe(
      'an expression that pluvian does not work out (through local.large)',
    )
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  const times = <T>(n: number, of: (i: number) => T): T[] =>
    Array.from({ length: n }, (_, i) => of(i))
  const counted = (tags: string) => (n: number) =>
    `resource "aws_s3_bucket" "b" {
      count = ${n}
      tags  = ${tags}
    }`
  const keys = (n: number) => `{ ${times(n, (i) => `k${i} = "v"`).join(', ')} }`
  const chain = (n: number) => `
    m0 = ${keys(5_000)}
    ${times(n, (i) => `m${i + 1} = merge(local.m${i}, var.name)`).join('\n')}`

  it.each<[string, string, (n: number) => string, string]>([
    [
      'many large locals',
      times(50, (i) => `b${i} = "${'\${var.name}'.repeat(800)}"`).join('\n'),
      counted(`merge(${times(50, (i) => `local.b${i}`).join(', ')}, {})`),
      '; and 45 more',
    ],
    [
      'a row of `merge` calls over a large map',
      chain(5),
      counted('local.m5'),
      'var.name has no value in the project (through local.m5)',
    ],
    [
      'the same, with a tag of its own on each resource',
      chain(5),
      (n) =>
        times(
          n,
          (i) => `resource "aws_s3_bucket" "b${i}" {
            tags = merge(local.m5, { Name = "web-${i}" })
          }`,
        ).join('\n'),
      'var.name has no value in the project (through local.m5)',
    ],
  ])(
    'is not slow for %s that many resources share',
    async (_, locals, resources, detail) => {
      // Ten resources and a thousand of them, on the same machine: how slow that
      // is, or how busy, is in both times.
      const time = async (n: number): Promise<number> => {
        const started = performance.now()
        const found = await unknownsOf(
          `variable "name" {}
          locals {
            ${locals}
          }
          ${resources(n)}`,
          noEnvironment,
        )
        expect(found).toHaveLength(n)
        expect(found[0]!.detail).toContain(detail)
        return performance.now() - started
      }
      await time(1)
      const few = await time(10)
      expect((await time(1_000)) / few).toBeLessThan(20)
    },
    120_000,
  )

  it('reads what many `merge` calls share once', async () => {
    const levels = Array.from(
      { length: 8 },
      (_, i) =>
        `l${i} = merge(${Array(8)
          .fill(`local.l${i + 1}`)
          .join(', ')})`,
    )
    const started = Date.now()
    const found = await unknownsOf(
      `variable "extra" {}
      locals {
        ${levels.join('\n')}
        l8 = var.extra
      }
      resource "aws_s3_bucket" "b" {
        tags = local.l0
      }`,
      noEnvironment,
    )
    expect(found.map((f) => f.detail)).toEqual([
      'var.extra has no value in the project (through local.l0)',
    ])
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('why: a rule on what a resource reaches', () => {
  const network = (routes: string) => `
    resource "aws_subnet" "s" {}
    resource "aws_route_table" "t" {
      route = ${routes}
    }
    resource "aws_route_table_association" "a" {
      subnet_id      = aws_subnet.s.id
      route_table_id = aws_route_table.t.id
    }
    resource "aws_efs_mount_target" "m" {
      subnet_id = aws_subnet.s.id
    }`
  const notPublic = rule()
    .id('not-public')
    .resource(AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('Not public')
  const detailsOf = async (files: string | Files, by: RuleBuilder) =>
    (await unknownsOf(files, by)).map((u) => u.detail)

  it('names a route of a root, which nothing calls', async () => {
    expect(await detailsOf(network('[local.none]'), notPublic)).toEqual([
      'route.gateway_id of aws_route_table.t: an expression that pluvian does not work out',
    ])
  })

  it('names a route of a module', async () => {
    const files = {
      'env/main.tf': `
        variable "one" {}
        module "m" {
          source = "./m"
          one    = var.one
        }`,
      'env/m/main.tf': `variable "one" {}\n${network('[var.one]')}`,
    }
    expect(await detailsOf(files, notPublic)).toEqual([
      'route.gateway_id of aws_route_table.t: the call of this module gives a value that pluvian does not know',
    ])
  })

  describe('of what the module wrote, and what the call gives', () => {
    const own = 'aws_internet_gateway.g.id'
    const beside = `{ cidr = var.r, gateway = ${own} }`
    const block = (elements: string, gateway: string) => `
      resource "aws_route_table" "t" {
        dynamic "route" {
          for_each = ${elements}
          content {
            cidr_block = "0.0.0.0/0"
            gateway_id = ${gateway}
          }
        }
      }`
    const each = (elements: string, gateway: string) => `
      resource "aws_route_table" "t" {}
      resource "aws_route" "r" {
        for_each               = ${elements}
        route_table_id         = aws_route_table.t.id
        destination_cidr_block = "0.0.0.0/0"
        gateway_id             = ${gateway}
      }`
    const inModule = (routes: string, given: string) =>
      outcomeOf(
        {
          'env/main.tf': `
            resource "aws_vpc" "v" {}
            module "m" {
              source = "./m"
              r      = ${given}
            }`,
          'env/m/main.tf': `
            variable "r" {}
            resource "aws_internet_gateway" "g" {}
            resource "aws_subnet" "s" {}
            resource "aws_route_table_association" "a" {
              subnet_id      = aws_subnet.s.id
              route_table_id = aws_route_table.t.id
            }
            resource "aws_efs_mount_target" "m" {
              subnet_id = aws_subnet.s.id
            }
            ${routes}`,
        },
        notPublic,
      )

    it.each([
      ['beside an element', block('[var.r]', own)],
      ['in an element', block(`[${beside}]`, 'route.value.gateway')],
      ['in a map', block(`{ a = ${beside} }`, 'route.value.gateway')],
      [
        'in a local',
        `locals {
          all = [${beside}]
        }
        ${block('local.all', 'route.value.gateway')}`,
      ],
      ['in a `for_each`', each(`{ a = ${beside} }`, 'each.value.gateway')],
      [
        'in a local of a `for_each`',
        `locals {
          all = { a = ${beside} }
        }
        ${each('local.all', 'each.value.gateway')}`,
      ],
    ])('is certain of its own reference, %s', async (_, routes) => {
      for (const given of ['aws_vpc.v.cidr_block', 'var.none']) {
        const { violations, couldNotEvaluate } = await inModule(routes, given)
        expect(couldNotEvaluate, given).toEqual([])
        expect(violations, given).toHaveLength(1)
      }
    })

    // The module has a gateway of that name too. It is another one.
    it.each([
      ['an element', block('[var.r]', 'route.value')],
      [
        'the second element',
        block('[aws_vpn_gateway.v.id, var.r]', 'route.value'),
      ],
      [
        'a field',
        block(`[{ gateway = var.r, other = ${own} }]`, 'route.value.gateway'),
      ],
      [
        'a field of a `for_each`',
        each(
          `{ a = { gateway = var.r, other = ${own} } }`,
          'each.value.gateway',
        ),
      ],
    ])('is not certain of what the call gives: %s', async (_, routes) => {
      const { violations, couldNotEvaluate } = await inModule(routes, own)
      expect(violations).toEqual([])
      expect(couldNotEvaluate).toHaveLength(1)
    })
  })

  it('names the attribute that the rule is on', async () => {
    const files = `
      variable "rotation" {}
      resource "aws_kms_key" "k" {
        enable_key_rotation = var.rotation
      }
      resource "aws_ebs_volume" "v" {
        kms_key_id = aws_kms_key.k.arn
      }`
    const rotated = rule()
      .id('rotated')
      .resource(AwsResource.EbsVolume)
      .denyIfReachableAttr(
        AwsResource.KmsKey,
        AwsAttribute.EnableKeyRotation,
        'false',
      )
      .message('Its key is rotated')
    expect(await detailsOf(files, rotated)).toEqual([
      'enable_key_rotation of aws_kms_key.k: var.rotation has no value in the project',
    ])
  })
})
