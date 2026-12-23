import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type {
  ArgumentValue,
  BlockContent,
  NormalizedResource,
} from '../hcl/model'
import { parseTf } from '../hcl/parse'
import { loadSpec } from '../spec/load'
import { rule, type RuleBuilder } from '../spec/rule'
import {
  AwsAttribute,
  AwsResource,
  AzureAttribute,
  AzureResource,
  Block,
  GcpAttribute,
  GcpResource,
  Port,
} from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * A nested block can be there more than once: written so, or made by a `dynamic`
 * block. A rule holds if it holds for each of them. Where it is not known whether
 * one is there, both can be, and the rule is could-not-evaluate if they differ.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function resourcesOf(
  tf: string,
  others: Record<string, string> = {},
): Promise<NormalizedResource[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-each-block-'))
  dirs.push(dir)
  const files = { ...others, 'main.tf': `${VARIABLES}${tf}` }
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

async function reportOf(
  tf: string,
  asked: RuleBuilder,
  others?: Record<string, string>,
): Promise<CheckReport> {
  const resources = await resourcesOf(tf, others)
  const rules = loadSpec([asked.message('m')])
  if (!rules.ok) throw new Error(JSON.stringify(rules.error))
  return evaluate(rules.value, resources)
}

type Verdict = 'violation' | 'unknown' | 'pass'

async function says(
  tf: string,
  asked: RuleBuilder,
  others?: Record<string, string>,
): Promise<Verdict> {
  const r = await reportOf(tf, asked, others)
  if (r.violations.length > 0) return 'violation'
  return r.couldNotEvaluate.length > 0 ? 'unknown' : 'pass'
}

const VARIABLES = `
variable "none" {}
variable "on" { default = true }
variable "unknown" {}
variable "secret" {}
`
const MAYBE = 'var.unknown ? [1] : []'

const resource = (type: string, body: string): string =>
  `resource "${type}" "a" {\n${body}\n}\n`

const written = (name: string, content: string): string =>
  `  ${name} {\n    ${content}\n  }\n`

const dynamic = (name: string, forEach: string, content: string): string =>
  `  dynamic "${name}" {\n    for_each = ${forEach}\n    content {\n      ${content}\n    }\n  }\n`

interface Kind {
  readonly asked: RuleBuilder
  readonly type: string
  readonly block: string
  readonly attr: string
  readonly good: string
  readonly bad: string
  /** Whether the rule asks for the argument: without it, it is broken. */
  readonly asksFor: boolean
}

const cluster = () => rule().resource(AwsResource.EcsCluster)
const setting = {
  type: 'aws_ecs_cluster',
  block: 'setting',
  attr: 'value',
} as const

const KINDS: Record<string, Kind> = {
  mustBeTrue: {
    asked: rule()
      .resource(AwsResource.DynamodbTable)
      .mustBeTrue(AwsAttribute.ServerSideEncryptionEnabled),
    type: 'aws_dynamodb_table',
    block: 'server_side_encryption',
    attr: 'enabled',
    good: 'true',
    bad: 'false',
    asksFor: true,
  },
  mustBeFalse: {
    asked: rule()
      .resource(AwsResource.EksCluster)
      .mustBeFalse(AwsAttribute.EndpointPublicAccess),
    type: 'aws_eks_cluster',
    block: 'vpc_config',
    attr: 'endpoint_public_access',
    good: 'false',
    bad: 'true',
    asksFor: true,
  },
  denyWhenTrue: {
    asked: rule()
      .resource(AwsResource.EcsService)
      .denyWhenTrue(AwsAttribute.AssignPublicIp),
    type: 'aws_ecs_service',
    block: 'network_configuration',
    attr: 'assign_public_ip',
    good: 'false',
    bad: 'true',
    asksFor: false,
  },
  mustEqual: {
    asked: cluster().mustEqual(AwsAttribute.EcsSettingValue, 'enabled'),
    ...setting,
    good: '"enabled"',
    bad: '"disabled"',
    asksFor: true,
  },
  mustBeOneOf: {
    asked: cluster().mustBeOneOf(AwsAttribute.EcsSettingValue, 'enabled', 'on'),
    ...setting,
    good: '"on"',
    bad: '"disabled"',
    asksFor: true,
  },
  mustBeAtLeast: {
    asked: cluster().mustBeAtLeast(AwsAttribute.EcsSettingValue, 7),
    ...setting,
    good: '7',
    bad: '6',
    asksFor: true,
  },
  mustBeAtMost: {
    asked: cluster().mustBeAtMost(AwsAttribute.EcsSettingValue, 7),
    ...setting,
    good: '7',
    bad: '8',
    asksFor: true,
  },
  denyValue: {
    asked: rule()
      .resource(GcpResource.BigqueryDataset)
      .denyValue(GcpAttribute.AccessSpecialGroup, 'allAuthenticatedUsers'),
    type: 'google_bigquery_dataset',
    block: 'access',
    attr: 'special_group',
    good: '"projectOwners"',
    bad: '"allAuthenticatedUsers"',
    asksFor: false,
  },
}

describe.each(Object.entries(KINDS))('%s, for each block', (_, kind) => {
  const { asked, type, block, attr, good, bad, asksFor } = kind
  const w = (value: string) => written(block, `${attr} = ${value}`)
  const d = (forEach: string, value = `${block}.value`) =>
    dynamic(block, forEach, `${attr} = ${value}`)
  const verdict = (...blocks: string[]) =>
    says(resource(type, blocks.join('')), asked)
  const without = asksFor ? 'violation' : 'pass'

  it.each<[string, string[]]>([
    ['one', [w(good)]],
    ['two written', [w(good), w(good)]],
    ['two elements', [d(`[${good}, ${good}]`)]],
    ['a written one and a dynamic one', [w(good), d(`[${good}]`)]],
    ['two dynamic ones', [d(`[${good}]`), d(`[${good}]`)]],
    ['a map', [d(`{ a = ${good}, b = ${good} }`)]],
    ['a condition that is met', [d(`var.on ? [${good}, ${good}] : []`)]],
    ['a set', [d(`toset([${good}])`)]],
    ['one of them maybe', [w(good), d(MAYBE, good)]],
  ])('holds if it holds for all: %s', async (_, blocks) => {
    expect(await verdict(...blocks)).toBe('pass')
  })

  it.each<[string, string[]]>([
    ['the 1st of two written', [w(bad), w(good)]],
    ['the 2nd of two written', [w(good), w(bad)]],
    ['the 1st of two elements', [d(`[${bad}, ${good}]`)]],
    ['the 2nd of two elements', [d(`[${good}, ${bad}]`)]],
    ['a value of a map', [d(`{ a = ${bad}, b = ${good} }`)]],
    ['the written one', [w(bad), d(`[${good}]`)]],
    ['the dynamic one', [w(good), d(`[${bad}]`)]],
    ['the first dynamic one', [d(`[${bad}]`), d(`[${good}]`)]],
    ['the second dynamic one', [d(`[${good}]`), d(`[${bad}]`)]],
    ['a condition that is met', [d(`var.on ? [${bad}, ${good}] : []`)]],
    ['two lists made one', [d(`concat([${bad}], [${good}])`)]],
    ['beside one that is not known', [d(`[${bad}, var.unknown]`)]],
    ['beside one that may not be there', [w(bad), d(MAYBE, good)]],
  ])('is broken by one: %s', async (_, blocks) => {
    expect(await verdict(...blocks)).toBe('violation')
  })

  it('counts one that leaves the argument out as one without it', async () => {
    const other = written(block, 'other = "x"')
    expect(await verdict(w(good), other)).toBe(without)
    expect(await verdict(other, w(good))).toBe(without)
    expect(await verdict(other)).toBe(without)
    expect(await verdict()).toBe(without)
  })

  it('is not known where one value is not', async () => {
    expect(await verdict(d(`[var.unknown, ${good}]`))).toBe('unknown')
    expect(await verdict(w(good), w('var.unknown'))).toBe('unknown')
  })

  it('goes by both cases where a block may not be there', async () => {
    const maybe = (value: string) => d(MAYBE, value)
    // The verdict without the block, and with it.
    expect(await verdict(maybe(good))).toBe(asksFor ? 'unknown' : 'pass')
    expect(await verdict(maybe(bad))).toBe(asksFor ? 'violation' : 'unknown')
    expect(await verdict(maybe(good), maybe(bad))).toBe('unknown')
    expect(await verdict(maybe(bad), maybe(bad))).toBe(
      asksFor ? 'violation' : 'unknown',
    )
    expect(await verdict(w(good), maybe(bad))).toBe('unknown')
    expect(await verdict(w(good), d('var.unknown'))).toBe('unknown')
  })
})

describe('mustBeSet, for each block', () => {
  const asked = cluster().mustBeSet(AwsAttribute.EcsSettingValue)
  const verdict = (...blocks: string[]) =>
    says(resource('aws_ecs_cluster', blocks.join('')), asked)
  const set = written('setting', 'value = var.unknown')
  const not = written('setting', 'name = "x"')

  it('asks each one for the argument', async () => {
    expect(await verdict(set)).toBe('pass')
    expect(await verdict(set, set)).toBe('pass')
    expect(await verdict(set, not)).toBe('violation')
    expect(await verdict(not, set)).toBe('violation')
    expect(await verdict()).toBe('violation')
  })

  it('is not known where the block may not be there', async () => {
    const maybe = dynamic('setting', MAYBE, 'value = "x"')
    expect(await verdict(maybe)).toBe('unknown')
    expect(await verdict(set, maybe)).toBe('pass')
    expect(await verdict(dynamic('setting', MAYBE, 'name = "x"'))).toBe(
      'violation',
    )
  })
})

describe('a block in a block, for each', () => {
  const asked = rule()
    .resource(GcpResource.SqlDatabaseInstance)
    .mustBeFalse(GcpAttribute.Ipv4Enabled)
  const ip = (value: string) =>
    written('ip_configuration', `ipv4_enabled = ${value}`)
  const settings = (content: string) => written('settings', content)
  const verdict = (...blocks: string[]) =>
    says(resource('google_sql_database_instance', blocks.join('')), asked)

  it('is judged in each of the outer ones', async () => {
    expect(await verdict(settings(ip('false')), settings(ip('false')))).toBe(
      'pass',
    )
    expect(await verdict(settings(ip('true')), settings(ip('false')))).toBe(
      'violation',
    )
    expect(await verdict(settings(ip('false')), settings('tier = "t"'))).toBe(
      'violation',
    )
    expect(await verdict(settings(ip('false') + ip('true')))).toBe('violation')
  })

  it('may not be there', async () => {
    const maybe = (value: string) =>
      dynamic('ip_configuration', MAYBE, `ipv4_enabled = ${value}`)
    expect(await verdict(settings(maybe('false')))).toBe('unknown')
    expect(await verdict(settings(maybe('true')))).toBe('violation')
    // The second one is broken with the block and without it.
    expect(await verdict(settings(ip('false')), settings(maybe('true')))).toBe(
      'violation',
    )
    expect(await verdict(settings(ip('false')), settings(maybe('false')))).toBe(
      'unknown',
    )
    expect(await verdict(dynamic('settings', MAYBE, ip('false').trim()))).toBe(
      'unknown',
    )
    expect(await verdict(dynamic('settings', MAYBE, ip('true').trim()))).toBe(
      'violation',
    )
  })
})

describe('an argument that may be left out, for each block', () => {
  const asked = cluster()
    .mustEqual(AwsAttribute.EcsSettingValue, 'enabled')
    .couldNotEvaluateWhenLeftOut('the default depends on the version')
  const verdict = (...blocks: string[]) =>
    says(resource('aws_ecs_cluster', blocks.join('')), asked)
  const good = written('setting', 'value = "enabled"')
  const bad = written('setting', 'value = "disabled"')
  const not = written('setting', 'name = "x"')

  it('is not known in the block that leaves it out', async () => {
    expect(await verdict(good, good)).toBe('pass')
    expect(await verdict(good, not)).toBe('unknown')
    expect(await verdict(not, bad)).toBe('violation')
    expect(await verdict()).toBe('unknown')
    expect(await verdict(dynamic('setting', MAYBE, 'value = "disabled"'))).toBe(
      'unknown',
    )
  })
})

describe('a list in each block', () => {
  const role = () => rule().resource(AzureResource.RoleDefinition)
  const permissions = (actions: string) =>
    written('permissions', `actions = ${actions}`)
  const each = (forEach: string) =>
    dynamic('permissions', forEach, 'actions = permissions.value')
  const verdict = (asked: RuleBuilder, ...blocks: string[]) =>
    says(resource('azurerm_role_definition', blocks.join('')), asked)

  it.each<[string, Verdict, string[]]>([
    ['the 1st', 'violation', [permissions('["*"]'), permissions('["r"]')]],
    ['the 2nd', 'violation', [permissions('["r"]'), permissions('["*"]')]],
    [
      'the last of a longer one',
      'violation',
      [permissions('["r", "*"]'), permissions('["w", "x"]')],
    ],
    ['no one', 'pass', [permissions('["r"]'), permissions('["w"]')]],
    ['an element', 'violation', [each('[["*"], ["r"]]')]],
    ['the dynamic one', 'violation', [permissions('["r"]'), each('[["*"]]')]],
    ['one', 'unknown', [permissions('var.unknown'), permissions('["r"]')]],
    ['one', 'unknown', [permissions('["r"]'), permissions('var.unknown')]],
    [
      'one beside one that is not known',
      'violation',
      [permissions('["*"]'), permissions('var.unknown')],
    ],
  ])('is read for listContains: %s has it, %s', async (_, is, blocks) => {
    const asked = role().listContains(AzureAttribute.RoleActions, '*')
    expect(await verdict(asked, ...blocks)).toBe(is)
  })

  /** One that may not be there. */
  const maybe = (actions: string) =>
    dynamic('permissions', MAYBE, `actions = ${actions}`)

  it.each<[string, Verdict, string[]]>([
    ['the only one, has it', 'unknown', [maybe('["*"]')]],
    ['the 1st has it', 'unknown', [maybe('["*"]'), permissions('["r"]')]],
    ['the 2nd has it', 'unknown', [permissions('["r"]'), maybe('["*"]')]],
    ['another has it', 'violation', [permissions('["*"]'), maybe('["r"]')]],
    ['both have it', 'violation', [maybe('["*"]'), permissions('["*"]')]],
    ['no one has it', 'pass', [permissions('["r"]'), maybe('["w"]')]],
    ['it is not known', 'unknown', [permissions('["r"]'), maybe('var.none')]],
  ])('may not be there, for listContains: %s, %s', async (_, is, blocks) => {
    const asked = role().listContains(AzureAttribute.RoleActions, '*')
    expect(await verdict(asked, ...blocks)).toBe(is)
  })

  it.each<[string, Verdict, string[]]>([
    ['the only one, has all', 'unknown', [maybe('["r", "w"]')]],
    ['it has the rest', 'unknown', [permissions('["r"]'), maybe('["w"]')]],
    ['another has all', 'pass', [maybe('["r"]'), permissions('["w", "r"]')]],
    ['one is in none', 'violation', [permissions('["r"]'), maybe('["r"]')]],
    ['it is not known', 'unknown', [permissions('["r"]'), maybe('var.none')]],
    [
      'it is not known, and another has all',
      'pass',
      [permissions('["r", "w"]'), maybe('var.none')],
    ],
  ])('may not be there, for listMustInclude: %s, %s', async (_, is, blocks) => {
    const asked = role().listMustInclude(AzureAttribute.RoleActions, 'r', 'w')
    expect(await verdict(asked, ...blocks)).toBe(is)
  })

  it('is named by the values that are not there for sure', async () => {
    const said = async (asked: RuleBuilder, ...blocks: string[]) => {
      const tf = resource('azurerm_role_definition', blocks.join(''))
      const { violations, couldNotEvaluate } = await reportOf(tf, asked)
      const { reason, detail } = { ...violations[0], ...couldNotEvaluate[0] }
      return reason ? `${reason}: ${detail}` : detail
    }
    const deny = role().listContains(AzureAttribute.RoleActions, '*')
    const must = role().listMustInclude(AzureAttribute.RoleActions, 'r', 'w')
    const other = (actions: string) =>
      dynamic('permissions', 'var.none', `actions = ${actions}`)
    const notKnown = 'permissions.actions has an unresolved element'
    const maybeNot =
      'permissions block is a dynamic block with an unresolvable for_each — presence unknown'
    const why = 'an expression that pluvian does not work out, with var.unknown'
    const none = 'var.none has no value in the project'
    // Only the block that has it, and that is asked for.
    expect(await said(deny, maybe('["*"]'), other('["r"]'))).toBe(
      `${maybeNot}: ${why}`,
    )
    expect(
      await said(must, permissions('["r"]'), maybe('["w"]'), other('["r"]')),
    ).toBe(`${maybeNot}: ${why}`)
    // What no block has is missing, not what one may have.
    expect(await said(must, maybe('["r"]'))).toBe(
      'permissions.actions must include w',
    )
    // A value that is not known comes first: it can be anything.
    for (const asked of [deny, must])
      expect(
        await said(asked, maybe('["*", "r", "w"]'), other('[var.none]')),
      ).toBe(`${notKnown}: ${none}`)
    expect(await said(deny, permissions('var.none'))).toBe(
      `permissions.actions is an unresolved reference: ${none}`,
    )
    expect(await said(deny, permissions('["r", var.none]'))).toBe(
      `${notKnown}: ${none}`,
    )
  })

  it('is not one that is an item of a list', async () => {
    const asked = role().listContains(AzureAttribute.RoleActions, '*')
    expect(await verdict(asked, permissions('[tolist(["*"])]'))).toBe('pass')
  })

  it('may be in an item that is a reference', async () => {
    const deny = cluster().listContains('one.names' as never, 'b')
    const must = cluster().listMustInclude('one.names' as never, 'b')
    const asks = (asked: RuleBuilder, names: string) =>
      says(
        resource('aws_ecs_cluster', `one = [{ names = ${names} }, var.none]`),
        asked,
      )
    expect(await asks(deny, '["a"]')).toBe('unknown')
    expect(await asks(deny, '["b"]')).toBe('violation')
    expect(await asks(must, '["a"]')).toBe('unknown')
    expect(await asks(must, '["b"]')).toBe('pass')
  })

  it('can be one value in each block, also in one alone', async () => {
    const value = (v: string) => written('setting', `value = ${v}`)
    const settings = (asked: RuleBuilder, ...blocks: string[]) =>
      says(resource('aws_ecs_cluster', blocks.join('')), asked)
    const must = cluster().listMustInclude(AwsAttribute.EcsSettingValue, 'on')
    const deny = cluster().listContains(AwsAttribute.EcsSettingValue, 'on')
    expect(await settings(must, value('"on"'))).toBe('pass')
    expect(await settings(must, value('"on"'), value('"off"'))).toBe('pass')
    expect(await settings(must, value('"off"'))).toBe('violation')
    expect(await settings(deny, value('"on"'))).toBe('violation')
    expect(await settings(deny, value('"on"'), value('"off"'))).toBe(
      'violation',
    )
    expect(await settings(deny, value('"off"'))).toBe('pass')
    // At the top too.
    const name = 'name = "on"\n'
    const has = cluster().listContains('name' as never, 'on')
    const includes = cluster().listMustInclude('name' as never, 'on')
    for (const blocks of [[], [value('1'), value('2')]]) {
      expect(await settings(has, name, ...blocks)).toBe('violation')
      expect(await settings(includes, name, ...blocks)).toBe('pass')
      expect(await settings(includes, ...blocks)).toBe('violation')
    }
  })

  it('counts together with the others for listMustInclude', async () => {
    const asked = role().listMustInclude(AzureAttribute.RoleActions, 'r', 'w')
    const r = permissions('["r"]')
    const w = permissions('["w"]')
    expect(await verdict(asked, r, w)).toBe('pass')
    expect(await verdict(asked, each('[["r"], ["w"]]'))).toBe('pass')
    expect(await verdict(asked, r, r)).toBe('violation')
  })
})

describe('a secret in each block', () => {
  const asked = cluster().denyLiteral(AwsAttribute.EcsSettingValue)
  const verdict = (...blocks: string[]) =>
    says(resource('aws_ecs_cluster', blocks.join('')), asked)
  const d = (forEach: string, value = 'setting.value') =>
    dynamic('setting', forEach, `value = ${value}`)

  it('is found in any of them, there or not', async () => {
    expect(await verdict(d('["s3cret", var.secret]'))).toBe('violation')
    expect(await verdict(d('[var.secret, "s3cret"]'))).toBe('violation')
    expect(await verdict(d('["s3cret"]'), d('[var.secret]'))).toBe('violation')
    expect(await verdict(d(MAYBE, '"s3cret"'))).toBe('violation')
    expect(
      await verdict(
        written('setting', 'value = "s3cret"'),
        d('[var.secret]'),
        d('var.on ? [] : [1]', 'var.secret'),
      ),
    ).toBe('violation')
    expect(await verdict(d('[var.secret, var.secret]'))).toBe('pass')
  })
})

describe('the default action of an HTTP listener', () => {
  const asked = rule().resource(AwsResource.LbListener).denyPlaintextListener()
  const action = (type: string) => written('default_action', `type = ${type}`)
  const maybe = (forEach: string, type: string) =>
    dynamic('default_action', forEach, `type = ${type}`)
  const verdict = (...blocks: string[]) =>
    says(
      resource('aws_lb_listener', `  protocol = "HTTP"\n${blocks.join('')}`),
      asked,
    )
  const YES = 'var.unknown ? [1] : []'
  const NO = 'var.unknown ? [] : [1]'

  it('is a redirect, or it is not', async () => {
    expect(await verdict(action('"redirect"'))).toBe('pass')
    expect(await verdict(action('"forward"'))).toBe('violation')
    expect(await verdict()).toBe('violation')
  })

  it('is one of two', async () => {
    const redirect = maybe(YES, '"redirect"')
    const forward = maybe(NO, '"forward"')
    expect(await verdict(redirect, forward)).toBe('unknown')
    expect(await verdict(forward, redirect)).toBe('unknown')
    expect(await verdict(forward, maybe(YES, '"fixed-response"'))).toBe(
      'violation',
    )
  })

  it('is not known where its type can be a redirect', async () => {
    expect(await verdict(action('var.unknown'))).toBe('unknown')
    expect(await verdict(action('var.unknown ? "redirect" : "forward"'))).toBe(
      'unknown',
    )
    expect(await verdict(action('var.unknown ? "forward" : "redirect"'))).toBe(
      'unknown',
    )
    expect(
      await verdict(action('var.unknown ? "forward" : "fixed-response"')),
    ).toBe('violation')
    expect(
      await verdict(
        maybe('var.unknown', 'default_action.value.type'),
        action('"forward"'),
      ),
    ).toBe('violation')
  })
})

describe('a password in each `connection`', () => {
  it('is found in any of them', async () => {
    const asked = rule()
      .resource(AwsResource.Instance)
      .denyPlaintextConnectionSecret()
    const each = (forEach: string) =>
      resource(
        'aws_instance',
        dynamic('connection', forEach, 'password = connection.value'),
      )
    expect(await says(each('["s3cret", var.secret]'), asked)).toBe('violation')
    expect(await says(each('[var.secret, "s3cret"]'), asked)).toBe('violation')
    expect(await says(each('[var.secret, var.secret]'), asked)).toBe('pass')
    // One of the two may be written in the file.
    const maybe = 'var.unknown ? "s3cret" : var.secret'
    for (const two of [`var.secret, ${maybe}`, `${maybe}, var.secret`])
      expect([two, await says(each(`[${two}]`), asked)]).toEqual([
        two,
        'unknown',
      ])
    const r = await reportOf(each(`[var.secret, ${maybe}]`), asked)
    expect(r.couldNotEvaluate[0]?.detail).toBe(
      'connection.password: an expression that pluvian does not work out, with var.unknown and var.secret',
    )
  })
})

describe('what each block names', () => {
  const NET = `
resource "aws_internet_gateway" "g" {}
resource "aws_vpc_peering_connection" "p" {}
resource "aws_subnet" "s" {}
resource "aws_route_table_association" "a" {
  subnet_id      = aws_subnet.s.id
  route_table_id = aws_route_table.a.id
}
resource "aws_instance" "i" {
  subnet_id = aws_subnet.s.id
}
`
  const asked = rule()
    .resource(AwsResource.Instance)
    .denyIfReachable(AwsResource.InternetGateway)
  const IGW = 'aws_internet_gateway.g.id'
  /** A database subnet group in a public subnet, and a security group in use. */
  const PUBLIC_GROUP = `${NET}
resource "aws_route_table" "a" {
  route {
    gateway_id = ${IGW}
  }
}
resource "aws_db_subnet_group" "n" {
  subnet_ids = [aws_subnet.s.id]
}
resource "aws_security_group" "s" {}
resource "aws_instance" "m" {
  vpc_security_group_ids = [aws_security_group.s.id]
}
`
  const OTHER = 'aws_vpc_peering_connection.p.id'
  const each = (forEach: string) =>
    dynamic('route', forEach, 'gateway_id = route.value')
  const verdict = (...blocks: string[]) =>
    says(NET + resource('aws_route_table', blocks.join('')), asked)

  it('is followed for each of them', async () => {
    expect(await verdict(each(`[${IGW}, ${OTHER}]`))).toBe('violation')
    expect(await verdict(each(`[${OTHER}, ${IGW}]`))).toBe('violation')
    expect(await verdict(each(`[${IGW}]`), each(`[${OTHER}]`))).toBe(
      'violation',
    )
    expect(
      await verdict(
        each(`[${IGW}]`),
        written('route', `gateway_id = ${OTHER}`),
      ),
    ).toBe('violation')
    expect(await verdict(each(`[${OTHER}, ${OTHER}]`))).toBe('pass')
  })

  it('may not be there, and then the way over it may not be', async () => {
    const maybe = (to: string) => dynamic('route', MAYBE, `gateway_id = ${to}`)
    const sure = (to: string) => written('route', `gateway_id = ${to}`)
    expect(await verdict(maybe(IGW))).toBe('unknown')
    expect(await verdict(sure(OTHER), maybe(IGW))).toBe('unknown')
    expect(await verdict(maybe(IGW), sure(IGW))).toBe('violation')
    expect(await verdict(maybe(IGW), each(`[${IGW}]`))).toBe('violation')
    expect(await verdict(maybe(OTHER))).toBe('pass')
    const tf = NET + resource('aws_route_table', maybe(IGW))
    expect((await reportOf(tf, asked)).couldNotEvaluate[0]?.reason).toBe(
      'whether there is a path to aws_internet_gateway is not known',
    )
  })

  it('is asked for by denyIfReachableAttr', async () => {
    const encrypted = rule()
      .resource(AwsResource.LaunchTemplate)
      .denyIfReachableAttr(
        AwsResource.EcsCluster,
        AwsAttribute.EcsSettingValue,
        'disabled',
      )
    const named = (blocks: string) =>
      resource('aws_ecs_cluster', blocks) +
      'resource "aws_launch_template" "t" {\n  user_data = aws_ecs_cluster.a.id\n}\n'
    const d = (forEach: string) =>
      dynamic('setting', forEach, 'value = setting.value')
    const says2 = (blocks: string) => says(named(blocks), encrypted)
    expect(await says2(d('["disabled", "enabled"]'))).toBe('violation')
    expect(await says2(d('["enabled", "disabled"]'))).toBe('violation')
    expect(await says2(d('["enabled", var.unknown]'))).toBe('unknown')
    expect(await says2(d('[var.unknown, "disabled"]'))).toBe('violation')
    expect(await says2(d('["enabled", "enabled"]'))).toBe('pass')
    const maybe = (value: string) =>
      dynamic('setting', MAYBE, `value = "${value}"`)
    expect(await says2(maybe('disabled'))).toBe('unknown')
    expect(await says2(maybe('disabled') + d('["enabled"]'))).toBe('unknown')
    expect(await says2(maybe('disabled') + d('["disabled"]'))).toBe('violation')
    expect(await says2(maybe('enabled'))).toBe('pass')
    // The block that has it is the one that is named.
    const other = dynamic('setting', 'var.none', 'value = "enabled"')
    const tf = named(other + maybe('disabled'))
    const [found] = (await reportOf(tf, encrypted)).couldNotEvaluate
    expect(found?.reason).toBe(
      'whether there is a path to a aws_ecs_cluster with setting.value in [disabled] is not known',
    )
    expect(found?.detail).toBe(
      'whether aws_ecs_cluster.a has this setting block is not known: an expression that pluvian does not work out, with var.unknown',
    )
  })

  it('may not be there, and then the use of another resource may not be', async () => {
    const encrypted = rule()
      .resource(AwsResource.LaunchTemplate)
      .denyIfReachableAttr(
        AwsResource.EcsCluster,
        AwsAttribute.EcsSettingValue,
        'disabled',
      )
    const uses = (blocks: string) =>
      reportOf(
        resource('aws_ecs_cluster', written('setting', 'value = "disabled"')) +
          resource('aws_launch_template', blocks),
        encrypted,
      )
    const names = 'text = "x-${aws_ecs_cluster.a.id}"'
    const chosen = 'text = var.none ? aws_ecs_cluster.a.id : "z"'
    expect(
      (await uses(dynamic('one', MAYBE, chosen))).couldNotEvaluate,
    ).toHaveLength(1)
    expect((await uses(written('one', names))).violations).toHaveLength(1)
    const item = 'two = [{ x = 1 }, aws_ecs_cluster.a]'
    expect((await uses(written('one', item))).violations).toHaveLength(1)
    expect((await uses(dynamic('one', MAYBE, item))).violations).toEqual([])
    const { violations, couldNotEvaluate } = await uses(
      dynamic('one', MAYBE, names),
    )
    expect(violations).toEqual([])
    expect(couldNotEvaluate[0]?.detail).toBe(
      'whether aws_launch_template.a has this one block is not known: an expression that pluvian does not work out, with var.unknown',
    )
  })

  it('is no less certain at the top, beside a block that may not be there', async () => {
    const asks = (type: AwsResource, body: string, asked: RuleBuilder) =>
      says(`${PUBLIC_GROUP}${resource(type, body)}`, asked)
    const group = 'db_subnet_group_name = aws_db_subnet_group.n.name\n'
    const db = rule()
      .resource(AwsResource.DbInstance)
      .denyIfReachable(AwsResource.InternetGateway)
    const lb = rule()
      .resource(AwsResource.Lb)
      .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Instance)
    const groups = 'security_groups = [aws_security_group.s.id]\n'
    for (const blocks of [
      dynamic('one', MAYBE, 'x = 1'),
      written('one', 'x = 1') + written('one', 'x = 2'),
    ]) {
      expect(await asks(AwsResource.DbInstance, group + blocks, db)).toBe(
        'violation',
      )
      expect(await asks(AwsResource.Lb, groups + blocks, lb)).toBe('violation')
    }
  })

  it.each([
    ['a route that a condition chooses', `var.none ? ${IGW} : null`],
    ['a route of which nothing is known', 'var.none'],
  ])('may be %s, in a block that may not be there', async (_, to) => {
    expect(await verdict(dynamic('route', MAYBE, `gateway_id = ${to}`))).toBe(
      'unknown',
    )
  })

  it('is one of two at most, also in a block that may not be there', async () => {
    const tf = (subnet: string) => `${NET}
      ${resource('aws_route_table', written('route', `gateway_id = ${IGW}`))}
      resource "aws_subnet" "private" {}
      resource "aws_instance" "db" {
        subnet_id = aws_subnet.private.id
      }
      ${resource('aws_instance', dynamic('network_interfaces', MAYBE, `subnet_id = ${subnet}`))}`
    const reached = async (subnet: string) => {
      const { violations, couldNotEvaluate } = await reportOf(tf(subnet), asked)
      const of = (found: readonly { resource: string }[]) =>
        found.map((f) => f.resource)
      return [of(violations), of(couldNotEvaluate)]
    }
    const [i, a] = ['aws_instance.i', 'aws_instance.a']
    expect(await reached('aws_subnet.s.id')).toEqual([[i], [a]])
    // In the one or in the other: no way from the private one to the public one.
    expect(
      await reached('var.none ? aws_subnet.private.id : aws_subnet.s.id'),
    ).toEqual([[i], [a]])
  })

  it('may be the name of a group, in a block that may not be there', async () => {
    const reach = rule()
      .resource(AwsResource.DbInstance)
      .denyIfReachable(AwsResource.InternetGateway)
    const of = (blocks: string) =>
      reportOf(
        `${NET}${resource('aws_route_table', written('route', `gateway_id = ${IGW}`))}
        resource "aws_db_subnet_group" "n" {
          name       = "main"
          subnet_ids = [aws_subnet.s.id]
        }
        ${resource('aws_db_instance', blocks)}`,
        reach,
      )
    const names = 'db_subnet_group_name = "main"'
    expect((await of(written('one', names))).violations).toHaveLength(1)
    const { violations, couldNotEvaluate } = await of(
      dynamic('one', MAYBE, names),
    )
    expect(violations).toEqual([])
    expect(couldNotEvaluate[0]?.detail).toContain(
      'whether aws_db_instance.a has this one block is not known: ',
    )
  })

  it('may not be shared, for denyIfSharedWith', async () => {
    const db = rule()
      .resource(AwsResource.DbInstance)
      .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.EcsService)
    const service = (blocks: string) =>
      `resource "aws_security_group" "s" {}
      resource "aws_db_instance" "d" {
        vpc_security_group_ids = [aws_security_group.s.id]
      }
      ${resource('aws_ecs_service', blocks)}`
    const has = 'security_groups = [aws_security_group.s.id]'
    const sure = written('network_configuration', has)
    const maybe = dynamic('network_configuration', MAYBE, has)
    expect(await says(service(sure), db)).toBe('violation')
    expect(await says(service(maybe), db)).toBe('unknown')
    expect(await says(service(maybe + sure), db)).toBe('violation')
    expect(await says(service(''), db)).toBe('pass')
    const [found] = (await reportOf(service(maybe), db)).couldNotEvaluate
    expect(found?.reason).toBe(
      'whether it shares a aws_security_group with a aws_ecs_service is not known',
    )
    const NET_CONFIG = 'network_configuration'
    const said = async (blocks: string) => {
      const { violations, couldNotEvaluate } = await reportOf(
        service(blocks),
        db,
      )
      return (violations[0] ?? couldNotEvaluate[0])?.detail
    }
    const isMaybe = (block: string, name: string) =>
      `whether aws_ecs_service.a has this ${block} block is not known: ` +
      (name === 'unknown'
        ? 'an expression that pluvian does not work out, with var.unknown'
        : `var.${name} has no value in the project`)
    const inner = dynamic(NET_CONFIG, 'var.none', has)
    // The outermost one that may not be there is named.
    expect(await said(dynamic('one', MAYBE, inner))).toBe(
      isMaybe('one', 'unknown'),
    )
    expect(await said(dynamic('one', MAYBE, sure))).toBe(
      isMaybe('one', 'unknown'),
    )
    expect(await said(written('one', inner))).toBe(
      isMaybe(`one.${NET_CONFIG}`, 'none'),
    )
    expect(
      await said(written('one', sure) + dynamic('two', MAYBE, '')),
    ).toContain(`(one.${NET_CONFIG}.security_groups)`)
    // An item of a list of blocks that is not worked out.
    const item = `${NET_CONFIG} = [{ x = 1 }, merge({ ${has} }, var.none)]`
    expect(await said(item)).toContain(`${NET_CONFIG} of aws_ecs_service.a: `)
  })

  it('may be no association', async () => {
    const key = () => rule().resource(AwsResource.KmsKey)
    const via = [AwsResource.EcsCluster, AwsAttribute.EcsSettingValue] as const
    const must = key().mustHaveAssociated(...via)
    const deny = key().denyIfAssociated(...via)
    const of = (blocks: string) =>
      `resource "aws_kms_key" "k" {}\n${resource('aws_ecs_cluster', blocks)}`
    const maybe = dynamic('setting', MAYBE, 'value = aws_kms_key.k.id')
    const sure = written('setting', 'value = aws_kms_key.k.id')
    const other = written('setting', 'value = "x"')
    for (const [blocks, ifMust, ifDeny] of [
      [sure, 'pass', 'violation'],
      [maybe, 'unknown', 'unknown'],
      [maybe + other, 'unknown', 'unknown'],
      [maybe + sure, 'pass', 'violation'],
      [other, 'violation', 'pass'],
    ] as const) {
      expect(await says(of(blocks), must)).toBe(ifMust)
      expect(await says(of(blocks), deny)).toBe(ifDeny)
    }
    const why =
      'is not known: an expression that pluvian does not work out, with var.unknown'
    const detail = async (blocks: string, asked = must) =>
      (await reportOf(of(blocks), asked)).couldNotEvaluate[0]?.detail
    expect(await detail(maybe)).toBe(
      `whether aws_ecs_cluster.a has this setting block ${why}`,
    )
    // By its name, and in a block in one that may not be there.
    const label = dynamic('setting', MAYBE, 'value = "k"')
    expect(await detail(label)).toBe(
      `whether aws_ecs_cluster.a has this setting block ${why}`,
    )
    expect(
      await says(of(label + written('setting', 'value = "k"')), must),
    ).toBe('pass')
    const inTwo = key().mustHaveAssociated(
      AwsResource.EcsCluster,
      'one.two.value' as never,
    )
    const two = (forEach: string) =>
      dynamic('two', forEach, 'value = aws_kms_key.k.id')
    expect(await detail(dynamic('one', MAYBE, two('var.none')), inTwo)).toBe(
      `whether aws_ecs_cluster.a has this one block ${why}`,
    )
    expect(await detail(written('one', two(MAYBE)), inTwo)).toBe(
      `whether aws_ecs_cluster.a has this one.two block ${why}`,
    )
    const item =
      'setting = [{ value = "x" }, merge({ value = aws_kms_key.k.id }, {})]'
    expect(await says(of(item), must)).toBe('unknown')
    // Not certain, whether the block is there or not.
    for (const value of [
      'var.none ? aws_kms_key.k.id : null',
      'var.none ? "k" : "z"',
      'var.none',
    ])
      for (const asked of [must, deny]) {
        const tf = of(dynamic('setting', MAYBE, `value = ${value}`))
        expect([value, await says(tf, asked)]).toEqual([value, 'unknown'])
      }
    // It names the resource, but not in which attribute.
    const elsewhere = '{ other = aws_kms_key.k.id }'
    for (const named of [
      'aws_kms_key.k',
      `var.unknown ? ${elsewhere} : ${elsewhere}`,
      'var.unknown ? { value = aws_kms_key.k.id } : { value = "x" }',
    ])
      for (const asked of [must, deny]) {
        const tf = of(`setting = [{ value = "x" }, ${named}]`)
        expect([named, await says(tf, asked)]).toEqual([named, 'unknown'])
      }
  })

  it('may be given by the call of a module, in a block that may not be there', async () => {
    const given = (block: string) => ({
      'm/main.tf': `variable "unknown" {}\nvariable "id" {}\n${resource('aws_ecs_cluster', block)}`,
    })
    const tf = (id: string) =>
      `${resource('aws_kms_key', 'enable_key_rotation = false')}module "m" {\n  source = "./m"\n  id = ${id}\n}\n`
    const key = () => rule().resource(AwsResource.KmsKey)
    const via = [AwsResource.EcsCluster, AwsAttribute.EcsSettingValue] as const
    const value = given(dynamic('setting', MAYBE, 'value = var.id'))
    for (const asked of [
      key().mustHaveAssociated(...via),
      key().denyIfAssociated(...via),
    ])
      expect(await says(tf('aws_kms_key.a.id'), asked, value)).toBe('unknown')
    const uses = cluster().denyIfReachableAttr(
      AwsResource.KmsKey,
      AwsAttribute.EnableKeyRotation,
      'false',
    )
    const text = given(dynamic('one', MAYBE, 'text = var.id'))
    expect(await says(tf('aws_kms_key.a.id'), uses, text)).toBe('unknown')
    expect(await says(tf('"x"'), uses, text)).toBe('pass')
  })

  describe('may be given whole by the call of a module: not one of this module', () => {
    const thing = `resource "aws_security_group" "s" {}
      resource "aws_kms_key" "s" {
        enable_key_rotation = `
    const report = (extra: string, block: string, asked: RuleBuilder) =>
      reportOf(
        `${thing}true\n}\nmodule "m" {\n  source = "./m"\n  extra  = ${extra}\n}\n`,
        asked,
        {
          'm/main.tf': `variable "extra" {}
            variable "own" {}
            ${thing}false\n}
            resource "aws_db_instance" "d" {
              vpc_security_group_ids = [aws_security_group.s.id]
            }
            ${resource('aws_ecs_cluster', block)}`,
        },
      )
    const shared = rule()
      .resource(AwsResource.DbInstance)
      .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.EcsCluster)
    const rotates = cluster().denyIfReachableAttr(
      AwsResource.KmsKey,
      AwsAttribute.EnableKeyRotation,
      'false',
    )
    const key = () => rule().resource(AwsResource.KmsKey)
    const must = (via: string) =>
      key().mustHaveAssociated(AwsResource.EcsCluster, via as never)
    const deny = key().denyIfAssociated(
      AwsResource.EcsCluster,
      'one.v' as never,
    )
    const isSet = cluster().mustBeSet('one.v' as never)
    const KEY = 'aws_kms_key.s'
    const either = `var.unknown ? { v = ${KEY}.id } : { v = ${KEY}.id }`
    const given = 'one = [{ x = 1 }, var.extra]'
    const maybe = (content: string) =>
      dynamic('two', 'var.own ? [1] : []', content)

    // The key of the root and that of the module are two.
    it.each<[string, RuleBuilder, string, string, number]>([
      ['a shared group', shared, 'aws_security_group.s', given, 1],
      ['a key in use', rotates, KEY, given, 1],
      ['an association that must be', must('one.v'), either, given, 2],
      ['an association that must not be', deny, either, given, 2],
      [
        'between others',
        rotates,
        KEY,
        'one = [{ x = 1 }, var.extra, var.own]',
        1,
      ],
      ['in a block', rotates, KEY, written('two', given), 1],
      ['in one that may not be there', must('two.one.v'), KEY, maybe(given), 2],
      ['for mustBeSet', isSet, KEY, 'one = [{ v = "a" }, var.extra]', 1],
    ])('%s', async (_, asked, extra, block, unknown) => {
      const { violations, couldNotEvaluate } = await report(extra, block, asked)
      expect([violations.length, couldNotEvaluate.length]).toEqual([0, unknown])
    })

    it('beside one that the module names itself, which counts', async () => {
      const block = `one = [{ x = 1 }, ${KEY}, var.extra]`
      expect((await report(KEY, block, rotates)).violations).toHaveLength(1)
    })
  })

  it('may name one of another module, in a block that may not be there', async () => {
    const asked = rule()
      .resource(AwsResource.KmsKey)
      .mustHaveAssociated(AwsResource.EcsCluster, AwsAttribute.EcsSettingValue)
    const of = (block: string) =>
      says(
        'resource "aws_kms_key" "k" {}\nmodule "m" {\n  source = "./m"\n}\n',
        asked,
        {
          'm/main.tf': `variable "unknown" {}\n${resource('aws_ecs_cluster', block)}`,
        },
      )
    expect(await of(dynamic('setting', MAYBE, 'value = "k"'))).toBe('unknown')
    expect(await of(dynamic('setting', MAYBE, 'value = "x"'))).toBe('violation')
  })
})

describe('whether a block in a block is there', () => {
  const instance = () => rule().resource(GcpResource.ComputeInstance)
  const deny = instance().denyBlockPresence(Block.NetworkInterfaceAccessConfig)
  const must = instance().mustHaveBlock(Block.NetworkInterfaceAccessConfig)
  const NIC = 'network_interface'
  const access = written('access_config', '')
  const maybeAccess = dynamic('access_config', MAYBE, '')

  it.each<[string, Verdict, Verdict, string]>([
    ['in one that is', 'violation', 'pass', written(NIC, access)],
    ['in one that may be', 'unknown', 'unknown', dynamic(NIC, MAYBE, access)],
    ['in one that is made', 'violation', 'pass', dynamic(NIC, '[1]', access)],
    ['in none', 'pass', 'violation', dynamic(NIC, MAYBE, 'network = "n"')],
    [
      'in the 1st of two, where it may be',
      'unknown',
      'unknown',
      written(NIC, maybeAccess) + written(NIC, 'network = "n"'),
    ],
    [
      'in the 2nd of two, where it may be',
      'unknown',
      'unknown',
      written(NIC, 'network = "n"') + written(NIC, maybeAccess),
    ],
    [
      'in one that is, and in one that may be',
      'violation',
      'pass',
      dynamic(NIC, MAYBE, access) + written(NIC, access),
    ],
    [
      'made in one that may be',
      'unknown',
      'unknown',
      dynamic(NIC, MAYBE, dynamic('access_config', '[1]', '')),
    ],
    [
      'in an item that is a reference',
      'unknown',
      'unknown',
      `${NIC} = [{ network = "n" }, var.unknown]`,
    ],
    [
      'in one that is, beside an item that is a reference',
      'violation',
      'pass',
      `${NIC} = [{ access_config = [{}] }, var.unknown]`,
    ],
  ])('%s', async (_, ifDeny, ifMust, blocks) => {
    const tf = resource('google_compute_instance', blocks)
    expect(await says(tf, deny)).toBe(ifDeny)
    expect(await says(tf, must)).toBe(ifMust)
  })

  it('and says which block may not be, and why', async () => {
    const tf = resource('google_compute_instance', dynamic(NIC, MAYBE, access))
    for (const asked of [deny, must]) {
      const [found] = (await reportOf(tf, asked)).couldNotEvaluate
      expect(found?.reason).toContain('network_interface block is a dynamic')
      expect(found?.detail).toContain('var.unknown')
    }
    const inner = resource(
      'google_compute_instance',
      written(NIC, maybeAccess) + `${written(NIC, '')}`,
    )
    const [found] = (await reportOf(inner, deny)).couldNotEvaluate
    expect(found?.reason).toMatch(
      /^network_interface\.access_config block is a/,
    )
    const item = resource(
      'google_compute_instance',
      `${NIC} = [{ network = "n" }, var.unknown]`,
    )
    const [open] = (await reportOf(item, deny)).couldNotEvaluate
    expect(open).toMatchObject({
      reason:
        'whether there is a network_interface.access_config block is not known',
      detail: 'var.unknown has no value in the project',
    })
  })

  it.each([
    ['made', dynamic('two', '[1]', written('three', ''))],
    ['written', written('two', written('three', ''))],
  ])('and one that is %s in one that may be may not be', async (_, two) => {
    const asked = cluster().denyBlockPresence('one.two.three' as never)
    const inside = (one: string) =>
      says(resource('aws_ecs_cluster', one), asked)
    expect(await inside(dynamic('one', MAYBE, two))).toBe('unknown')
    expect(await inside(written('one', two))).toBe('violation')
  })
})

describe('what a finding says of a block', () => {
  const asked = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'enabled')
  const good = written('setting', 'value = "enabled"')
  const bad = written('setting', 'value = "disabled"')
  const not = written('setting', 'name = "x"')
  const each = (forEach: string, value = 'setting.value') =>
    dynamic('setting', forEach, `value = ${value}`)
  const finding = async (...blocks: string[]) => {
    const r = await reportOf(
      resource('aws_ecs_cluster', blocks.join('')),
      asked,
    )
    return r.violations[0]?.detail ?? r.couldNotEvaluate[0]
  }
  const WRONG = 'setting.value must equal "enabled"'

  it.each<[string, string, string[]]>([
    ['', 'it is the only one', [bad]],
    ['', 'there is none', []],
    [' (in the 1st of 2 setting blocks)', 'the first', [bad, good]],
    [' (in the 2nd of 2 setting blocks)', 'the second', [good, bad]],
    [' (in the 3rd of 3 setting blocks)', 'the third', [good, good, bad]],
    [
      ' (in the 11th of 12 setting blocks)',
      'the eleventh',
      [...Array<string>(10).fill(good), bad, good],
    ],
    [
      ' (left out in the 2nd of 2 setting blocks)',
      'one that leaves it out',
      [good, not],
    ],
    [
      ' (in the 2nd of 2 setting blocks)',
      'an element',
      [each('["enabled", "disabled"]')],
    ],
    [
      ' (in the 2nd of 2 setting blocks)',
      'an element of a map, which Terraform takes by its key',
      [each('var.on ? { b = "disabled", a = "enabled" } : {}')],
    ],
    [
      ' (in the 1st of 2 setting blocks)',
      'the same, with numbers for keys',
      [each('{ 9 = "enabled", 10 = "disabled" }')],
    ],
    [
      ' (in the written setting block)',
      'the written one',
      [bad, each('["enabled", "enabled"]')],
    ],
    [
      ' (in the 1st of 2 dynamic setting blocks)',
      'one of the dynamic ones',
      [good, each('["disabled", "enabled"]')],
    ],
    [
      ' (in the 2nd of 2 written setting blocks)',
      'one of the written ones, beside one that may not be there',
      [good, bad, each(MAYBE, '"enabled"')],
    ],
    [
      ' (in one of the setting blocks)',
      'the one that is there',
      [each('["disabled"]'), each(MAYBE, '"enabled"')],
    ],
  ])('says "%s": %s', async (where, _, blocks) => {
    expect(await finding(...blocks)).toBe(`${WRONG}${where}`)
  })

  it('names the blocks round it', async () => {
    const ip = (value: string) =>
      written('ip_configuration', `ipv4_enabled = ${value}`)
    const inside = async (...settings: string[]) => {
      const r = await reportOf(
        resource(
          'google_sql_database_instance',
          settings.map((s) => written('settings', s)).join(''),
        ),
        rule()
          .resource(GcpResource.SqlDatabaseInstance)
          .mustBeFalse(GcpAttribute.Ipv4Enabled),
      )
      return r.violations[0]?.detail
    }
    const FLAG = 'must be false: settings.ip_configuration.ipv4_enabled'
    expect(await inside(ip('false'), ip('false') + ip('true'))).toBe(
      `${FLAG} (in the 2nd of 2 settings.ip_configuration blocks in the 2nd of 2 settings blocks)`,
    )
    expect(await inside(ip('false'), 'tier = "t"')).toBe(
      `${FLAG} (left out in the 2nd of 2 settings blocks)`,
    )
    expect(await inside(ip('false') + ip('true'))).toBe(
      `${FLAG} (in the 2nd of 2 settings.ip_configuration blocks)`,
    )
  })

  const WITH_UNKNOWN =
    'an expression that pluvian does not work out, with var.unknown'

  it('says why it is not known whether there is one', async () => {
    expect(await finding(each('var.unknown ? [1] : []', '"enabled"'))).toEqual(
      expect.objectContaining({
        reason:
          'setting block is a dynamic block with an unresolvable for_each — presence unknown',
        detail: WITH_UNKNOWN,
      }),
    )
    // The ones that make a difference, not the one that is as it should be.
    expect(
      await finding(
        good,
        each('var.secret ? [1] : []', '"enabled"'),
        each('var.unknown ? [1] : []', '"disabled"'),
      ),
    ).toEqual(expect.objectContaining({ detail: WITH_UNKNOWN }))
    // All of those.
    expect(
      await finding(
        good,
        each('var.secret ? [1] : []', '"disabled"'),
        each('var.unknown ? [1] : []', '"disabled"'),
      ),
    ).toEqual(
      expect.objectContaining({
        detail: `an expression that pluvian does not work out, with var.secret; ${WITH_UNKNOWN}`,
      }),
    )
  })

  it('says why a value in one of them is not known', async () => {
    expect(
      await finding(good, written('setting', 'value = var.unknown')),
    ).toEqual(
      expect.objectContaining({
        reason: 'setting.value is an unresolved reference',
        detail: 'var.unknown has no value in the project',
      }),
    )
  })
})

describe('a secret in the environment of a function', () => {
  const asked = rule()
    .resource(AwsResource.LambdaFunction)
    .denyPlaintextEnvSecrets()
  const verdict = (...blocks: string[]) =>
    says(resource('aws_lambda_function', blocks.join('')), asked)
  const variables = (value: string) => `variables = { DB_PASSWORD = ${value} }`
  const SECRET = variables('"hunter2"')
  const SAFE = variables('var.secret')

  it('is found in each block, there or not', async () => {
    const d = (forEach: string, content: string) =>
      dynamic('environment', forEach, content)
    expect(await verdict(written('environment', SECRET))).toBe('violation')
    expect(await verdict(d('[1]', SECRET))).toBe('violation')
    expect(await verdict(d(MAYBE, SECRET))).toBe('violation')
    expect(await verdict(d('var.on ? [] : [1]', SECRET))).toBe('violation')
    expect(await verdict(written('environment', SAFE), d('[1]', SECRET))).toBe(
      'violation',
    )
    expect(
      await verdict(
        written('environment', SAFE),
        written('environment', SECRET),
      ),
    ).toBe('violation')
    expect(await verdict(d('[1]', SAFE), d(MAYBE, SAFE))).toBe('pass')
  })

  it('is found in the element that a block is made of', async () => {
    const made = (element: string) =>
      dynamic(
        'environment',
        `[{ v = { A = "a" } }, ${element}]`,
        'variables = environment.value.v',
      )
    expect(await verdict(made('{ v = { DB_PASSWORD = "hunter2" } }'))).toBe(
      'violation',
    )
    expect(await verdict(made('{ v = { DB_PASSWORD = var.secret } }'))).toBe(
      'pass',
    )
  })

  describe('in a map that the call of a module gives', () => {
    /** What the rule says in a module, which has another `u` than its caller. */
    const inModule = (
      env: string,
      forEach: string,
      map: string,
      other = 'null',
    ) =>
      reportOf(
        `variable "u" {}
        resource "aws_s3_bucket" "b" {}
        module "m" {
          source = "./m"
          env    = ${env}
          other  = ${other}
        }`,
        asked,
        {
          'm/main.tf': `variable "env" { default = null }
            variable "other" {}
            variable "u" { default = "a" }
            ${resource(
              'aws_lambda_function',
              dynamic('environment', forEach, `variables = ${map}`),
            )}`,
        },
      )
    const CHOSEN = 'var.env != null ? [var.env] : []'

    it.each([
      'aws_s3_bucket.b.id',
      'upper(var.u)',
      '"${var.u}-x"',
      '[var.u]',
      '{ A = var.u }',
    ])('is found beside what is not worked out: %s', async (other) => {
      const env = `{ DB_PASSWORD = "hunter2", OTHER = ${other} }`
      for (const [given, map] of [
        [env, 'environment.value'],
        [`{ v = ${env} }`, 'environment.value.v'],
        [
          `{ v = ${other} }`,
          '{ DB_PASSWORD = "hunter2", OTHER = environment.value.v }',
        ],
        [
          `{ v = "hunter2", w = ${other} }`,
          '{ DB_PASSWORD = environment.value.v, OTHER = environment.value.w }',
        ],
        // The block writes the other one itself.
        [
          '{ v = "hunter2" }',
          '{ DB_PASSWORD = environment.value.v, OTHER = var.other }',
        ],
      ] as const) {
        const { violations } = await inModule(given, CHOSEN, map, other)
        expect([map, violations.length]).toEqual([map, 1])
      }
    })

    it('is no value that is not worked out', async () => {
      for (const value of ['aws_s3_bucket.b.id', 'var.u', 'upper(var.u)']) {
        const env = `{ DB_PASSWORD = ${value}, OTHER = "x" }`
        const { violations } = await inModule(env, CHOSEN, 'environment.value')
        expect([value, violations]).toEqual([value, []])
      }
    })

    it('is said by the name that the map has', async () => {
      const env = '{ "${upper(var.u)}_PASSWORD" = "hunter2" }'
      const { violations } = await inModule(env, CHOSEN, 'environment.value')
      expect(violations[0]?.detail).toContain(
        'environment variable "${upper(var.u)}_PASSWORD"',
      )
    })
  })

  describe('is not what a reference gives', () => {
    const KNOWN = 'var.env == null ? [] : [var.env]'
    /** A block in a module, over `forEach`, with `map` as its variables. */
    const over = (forEach: string, map: string, more = '') =>
      `variable "env" { default = null }
      variable "stage" { default = null }
      ${resource(
        'aws_lambda_function',
        more + dynamic('environment', forEach, `variables = ${map}`),
      )}`
    const call = (args: string, source = './m') =>
      `module "m" {\n  source = "${source}"\n  ${args}\n}\n`

    /** What the root writes with the value, and the module. */
    interface Form {
      readonly name: string
      readonly root: (value: string) => string
      readonly module: string
      readonly others?: Record<string, string>
    }
    const FORMS: readonly Form[] = [
      {
        name: 'by a condition',
        root: (value) => call(`env = { v = { DB_PASSWORD = ${value} } }`),
        module: over(KNOWN, 'environment.value.v'),
      },
      {
        name: 'as one value',
        root: (value) => call(`env = { v = ${value} }`),
        module: over(KNOWN, '{ DB_PASSWORD = environment.value.v }'),
      },
      {
        name: 'without a condition',
        root: (value) => call(`env = [{ DB_PASSWORD = ${value} }]`),
        module: over('var.env', 'environment.value'),
      },
      {
        name: 'beside what is not worked out',
        root: (value) =>
          call(`env = { v = ${value} }\n  stage = "\${var.secret}-x"`),
        module: over(
          KNOWN,
          '{ DB_PASSWORD = environment.value.v, STAGE = var.stage }',
        ),
      },
      {
        name: 'by two modules',
        root: (value) =>
          call(`env = { v = { DB_PASSWORD = ${value} } }`, './mid'),
        module: over(KNOWN, 'environment.value.v'),
        others: {
          'mid/main.tf': `variable "env" {}\n${call('env = var.env', '../m')}`,
        },
      },
      {
        name: 'by the `for_each` of the call',
        root: (value) =>
          call(
            `for_each = { a = { DB_PASSWORD = ${value} } }\n  env = each.value`,
          ),
        module: over(KNOWN, 'environment.value'),
      },
      {
        name: 'by the `for_each` of the resource',
        root: (value) => call(`env = { a = [{ DB_PASSWORD = ${value} }] }`),
        module: over('each.value', 'environment.value', 'for_each = var.env\n'),
      },
    ]

    it.each(FORMS)('$name', async ({ root, module, others }) => {
      const answer = (value: string, fallback: string) =>
        says(
          `variable "password" { default = ${fallback} }
          locals {
            same = var.password
          }
          ${root(value)}`,
          asked,
          { 'm/main.tf': module, ...others },
        )
      for (const fallback of ['""', '"hunter2"', 'null'])
        for (const value of ['var.password', 'local.same'])
          expect([fallback, value, await answer(value, fallback)]).toEqual([
            fallback,
            value,
            'pass',
          ])
      expect(await answer('"hunter2"', '""')).toBe('violation')
    })

    it('but a secret beside an empty text is one', async () => {
      const root = call('env = [{ DB_PASSWORD = "", API_KEY = "sk-12345" }]')
      const module = { 'm/main.tf': over('var.env', 'environment.value') }
      expect(await says(root, asked, module)).toBe('violation')
      const none = root.replace('"sk-12345"', '""')
      expect(await says(none, asked, module)).toBe('pass')
    })

    it('nor what a name for a written value gives', async () => {
      // `pw` is the reference: the value is in the file, but not in the environment.
      const local = `locals {\n  pw = "hunter2"\n}\n`
      const env = (pw: string) => `env = [{ DB_PASSWORD = ${pw} }]`
      const module = over('var.env', 'environment.value')
      expect(
        await says(local + call(env('local.pw')), asked, {
          'm/main.tf': module,
        }),
      ).toBe('pass')
      expect(
        await says(call('pw = "hunter2"', './mid'), asked, {
          'mid/main.tf': `variable "pw" {}\n${call(env('var.pw'), '../m')}`,
          'm/main.tf': module,
        }),
      ).toBe('pass')
    })

    it('but a list with a name is written, by a second name too', async () => {
      const module = {
        'm/main.tf': `locals {\n  same = var.env\n}\n${over('local.same', 'environment.value')}`,
      }
      const root = (value: string) =>
        `variable "password" { default = "hunter2" }
        locals {
          list = [{ DB_PASSWORD = ${value} }]
        }
        ${call('env = local.list')}`
      expect(await says(root('"hunter2"'), asked, module)).toBe('violation')
      expect(await says(root('var.password'), asked, module)).toBe('pass')
    })

    it('but a map that is a default is written', async () => {
      const root = (secret: string) =>
        `variable "all" { default = { DB_PASSWORD = ${secret} } }
        ${call('env = { v = var.all }')}`
      const module = { 'm/main.tf': over(KNOWN, 'environment.value.v') }
      expect(await says(root('"hunter2"'), asked, module)).toBe('violation')
      expect(await says(root('null'), asked, module)).toBe('pass')
    })

    it.each([
      [
        'an object that is given whole',
        call('env = var.db'),
        over(KNOWN, '{ DB_PASSWORD = environment.value.password }'),
      ],
      [
        'one in a list, without a condition',
        call('env = [var.db]'),
        over('var.env', '{ DB_PASSWORD = environment.value.password }'),
      ],
      [
        'one by the `for_each` of the call',
        call('for_each = { a = var.db }\n  env = [each.value.password]'),
        over('var.env', '{ DB_PASSWORD = environment.value }'),
      ],
    ])('but an empty text is no secret: %s', async (_, root, module) => {
      const answer = (password: string) =>
        says(
          `variable "db" { default = { user = "app", password = ${password} } }
          ${root}`,
          asked,
          { 'm/main.tf': module },
        )
      expect(await answer('""')).toBe('pass')
      expect(await answer('null')).toBe('pass')
      expect(await answer('"hunter2"')).toBe('violation')
    })
  })

  it('is not the value of a `.tfvars` file', async () => {
    const tf =
      'variable "all" { default = [] }\n' +
      resource(
        'aws_lambda_function',
        dynamic('environment', 'var.all', variables('environment.value')),
      )
    const tfvars = 'all = ["hunter2"]\n'
    expect(await says(tf, asked, { 'terraform.tfvars': tfvars })).toBe('pass')
    expect(await says(tf.replace('[]', '["hunter2"]'), asked)).toBe('violation')
  })

  it('but one in a default that a `.tfvars` file replaces is written, in an instance too', async () => {
    const list = (secret: string) => `[{ DB_PASSWORD = ${secret} }]`
    const all = (secret: string) => `{ a = ${list(secret)} }`
    for (const [forEach, over, value] of [
      ['var.all', 'each.value', all],
      ['{ a = 1 }', 'var.all', list],
    ] as const) {
      const block = dynamic(
        'environment',
        over,
        'variables = environment.value',
      )
      const answer = (secret: string) =>
        says(
          `variable "all" { default = ${value(secret)} }\n` +
            resource('aws_lambda_function', `for_each = ${forEach}\n${block}`),
          asked,
          { 'terraform.tfvars': `all = ${value('"from-file"')}\n` },
        )
      expect([over, await answer('"hunter2"')]).toEqual([over, 'violation'])
      expect([over, await answer('null')]).toEqual([over, 'pass'])
    }
  })
})

describe('a list of blocks that is given as an argument', () => {
  const asked = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'enabled')
  const verdict = (list: string) =>
    says(resource('aws_ecs_cluster', `  setting = ${list}`), asked)

  it('is read block by block, and an item that is a reference is not known', async () => {
    expect(
      await verdict('[{ value = "enabled" }, { value = "enabled" }]'),
    ).toBe('pass')
    expect(await verdict('[{ value = "enabled" }, { value = "off" }]')).toBe(
      'violation',
    )
    expect(await verdict('[{ value = "enabled" }, var.unknown]')).toBe(
      'unknown',
    )
    expect(await verdict('[{ value = "off" }, var.unknown]')).toBe('violation')
  })

  it('can leave the argument out in an item that is a reference', async () => {
    const isSet = cluster().mustBeSet(AwsAttribute.EcsSettingValue)
    const list = (items: string) =>
      says(resource('aws_ecs_cluster', `  setting = [${items}]`), isSet)
    expect(await list('{ value = "a" }, { value = "b" }')).toBe('pass')
    expect(await list('{ value = "a" }, var.unknown')).toBe('unknown')
    expect(await list('{ name = "a" }, var.unknown')).toBe('violation')
    const r = await reportOf(
      resource('aws_ecs_cluster', '  setting = [{ value = "a" }, var.unknown]'),
      isSet,
    )
    expect(r.couldNotEvaluate[0]?.detail).toBe(
      'var.unknown has no value in the project',
    )
  })

  it('passes where no value of that item is denied', async () => {
    const list = '[{ value = "a" }, "x-${var.unknown}"]'
    const denied = cluster().denyValue(AwsAttribute.EcsSettingValue, 'off')
    expect(
      await says(resource('aws_ecs_cluster', `  setting = ${list}`), denied),
    ).toBe('pass')
  })
})

describe('mustBeSet of a list', () => {
  it('is set if there is something in it', async () => {
    const asked = rule()
      .resource(AzureResource.RoleDefinition)
      .mustBeSet(AzureAttribute.RoleActions)
    const role = (...blocks: string[]) =>
      says(resource('azurerm_role_definition', blocks.join('')), asked)
    const listed = written('permissions', 'actions = ["r"]')
    expect(await role(listed)).toBe('pass')
    expect(await role(listed, listed)).toBe('pass')
    expect(await role(listed, written('permissions', 'name = "x"'))).toBe(
      'violation',
    )
    for (const none of ['[]', 'toset([])', 'concat([], [])']) {
      const empty = written('permissions', `actions = ${none}`)
      expect([none, await role(empty)]).toEqual([none, 'violation'])
      expect([none, await role(listed, empty)]).toEqual([none, 'violation'])
    }
  })
})

/** A subnet that the internet can reach. */
const PUBLIC = `
resource "aws_internet_gateway" "g" {}
resource "aws_route_table" "public" {
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.g.id
  }
}
resource "aws_subnet" "s" {}
resource "aws_route_table_association" "s" {
  subnet_id      = aws_subnet.s.id
  route_table_id = aws_route_table.public.id
}
`

/** How many items there are in a value, one at least. */
function itemsIn(value: ArgumentValue): number {
  if (value.kind === 'resolved')
    return value.items.reduce((n, item) => n + itemsIn(item), 1)
  const list = value.kind === 'literal' ? value.value : undefined
  return Array.isArray(list) ? 1 + list.length : 1
}

/** How many blocks and values there are in a block. */
const sizeOf = (block: BlockContent): number =>
  [...block.blocks.values()].flat().reduce(
    (n, inner) => n + 1 + sizeOf(inner),
    [...block.values.values()].reduce((n, v) => n + itemsIn(v), 0),
  )

describe('very many blocks', () => {
  it('are read in one go', async () => {
    const names = Array.from({ length: 5_000 }, () => '"enabled"').join(', ')
    const tf = resource(
      'aws_ecs_cluster',
      dynamic('setting', `[${names}, "disabled"]`, 'value = setting.value'),
    )
    const asked = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'enabled')
    const started = performance.now()
    expect(await says(tf, asked)).toBe('violation')
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('are not all made where lists in lists give them', async () => {
    const list = `[${Array<string>(40).fill('"a"').join(', ')}]`
    const over = (name: string, content: string) =>
      dynamic(name, list, content).trim()
    const tf = (value: string) =>
      resource(
        'aws_ecs_cluster',
        over('one', over('two', over('three', `value = ${value}`))),
      )
    const asked = cluster().denyValue('one.two.three.value' as never, 'b')
    const [read] = await resourcesOf(tf('three.value'))
    expect(sizeOf(read!.nested!)).toBeLessThan(50_100)
    // What is in the others is read as it is written.
    expect(await says(tf('three.value'), asked)).toBe('unknown')
    expect(await says(tf('"b"'), asked)).toBe('violation')
    expect(await says(tf('"a"'), asked)).toBe('pass')
    // An element that is not read may have no value.
    const isSet = cluster().mustBeSet('one.two.three.value' as never)
    expect(await says(tf('three.value'), isSet)).toBe('unknown')
    expect(await says(tf('"a"'), isSet)).toBe('pass')
    // One is written, and 50,000 can be added to it: half of that, as a block counts
    // for two, with its value.
    const setting = cluster().mustBeSet(AwsAttribute.EcsSettingValue)
    const many = async (length: number, value = 'setting.value.v') => {
      const list = Array<string>(length).fill('{ v = null }').join(', ')
      const one = dynamic('setting', `[${list}]`, `value = ${value}`)
      return says(resource('aws_ecs_cluster', one), setting)
    }
    expect(await many(25_001)).toBe('violation')
    expect(await many(25_002)).toBe('unknown')
    expect(await many(25_002, 'var.unknown')).toBe('pass')
    // Not the iterator, but a longer name.
    expect(await many(25_002, 'my-setting.value.v')).toBe('pass')
    // Of a block in it that is not read either, the outer element is not known.
    const long = `[${Array<string>(26_000).fill('"a"').join(', ')}]`
    const inner = dynamic('two', 'local.l', 'value = one.value').trim()
    const nested = resource('aws_ecs_cluster', dynamic('one', 'local.l', inner))
    const inTwo = cluster().mustBeSet('one.two.value' as never)
    expect(await says(`locals {\n  l = ${long}\n}\n${nested}`, inTwo)).toBe(
      'unknown',
    )
  })

  it('are not all made where each element has much in it', async () => {
    const many = `[${Array<string>(9_000).fill('"a"').join(', ')}]`
    const forms = {
      written: (name: string, value: string) =>
        `${name} {\n  value = ${value}\n}`,
      dynamic: (name: string, value: string) =>
        dynamic(name, '["a"]', `value = ${value}`).trim(),
      arguments: (name: string, value: string) => `${name} = ${value}`,
      'a list': (name: string, value: string) =>
        `${name} = [${Array<string>(20).fill(value).join(', ')}]`,
    }
    for (const [form, inner] of Object.entries(forms)) {
      const tf = (value: string) => {
        const names = Array.from({ length: 50 }, (_, at) => `b${at}`)
        const content = names.map((name) => inner(name, value)).join('\n')
        return resource('aws_ecs_cluster', dynamic('one', many, content))
      }
      const [read] = await resourcesOf(tf('"a"'))
      const size = read?.nested ? sizeOf(read.nested) : 0
      expect([form, size < 52_000]).toEqual([form, true])
      const path = form === 'arguments' ? 'one.b0' : 'one.b0.value'
      if (form === 'a list') continue
      const asked = cluster().denyValue(path as never, 'b')
      const say = async (value: string) => [form, await says(tf(value), asked)]
      expect(await say('one.value')).toEqual([form, 'unknown'])
      expect(await say('"b"')).toEqual([form, 'violation'])
      expect(await say('"a"')).toEqual([form, 'pass'])
    }
  })

  it('are not all made where a value is a long list', async () => {
    const big = `locals {\n  big = [${Array<string>(1_000).fill('"a"').join(', ')}]\n}\n`
    const long = `[${Array<string>(4_000).fill('"a"').join(', ')}]`
    const list = `[${Array<string>(100).fill('"a"').join(', ')}]`
    const lists = `[${Array<string>(500).fill(`{ l = ${list} }`).join(', ')}]`
    const names = Array.from({ length: 50 }, (_, at) => `b${at}`)
    const forms = {
      'of a function': dynamic('one', long, 'b0 = concat(local.big, [])'),
      'of a local': dynamic('one', long, 'b0 = local.big'),
      'in a block': dynamic(
        'one',
        long,
        'in {\n b0 = concat(local.big, [])\n}',
      ),
      'in a block of one element': dynamic(
        'one',
        long,
        dynamic('in', '["a"]', 'b0 = concat(local.big, [])').trim(),
      ),
      'of written blocks': written('one', 'b0 = concat(local.big, [])').repeat(
        100,
      ),
      'of blocks of one element': dynamic(
        'one',
        '["a"]',
        'b0 = concat(local.big, [])',
      ).repeat(100),
      'of a written block and one of one element': `${written(
        'one',
        'in {\n b0 = concat(local.big, [])\n}',
      )}${dynamic('one', '["a"]', dynamic('in', long, 'b0 = concat(local.big, [])').trim())}`,
      'in a list': dynamic('one', long, 'b0 = ["a", concat(local.big, [])]'),
      'with nothing in it': dynamic(
        'one',
        list,
        dynamic(
          'two',
          list,
          names.map((name) => `${name} = concat([], [])`).join('\n'),
        ).trim(),
      ),
      'of the element': dynamic(
        'one',
        lists,
        names.map((name) => `${name} = one.value.l`).join('\n'),
      ),
    }
    for (const [form, block] of Object.entries(forms)) {
      const [read] = await resourcesOf(big + resource('aws_ecs_cluster', block))
      const size = read?.nested ? sizeOf(read.nested) : 0
      expect([form, size < 60_000]).toEqual([form, true])
    }
    // Those of a list that is written in it count too.
    const items = `[${Array<string>(20).fill('one.value').join(', ')}]`
    const many = `[${Array<string>(9_000).fill('"a"').join(', ')}]`
    const items20 = resource(
      'aws_ecs_cluster',
      dynamic('one', many, `b0 = ${items}`),
    )
    const [read] = await resourcesOf(items20)
    expect(read?.nested).toBeUndefined()
    // A list that is not read can have anything in it.
    const asked = (item: string) =>
      says(
        big + resource('aws_ecs_cluster', forms['of a function']),
        cluster().listMustInclude('one.b0' as never, item),
      )
    expect(await asked('a')).toBe('pass')
    expect(await asked('b')).toBe('unknown')
    // What does not go by the element is read as it is written.
    const bad = forms['of the element'].replace('b0 =', 'bad = "b"\nb0 =')
    const denied = cluster().denyValue('one.bad' as never, 'b')
    expect(await says(resource('aws_ecs_cluster', bad), denied)).toBe(
      'violation',
    )
    // One block is no more than a written one, whatever the others have made.
    const more = dynamic('setting', '["ok"]', 'value = setting.value')
    const all = resource('aws_ecs_cluster', forms['of a function'] + more)
    const equal = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'ok')
    expect(await says(big + all, equal)).toBe('pass')
  })

  it('have one text for a list or a map that a local names', async () => {
    const items = Array.from({ length: 1_000 }, (_, n) => `k${n} = 1`)
    const tf = `locals {\n  big = { ${items.join(', ')} }\n}\n${resource(
      'aws_ecs_cluster',
      dynamic('setting', '[1, 2, 3]', 'value = local.big'),
    )}`
    const texts = vi.spyOn(JSON, 'stringify')
    await resourcesOf(tf)
    const ofBig = texts.mock.calls.filter(([v]) =>
      Object.hasOwn(Object(v) as object, 'k999'),
    )
    texts.mockRestore()
    expect(ofBig).toHaveLength(1)
  })

  it('say that they are too many', async () => {
    const list = (length: number) =>
      `[${Array<string>(length).fill('"a"').join(', ')}]`
    const lists = `locals {\n  few  = ${list(100)}\n  many = ${list(30_000)}\n}\n`
    const said = async (forEach: string, value: string, asks: RuleBuilder) => {
      const block = dynamic('setting', forEach, `value = ${value}`)
      const tf = lists + resource('aws_ecs_cluster', block)
      return (await reportOf(tf, asks)).couldNotEvaluate[0]?.detail
    }
    const equal = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'a')
    const include = cluster().listMustInclude(AwsAttribute.EcsSettingValue, 'b')
    const why =
      'the blocks of the resource have more in them than pluvian reads'
    expect(await said('local.many', 'setting.value', equal)).toContain(why)
    expect(
      await said('local.few', 'concat(local.many, [])', include),
    ).toContain(why)
  })

  it('are not counted where a long list is in the file as often', async () => {
    const list = `[${Array<string>(50_002).fill('"a"').join(', ')}]`
    const long = `locals {\n  big = ${list}\n}\n`
    const value = 'value = concat(local.big, [])'
    const forms = {
      written: `setting {\n  ${value}\n}`,
      'of one element': dynamic('setting', '["a"]', value),
      // What is written in the file is there, however long it is.
      'written out in the second block':
        written('setting', 'value = ["a"]') +
        written('setting', `value = ${list}`),
    }
    const asked = cluster().listMustInclude(AwsAttribute.EcsSettingValue, 'b')
    for (const [form, block] of Object.entries(forms))
      expect([
        form,
        await says(long + resource('aws_ecs_cluster', block), asked),
      ]).toEqual([form, 'violation'])
  })

  it('are counted with the one that may be there', async () => {
    // Four of them add 39,000 to what is written, and the fifth 13,000.
    const names = Array.from({ length: 13_000 }, (_, at) => `a${at} = 1`)
    const type =
      'object({ a = optional(string), b = string, c = string, d = string, e = string })'
    const tf = `variable "o" {\n  type = ${type}\n  default = { b = "x", c = "x", d = "x", e = "x" }\n}\n${resource(
      'aws_ecs_cluster',
      dynamic('one', 'var.o', names.join('\n')) +
        dynamic('setting', '["ok"]', 'value = setting.value'),
    )}`
    const [read] = await resourcesOf(tf)
    // One block of each, as they are written.
    expect(read?.nested).toBeUndefined()
    const equal = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'ok')
    expect(await says(tf, equal)).toBe('pass')
  })

  it('may have a reference in one that is not read', async () => {
    const asked = rule()
      .resource(AwsResource.Lb)
      .denyIfReachable(AwsResource.InternetGateway)
    const over = (length: number) => {
      const others = Array<string>(length - 1)
        .fill('"subnet-1"')
        .join(', ')
      return says(
        PUBLIC +
          resource(
            'aws_lb',
            dynamic(
              'subnet_mapping',
              `[${others}, aws_subnet.s.id]`,
              'subnet_id = subnet_mapping.value',
            ),
          ),
        asked,
      )
    }
    expect(await over(25_001)).toBe('violation')
    expect(await over(25_002)).toBe('unknown')
  })

  it('keep what is written beside a list that is not read', async () => {
    const long = Array<string>(60_000).fill('"a"').join(', ')
    const locals = `locals {\n  big = [${long}]\n  s   = aws_subnet.s.id\n  all = [${long}, aws_subnet.s.id]\n}\n`
    const answers = {
      '[aws_subnet.s.id, concat(local.big, [])]': 'violation',
      '[local.s, concat(local.big, [])]': 'violation',
      '[[aws_subnet.s.id], concat(local.big, [])]': 'violation',
      // What is written in the function is found in its text.
      'concat(local.big, [aws_subnet.s.id])': 'violation',
      '[concat(local.big, [aws_subnet.s.id])]': 'violation',
      // What a local has in it is not read, and not lost.
      'concat(local.all, [])': 'unknown',
      '[concat(local.all, [])]': 'unknown',
    }
    const values = Object.keys(answers)
    const twice = (type: string, block: string, name: string, value: string) =>
      resource(
        type,
        written(block, `${name} = concat(local.big, [])`) +
          written(block, `${name} = ${value}`),
      )
    const balancers = values.map((value, at) =>
      twice('aws_lb', 'subnet_mapping', 'subnet_id', value).replace(
        '"a" {',
        `"a${at}" {`,
      ),
    )
    const beside = '["b", concat(local.big, [])]'
    const resources = await resourcesOf(
      PUBLIC +
        locals +
        balancers.join('') +
        twice('aws_ecs_cluster', 'setting', 'value', beside),
    )
    const answersOf = (asked: RuleBuilder) => {
      const rules = loadSpec([asked.message('m')])
      if (!rules.ok) throw new Error(JSON.stringify(rules.error))
      const { violations, couldNotEvaluate } = evaluate(rules.value, resources)
      return Object.fromEntries([
        ...violations.map((v) => [v.resource, 'violation']),
        ...couldNotEvaluate.map((c) => [c.resource, 'unknown']),
      ]) as Record<string, string>
    }
    const reached = answersOf(
      rule()
        .resource(AwsResource.Lb)
        .denyIfReachable(AwsResource.InternetGateway),
    )
    expect(
      Object.fromEntries(values.map((v, at) => [v, reached[`aws_lb.a${at}`]])),
    ).toEqual(answers)
    const value = AwsAttribute.EcsSettingValue
    expect(answersOf(cluster().listContains(value, 'b'))).toEqual({
      'aws_ecs_cluster.a': 'violation',
    })
    expect(answersOf(cluster().listMustInclude(value, 'c'))).toEqual({
      'aws_ecs_cluster.a': 'unknown',
    })
  })

  it('are not made to be thrown away', async () => {
    const list = `[${Array<string>(4_000).fill('"a"').join(', ')}]`
    const over = (name: string, content: string) =>
      dynamic(name, 'local.l', content).trim()
    const tf = `locals {\n  l = ${list}\n}\n${resource(
      'aws_ecs_cluster',
      over('one', over('two', over('three', 'value = three.value'))),
    )}`
    const started = performance.now()
    await resourcesOf(tf)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('a `dynamic` block over an object', () => {
  const typed = (type: string, value: string) =>
    `variable "o" {\n  type = ${type}\n  default = ${value}\n}\nlocals {\n  o = var.o\n}\n`
  const OPTIONAL = 'object({ a = optional(string, "bad"), b = string })'
  const denied = cluster().denyValue(AwsAttribute.EcsSettingValue, 'bad')
  const wanted = cluster().mustBeOneOf(
    AwsAttribute.EcsSettingValue,
    'bad',
    'ok',
  )
  const over = (forEach: string) =>
    resource(
      'aws_ecs_cluster',
      dynamic('setting', forEach, 'value = setting.value'),
    )
  const FORMS = ['var.o', 'local.o', 'var.on ? var.o : {}']
  const said = (type: string, value: string, asked: RuleBuilder) =>
    Promise.all(
      FORMS.map((forEach) => says(typed(type, value) + over(forEach), asked)),
    )
  const each = (is: Verdict) => FORMS.map(() => is)

  it('can have a default where an attribute is `null`', async () => {
    const value = '{ a = null, b = "ok" }'
    expect(await said(OPTIONAL, value, denied)).toEqual(each('unknown'))
    expect(await said(OPTIONAL, value, wanted)).toEqual(each('unknown'))
  })

  it('can have one more, where an attribute is left out', async () => {
    expect(await said(OPTIONAL, '{ b = "ok" }', denied)).toEqual(
      each('unknown'),
    )
    expect(await said(OPTIONAL, '{ b = "ok" }', wanted)).toEqual(
      each('unknown'),
    )
    // Of the one that is there it is known.
    expect(await said(OPTIONAL, '{ b = "bad" }', denied)).toEqual(
      each('violation'),
    )
    expect(await said(OPTIONAL, '{ b = "x" }', wanted)).toEqual(
      each('violation'),
    )
  })

  it('has no other where no attribute is optional', async () => {
    for (const type of ['object({ b = string })', 'map(string)', 'any'])
      expect(await said(type, '{ b = "ok" }', denied)).toEqual(each('pass'))
    const listed = 'list(object({ a = optional(string), b = string }))'
    const of = resource(
      'aws_ecs_cluster',
      dynamic('setting', 'var.o', 'value = setting.value.b'),
    )
    expect(await says(typed(listed, '[{ b = "ok" }]') + of, denied)).toBe(
      'pass',
    )
    // And not where none of them is left out.
    expect(await said(OPTIONAL, '{ a = "x", b = "ok" }', denied)).toEqual(
      each('pass'),
    )
  })

  it('has no other where a map is written, with a part of it', async () => {
    const written = '{ x = { v = "ok", of = var.o.b } }'
    const locals = `variable "yes" {\n  default = true\n}\nlocals {\n  map = ${written}\n  same = local.map\n}\n`
    for (const forEach of [
      written,
      'local.map',
      'local.same',
      'var.yes ? local.map : {}',
    ]) {
      const tf =
        typed(OPTIONAL, '{ b = "ok" }') +
        locals +
        resource(
          'aws_ecs_cluster',
          dynamic('setting', forEach, 'value = setting.value.v'),
        )
      expect([forEach, await says(tf, denied)]).toEqual([forEach, 'pass'])
    }
  })

  it('can be a redirect, where the type of an action is left out', async () => {
    const listener = (forEach: string, type: string) =>
      resource(
        'aws_lb_listener',
        `port = 80\n  protocol = "HTTP"\n${dynamic('default_action', forEach, `type = ${type}`)}`,
      )
    const asked = rule()
      .resource(AwsResource.LbListener)
      .denyPlaintextListener()
    const type = (attribute: string) =>
      `object({ a = optional(string, "redirect"), b = ${attribute} })`
    for (const forEach of FORMS)
      expect(
        await says(
          typed(type('string'), '{ b = "redirect" }') +
            listener(forEach, 'default_action.value'),
          asked,
        ),
      ).toBe('unknown')
    const inList = typed(`list(${type('string')})`, '[{ b = "x" }]')
    expect(
      await says(inList + listener('var.o', 'default_action.value.a'), asked),
    ).toBe('unknown')
    const other = typed(type('string'), '{ b = "forward" }')
    expect(
      await says(other + listener('var.o', 'default_action.value'), asked),
    ).toBe('violation')
  })

  it('can be a redirect, where the type of an action is null', async () => {
    // Terraform asks for a type, and takes a `null` only where a default replaces it.
    const listener = (action: string) =>
      typed(
        'map(object({ a = optional(string, "redirect"), b = string }))',
        '{ x = { a = null, b = "redirect" } }',
      ) +
      resource(
        'aws_lb_listener',
        `for_each = var.o\n  port = 80\n  protocol = "HTTP"\n${action}`,
      )
    const asked = rule()
      .resource(AwsResource.LbListener)
      .denyPlaintextListener()
    const both = '[each.value.a, each.value.b]'
    for (const action of [
      written('default_action', 'type = each.value.a'),
      dynamic('default_action', both, 'type = default_action.value'),
    ])
      expect(await says(listener(action), asked)).toBe('unknown')
  })

  it('can have one more in a module that it is given to', async () => {
    const inModule = async (type: string, given = 'var.o', forEach = 'var.o') =>
      says(
        typed(OPTIONAL, '{ b = "ok" }') +
          `module "m" {\n  source = "./m"\n  o = ${given}\n}\n`,
        denied,
        {
          'm/main.tf': `variable "on" {\n  default = true\n}\nvariable "o" {\n  type = ${type}\n}\n${over(forEach)}`,
        },
      )
    // Also where the type of the module has another one that can be left out.
    const others = [
      'object({ a = string, b = string })',
      'object({ a = string, b = optional(string) })',
      'object({ a = string, b = string, c = optional(object({ d = optional(string) }), {}) })',
    ]
    for (const type of ['map(string)', 'any', ...others, OPTIONAL])
      for (const forEach of ['var.o', '(var.o)', 'var.on ? var.o : {}'])
        for (const given of ['var.o', 'local.o', 'merge(var.o, {})'])
          expect([type, given, await inModule(type, given, forEach)]).toEqual([
            type,
            given,
            'unknown',
          ])
    expect(await inModule('map(string)', '{ b = "ok" }')).toBe('pass')
    expect(await inModule('any', '{ b = "ok", c = var.on }')).toBe('pass')
    expect(await inModule(OPTIONAL, '{ b = "ok" }')).toBe('unknown')
  })

  it('is asked of each attribute that can be left out', async () => {
    const two =
      'object({ a = optional(string), c = optional(string, "bad"), b = string })'
    expect(await said(two, '{ a = "x", b = "ok" }', denied)).toEqual(
      each('unknown'),
    )
    // Of a list of such objects, how many there are is known.
    const disks = 'list(object({ e = optional(bool) }))'
    const map = '{ a = "x", b = length(var.o) }'
    const set = cluster().mustBeSet(AwsAttribute.EcsSettingValue)
    expect(await says(typed(disks, '[{}]') + over(map), set)).toBe('pass')
  })

  it('can make a block in a module, where nothing is given', async () => {
    const tf = `variable "o" {
  type = object({
    a = optional(object({ x = optional(string) }), {})
    c = optional(string)
  })
  default = {}
}
module "m" {
  source = "./m"
  o      = var.o
}
`
    const m = `variable "o" {
  type = object({
    a = object({ x = optional(string) })
    c = string
  })
}
${resource('aws_ecs_cluster', dynamic('setting', 'var.o', 'value = "enabled"'))}`
    for (const asked of [
      cluster().denyBlockPresence('setting' as never),
      cluster().mustHaveBlock('setting' as never),
      cluster().denyValue(AwsAttribute.EcsSettingValue, 'enabled'),
    ])
      expect(await says(tf, asked, { 'm/main.tf': m })).toBe('unknown')
  })

  it('has no other where a map is written, with a part of it in a text', async () => {
    const set = cluster().mustBeSet(AwsAttribute.EcsSettingValue)
    const maps = `locals {\n  text = { x = "n-\${var.o.b}" }\n  part = { x = var.o.b }\n}\n`
    const verdict = (forEach: string, asked: RuleBuilder) =>
      says(typed(OPTIONAL, '{ b = "ok" }') + maps + over(forEach), asked)
    for (const forEach of ['local.text', '{ x = "n-${var.o.b}" }'])
      expect([forEach, await verdict(forEach, denied)]).toEqual([
        forEach,
        'pass',
      ])
    for (const forEach of ['local.part', '{ x = var.o.b }'])
      expect([forEach, await verdict(forEach, set)]).toEqual([forEach, 'pass'])
    const m = `variable "o" {\n  type = map(string)\n}\n${over('var.o')}`
    const call =
      'module "m" {\n  source = "./m"\n  o = { b = "n-${var.o.b}" }\n}\n'
    expect(
      await says(typed(OPTIONAL, '{ b = "ok" }') + call, denied, {
        'm/main.tf': m,
      }),
    ).toBe('pass')
  })

  it('can have one more where only some of it are objects', async () => {
    const type =
      'object({ a = optional(string, "bad"), b = string, c = object({}) })'
    const tf = `resource "aws_ecs_cluster" "r" {\n  for_each = { i = var.o }\n  ${dynamic('setting', 'each.value', 'value = setting.value')}}\n`
    expect(await says(typed(type, '{ b = "ok", c = {} }') + tf, denied)).toBe(
      'unknown',
    )
  })

  it('can have one more where all that is in it are objects', async () => {
    const object = (more = '') =>
      `object({ a = optional(object({ v = string }), { v = "bad" }), b = object({ v = string })${more} })`
    const all = `variable "all" {\n  type = map(${object()})\n  default = { g = { b = { v = "ok" } } }\n}\nvariable "in" {\n  type = map(object({ o = ${object()} }))\n  default = { g = { o = { b = { v = "ok" } } } }\n}\n`
    const block = (forEach: string) =>
      dynamic('setting', forEach, 'value = setting.value.v')
    for (const forEach of ['each.value', 'var.on ? each.value : {}'])
      expect(
        await says(
          `${all}resource "aws_ecs_cluster" "r" {\n  for_each = var.all\n  ${block(forEach)}}\n`,
          denied,
        ),
      ).toBe('unknown')
    for (const type of ['any', 'map(object({ v = string }))', object()]) {
      const m = `variable "o" {\n  type = ${type}\n}\n${resource('aws_ecs_cluster', block('var.o'))}`
      const call = (each: string, given: string) =>
        `${all}module "m" {\n  source = "./m"\n  for_each = ${each}\n  o = ${given}\n}\n`
      for (const tf of [
        call('var.all', 'each.value'),
        call('var.in', 'each.value.o'),
      ])
        expect([type, await says(tf, denied, { 'm/main.tf': m })]).toEqual([
          type,
          'unknown',
        ])
    }
  })

  it('is asked of the type of each module that gets the object', async () => {
    const wide = 'object({ a = optional(string, "bad"), b = string })'
    const o =
      'variable "o" {\n  type = map(string)\n  default = { b = "ok" }\n}\n'
    const call = (name: string) =>
      `module "${name}" {\n  source = "./${name}"\n  o = var.o\n}\n`
    const m = (type: string, content: string) =>
      `variable "o" {\n  type = ${type}\n}\n${content}`
    const asks = resource(
      'aws_ecs_cluster',
      dynamic('setting', 'var.o', 'value = setting.value'),
    )
    for (const names of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      const tf = o + names.map(call).join('')
      const said = (a: string, b: string) =>
        says(tf, denied, { 'a/main.tf': m(wide, a), 'b/main.tf': m('any', b) })
      expect([names, await said(asks, '')]).toEqual([names, 'unknown'])
      expect([names, await said('', asks)]).toEqual([names, 'pass'])
    }
  })

  it('is not known where the object is too large to be given', async () => {
    const list = Array<string>(10_001).fill('"ok"').join(', ')
    const tf = `variable "o" {
  type = object({ a = optional(string), b = list(string) })
  default = { b = [${list}] }
}
module "m" {
  source = "./m"
  o = var.o
}
`
    const block = dynamic('setting', 'var.o', 'value = setting.value')
    const m = `variable "o" {}\n${resource('aws_ecs_cluster', block)}`
    expect(await says(tf, denied, { 'm/main.tf': m })).toBe('unknown')
  })

  it('is read once for all instances of a module', async () => {
    const all = (length: number, item: (n: number) => string) =>
      Array.from({ length }, (_, n) => item(n)).join(', ')
    const attributes = all(2_000, (n) => `a${n} = optional(string)`)
    const type = `map(object({ ${attributes} }))`
    const m = `variable "o" {
  type    = ${type}
  default = { ${all(10, (n) => `k${n} = {}`)} }
}
variable "v" {}
${resource('aws_ecs_cluster', written('setting', 'value = var.v'))}`
    const tf = `module "m" {
  source   = "./m"
  for_each = { ${all(3_000, (n) => `k${n} = "ok"`)} }
  v        = each.value
}
`
    const started = performance.now()
    expect(await says(tf, denied, { 'm/main.tf': m })).toBe('pass')
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  it('has no other where it is a map of objects', async () => {
    const rules = 'map(object({ a = optional(string, "bad"), b = string }))'
    const groups = `variable "groups" {\n  type = map(object({ rules = ${rules} }))\n  default = { g = { rules = { x = { b = "ok" } } } }\n}\nvariable "all" {\n  type = map(${rules})\n  default = { g = { x = { b = "ok" } } }\n}\n`
    const block = (forEach: string) =>
      dynamic('setting', forEach, 'value = setting.value.b')
    const inEach = (all: string, forEach: string) =>
      `${groups}resource "aws_ecs_cluster" "r" {\n  for_each = ${all}\n  ${block(forEach)}}\n`
    for (const forEach of ['each.value', 'var.on ? each.value : {}'])
      expect([forEach, await says(inEach('var.all', forEach), denied)]).toEqual(
        [forEach, 'pass'],
      )
    for (const type of [rules, 'any']) {
      const m = `variable "rules" {\n  type = ${type}\n}\n${resource('aws_ecs_cluster', block('var.rules'))}`
      const call = (all: string, given: string) =>
        `${groups}module "m" {\n  source = "./m"\n  for_each = ${all}\n  rules = ${given}\n}\n`
      for (const tf of [
        call('var.all', 'each.value'),
        call('var.groups', 'each.value.rules'),
      ])
        expect([type, await says(tf, denied, { 'm/main.tf': m })]).toEqual([
          type,
          'pass',
        ])
    }
  })

  it('is told apart from the others where a call gives them', async () => {
    const tf = `resource "aws_eip" "e" {}
module "m" {
  source = "./m"
  o      = { b = aws_eip.e.id }
}
`
    const mapping = dynamic(
      'subnet_mapping',
      'var.o',
      'subnet_id = aws_subnet.s.id\n    allocation_id = subnet_mapping.value',
    )
    const m = `${PUBLIC}variable "o" {
  type = object({ a = optional(string), b = string })
}
${resource('aws_lb', mapping)}`
    const asked = rule()
      .resource(AwsResource.Lb)
      .denyIfReachable(AwsResource.InternetGateway)
    expect(await says(tf, asked, { 'm/main.tf': m })).toBe('violation')
  })

  it('can open a port with one that is left out', async () => {
    const ssh = rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH)
    const group = (forEach: string) =>
      resource(
        'aws_security_group',
        dynamic(
          'ingress',
          forEach,
          'from_port = 22\n to_port = 22\n protocol = "tcp"\n cidr_blocks = [ingress.value]',
        ),
      )
    for (const forEach of FORMS) {
      const verdict = (value: string) =>
        says(typed(OPTIONAL, value) + group(forEach), ssh)
      expect(await verdict('{ b = "10.0.0.0/8" }')).toBe('unknown')
      expect(await verdict('{ b = "0.0.0.0/0" }')).toBe('violation')
    }
  })
})

describe('a `null` in an element', () => {
  const asked = {
    'mustBeTrue is not known': rule()
      .resource(AwsResource.Instance)
      .mustBeTrue(AwsAttribute.RootBlockDeviceEncrypted),
    'denyWhenTrue is not known': rule()
      .resource(AwsResource.Instance)
      .denyWhenTrue(AwsAttribute.RootBlockDeviceEncrypted),
    'mustBeSet is not known': rule()
      .resource(AwsResource.Instance)
      .mustBeSet(AwsAttribute.RootBlockDeviceEncrypted),
    'denyLiteral is not known': rule()
      .resource(AwsResource.Instance)
      .denyLiteral(AwsAttribute.RootBlockDeviceEncrypted),
  }
  const disks = (type: string, value = '[{ e = null }]') =>
    `variable "disks" {\n  type = list(object({ e = ${type} }))\n  default = ${value}\n}\n`
  const machine = (forEach: string) =>
    resource(
      'aws_instance',
      dynamic(
        'root_block_device',
        forEach,
        'encrypted = root_block_device.value.e',
      ),
    )
  const DEFAULT = 'optional(bool, true)'

  it('is left out where it is written, with a part of a variable', async () => {
    const locals = `locals {
  map  = { x = { e = null, of = var.disks } }
  list = [{ e = null, of = var.disks }]
  same = local.list
}
`
    const asks = asked['mustBeTrue is not known']
    for (const forEach of ['local.map', 'local.list', 'local.same'])
      expect([
        forEach,
        await says(disks(DEFAULT) + locals + machine(forEach), asks),
      ]).toEqual([forEach, 'violation'])
  })

  it.each(Object.entries(asked))(
    'can have the default of its type: %s',
    async (_, asks) => {
      for (const forEach of [
        'var.disks',
        'var.on ? var.disks : []',
        'concat(var.disks, [])',
        'local.disks',
      ]) {
        const tf = `locals {\n  disks = var.disks\n}\n${machine(forEach)}`
        expect([forEach, await says(disks(DEFAULT) + tf, asks)]).toEqual([
          forEach,
          'unknown',
        ])
      }
      const inFile = { 'terraform.tfvars': 'disks = [{ e = null }]\n' }
      const tf = disks(DEFAULT, '[]') + machine('var.disks')
      expect(await says(tf, asks, inFile)).toBe('unknown')
      const inModule = {
        'm/main.tf': disks(DEFAULT, '[]') + machine('var.disks'),
      }
      const call =
        'module "m" {\n  source = "./m"\n  disks = [{ e = null }]\n}\n'
      expect(await says(call, asks, inModule)).toBe('unknown')
      // A module that says nothing of the type gets the default from the caller.
      const given = 'module "m" {\n  source = "./m"\n  disks = var.disks\n}\n'
      const untyped = {
        'm/main.tf': `variable "disks" {}\n${machine('var.disks')}`,
      }
      expect(await says(disks(DEFAULT) + given, asks, untyped)).toBe('unknown')
      expect(await says(disks('bool') + given, asks, untyped)).not.toBe(
        'unknown',
      )
      // Also where the call gives it beside another value.
      const disk = (name: string, type: string, e: string) =>
        `variable "${name}" {\n  type = object({ e = ${type} })\n  default = { e = ${e} }\n}\n`
      const both = `${disk('d', DEFAULT, 'null')}${disk('p', 'bool', 'null')}`
      for (const value of ['[var.d, var.p]', '[var.p, var.d]'])
        expect(
          await says(both + given.replace('var.disks', value), asks, untyped),
        ).toBe('unknown')
    },
  )

  it('is judged beside the others', async () => {
    const two = '[{ e = true }, { e = null }]'
    const asks = asked['mustBeTrue is not known']
    const said = (value: string) =>
      says(disks(DEFAULT, value) + machine('var.disks'), asks)
    expect(await said(two)).toBe('unknown')
    expect(await said('[{ e = null }, { e = true }]')).toBe('unknown')
    expect(await said('[{ e = null }, { e = false }]')).toBe('violation')
  })

  it('is like an attribute that the element leaves out', async () => {
    const said = (value: string, two: string) =>
      Promise.all(
        [value, two].map((v) =>
          says(
            disks(DEFAULT, v) + machine('var.disks'),
            asked['mustBeSet is not known'],
          ),
        ),
      )
    const UNKNOWN = ['unknown', 'unknown']
    expect(await said('[{}]', '[{}, { e = true }]')).toEqual(UNKNOWN)
    expect(await said('[{ e = null }]', '[{ e = true }, {}]')).toEqual(UNKNOWN)
    expect(
      await said('[{ e = true }]', '[{ e = true }, { e = false }]'),
    ).toEqual(['pass', 'pass'])
  })

  it('says so', async () => {
    const said = async (asks: RuleBuilder) => {
      const tf = disks(DEFAULT) + machine('var.disks')
      const [found] = (await reportOf(tf, asks)).couldNotEvaluate
      return [found?.reason, found?.detail]
    }
    expect(await said(asked['mustBeSet is not known'])).toEqual([
      'root_block_device.encrypted is an unresolved reference',
      'pluvian knows no value for it in the for_each',
    ])
    expect(await said(asked['mustBeTrue is not known'])).toEqual([
      'attribute is an unresolved reference',
      'root_block_device.encrypted: pluvian knows no value for it in the for_each',
    ])
  })

  it('is left out if its type has no default', async () => {
    const asks = asked['mustBeTrue is not known']
    for (const tf of [
      disks('bool') + machine('var.disks'),
      machine('[{ e = null }]'),
      `locals {\n  disks = [{ e = null }]\n}\n${machine('local.disks')}`,
      `${disks(DEFAULT)}${machine('[{ e = null }]')}`,
      `${disks(DEFAULT)}${machine('[{ e = null, of = var.disks }]')}`,
    ])
      expect([tf, await says(tf, asks)]).toEqual([tf, 'violation'])
  })
})

describe('an element with an odd key', () => {
  const group = (forEach: string) =>
    resource(
      'aws_security_group',
      dynamic(
        'ingress',
        forEach,
        'from_port = 22\n to_port = 22\n protocol = "tcp"\n cidr_blocks = ["0.0.0.0/0"]',
      ),
    )
  const setting = (forEach: string) =>
    resource('aws_ecs_cluster', dynamic('setting', forEach, 'value = "off"'))

  it.each([
    'var.on ? { "__proto__" = 1 } : {}',
    'var.on ? { __proto__ = 1 } : {}',
    '({ "__proto__" = 1 })',
    'var.on ? { a = 1, "__proto__" = 2 } : {}',
    'var.on ? { constructor = 1 } : {}',
  ])('is an element: %s', async (forEach) => {
    const ssh = rule().resource(AwsResource.SecurityGroup)
    expect(await says(group(forEach), ssh.denyIngress(Port.SSH))).toBe(
      'violation',
    )
    const off = cluster().denyValue(AwsAttribute.EcsSettingValue, 'off')
    expect(await says(setting(forEach), off)).toBe('violation')
  })
})

describe('a list that a condition chooses', () => {
  it('makes a block, also of an element that is not known', async () => {
    const asked = cluster().mustEqual(AwsAttribute.EcsSettingValue, 'enabled')
    const one = (value: string) =>
      dynamic('setting', 'var.on ? [var.unknown] : []', `value = ${value}`)
    const verdict = (value: string) =>
      says(resource('aws_ecs_cluster', one(value)), asked)
    expect(await verdict('"enabled"')).toBe('pass')
    expect(await verdict('"off"')).toBe('violation')
    expect(await verdict('setting.value')).toBe('unknown')
    // Nor is it known what is in this one, but there is something.
    const list = 'var.on ? [{ x = keys(var.unknown) }] : []'
    const block = dynamic('setting', list, 'value = "enabled"')
    expect(await says(resource('aws_ecs_cluster', block), asked)).toBe('pass')
  })

  it('has no value that goes by names of the caller of a module', async () => {
    const found = async (forEach: string) =>
      (
        await reportOf(
          `module "m" {
            source = "./m"
            rules  = [{ port = 22, from = var.unknown ? "0.0.0.0/0" : "10.0.0.0/8" }]
          }`,
          rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH),
          {
            'm/main.tf': `variable "on" { default = true }
              variable "rules" {}
              ${resource(
                'aws_security_group',
                dynamic(
                  'ingress',
                  forEach,
                  `from_port   = ingress.value.port
                  to_port     = ingress.value.port
                  protocol    = "tcp"
                  cidr_blocks = [ingress.value.from]`,
                ),
              )}`,
          },
        )
      ).couldNotEvaluate[0]?.detail
    expect(await found('var.rules')).toContain(
      'an expression that pluvian does not work out',
    )
    // The module can have an `unknown` too.
    expect(await found('var.on ? var.rules : []')).toBe(
      'the call of this module gives a value that pluvian does not know',
    )
  })

  describe('leaves what is written in the block as it is', () => {
    const CLOSED = '["10.0.0.0/8"]'
    const chosen = (list: string) =>
      [list, `toset(${list})`, 'local.l'].map((l) => `var.on ? ${l} : []`)
    const OPEN = 'var.open ? "0.0.0.0/0" : "10.0.0.0/8"'
    const BOTH = `[ingress.value, ${OPEN}]`
    /**
     * The answers in a module, for a list in an `ingress` and in a `setting` block. The
     * module has another `k`, `u` and `n` than its caller.
     */
    const inModule = (
      call: { open?: string; list?: string; local?: string },
      forEach: string,
      list: string,
      port = '22',
    ) => {
      const { open = 'true', list: given = '[]', local = CLOSED } = call
      const ask = (block: string, asked: RuleBuilder) =>
        says(
          `variable "k" { default = "a" }
          variable "u" {}
          variable "n" {}
          locals { u = length(var.u) > 1 }
          module "m" {
            source = "./m"
            open   = ${open}
            list   = ${given}
          }`,
          asked,
          {
            'm/main.tf': `variable "on" { default = true }
              variable "open" {}
              variable "list" {}
              variable "k" { default = "b" }
              variable "u" { default = false }
              variable "n" { default = "10" }
              locals {
                l = ${local}
                u = false
              }
              ${block}`,
          },
        )
      const ingress = `from_port = ${port}\nto_port = ${port}\nprotocol = "tcp"\ncidr_blocks = ${list}`
      const setting = `name = "x"\nvalue = ${list.replace('ingress', 'setting')}`
      return Promise.all([
        ask(
          resource('aws_security_group', dynamic('ingress', forEach, ingress)),
          rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH),
        ),
        ask(
          resource('aws_ecs_cluster', dynamic('setting', forEach, setting)),
          cluster().listContains(AwsAttribute.EcsSettingValue, '0.0.0.0/0'),
        ),
      ])
    }

    it.each(chosen(CLOSED))(
      'with a value that the call gives: %s',
      async (forEach) => {
        for (const list of [`[${OPEN}]`, BOTH]) {
          const answers = await inModule({ open: 'true' }, forEach, list)
          expect([list, ...answers]).toEqual([list, 'violation', 'violation'])
        }
      },
    )

    it('beside what the element gives', async () => {
      const local = '["0.0.0.0/0"]'
      for (const forEach of chosen(local)) {
        const answers = await inModule({ open: 'false', local }, forEach, BOTH)
        expect([forEach, ...answers]).toEqual([
          forEach,
          'violation',
          'violation',
        ])
      }
    })

    // With the `k` of the module, the list would be closed.
    it.each([...chosen(CLOSED), `concat(${CLOSED}, [])`])(
      'with an expression that the call gives: %s',
      async (forEach) => {
        const answers = await inModule({ open: 'var.k == "a"' }, forEach, BOTH)
        expect(answers).toEqual(['unknown', 'unknown'])
      },
    )

    it.each(chosen(CLOSED))('and what else it writes: %s', async (forEach) => {
      const list = `["0.0.0.0/0", ${BOTH.slice(1)}`
      const answers = await inModule({ open: 'var.k == "a"' }, forEach, list)
      expect(answers).toEqual(['violation', 'violation'])
    })

    describe('by what a module works out by its own names', () => {
      /** The root gives `by`, by way of a module that has another `u`. */
      const chosenBy = async (
        by: string,
        condition: string,
        otherwise = '["10.0.0.0/8"]',
        range = 'ingress.value',
      ) => {
        const answer = (block: string, asked: RuleBuilder) =>
          says(
            `variable "u" {}
            module "mid" {
              source = "./mid"
              by     = ${by}
            }`,
            asked,
            {
              'mid/main.tf': `variable "u" { default = false }
                variable "by" {}
                module "leaf" {
                  source = "../leaf"
                  by     = var.by
                }`,
              'leaf/main.tf': `variable "by" {}
                locals {
                  is = ${condition}
                }
                ${block}`,
            },
          )
        const answers = []
        for (const asked of [condition, 'local.is']) {
          const over = `${asked} ? ["0.0.0.0/0"] : ${otherwise}`
          const setting = resource(
            'aws_ecs_cluster',
            dynamic('setting', over, 'value = setting.value'),
          )
          answers.push(
            await answer(
              resource(
                'aws_security_group',
                dynamic(
                  'ingress',
                  over,
                  `protocol = "tcp"\nfrom_port = 22\nto_port = 22\ncidr_blocks = [${range}]`,
                ),
              ),
              rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH),
            ),
            await answer(
              setting,
              cluster().denyValue(AwsAttribute.EcsSettingValue, '0.0.0.0/0'),
            ),
          )
          // With the other list there is a block too.
          if (otherwise === '[]')
            answers.push(
              await answer(
                setting,
                cluster().denyBlockPresence('setting' as never),
              ),
            )
        }
        return answers
      }
      const only = async (answers: ReturnType<typeof chosenBy>) => [
        ...new Set(await answers),
      ]

      // With the `u` of the root, it can be the other list.
      it.each([
        ['var.u ? "p" : "q"', 'var.by == "p"'],
        ['var.u ? "q" : "p"', 'var.by == "p"'],
        ['"x${var.u}"', 'var.by == "xtrue"'],
      ])('chooses no list: %s', async (by, condition) => {
        expect(await only(chosenBy(by, condition))).toEqual(['unknown'])
      })

      it.each([
        ['var.u ? "p" : "q"', 'var.by == "p"'],
        ['var.u ? "q" : "p"', 'var.by == "p"'],
        ['"x${var.u}"', 'var.by == "xtrue"'],
      ])('nor whether there is one: %s', async (by, condition) => {
        expect(await only(chosenBy(by, condition, '[]'))).toEqual(['unknown'])
      })

      // It can be a false one, as for a port of which each value is read so.
      it('but reports a port that is open by it', async () => {
        const open = (by: string) =>
          chosenBy(by, 'var.by == "p"', '[]', '"0.0.0.0/0"')
        const others = ['unknown', 'unknown']
        expect(await open('var.u ? "q" : "p"')).toEqual([
          'violation',
          ...others,
          'violation',
          ...others,
        ])
        expect(await only(open('var.u ? "p" : "q"'))).toEqual(['unknown'])
      })

      it('but by what is known it does', async () => {
        const condition = 'var.by == "p"'
        for (const otherwise of ['["10.0.0.0/8"]', '[]']) {
          const answer = (by: string) =>
            only(chosenBy(by, condition, otherwise))
          expect(await answer('"p"')).toEqual(['violation'])
          expect(await answer('"q"')).toEqual(['pass'])
        }
      })
    })

    describe('and a block that writes what a module works out by its own names', () => {
      /** The root gives `value`, by way of a module that has another `u`. */
      const given = (
        value: string,
        block: string,
        asked: RuleBuilder,
        list = '["0.0.0.0/0"]',
        type = 'list(string)',
      ) =>
        says(
          `variable "u" {}
          module "mid" {
            source = "./mid"
            value  = ${value}
          }`,
          asked,
          {
            'mid/main.tf': `variable "u" { default = false }
              variable "value" {}
              module "leaf" {
                source = "../leaf"
                value  = var.value
                list   = ${list}
              }`,
            'leaf/main.tf': `variable "on" { default = true }
              variable "value" {}
              variable "list" { type = ${type} }
              ${block}`,
          },
        )
      const LIST = 'var.on ? var.list : []'

      // With the `u` of the root, the entry can come after the one that allows, or allow too.
      it.each([
        ['var.u ? 300 : 50', 'rule_no = var.value\naction = "deny"'],
        ['var.u ? "allow" : "deny"', 'rule_no = 50\naction = var.value'],
      ])('closes no port: %s', async (value, entry) => {
        const ports = 'protocol = "tcp"\nfrom_port = 22\nto_port = 22'
        const allow = `rule_no = 100\naction = "allow"\n${ports}\ncidr_block = "0.0.0.0/0"`
        const deny = `${entry}\n${ports}\ncidr_block = ingress.value`
        const acl = (content: string) =>
          given(
            value,
            resource(
              'aws_network_acl',
              written('ingress', allow) + dynamic('ingress', LIST, content),
            ),
            rule().resource(AwsResource.NetworkAcl).denyIngress(Port.SSH),
          )
        expect(await acl(deny)).toBe('unknown')
        const known = (number: number) =>
          deny.replace(entry, `rule_no = ${number}\naction = "deny"`)
        expect(await acl(known(50))).toBe('pass')
        expect(await acl(known(300))).toBe('violation')
      })

      it('closes a port, whatever its ICMP code is', async () => {
        const ports = 'protocol = "tcp"\nfrom_port = 22\nto_port = 22'
        const entry = (number: number, action: string) =>
          `rule_no = ${number}\naction = "${action}"\n${ports}\ncidr_block = "0.0.0.0/0"\n`
        const acl = (number: number) =>
          given(
            'var.u ? 1 : 2',
            resource(
              'aws_network_acl',
              written('ingress', entry(100, 'allow')) +
                dynamic(
                  'ingress',
                  LIST,
                  `${entry(number, 'deny')}icmp_code = var.value`,
                ),
            ),
            rule().resource(AwsResource.NetworkAcl).denyIngress(Port.SSH),
          )
        expect(await acl(50)).toBe('pass')
        expect(await acl(300)).toBe('violation')
      })

      it.each([
        ['["x"]', 'list(string)', '[]'],
        // It leaves an attribute out, so it can give one more.
        ['{ a = "x" }', 'object({ a = string, b = optional(string) })', '{}'],
      ])('is a statement of a policy once: %s', async (list, type, none) => {
        const policy = (action: string) =>
          `data "aws_iam_policy_document" "d" {
            ${dynamic(
              'statement',
              `var.on ? var.list : ${none}`,
              `sid = "Admin"\nactions = ["${action}"]\nresources = ["*", var.value]`,
            )}
          }
          resource "aws_iam_policy" "p" {
            policy = data.aws_iam_policy_document.d.json
          }`
        const answer = (action: string) =>
          given(
            '"arn:aws:s3:::${var.u}"',
            policy(action),
            rule().resource(AwsResource.IamPolicy).denyIamWildcard(),
            list,
            type,
          )
        expect(await answer('*')).toBe('violation')
        expect(await answer('s3:GetObject')).toBe('pass')
      })
    })

    it('but for a list that a function gives', async () => {
      const [port] = await inModule(
        { open: 'var.k == "a"' },
        `concat(${CLOSED}, [])`,
        `[${OPEN}]`,
      )
      expect(port).toBe('unknown')
    })

    it('and reads a list that is given as it is, as before', async () => {
      const answers = await inModule(
        { open: 'var.k == "a"' },
        '["0.0.0.0/0"]',
        BOTH,
      )
      expect(answers).toEqual(['violation', 'violation'])
      // The `k` of the module closes it (ROADMAP: "Compound module-call arguments").
      const [port] = await inModule({ open: 'var.k == "a"' }, CLOSED, BOTH)
      expect(port).toBe('pass')
    })

    // With the `u` and the `n` of the module, the element would be closed.
    it.each([
      '[var.u ? "0.0.0.0/0" : "10.0.0.0/8"]',
      '["${var.n}.0.0.0/0"]',
      '[["${var.n}.0.0.0/0"]]',
      '[local.u ? "0.0.0.0/0" : "10.0.0.0/8"]',
    ])('and does not read an element of the caller: %s', async (given) => {
      const list = given.startsWith('[[') ? 'ingress.value' : '[ingress.value]'
      for (const forEach of [
        'var.on ? var.list : []',
        'var.on ? toset(var.list) : []',
      ]) {
        const answers = await inModule({ list: given }, forEach, list)
        expect([forEach, ...answers]).toEqual([forEach, 'unknown', 'unknown'])
      }
    })

    describe('nor what a module between the two made of one', () => {
      /** The module in the middle has a `u` of its own, which closes the list. */
      const through = (
        list: string,
        forEach: string,
        [type, name, content]: readonly [string, string, string],
        asked: RuleBuilder,
      ) =>
        says(
          `variable "u" {}
          module "mid" {
            source = "./mid"
            list   = ${list}
          }`,
          asked,
          {
            'mid/main.tf': `variable "u" { default = false }
              variable "list" {}
              module "leaf" {
                source = "../leaf"
                list   = var.list
              }`,
            'leaf/main.tf': `variable "on" { default = true }
              variable "list" {}
              locals { l = var.list }
              ${resource(type, dynamic(name, forEach, content))}`,
          },
        )
      const PORT =
        'from_port = 22\nto_port = 22\nprotocol = "tcp"\ncidr_blocks = '
      const port = (list: string, forEach: string, cidrs: string) =>
        through(
          list,
          forEach,
          ['aws_security_group', 'ingress', `${PORT}${cidrs}`],
          rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH),
        )
      const value = (list: string, forEach: string, text: string) =>
        through(
          list,
          forEach,
          ['aws_ecs_cluster', 'setting', `value = ${text}`],
          cluster().denyValue(AwsAttribute.EcsSettingValue, '0.0.0.0/0'),
        )
      const FOR_EACH = [
        'var.on ? var.list : []',
        'var.on ? local.l : []',
        'var.on ? toset(var.list) : []',
      ]
      const MADE = 'var.u ? "0.0.0.0/0" : "10.0.0.0/8"'

      it.each(FOR_EACH)('of a list: %s', async (forEach) => {
        expect(await port(`[${MADE}]`, forEach, '[ingress.value]')).toBe(
          'unknown',
        )
        expect(await value(`[${MADE}]`, forEach, 'setting.value')).toBe(
          'unknown',
        )
        const field = `[{ v = ${MADE}, w = "a" }]`
        expect(await port(field, forEach, '[ingress.value.v]')).toBe('unknown')
        expect(await value(field, forEach, 'setting.value.v')).toBe('unknown')
      })

      it.each(FOR_EACH)('but reads what is known: %s', async (forEach) => {
        const list = `["10.0.0.0/8", "0.0.0.0/0", ${MADE}]`
        expect(await port(list, forEach, '[ingress.value]')).toBe('violation')
        expect(await value(list, forEach, 'setting.value')).toBe('violation')
        // A set of objects is not worked out.
        if (forEach.includes('toset')) return
        const field = `[{ v = "0.0.0.0/0", w = ${MADE} }]`
        expect(await port(field, forEach, '[ingress.value.v]')).toBe(
          'violation',
        )
        const safe = `[{ v = "10.0.0.0/8", w = ${MADE} }]`
        expect(await value(safe, forEach, 'setting.value.v')).toBe('pass')
      })

      it('nor of a list that is not known without it', async () => {
        const list = 'toset(["0.0.0.0/0"])'
        const forEach = 'var.on ? var.list : []'
        expect(await port(list, forEach, '[ingress.value]')).toBe('unknown')
        expect(await value(list, forEach, 'setting.value')).toBe('unknown')
      })

      it('nor of a list of which it is not known how long it is', async () => {
        const list = `var.u ? ["0.0.0.0/0", "10.0.0.0/8"] : ["10.0.0.0/8"]`
        for (const forEach of FOR_EACH)
          expect([
            forEach,
            await value(list, forEach, 'setting.value'),
          ]).toEqual([forEach, 'unknown'])
      })
    })

    it.each(['"10.0.0.0/8"', '"0.0.0.0/0"'])(
      'but reads what is beside it in the same list: %s',
      async (other) => {
        const list = `[[${other}, var.u ? "0.0.0.0/0" : "10.0.0.0/8"]]`
        const isOpen = other.includes('0.0.0.0/0')
        const answers = await inModule(
          { list },
          'var.on ? var.list : []',
          'ingress.value',
        )
        const answer = isOpen ? 'violation' : 'unknown'
        expect(answers).toEqual([answer, answer])
      },
    )

    describe('nor what the module itself makes of one in a local', () => {
      const FOR_EACH = [
        'var.on ? local.l : []',
        'var.on ? toset(local.l) : []',
        'var.on ? concat(local.l, []) : []',
      ]
      const answers = (open: string, local: string, value: string) =>
        Promise.all(
          FOR_EACH.map(async (forEach) =>
            inModule({ open, local }, forEach, '["0.0.0.0/0"]', value),
          ),
        ).then((all) => all.map(([port]) => port))

      it.each([
        ['var.open ? 22 : 443', 'var.k == "a"', 'unknown'],
        ['var.open ? 22 : 443', 'var.k == "b"', 'unknown'],
        ['var.open ? 22 : 443', 'true', 'violation'],
        ['var.open ? 22 : 443', 'false', 'pass'],
        // The `k` of the module itself.
        ['var.k == "b" ? 22 : 443', 'var.k == "a"', 'violation'],
        [
          'var.k == "b" ? 22 : 443, var.open ? 443 : 80',
          'var.k == "a"',
          'violation',
        ],
      ])('%s, given %s: %s', async (item, open, answer) => {
        expect(await answers(open, `[${item}]`, 'ingress.value')).toEqual([
          answer,
          answer,
          answer,
        ])
      })

      it('nor of a list that the call gives as an item', async () => {
        const list = 'var.u ? "0.0.0.0/0" : "10.0.0.0/8"'
        const local = '[{ port = 22, from = var.list }]'
        expect(
          await inModule({ list }, 'var.on ? [var.list] : []', 'ingress.value'),
        ).toEqual(['unknown', 'unknown'])
        for (const given of [list, `[${list}]`]) {
          const [answer] = await inModule(
            { list: given, local },
            'var.on ? local.l : []',
            'ingress.value.from',
            'ingress.value.port',
          )
          expect([given, answer]).toEqual([given, 'unknown'])
        }
      })

      it('also in a field', async () => {
        const local = '[{ port = var.open ? 22 : 443, other = 22 }]'
        const over = (value: string) =>
          inModule(
            { open: 'var.k == "a"', local },
            'var.on ? local.l : []',
            '["0.0.0.0/0"]',
            value,
          )
        expect((await over('ingress.value.port'))[0]).toBe('unknown')
        expect((await over('ingress.value.other'))[0]).toBe('violation')
      })
    })

    // With the `k` of the module, the block would be closed.
    it.each(chosen('[22]'))(
      'with an expression in another argument: %s',
      async (forEach) => {
        const answer = async (open: string, port: number, list = `[${OPEN}]`) =>
          (
            await inModule(
              { open, local: `[${port}]` },
              forEach.replace('22', String(port)),
              list,
              'ingress.value',
            )
          )[0]
        expect(await answer('var.k == "a"', 22)).toBe('unknown')
        // With it, this one would be open.
        expect(await answer('var.k == "b"', 22)).toBe('unknown')
        expect(await answer('var.k == "a"', 22, '["0.0.0.0/0"]')).toBe(
          'violation',
        )
        expect(await answer('true', 22)).toBe('violation')
        expect(await answer('false', 22)).toBe('pass')
        // One such item is enough, also beside one that is not worked out.
        const range = 'var.u ? "0.0.0.0/0" : "10.0.0.0/8"'
        const other = 'var.u ? "10.0.0.0/8" : "0.0.0.0/0"'
        const beside = 'aws_vpc.v.cidr_block'
        for (const list of [[range], [range, beside], [other, beside]]) {
          const [listed] = await inModule(
            { list: `[${list.join()}]`, local: '[22]' },
            forEach,
            'var.list',
            'ingress.value',
          )
          expect(listed).toBe('unknown')
        }
        // What is a reference is not worked out, and closes nothing.
        expect(await answer('aws_vpc.v.cidr_block', 443, '[var.open]')).toBe(
          'pass',
        )
      },
    )

    it('nor a port of the caller', async () => {
      const [answer] = await inModule(
        { list: '[var.u ? 22 : 443]' },
        'var.on ? var.list : []',
        '["0.0.0.0/0"]',
        'ingress.value',
      )
      expect(answer).toBe('unknown')
    })

    it('nor a null, as the type can have a default for it', async () => {
      const list = 'ingress.value.from'
      for (const forEach of ['var.list', 'var.on ? var.list : []']) {
        const [answer] = await inModule(
          { list: '[{ from = null }]' },
          forEach,
          list,
        )
        expect([forEach, answer]).toEqual([forEach, 'unknown'])
      }
    })

    it('but reads a text that only looks like a name', async () => {
      const answer = says(
        `variable "u" {}
        module "m" {
          source = "./m"
          list   = ["db.local.example", var.u]
        }`,
        cluster().denyValue(AwsAttribute.EcsSettingValue, 'db.local.example'),
        {
          'm/main.tf': `variable "on" { default = true }
            variable "list" {}
            ${resource(
              'aws_ecs_cluster',
              dynamic(
                'setting',
                'var.on ? var.list : []',
                'value = setting.value',
              ),
            )}`,
        },
      )
      expect(await answer).toBe('violation')
    })

    it('and reads one of the module itself', async () => {
      const local = '[var.u ? "10.0.0.0/8" : "0.0.0.0/0"]'
      const forEach = 'var.on ? local.l : []'
      const answers = await inModule({ local }, forEach, '[ingress.value]')
      expect(answers).toEqual(['violation', 'violation'])
    })
  })
})
