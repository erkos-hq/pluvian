import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'
import type { NormalizedResource } from './model'

/**
 * The region of a resource is the region of its provider configuration: of its
 * own provider (`aws`, `google`), under the alias it names, with a reference
 * followed to its value.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function resourcesOf(
  files: Record<string, string>,
): Promise<NormalizedResource[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-region-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

const regionOf = async (files: Record<string, string>, name = 'x') =>
  (await resourcesOf(files)).find((r) => r.name === name)?.providerRegion

const DB = (name = 'x', extra = '') => `
resource "aws_db_instance" "${name}" {
  engine = "postgres"${extra}
}`
const SQL = (name = 'x', extra = '') => `
resource "google_sql_database_instance" "${name}" {
  database_version = "POSTGRES_15"${extra}
}`
const ACCOUNT = `
resource "azurerm_storage_account" "x" {
  name     = "x"
  location = "westeurope"
}`
const known = (value: string) => ({ kind: 'literal', value })

describe('the region of a provider block that is a reference', () => {
  it('is the default of the variable', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "region" { default = "eu-west-1" }
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is the value of the local, also through another one', async () => {
    const region = await regionOf({
      'main.tf': `
        locals {
          home   = "eu-west-1"
          region = local.home
        }
        provider "aws" { region = local.region }${DB()}`,
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is the value that terraform.tfvars gives the variable', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "region" {}
        provider "aws" { region = var.region }${DB()}`,
      'terraform.tfvars': 'region = "eu-central-1"\n',
    })
    expect(region).toEqual(known('eu-central-1'))
  })

  it('is a text with the value in it', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "continent" { default = "eu" }
        provider "aws" { region = "\${var.continent}-west-1" }${DB()}`,
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is not known for a variable without a value, and says so', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "region" {}
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(region).toMatchObject({
      kind: 'unresolved',
      because: 'var.region has no value in the project',
    })
  })

  it('is not known for a variable that is null by default', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "region" { default = null }
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(region?.kind).toBe('unresolved')
  })

  it('is none where the block says `region = null`', async () => {
    const region = await regionOf({
      'main.tf': `provider "aws" { region = null }${DB()}`,
    })
    expect(region).toBeUndefined()
  })

  it('is the one of the alias that the resource names', async () => {
    const resources = await resourcesOf({
      'main.tf': `
        variable "second" { default = "eu-west-1" }
        provider "aws" { region = "us-east-1" }
        provider "aws" {
          alias  = "eu"
          region = var.second
        }${DB('x', '\n  provider = aws.eu')}${DB('y')}`,
    })
    const region = (name: string) =>
      resources.find((r) => r.name === name)?.providerRegion
    expect(region('x')).toEqual(known('eu-west-1'))
    expect(region('y')).toEqual(known('us-east-1'))
  })
})

describe('the region of a resource is the one of its own provider', () => {
  const TWO = `
    provider "aws" { region = "us-east-1" }
    provider "google" { region = "europe-west1" }`

  it('a Google resource is not in the region of the AWS provider', async () => {
    expect(await regionOf({ 'main.tf': `${TWO}${SQL()}` })).toEqual(
      known('europe-west1'),
    )
  })

  it('whatever file each provider is in', async () => {
    const files = {
      'a.tf': 'provider "google" { region = "europe-west1" }',
      'b.tf': 'provider "aws" { region = "us-east-1" }',
      'c.tf': `${SQL()}${DB('y')}`,
    }
    expect(await regionOf(files)).toEqual(known('europe-west1'))
    expect(await regionOf(files, 'y')).toEqual(known('us-east-1'))
  })

  it('an AWS resource is not in the region of the Google provider', async () => {
    const region = await regionOf({
      'main.tf': `provider "google" { region = "europe-west1" }${DB()}`,
    })
    expect(region).toBeUndefined()
  })

  it('an Azure resource has none: its provider has no region', async () => {
    const region = await regionOf({
      'main.tf': `${TWO}
        provider "azurerm" {
          features {}
        }${ACCOUNT}`,
    })
    expect(region).toBeUndefined()
  })

  it('a Google resource on `google-beta` has the region of that provider', async () => {
    const resources = await resourcesOf({
      'main.tf': `
        provider "google" { region = "europe-west1" }
        provider "google-beta" { region = "europe-west3" }${SQL('x', '\n  provider = google-beta')}${SQL('y')}`,
    })
    const region = (name: string) =>
      resources.find((r) => r.name === name)?.providerRegion
    expect(region('x')).toEqual(known('europe-west3'))
    expect(region('y')).toEqual(known('europe-west1'))
  })

  it('an alias of one provider is not the alias of another', async () => {
    const resources = await resourcesOf({
      'main.tf': `
        provider "aws" {
          alias  = "second"
          region = "us-west-2"
        }
        provider "google" {
          alias  = "second"
          region = "europe-west4"
        }${SQL('x', '\n  provider = google.second')}${DB('y', '\n  provider = aws.second')}${DB('z')}`,
    })
    const region = (name: string) =>
      resources.find((r) => r.name === name)?.providerRegion
    expect(region('x')).toEqual(known('europe-west4'))
    expect(region('y')).toEqual(known('us-west-2'))
    expect(region('z')).toBeUndefined()
  })
})

describe('the region of a data source', () => {
  const SOURCES = `
    data "aws_ami" "x" {
      most_recent = true
    }
    data "google_compute_zones" "y" {}`

  it('is the one of its own provider, as for a resource', async () => {
    const found = await resourcesOf({
      'main.tf': `
        provider "aws" {
          region = "eu-west-1"
        }
        provider "google" {
          region = "europe-west1"
        }${SOURCES}`,
    })
    expect(found.map((r) => [r.type, r.name, r.providerRegion]).sort()).toEqual(
      [
        ['data.aws_ami', 'x', known('eu-west-1')],
        ['data.google_compute_zones', 'y', known('europe-west1')],
      ],
    )
  })

  it('is none where only another provider has a region', async () => {
    const found = await resourcesOf({
      'main.tf': `
        provider "aws" {
          region = "eu-west-1"
        }${SOURCES}`,
    })
    expect(found.find((r) => r.name === 'y')?.providerRegion).toBeUndefined()
  })
})

describe('the region of a resource in a module', () => {
  it('is the one of the root, also when that is a reference', async () => {
    const region = await regionOf({
      'main.tf': `
        locals { region = "eu-west-1" }
        provider "aws" { region = local.region }
        module "m" { source = "./m" }`,
      'm/main.tf': DB(),
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is the one of the alias that the call gives the module', async () => {
    const files = {
      'main.tf': `
        variable "second" { default = "eu-west-1" }
        provider "aws" { region = "us-east-1" }
        provider "aws" {
          alias  = "eu"
          region = var.second
        }
        provider "google" {
          alias  = "eu"
          region = "europe-west1"
        }
        module "m" {
          source    = "./m"
          providers = { aws = aws.eu }
        }`,
      // In the module `aws` is the configuration that the call gives it,
      // whether the resource names it or not.
      'm/main.tf': `${DB()}${DB('y', '\n  provider = aws')}`,
    }
    expect(await regionOf(files)).toEqual(known('eu-west-1'))
    expect(await regionOf(files, 'y')).toEqual(known('eu-west-1'))
  })

  it('is the one of its own provider block, read with the values of the call', async () => {
    const region = await regionOf({
      'main.tf': `
        provider "aws" { region = "us-east-1" }
        module "m" {
          source = "./m"
          region = "eu-west-1"
        }`,
      'm/main.tf': `
        variable "region" {}
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is the one of its own provider block, whichever file of the module has it', async () => {
    const region = await regionOf({
      'main.tf': `
        provider "aws" { region = "us-east-1" }
        module "m" {
          source = "./m"
        }`,
      'm/main.tf': DB(),
      'm/providers.tf': 'provider "aws" { region = "eu-west-1" }',
      'm/variables.tf': 'variable "unused" {}',
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is the one of the alias that the call gives an alias of the module', async () => {
    const files = {
      'main.tf': `
        provider "aws" {
          region = "us-east-1"
        }
        provider "aws" {
          alias  = "west"
          region = "eu-west-1"
        }
        module "m" {
          source    = "./m"
          providers = { aws.replica = aws.west }
        }`,
      'm/main.tf': `${DB('x', '\n  provider = aws.replica')}${DB('y')}`,
    }
    expect(await regionOf(files)).toEqual(known('eu-west-1'))
    expect(await regionOf(files, 'y')).toEqual(known('us-east-1'))
  })

  it('is the one of the default configuration that the call gives an alias of the module', async () => {
    const files = {
      'main.tf': `
        provider "aws" {
          region = "us-east-1"
        }
        provider "aws" {
          alias  = "replica"
          region = "ap-south-1"
        }
        module "m" {
          source    = "./m"
          providers = { aws.primary = aws.replica, aws.replica = aws }
        }`,
      'm/main.tf': `${DB('x', '\n  provider = aws.replica')}${DB('y', '\n  provider = aws.primary')}`,
    }
    expect(await regionOf(files)).toEqual(known('us-east-1'))
    expect(await regionOf(files, 'y')).toEqual(known('ap-south-1'))
  })

  it("is the caller's, where the module has a configuration of that name too", async () => {
    const files = {
      'main.tf': `
        provider "aws" {
          region = "us-east-1"
        }
        provider "aws" {
          alias  = "eu"
          region = "eu-west-1"
        }
        module "m" {
          source    = "./m"
          providers = { aws = aws.eu }
        }`,
      'm/main.tf': `
        provider "aws" {
          alias  = "eu"
          region = "eu-central-1"
        }${DB()}${DB('y', '\n  provider = aws.eu')}`,
    }
    expect(await regionOf(files)).toEqual(known('eu-west-1'))
    expect(await regionOf(files, 'y')).toEqual(known('eu-central-1'))
  })

  it('goes on into a module that the module calls', async () => {
    const region = await regionOf({
      'main.tf': `
        provider "aws" {
          region = "us-east-1"
        }
        provider "aws" {
          alias  = "eu"
          region = "eu-west-1"
        }
        module "stack" {
          source    = "./stack"
          providers = { aws = aws.eu }
        }`,
      'stack/main.tf': 'module "db" { source = "./db" }',
      'stack/db/main.tf': DB(),
    })
    expect(region).toEqual(known('eu-west-1'))
  })

  it('is none where the call gives a configuration that has no region', async () => {
    const region = await regionOf({
      'main.tf': `
        provider "aws" {
          region = "us-east-1"
        }
        provider "aws" {
          alias = "other"
        }
        module "m" {
          source    = "./m"
          providers = { aws = aws.other }
        }`,
      'm/main.tf': DB(),
    })
    expect(region).toBeUndefined()
  })

  it('is not known where the call gives its own provider block a text that the root does not work out', async () => {
    // The module has a variable `pre` of its own, with which the text would
    // be the name of a region.
    const files = (region: string, inModule = 'var.region') => ({
      'main.tf': `
        variable "pre" {}
        locals {
          r = "eu-west-1"
        }
        module "m" {
          source = "./m"
          region = ${region}
        }`,
      'm/main.tf': `
        variable "region" {}
        variable "pre" {
          default = "eu"
        }
        locals {
          r = var.region
        }
        provider "aws" { region = ${inModule} }${DB()}`,
    })
    for (const inModule of ['var.region', 'local.r'])
      expect(
        await regionOf(files('"${var.pre}-west-1"', inModule)),
      ).toMatchObject({
        kind: 'unresolved',
        because:
          'the call of this module gives a value that pluvian does not know',
      })
    // A function of it is not worked out anyway, and says so.
    expect(
      await regionOf(files('"${var.pre}-west-1"', 'lower(var.region)')),
    ).toMatchObject({
      kind: 'unresolved',
      because: 'an expression that pluvian does not work out, with var.region',
    })
    expect(await regionOf(files('local.r'))).toEqual(known('eu-west-1'))
  })

  it('is the one that the root writes for an element, beside a value that it does not work out', async () => {
    // Each element has a region and the address of a key, which the root
    // does not work out. The module calls one more module for each element.
    const files = (region: string) => ({
      'main.tf': `
        variable "pre" {}
        resource "aws_kms_key" "k" {}
        module "m" {
          source = "./m"
          cfgs   = { a = { region = ${region}, key = aws_kms_key.k.arn } }
        }`,
      'm/main.tf': `
        variable "cfgs" {}
        variable "pre" {
          default = "eu"
        }
        module "n" {
          source   = "./n"
          for_each = var.cfgs
          region   = each.value.region
        }`,
      'm/n/main.tf': `
        variable "region" {}
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(await regionOf(files('"eu-west-1"'))).toEqual(known('eu-west-1'))
    // The region itself is a text that the root does not work out.
    expect(await regionOf(files('"${var.pre}-west-1"'))).toMatchObject({
      kind: 'unresolved',
      because:
        'the call of this module gives a value that pluvian does not know',
    })
  })

  it('is not the one of another element, whose key is written with the name of the unknown after it', async () => {
    // The call leaves a key as it is written, and pluvian keeps the first
    // one with the unknown after it. The second is written so: one key for
    // the two.
    const region = await regionOf({
      'main.tf': `
        variable "pre" {}
        variable "k" {
          default = "k"
        }
        variable "__pluvian_unknown_module_argument__" {
          default = "z"
        }
        module "m" {
          source = "./m"
          regions = {
            "\${var.k}" = "\${var.pre}-west-1"
            "\${var.k}\${var.__pluvian_unknown_module_argument__}" = "eu-west-1"
          }
        }`,
      'm/main.tf': `
        variable "regions" {}
        module "n" {
          source   = "./n"
          for_each = var.regions
          region   = each.value
        }`,
      'm/n/main.tf': `
        variable "region" {}
        variable "pre" {
          default = "eu"
        }
        provider "aws" { region = var.region }${DB()}`,
    })
    expect(region).toMatchObject({
      kind: 'unresolved',
      because:
        'the call of this module gives a value that pluvian does not know',
    })
  })

  it('is not known where the root does not know it', async () => {
    const region = await regionOf({
      'main.tf': `
        variable "region" {}
        provider "aws" { region = var.region }
        module "m" { source = "./m" }`,
      'm/main.tf': DB(),
    })
    expect(region).toMatchObject({
      kind: 'unresolved',
      because: 'var.region has no value in the project',
    })
  })
})
