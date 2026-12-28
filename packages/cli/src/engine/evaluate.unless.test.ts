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
  Effect,
  Environment,
  Port,
} from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * A rule with `.unlessTrue(attribute)`: it does not apply to a resource where the
 * attribute is `true`. Only a `true` that pluvian knows leaves the resource out.
 * Where the value is not known, the rule may apply, as for an environment that is
 * not known (`evaluate.scope.test.ts`).
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function reportOf(
  tf: string,
  builders: RuleBuilder[],
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-unless-'))
  dirs.push(dir)
  fs.writeFileSync(path.join(dir, 'main.tf'), tf)
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  const rules = loadSpec(builders)
  if (!rules.ok) throw new Error(JSON.stringify(rules.error))
  const { resources, outputs, bindings, settings, moduleCalls } = parsed.value
  return evaluate(
    rules.value,
    resources,
    outputs,
    bindings,
    [settings],
    moduleCalls,
  )
}

/** The findings, without where they are. */
const said = (report: CheckReport) => ({
  violations: report.violations.map((v) => `${v.resource}: ${v.detail}`),
  couldNotEvaluate: report.couldNotEvaluate.map(
    ({ resource, reason, detail, effect }) => ({
      resource,
      reason,
      ...(detail !== undefined && { detail }),
      ...(effect !== undefined && { effect }),
    }),
  ),
  passed: report.passed,
})
const NOTHING = { violations: [], couldNotEvaluate: [], passed: 0 }

const db = (body = '', encrypted = 'false') => `
resource "aws_db_instance" "x" {
  engine            = "postgres"
  storage_encrypted = ${encrypted}
${body}}`
const encrypted = (id = 'enc') =>
  rule()
    .id(id)
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('databases are encrypted')
const unlessPublic = () =>
  encrypted().unlessTrue(AwsAttribute.PubliclyAccessible)
const isPublic = (value: string) => `  publicly_accessible = ${value}\n`

const BROKEN = 'must be true: storage_encrypted'
const notKnown = (why = '') => ({
  resource: 'aws_db_instance.x',
  reason: 'publicly_accessible is not known',
  detail: `the value of publicly_accessible is not known${why}. If publicly_accessible is not true: ${BROKEN}`,
})
const NO_VALUE = ': var.p has no value in the project'

describe('a rule with .unlessTrue()', () => {
  it.each(['true', '"true"', '!false'])(
    'does not apply where the attribute is %s: no finding, and no check that passed',
    async (value) => {
      for (const enc of ['true', 'false'])
        expect(
          said(await reportOf(db(isPublic(value), enc), [unlessPublic()])),
        ).toEqual(NOTHING)
    },
  )

  it.each(['false', '"false"', 'null', '""', '"yes"', '1', '[true]'])(
    'applies where it is %s',
    async (value) => {
      expect(
        said(await reportOf(db(isPublic(value)), [unlessPublic()])),
      ).toEqual({ ...NOTHING, violations: [`aws_db_instance.x: ${BROKEN}`] })
      expect(
        said(await reportOf(db(isPublic(value), 'true'), [unlessPublic()])),
      ).toEqual({ ...NOTHING, passed: 1 })
    },
  )

  it('applies where it is left out', async () => {
    expect(said(await reportOf(db(), [unlessPublic()]))).toEqual({
      ...NOTHING,
      violations: [`aws_db_instance.x: ${BROKEN}`],
    })
  })

  it('goes by each instance of a resource', async () => {
    const each = `  for_each            = { a = true, b = false }
  publicly_accessible = each.value
`
    expect(said(await reportOf(db(each), [unlessPublic()]))).toEqual({
      ...NOTHING,
      violations: [`aws_db_instance.x[b]: ${BROKEN}`],
    })
  })

  it('leaves out for this rule only', async () => {
    const report = await reportOf(db(isPublic('true')), [
      unlessPublic(),
      encrypted('other'),
    ])
    expect(report.violations.map((v) => v.ruleId)).toEqual(['other'])
  })

  it('leaves out for each condition of the rule', async () => {
    const two = () => unlessPublic().mustBeTrue(AwsAttribute.DeletionProtection)
    expect(said(await reportOf(db(isPublic('true')), [two()]))).toEqual(NOTHING)
    expect(
      (await reportOf(db(isPublic('false')), [two()])).violations,
    ).toHaveLength(2)
  })
})

describe('a rule with .unlessTrue(), where the value is not known', () => {
  const open = (enc = 'false') =>
    `variable "p" {\n  type = bool\n}${db(isPublic('var.p'), enc)}`

  it('is a could-not-evaluate finding where the rule would not hold, and names the value', async () => {
    const report = await reportOf(open(), [unlessPublic()])
    expect(report).toMatchObject({ violations: [], passed: 0 })
    expect(report.couldNotEvaluate).toEqual([
      { ruleId: 'enc', file: 'main.tf', line: 4, ...notKnown(NO_VALUE) },
    ])
  })

  it('passes where the rule holds, whatever the value is', async () => {
    expect(said(await reportOf(open('true'), [unlessPublic()]))).toEqual({
      ...NOTHING,
      passed: 1,
    })
  })

  it('has the effect that the rule gives to what it cannot evaluate', async () => {
    const report = await reportOf(open(), [
      unlessPublic().onCouldNotEvaluate(Effect.Block),
    ])
    expect(said(report).couldNotEvaluate).toEqual([
      { ...notKnown(NO_VALUE), effect: 'block' },
    ])
  })

  it('keeps the finding of a rule that cannot be evaluated anyway', async () => {
    const report = await reportOf(`variable "e" {}\n${open('var.e')}`, [
      unlessPublic(),
    ])
    expect(said(report).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'attribute is an unresolved reference',
        detail: 'storage_encrypted: var.e has no value in the project',
      },
    ])
  })

  it('is could-not-evaluate where the value can be `true` or left out', async () => {
    const report = await reportOf(
      `variable "p" {\n  type = bool\n}${db(isPublic('var.p ? true : null'))}`,
      [unlessPublic()],
    )
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate.map((c) => c.reason)).toEqual([
      'publicly_accessible is not known',
    ])
  })
})

describe('.unlessTrue() on an attribute in a nested block', () => {
  const lb = (body: string) => `
resource "aws_lb" "x" {
  name = "x"
${body}}`
  const logs = (enabled: string) =>
    `  access_logs {\n    bucket  = "b"\n    enabled = ${enabled}\n  }\n`
  const unlessLogged = () =>
    rule()
      .resource(AwsResource.Lb)
      .mustBeTrue(AwsAttribute.DropInvalidHeaderFields)
      .unlessTrue(AwsAttribute.AccessLogsEnabled)
      .message('m')
  const VIOLATION = {
    ...NOTHING,
    violations: ['aws_lb.x: must be true: drop_invalid_header_fields'],
  }

  it('leaves out where it is true in the block', async () => {
    expect(said(await reportOf(lb(logs('true')), [unlessLogged()]))).toEqual(
      NOTHING,
    )
    expect(said(await reportOf(lb(logs('false')), [unlessLogged()]))).toEqual(
      VIOLATION,
    )
    expect(said(await reportOf(lb(''), [unlessLogged()]))).toEqual(VIOLATION)
  })

  // One block that says `false` is enough for the rule to apply.
  it('leaves out only where it is true in each of several blocks', async () => {
    const two = (a: string, b: string) => lb(logs(a) + logs(b))
    expect(said(await reportOf(two('true', 'true'), [unlessLogged()]))).toEqual(
      NOTHING,
    )
    for (const [a, b] of [
      ['true', 'false'],
      ['false', 'true'],
    ] as const)
      expect(said(await reportOf(two(a, b), [unlessLogged()]))).toEqual(
        VIOLATION,
      )
  })

  it('is not known where one block says `true` and one is not known', async () => {
    const pair = (a: string, b: string) =>
      reportOf(`variable "p" {}\n${lb(logs(a) + logs(b))}`, [unlessLogged()])
    for (const report of [
      await pair('true', 'var.p'),
      await pair('var.p', 'true'),
    ]) {
      expect(report.violations).toEqual([])
      expect(report.couldNotEvaluate.map((c) => c.reason)).toEqual([
        'access_logs.enabled is not known',
      ])
    }
    // Here it is known that it is not `true` in each.
    expect(said(await pair('false', 'var.p'))).toEqual(VIOLATION)
  })

  it('applies where one of the blocks leaves it out', async () => {
    const without = '  access_logs {\n    bucket = "b"\n  }\n'
    expect(
      said(await reportOf(lb(logs('true') + without), [unlessLogged()])),
    ).toEqual(VIOLATION)
  })

  it('is not known where the block may not be there', async () => {
    const report = await reportOf(
      `variable "on" {\n  type = bool\n}${lb(`  dynamic "access_logs" {
    for_each = var.on ? [1] : []
    content {
      bucket  = "b"
      enabled = true
    }
  }
`)}`,
      [unlessLogged()],
    )
    expect(said(report)).toEqual({
      ...NOTHING,
      couldNotEvaluate: [
        {
          resource: 'aws_lb.x',
          reason: 'access_logs.enabled is not known',
          detail:
            'the value of access_logs.enabled is not known: an expression that pluvian does not work out, with var.on. If access_logs.enabled is not true: must be true: drop_invalid_header_fields',
        },
      ],
    })
  })
})

describe('.unlessTrue() beside the other filters', () => {
  const all = () =>
    unlessPublic().environment(Environment.Production).region('eu-west-1')
  const provider = (region: string) => `provider "aws" { region = "${region}" }`
  const tagged = (environment: string) =>
    `  tags = { environment = "${environment}" }\n`
  const NO_TAG =
    'no environment tag, and pluvian.json gives this root no environment'
  const NO_REGION = 'no provider block gives this resource a region'

  it('leaves out where one of them does', async () => {
    const eu = provider('eu-west-1')
    const prod = tagged('production')
    for (const tf of [
      `${eu}${db(prod + isPublic('true'))}`,
      `${eu}${db(tagged('staging') + isPublic('false'))}`,
      `${provider('us-east-1')}${db(prod + isPublic('false'))}`,
      // Not known for the others: it is left out all the same.
      db(isPublic('true')),
      `variable "p" {}\n${eu}${db(tagged('staging') + isPublic('var.p'))}`,
    ])
      expect(said(await reportOf(tf, [all()]))).toEqual(NOTHING)
    expect(
      said(await reportOf(`${eu}${db(prod + isPublic('false'))}`, [all()]))
        .violations,
    ).toEqual([`aws_db_instance.x: ${BROKEN}`])
  })

  it('leaves out a resource on another provider alias, whatever the attribute is', async () => {
    const dr = () => unlessPublic().providerAlias('dr')
    const on = (alias: string, value: string) =>
      `variable "p" {}\n${db(`  provider = aws.${alias}\n${isPublic(value)}`)}`
    for (const value of ['true', 'false', 'var.p'])
      expect(said(await reportOf(on('west', value), [dr()]))).toEqual(NOTHING)
    expect(said(await reportOf(on('dr', 'true'), [dr()]))).toEqual(NOTHING)
    expect(said(await reportOf(on('dr', 'false'), [dr()]))).toEqual({
      ...NOTHING,
      violations: [`aws_db_instance.x: ${BROKEN}`],
    })
    expect(said(await reportOf(on('dr', 'var.p'), [dr()]))).toEqual({
      ...NOTHING,
      couldNotEvaluate: [notKnown(NO_VALUE)],
    })
  })

  it('names each filter that is not known', async () => {
    const finding = async (builder: RuleBuilder) =>
      said(
        await reportOf(`variable "p" {}\n${db(isPublic('var.p'))}`, [builder]),
      ).couldNotEvaluate
    const value = `the value of publicly_accessible is not known${NO_VALUE}`
    expect(
      await finding(unlessPublic().environment(Environment.Production)),
    ).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'environment and publicly_accessible are not known',
        detail: `${NO_TAG}; ${value}. If it is production and publicly_accessible is not true: ${BROKEN}`,
      },
    ])
    expect(await finding(unlessPublic().region('eu-west-1'))).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'region and publicly_accessible are not known',
        detail: `${NO_REGION}; ${value}. If it is in eu-west-1 and publicly_accessible is not true: ${BROKEN}`,
      },
    ])
    expect(await finding(all())).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'environment, region and publicly_accessible are not known',
        detail: `${NO_TAG}; ${NO_REGION}; ${value}. If it is production and in eu-west-1 and publicly_accessible is not true: ${BROKEN}`,
      },
    ])
  })
})

// A rule on a group judges its separate rules too, and they do not have its attributes.
describe('.unlessTrue() and a resource that is judged with its parent', () => {
  it('goes by the attribute of the resource that the finding is on', async () => {
    const ssh = `
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
`
    const attribute = 'revoke_rules_on_delete' as AwsAttribute
    const report = await reportOf(
      `
resource "aws_security_group" "g" {
  revoke_rules_on_delete = true
  ingress {${ssh}  }
}
resource "aws_security_group_rule" "r" {
  type              = "ingress"
  security_group_id = aws_security_group.g.id
${ssh}}`,
      [
        rule()
          .resource(AwsResource.SecurityGroup)
          .denyIngress(Port.SSH)
          .unlessTrue(attribute)
          .message('m'),
      ],
    )
    expect(report.violations.map((v) => v.resource)).toEqual([
      'aws_security_group_rule.r',
    ])
  })
})

describe('.unlessTrue() and a check that is not on a resource', () => {
  it('does not leave out a `requireResource` check, as the other filters do not', async () => {
    const report = await reportOf(db(isPublic('true')), [
      rule()
        .allResources()
        .requireResource(AwsResource.S3Bucket)
        .unlessTrue(AwsAttribute.PubliclyAccessible)
        .message('m'),
    ])
    expect(report.violations.map((v) => v.resource)).toEqual(['aws_s3_bucket'])
  })
})
