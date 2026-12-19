import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from '../hcl/parse'
import { rule, type RuleBuilder } from '../spec/rule'
import { loadSpec } from '../spec/load'
import {
  Approver,
  AwsAttribute,
  AwsResource,
  Effect,
  Environment,
  Port,
} from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * `.onCouldNotEvaluate()`: what a rule wants done if pluvian cannot evaluate it.
 * The finding stays in its own list, and has the effect with it.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function reportOf(
  tf: string,
  ...builders: RuleBuilder[]
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-unknown-'))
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

const group = (from: string) => `
  variable "cidr" {}
  resource "aws_security_group" "g" {
    ingress {
      from_port   = 22
      to_port     = 22
      cidr_blocks = ${from}
    }
  }`
const noSsh = () =>
  rule()
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('no SSH')

describe('.onCouldNotEvaluate() — the effect on the finding', () => {
  it.each([Effect.Block, Effect.RequireApproval] as const)(
    '%s is on what could not be evaluated, which is no violation',
    async (effect) => {
      const report = await reportOf(
        group('[var.cidr]'),
        noSsh().onCouldNotEvaluate(effect),
      )
      expect(report.violations).toEqual([])
      expect(report.couldNotEvaluate).toEqual([
        {
          ruleId: 'rule-1',
          resource: 'aws_security_group.g',
          file: 'main.tf',
          line: 3,
          reason: 'ingress port or cidr is an unresolved reference',
          detail: 'var.cidr has no value in the project',
          effect,
        },
      ])
    },
  )

  it('without it, the finding has no effect, also not that of a violation', async () => {
    const report = await reportOf(
      group('[var.cidr]'),
      noSsh().onViolation(Effect.Block),
    )
    expect(report.couldNotEvaluate).toHaveLength(1)
    expect(report.couldNotEvaluate[0]).not.toHaveProperty('effect')
    expect(report.couldNotEvaluate[0]).not.toHaveProperty('approvers')
  })

  it('it is not that of a violation, and a value that is known is judged as before', async () => {
    const both = () =>
      noSsh().onViolation(Effect.Warn).onCouldNotEvaluate(Effect.Block)
    const open = await reportOf(group('["0.0.0.0/0"]'), both())
    expect(open.violations).toMatchObject([{ effect: Effect.Warn }])
    expect(open.couldNotEvaluate).toEqual([])
    const closed = await reportOf(group('["10.0.0.0/8"]'), both())
    expect(closed).toMatchObject({
      violations: [],
      couldNotEvaluate: [],
      passed: 1,
    })
  })

  it('says who approves, if it asks for approval', async () => {
    const withApprovers = () => noSsh().approvers(Approver.SRE, Approver.FinOps)
    const asks = await reportOf(
      group('[var.cidr]'),
      withApprovers().onCouldNotEvaluate(Effect.RequireApproval),
    )
    expect(asks.couldNotEvaluate).toMatchObject([
      { approvers: [Approver.SRE, Approver.FinOps] },
    ])
    const blocks = await reportOf(
      group('[var.cidr]'),
      withApprovers().onCouldNotEvaluate(Effect.Block),
    )
    expect(blocks.couldNotEvaluate[0]).not.toHaveProperty('approvers')
  })

  it('is of one rule, and not of the others on the same resource', async () => {
    const report = await reportOf(
      group('[var.cidr]'),
      noSsh().id('asks').onCouldNotEvaluate(Effect.Block),
      noSsh().id('only-says'),
    )
    expect(report.couldNotEvaluate.map((u) => [u.ruleId, u.effect])).toEqual([
      ['asks', Effect.Block],
      ['only-says', undefined],
    ])
  })

  it('is there for an attribute that `couldNotEvaluateWhenLeftOut` is about', async () => {
    const report = await reportOf(
      'resource "aws_lb_listener" "l" {}',
      rule()
        .resource(AwsResource.LbListener)
        .mustEqual(AwsAttribute.Protocol, 'HTTPS')
        .couldNotEvaluateWhenLeftOut('the default changed')
        .onCouldNotEvaluate(Effect.Block)
        .message('HTTPS only'),
    )
    expect(report.couldNotEvaluate).toMatchObject([{ effect: Effect.Block }])
  })

  // Outputs, variables and `terraform` blocks have a pass of their own.
  it.each([
    [
      'an output',
      `output "o" {
        value = "x-\${aws_db_instance.d.password}"
      }`,
      (r: RuleBuilder) =>
        r.denyInsensitiveSecretOutput('aws_db_instance.password'),
      'output.o',
    ],
    [
      'a variable',
      `variable "db_password" {
        sensitive = var.is_secret
      }`,
      (r: RuleBuilder) => r.denyInsensitiveVariable(),
      'variable.db_password',
    ],
    [
      'a backend',
      `terraform {
        backend "s3" {
          encrypt = var.encrypt
        }
      }`,
      (r: RuleBuilder) => r.requireEncryptedBackend(),
      'terraform',
    ],
  ])('is there for %s too', async (_, tf, condition, resource) => {
    const report = await reportOf(
      tf,
      condition(rule().allResources())
        .onCouldNotEvaluate(Effect.Block)
        .message('m'),
    )
    expect(report.couldNotEvaluate).toMatchObject([
      { resource, effect: Effect.Block },
    ])
  })

  // Up to 2.8.2 a filter left such a resource out, and nothing was reported.
  it('reaches a resource whose environment is not known', async () => {
    const report = await reportOf(
      group('[var.cidr]'),
      noSsh()
        .environment(Environment.Production)
        .onCouldNotEvaluate(Effect.Block),
    )
    expect(report.violations).toEqual([])
    expect(report.passed).toBe(0)
    // The condition cannot be evaluated anyway: its own finding is kept.
    expect(report.couldNotEvaluate).toMatchObject([
      {
        ruleId: 'rule-1',
        resource: 'aws_security_group.g',
        reason: 'ingress port or cidr is an unresolved reference',
        effect: 'block',
      },
    ])
  })

  it('and one that the rule would report if it applies', async () => {
    const report = await reportOf(
      group('["0.0.0.0/0"]'),
      noSsh()
        .environment(Environment.Production)
        .onCouldNotEvaluate(Effect.Block),
    )
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate).toMatchObject([
      {
        ruleId: 'rule-1',
        resource: 'aws_security_group.g',
        reason: 'environment is not known',
        detail:
          'no environment tag, and pluvian.json gives this root no environment. If it is production: port 22 open to 0.0.0.0/0',
        effect: 'block',
      },
    ])
  })

  it('but not one that is known to be in another environment', async () => {
    const report = await reportOf(
      `
      resource "aws_security_group" "g" {
        tags = { environment = "staging" }
        ingress {
          from_port   = 22
          to_port     = 22
          cidr_blocks = ["0.0.0.0/0"]
        }
      }`,
      noSsh()
        .environment(Environment.Production)
        .onCouldNotEvaluate(Effect.Block),
    )
    expect(report).toMatchObject({
      violations: [],
      couldNotEvaluate: [],
      passed: 0,
    })
  })
})
