import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'

/**
 * Whether a secret attribute is marked as shown not written in the `.tf`
 * files (`notWritten`), through module calls: an argument is judged in the
 * caller's scope, where it is written, and the module reads that verdict.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function passwordOf(
  files: Record<string, string>,
): Promise<{ kind: string; notWritten?: boolean } | undefined> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-unwritten-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  const r = await parseTf(path.join(dir, 'env'), dir)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  const db = r.value.resources.find((x) => x.type === 'aws_db_instance')
  return db?.attributes.password
}

const MODULE = `
variable "pw" {}
resource "aws_db_instance" "this" { password = var.pw }
`

const call = (args: string, extra = '') => ({
  'env/main.tf': `${extra}
module "db" {
  source = "../modules/db"
  ${args}
}`,
  'modules/db/main.tf': MODULE,
})

describe('parseTf — notWritten', () => {
  it('marks a root resource reference', async () => {
    expect(
      await passwordOf({
        'env/main.tf': `
resource "random_password" "p" { length = 16 }
resource "aws_db_instance" "x" { password = random_password.p.result }`,
      }),
    ).toMatchObject({ kind: 'unresolved', notWritten: true })
  })

  it('marks a root variable with no default', async () => {
    expect(
      await passwordOf({
        'env/main.tf': `
variable "pw" {}
resource "aws_db_instance" "x" { password = var.pw }`,
      }),
    ).toMatchObject({ notWritten: true })
  })

  // What the type of a variable drops is still written in the file.
  it('leaves unmarked a part of an object that has a text', async () => {
    const type =
      'type = object({ on = optional(bool), pw = optional(string, "x") })'
    const objectWith = (rest: string) => `
variable "db" {
  ${type}
  default = { ${rest} }
}`
    for (const rest of [
      'on = true, pw = "y"',
      'on = true, note = "y"',
      'on = true, note = { a = "y" }',
      'note = "y"',
    ]) {
      const v = await passwordOf({
        'env/main.tf': `${objectWith(rest)}
resource "aws_db_instance" "x" { password = var.db.pw }`,
      })
      expect(v?.kind).toBe('unresolved')
      expect(v?.notWritten).toBeUndefined()
      const given = await passwordOf(call('pw = var.db.pw', objectWith(rest)))
      expect(given?.kind).toBe('unresolved')
      expect(given?.notWritten).toBeUndefined()
    }
  })

  it('leaves unmarked a part of such an object in a copy that a call makes', async () => {
    const TYPE = 'object({ on = bool, pw = optional(string, "x") })'
    const objects = `
variable "dbs" {
  type    = map(${TYPE})
  default = { a = { on = true, note = "y" } }
}
locals {
  dbs = var.dbs
}`
    const inModule = (value: string, type = TYPE) => `
variable "db" {
  type = ${type}
}
resource "aws_db_instance" "x" { password = ${value} }`
    const each = (dbs: string, args: string, module: string) => ({
      'env/main.tf': `${objects}
module "m" {
  source   = "../m"
  for_each = ${dbs}
  ${args}
}`,
      'm/main.tf': module,
    })
    const cases = [
      each('var.dbs', 'db = each.value', inModule('var.db.pw')),
      each('local.dbs', 'db = each.value', inModule('var.db.pw')),
      each('var.dbs', 'db = each.value.pw', inModule('var.db', 'string')),
      each('var.dbs', 'db = merge(each.value, {})', inModule('var.db.pw')),
      each('{ b = var.dbs["a"] }', 'db = each.value', inModule('var.db.pw')),
      each(
        'var.dbs',
        'db = { of = each.value }',
        inModule('var.db.of.pw', `object({ of = ${TYPE} })`),
      ),
      {
        'env/main.tf': `${objects}
module "m" {
  source = "../m"
  dbs    = var.dbs
}`,
        'm/main.tf': `
variable "dbs" {
  type = map(${TYPE})
}
module "n" {
  source   = "../n"
  for_each = var.dbs
  db       = each.value
}`,
        'n/main.tf': inModule('var.db.pw'),
      },
      {
        'env/main.tf': `${objects}
module "m" {
  source = "../m"
  dbs    = var.dbs
}`,
        'm/main.tf': `
variable "dbs" {
  type = map(${TYPE})
}
resource "aws_db_instance" "x" {
  for_each = var.dbs
  password = each.value.pw
}`,
      },
    ]
    for (const files of cases) {
      const v = await passwordOf(files)
      expect(v?.kind).toBe('unresolved')
      expect(v?.notWritten, files['env/main.tf']).toBeUndefined()
    }
  })

  it('leaves unmarked a reference to an undeclared resource', async () => {
    const v = await passwordOf({
      'env/main.tf': `resource "aws_db_instance" "x" { password = user.value.password }`,
    })
    expect(v?.kind).toBe('unresolved')
    expect(v?.notWritten).toBeUndefined()
  })

  // terraform-aws-lambda's examples: the standard Secrets Manager shape.
  it('marks a jsonencode of references, written over several lines', async () => {
    expect(
      await passwordOf({
        'env/main.tf': `
resource "random_password" "p" { length = 16 }
resource "random_pet" "u" {}
resource "aws_db_instance" "x" {
  password = jsonencode({
    username = random_pet.u.id
    password = random_password.p.result
  })
}`,
      }),
    ).toMatchObject({ notWritten: true })
  })

  // cloudposse/terraform-aws-rds: the condition holds numbers, the branches do not.
  it('marks a conditional whose branches are unwritten', async () => {
    expect(
      await passwordOf({
        'env/main.tf': `
variable "replicate_source_db" { default = null }
variable "database_password" { default = null }
locals {
  is_replica = try(length(var.replicate_source_db), 0) > 0
}
resource "aws_db_instance" "x" {
  password = local.is_replica ? null : var.database_password
}`,
      }),
    ).toMatchObject({ notWritten: true })
  })

  it('marks an argument that is a caller variable with no default', async () => {
    expect(
      await passwordOf(call('pw = var.rootpw', 'variable "rootpw" {}')),
    ).toMatchObject({ notWritten: true })
  })

  it('marks an argument naming a resource declared in the caller', async () => {
    expect(
      await passwordOf(
        call(
          'pw = random_password.p.result',
          'resource "random_password" "p" { length = 16 }',
        ),
      ),
    ).toMatchObject({ notWritten: true })
  })

  // An unkeyed call has no element: each.value is unknowable (call-args.ts).
  it('leaves unmarked an each.value with no element', async () => {
    const v = await passwordOf(
      call('for_each = var.dbs\n  pw = each.value', 'variable "dbs" {}'),
    )
    expect(v?.notWritten).toBeUndefined()
  })

  it('marks an each.value whose element names a resource', async () => {
    expect(
      await passwordOf(
        call(
          'for_each = { a = random_password.p.result }\n  pw = each.value',
          'resource "random_password" "p" { length = 16 }',
        ),
      ),
    ).toMatchObject({ notWritten: true })
  })

  // The caller's `var.secret` has a default; the module happens to have a
  // `var.secret` with none. Read in the module, the text would look unset.
  it('judges a compound argument in the caller’s scope, not the module’s', async () => {
    const v = await passwordOf({
      'env/main.tf': `
variable "secret" { default = "S3cret" }
variable "on" {}
resource "random_password" "p" { length = 16 }
module "db" {
  source = "../modules/db"
  pw     = var.on ? random_password.p.result : var.secret
  secret = random_password.p.result
}`,
      'modules/db/main.tf': `
variable "pw" {}
variable "secret" {}
resource "aws_db_instance" "this" { password = var.pw }`,
    })
    expect(v?.notWritten).toBeUndefined()
  })

  it('carries the verdict through a nested call', async () => {
    expect(
      await passwordOf({
        'env/main.tf': `
variable "rootpw" {}
module "outer" {
  source = "../modules/outer"
  pw     = var.rootpw
}`,
        'modules/outer/main.tf': `
variable "pw" {}
module "db" {
  source = "../db"
  pw     = var.pw
}`,
        'modules/db/main.tf': MODULE,
      }),
    ).toMatchObject({ notWritten: true })
  })

  it('leaves unmarked a literal passed through a nested call', async () => {
    const v = await passwordOf({
      'env/main.tf': `
module "outer" {
  source = "../modules/outer"
  pw     = "S3cret"
}`,
      'modules/outer/main.tf': `
variable "pw" {}
module "db" {
  source = "../db"
  pw     = "\${var.pw}-x"
}`,
      'modules/db/main.tf': MODULE,
    })
    expect(v?.notWritten).toBeUndefined()
  })
})
