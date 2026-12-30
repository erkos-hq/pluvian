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
  Effect,
  Environment,
  GcpAttribute,
  GcpResource,
} from '../vocabulary'
import { evaluate, type CheckReport } from './evaluate'

/**
 * A rule with `.environment()` or `.region()` and a resource whose environment
 * or region pluvian does not know. The rule may apply, so the resource is not
 * left out: where the rule would not hold, that is a could-not-evaluate finding.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function reportOf(
  files: Record<string, string> | string,
  builders: RuleBuilder[],
  mapped?: string,
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-scope-'))
  dirs.push(dir)
  const all = typeof files === 'string' ? { 'main.tf': files } : files
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir, mapped)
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
const encrypted = () =>
  rule()
    .id('enc')
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('databases are encrypted')
const inProduction = () => encrypted().environment(Environment.Production)
const inEu = (...regions: string[]) =>
  encrypted().region(...(regions.length ? regions : ['eu-west-1']))

const BROKEN = 'must be true: storage_encrypted'
const NO_TAG =
  'no environment tag, and pluvian.json gives this root no environment'
const NO_REGION = 'no provider block gives this resource a region'

describe('a rule for an environment, and a resource whose environment is not known', () => {
  it('is a could-not-evaluate finding where the rule would not hold', async () => {
    const report = await reportOf(db(), [inProduction()])
    expect(report.couldNotEvaluate).toEqual([
      {
        ruleId: 'enc',
        resource: 'aws_db_instance.x',
        file: 'main.tf',
        line: 2,
        reason: 'environment is not known',
        detail: `${NO_TAG}. If it is production: ${BROKEN}`,
      },
    ])
    expect(report.violations).toEqual([])
    expect(report.passed).toBe(0)
  })

  it('passes where the rule holds, whatever the environment is', async () => {
    const report = await reportOf(db('', 'true'), [inProduction()])
    expect(said(report)).toEqual({ ...NOTHING, passed: 1 })
  })

  it('names the rule of each environment', async () => {
    const report = await reportOf(db(), [
      encrypted().environment(Environment.Staging),
    ])
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `${NO_TAG}. If it is staging: ${BROKEN}`,
    )
  })

  it('has the effect that the rule gives to what it cannot evaluate', async () => {
    const report = await reportOf(db(), [
      inProduction().onCouldNotEvaluate(Effect.Block),
    ])
    expect(said(report).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'environment is not known',
        detail: `${NO_TAG}. If it is production: ${BROKEN}`,
        effect: 'block',
      },
    ])
  })

  it('says which value is missing', async () => {
    const tag = await reportOf(
      `variable "env" {}${db('  tags = { environment = var.env }\n')}`,
      [inProduction()],
    )
    expect(tag.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag is not known: var.env has no value in the project. If it is production: ${BROKEN}`,
    )
    const tags = await reportOf(
      `variable "tags" {}${db('  tags = var.tags\n')}`,
      [inProduction()],
    )
    expect(tags.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag is not known: var.tags has no value in the project. If it is production: ${BROKEN}`,
    )
  })

  it('does not choose where one map writes the tag twice', async () => {
    const report = await reportOf(
      db(
        '  tags = merge({ Name = "x" }, { environment = "staging", environment = "production" })\n',
      ),
      [inProduction()],
    )
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag is not known: a map writes the tag twice. If it is production: ${BROKEN}`,
    )
  })

  it('does not take the tag of the provider where the call of a module gives `null`', async () => {
    // Terraform gives the variable its default then, as it says `nullable = false`.
    const files = (provider: string, module: string, tags: string) => ({
      'main.tf': `
        provider "aws" {
          default_tags {
            tags = { environment = "${provider}" }
          }
        }
        module "m" {
          source = "./m"${tags}
        }`,
      'm/main.tf': `
        variable "tags" {
          type     = map(string)
          default  = { environment = "${module}" }
          nullable = false
        }${db('  tags = var.tags\n')}`,
    })
    const both = [
      ['development', 'production'],
      ['production', 'development'],
    ] as const
    for (const [provider, module] of both) {
      const report = await reportOf(files(provider, module, '\ntags = null'), [
        inProduction(),
      ])
      expect(said(report)).toEqual({
        ...NOTHING,
        couldNotEvaluate: [
          {
            resource: 'aws_db_instance.x',
            reason: 'environment is not known',
            detail: `the environment tag is not known: var.tags is null in the project. If it is production: ${BROKEN}`,
          },
        ],
      })
      const left = await reportOf(files(provider, module, ''), [inProduction()])
      expect(said(left).violations).toHaveLength(
        module === 'production' ? 1 : 0,
      )
      expect(left.couldNotEvaluate).toEqual([])
    }
  })

  it('follows a reference that a map in a merge gives the tag', async () => {
    const tags = '  tags = merge({ Name = "x" }, { environment = var.env })\n'
    const report = await reportOf(
      `variable "env" { default = "production" }${db(tags)}`,
      [inProduction()],
    )
    expect(said(report).violations).toEqual([`aws_db_instance.x: ${BROKEN}`])
    const none = await reportOf(`variable "env" {}${db(tags)}`, [
      inProduction(),
    ])
    expect(none.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag is not known: var.env has no value in the project. If it is production: ${BROKEN}`,
    )
  })

  it('says `label` of a Google resource', async () => {
    const report = await reportOf(
      `
      resource "google_sql_database_instance" "x" {
        database_version = "POSTGRES_15"
        settings {
          ip_configuration {
            ipv4_enabled = true
          }
        }
      }`,
      [
        rule()
          .resource(GcpResource.SqlDatabaseInstance)
          .environment(Environment.Production)
          .denyWhenTrue(GcpAttribute.Ipv4Enabled)
          .message('no public address'),
      ],
    )
    expect(report.couldNotEvaluate[0]?.detail).toMatch(
      /^no environment label, and pluvian\.json gives this root no environment\. If it is production: /,
    )
  })

  it('keeps the finding of a rule that cannot be evaluated anyway', async () => {
    const report = await reportOf(`variable "enc" {}${db('', 'var.enc')}`, [
      inProduction(),
    ])
    expect(said(report).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'attribute is an unresolved reference',
        detail: 'storage_encrypted: var.enc has no value in the project',
      },
    ])
  })

  it('judges each condition: one that holds passes, one that does not is reported', async () => {
    const report = await reportOf(db('  deletion_protection = true\n'), [
      inProduction().mustBeTrue(AwsAttribute.DeletionProtection),
    ])
    expect(said(report)).toEqual({
      violations: [],
      couldNotEvaluate: [
        {
          resource: 'aws_db_instance.x',
          reason: 'environment is not known',
          detail: `${NO_TAG}. If it is production: ${BROKEN}`,
        },
      ],
      passed: 1,
    })
  })

  it('reports each instance of a resource', async () => {
    const report = await reportOf(db('  count = 2\n'), [inProduction()])
    expect(report.couldNotEvaluate.map((c) => c.resource)).toEqual([
      'aws_db_instance.x[0]',
      'aws_db_instance.x[1]',
    ])
  })

  it('does not look at a resource of another type', async () => {
    const report = await reportOf(
      'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}',
      [inProduction()],
    )
    expect(said(report)).toEqual(NOTHING)
  })
})

describe('the names of an environment', () => {
  const tagged = (value: string) =>
    db(`  tags = { environment = "${value}" }\n`)

  it.each(['production', 'Production', 'PRODUCTION', 'prod', 'Prod', 'prd'])(
    'the tag %s is production: the rule applies',
    async (value) => {
      const report = await reportOf(tagged(value), [inProduction()])
      expect(said(report)).toEqual({
        ...NOTHING,
        violations: [`aws_db_instance.x: ${BROKEN}`],
      })
    },
  )

  it.each(['staging', 'Stage', 'stg', 'development', 'DEV', 'sandbox'])(
    'the tag %s is another environment: the rule does not apply',
    async (value) => {
      expect(said(await reportOf(tagged(value), [inProduction()]))).toEqual(
        NOTHING,
      )
    },
  )

  it.each(['qa', 'live', 'ue2', 'prod-eu', ''])(
    'the tag %j names none: not known',
    async (value) => {
      const report = await reportOf(tagged(value), [inProduction()])
      expect(said(report).couldNotEvaluate).toEqual([
        {
          resource: 'aws_db_instance.x',
          reason: 'environment is not known',
          detail: `the environment tag says ${JSON.stringify(value)}, which names none of development, staging, production. If it is production: ${BROKEN}`,
        },
      ])
      expect(report.violations).toEqual([])
    },
  )

  it('shows the start of a long text only', async () => {
    const report = await reportOf(tagged('x'.repeat(200)), [inProduction()])
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag says "${'x'.repeat(40)}…", which names none of development, staging, production. If it is production: ${BROKEN}`,
    )
  })

  it('shows a text of forty characters whole', async () => {
    const report = await reportOf(tagged('x'.repeat(40)), [inProduction()])
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag says "${'x'.repeat(40)}", which names none of development, staging, production. If it is production: ${BROKEN}`,
    )
    const longer = await reportOf(tagged('x'.repeat(41)), [inProduction()])
    expect(longer.couldNotEvaluate[0]?.detail).toContain(
      `says "${'x'.repeat(40)}…", which`,
    )
  })

  it('a value that is no text names none', async () => {
    const report = await reportOf(db('  tags = { environment = 5 }\n'), [
      inProduction(),
    ])
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `the environment tag says "5", which names none of development, staging, production. If it is production: ${BROKEN}`,
    )
  })

  it('the environment that pluvian.json gives the root is read the same way', async () => {
    const report = await reportOf(db(), [inProduction()], 'Prod')
    expect(said(report).violations).toEqual([`aws_db_instance.x: ${BROKEN}`])
    expect(said(await reportOf(db(), [inProduction()], 'dev'))).toEqual(NOTHING)
  })
})

describe('a rule for a region, and a resource whose region is not known', () => {
  it('is a could-not-evaluate finding where the rule would not hold', async () => {
    const report = await reportOf(db(), [inEu()])
    expect(said(report)).toEqual({
      ...NOTHING,
      couldNotEvaluate: [
        {
          resource: 'aws_db_instance.x',
          reason: 'region is not known',
          detail: `${NO_REGION}. If it is in eu-west-1: ${BROKEN}`,
        },
      ],
    })
  })

  it('passes where the rule holds', async () => {
    expect(said(await reportOf(db('', 'true'), [inEu()]))).toEqual({
      ...NOTHING,
      passed: 1,
    })
  })

  it('lists the regions of the rule', async () => {
    const two = await reportOf(db(), [inEu('eu-west-1', 'eu-central-1')])
    expect(two.couldNotEvaluate[0]?.detail).toBe(
      `${NO_REGION}. If it is in eu-west-1 or eu-central-1: ${BROKEN}`,
    )
    const three = await reportOf(db(), [
      inEu('eu-west-1', 'eu-central-1', 'eu-north-1'),
    ])
    expect(three.couldNotEvaluate[0]?.detail).toBe(
      `${NO_REGION}. If it is in eu-west-1, eu-central-1 or eu-north-1: ${BROKEN}`,
    )
  })

  it('says which value is missing', async () => {
    const report = await reportOf(
      `
      variable "region" {}
      provider "aws" { region = var.region }${db()}`,
      [inEu()],
    )
    expect(report.couldNotEvaluate[0]?.detail).toBe(
      `the region of the provider is not known: var.region has no value in the project. If it is in eu-west-1: ${BROKEN}`,
    )
  })

  it('applies where a reference gives the region of the rule', async () => {
    const report = await reportOf(
      `
      locals { region = "eu-west-1" }
      provider "aws" { region = local.region }${db()}`,
      [inEu()],
    )
    expect(said(report)).toEqual({
      ...NOTHING,
      violations: [`aws_db_instance.x: ${BROKEN}`],
    })
  })

  it('does not apply where a reference gives another region', async () => {
    const report = await reportOf(
      `
      variable "region" { default = "us-east-1" }
      provider "aws" { region = var.region }${db()}`,
      [inEu()],
    )
    expect(said(report)).toEqual(NOTHING)
  })

  it('an Azure resource has no region that pluvian knows', async () => {
    const report = await reportOf(
      `
      provider "aws" { region = "us-east-1" }
      resource "azurerm_storage_account" "x" {
        name                          = "x"
        location                      = "westeurope"
        public_network_access_enabled = true
      }`,
      [
        rule()
          .resource(AzureResource.StorageAccount)
          .region('us-east-1')
          .mustBeFalse(AzureAttribute.PublicNetworkAccessEnabled)
          .message('private'),
      ],
    )
    expect(said(report)).toEqual({
      ...NOTHING,
      couldNotEvaluate: [
        {
          resource: 'azurerm_storage_account.x',
          reason: 'region is not known',
          detail: `${NO_REGION}. If it is in us-east-1: must be false: public_network_access_enabled`,
        },
      ],
    })
  })
})

describe('a rule for an environment and a region', () => {
  const both = () => inProduction().region('eu-west-1')
  const provider = (region: string) => `provider "aws" { region = "${region}" }`
  const tags = (environment: string) =>
    `  tags = { environment = "${environment}" }\n`

  it('does not apply where one of the two is known to be another', async () => {
    expect(
      said(await reportOf(`${provider('us-east-1')}${db()}`, [both()])),
    ).toEqual(NOTHING)
    expect(said(await reportOf(db(tags('staging')), [both()]))).toEqual(NOTHING)
  })

  it('names the one that is not known', async () => {
    const region = await reportOf(db(tags('production')), [both()])
    expect(said(region).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'region is not known',
        detail: `${NO_REGION}. If it is in eu-west-1: ${BROKEN}`,
      },
    ])
    const environment = await reportOf(`${provider('eu-west-1')}${db()}`, [
      both(),
    ])
    expect(said(environment).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'environment is not known',
        detail: `${NO_TAG}. If it is production: ${BROKEN}`,
      },
    ])
  })

  it('names both where neither is known', async () => {
    const report = await reportOf(db(), [both()])
    expect(said(report).couldNotEvaluate).toEqual([
      {
        resource: 'aws_db_instance.x',
        reason: 'environment and region are not known',
        detail: `${NO_TAG}; ${NO_REGION}. If it is production and in eu-west-1: ${BROKEN}`,
      },
    ])
  })

  it('applies where both are known to be the ones of the rule', async () => {
    const report = await reportOf(
      `${provider('eu-west-1')}${db(tags('production'))}`,
      [both()],
    )
    expect(said(report).violations).toEqual([`aws_db_instance.x: ${BROKEN}`])
  })

  it('a provider alias is always known: another one leaves the resource out', async () => {
    const report = await reportOf(db(), [inProduction().providerAlias('dr')])
    expect(said(report)).toEqual(NOTHING)
  })

  it('counts no check for a resource that is left out, also where the rule would hold', async () => {
    const held = (body: string) => db(body, 'true')
    expect(said(await reportOf(held(tags('staging')), [both()]))).toEqual(
      NOTHING,
    )
    expect(
      said(await reportOf(held(tags('staging')), [inProduction()])),
    ).toEqual(NOTHING)
    expect(
      said(await reportOf(`${provider('us-east-1')}${held('')}`, [inEu()])),
    ).toEqual(NOTHING)
    expect(
      said(await reportOf(held(''), [encrypted().providerAlias('dr')])),
    ).toEqual(NOTHING)
  })
})

describe('a rule that is not on a resource', () => {
  // The one resource is known to be in another environment and region.
  const tf = `
terraform {
  required_version = ">= 1.0"
  backend "local" {}
}
provider "aws" {
  region = "us-east-1"
}
variable "db_password" {}
locals {
  api_key = "0123456789-not-a-real-key"
}
output "pw" {
  value = aws_db_instance.x.password
}
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = ">= 5.0"
}
resource "aws_db_instance" "x" {
  engine            = "postgres"
  storage_encrypted = true
  password          = var.db_password
  tags              = { environment = "development" }
}`
  const kinds: Record<string, (r: RuleBuilder) => RuleBuilder> = {
    'an output': (r) =>
      r.denyInsensitiveSecretOutput('aws_db_instance.password'),
    'a variable': (r) => r.denyInsensitiveVariable(),
    'a local': (r) => r.denyPlaintextLocalSecret(),
    'the version of Terraform': (r) => r.requireExactTerraformVersion(),
    'the backend': (r) => r.denyLocalBackend(),
    'the call of a module': (r) => r.denyFloatingModuleVersion(),
    'a resource that the project must have': (r) =>
      r.requireResource(AwsResource.S3Bucket),
  }

  it.each(Object.keys(kinds))(
    'does not look at the scope methods: %s',
    async (kind) => {
      const condition = kinds[kind] as (r: RuleBuilder) => RuleBuilder
      const report = async (scoped: (r: RuleBuilder) => RuleBuilder) =>
        said(
          await reportOf(tf, [
            scoped(
              condition(rule().id('r').resource(AwsResource.DbInstance)),
            ).message('m'),
          ]),
        )
      const plain = await report((r) => r)
      expect(plain.violations).toHaveLength(1)
      expect(
        await report((r) => r.environment(Environment.Production)),
      ).toEqual(plain)
      expect(await report((r) => r.region('eu-west-1'))).toEqual(plain)
      expect(
        await report((r) =>
          r.environment(Environment.Production).region('eu-west-1'),
        ),
      ).toEqual(plain)
    },
  )
})

describe('.denyNonApprovedRegion() and a region that is a reference', () => {
  const residency = () =>
    rule()
      .resource(AwsResource.DbInstance, AzureResource.StorageAccount)
      .denyNonApprovedRegion('eu-west-1')
      .message('stay in the EU')

  it('passes where the reference gives an approved region', async () => {
    const report = await reportOf(
      `
      variable "region" { default = "eu-west-1" }
      provider "aws" { region = var.region }${db()}`,
      [residency()],
    )
    expect(said(report)).toEqual({ ...NOTHING, passed: 1 })
  })

  it('is a violation where it gives another, named by its value', async () => {
    const report = await reportOf(
      `
      locals { region = "us-east-1" }
      provider "aws" { region = local.region }${db()}`,
      [residency()],
    )
    expect(said(report).violations).toEqual([
      'aws_db_instance.x: resource is in region "us-east-1" — not in the approved residency list: eu-west-1',
    ])
  })

  it('could not be evaluated where the reference has no value, and says which', async () => {
    const report = await reportOf(
      `
      variable "region" {}
      provider "aws" { region = var.region }${db()}`,
      [residency()],
    )
    expect(said(report)).toEqual({
      ...NOTHING,
      couldNotEvaluate: [
        {
          resource: 'aws_db_instance.x',
          reason:
            'provider region is an unresolvable reference — cannot determine residency',
          detail: 'var.region has no value in the project',
        },
      ],
    })
  })

  it('does not take the region of the AWS provider for an Azure resource', async () => {
    const report = await reportOf(
      `
      provider "aws" { region = "us-east-1" }
      resource "azurerm_storage_account" "x" {
        name     = "x"
        location = "westeurope"
      }`,
      [residency()],
    )
    expect(said(report)).toEqual({
      ...NOTHING,
      couldNotEvaluate: [
        {
          resource: 'azurerm_storage_account.x',
          reason:
            'provider region is unknown (no provider block declaring a region) — cannot determine residency',
        },
      ],
    })
  })
})
