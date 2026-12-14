import { parse } from '@cdktf/hcl2json'
import { describe, expect, it } from 'vitest'
import {
  buildSchema,
  computedRefs,
  rootVariables,
  type ParsedFile,
} from '../../scripts/oracle/schema'

const file = async (
  dir: string,
  text: string,
  base = 'main.tf',
): Promise<ParsedFile> => ({
  dir,
  name: `${dir}/${base}`,
  json: (await parse(`${dir}/${base}`, text)) as Record<string, unknown>,
})

describe('buildSchema', () => {
  it('declares what each resource type is given, with the real type where known', async () => {
    const f = await file(
      'tf',
      `resource "aws_db_instance" "a" {
  password          = var.pw
  storage_encrypted = "true"
  instance_class    = "db.t3.micro"
  count             = 1
  lifecycle {
    ignore_changes = all
  }
}
resource "aws_db_instance" "b" {
  backup_retention_period = 7
}`,
    )
    expect(buildSchema([f]).aws_db_instance).toEqual({
      attributes: {
        password: { type: 'string', optional: true },
        storage_encrypted: { type: 'boolean', optional: true },
        instance_class: { type: 'string', optional: true },
        backup_retention_period: { type: 'integer', optional: true },
      },
      blocks: {},
    })
  })

  it('declares blocks, `dynamic` ones by their content, and nested ones', async () => {
    const f = await file(
      'tf',
      `resource "aws_security_group" "s" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  dynamic "ingress" {
    for_each = var.rules
    content {
      ipv6_cidr_blocks = ingress.value
    }
  }
}
resource "aws_mq_broker" "m" {
  user {
    inner {
      l1 {
        pw = "x"
      }
    }
  }
}`,
    )
    const s = buildSchema([f])
    expect(s.aws_security_group).toEqual({
      attributes: {},
      blocks: {
        ingress: {
          attributes: {
            from_port: { type: 'integer', optional: true },
            to_port: { type: 'integer', optional: true },
            protocol: { type: 'string', optional: true },
            cidr_blocks: {
              type: 'list',
              optional: true,
              list: { type: 'string' },
            },
            ipv6_cidr_blocks: {
              type: 'list',
              optional: true,
              list: { type: 'string' },
            },
          },
          blocks: {},
          mode: 'list',
        },
      },
    })
    expect(s.aws_mq_broker?.blocks.user?.blocks.inner?.blocks.l1).toEqual({
      attributes: { pw: { type: 'string', optional: true } },
      blocks: {},
      mode: 'list',
    })
  })

  it('guesses a type from a written value it has no entry for', async () => {
    const f = await file(
      'tf',
      `resource "aws_x" "a" {
  n    = 3
  b    = false
  l    = ["a", "b"]
  tags = { env = "x" }
}`,
    )
    expect(buildSchema([f]).aws_x?.attributes).toEqual({
      n: { type: 'number', optional: true },
      b: { type: 'boolean', optional: true },
      l: { type: 'list', optional: true, list: { type: 'string' } },
      tags: { type: 'map', optional: true, map: { type: 'string' } },
    })
  })

  it('declares a block written as an attribute as a list of objects', async () => {
    const f = await file(
      'tf',
      `resource "aws_security_group" "s" {
  ingress = local.rules
}`,
    )
    const ingress = buildSchema([f]).aws_security_group?.attributes.ingress
    expect(ingress?.type).toBe('list')
    expect(ingress?.list?.type).toBe('object')
    expect(ingress?.list?.object?.from_port).toEqual({
      type: 'integer',
      optional: true,
    })
  })

  it('leaves out `id`: the mock gives every resource one', async () => {
    const f = await file(
      'tf',
      `resource "aws_s3_bucket" "b" {
  id     = "x"
  bucket = "b"
}
resource "aws_s3_bucket" "c" {
  bucket = aws_s3_bucket.b.id
}`,
    )
    expect(buildSchema([f]).aws_s3_bucket?.attributes).toEqual({
      bucket: { type: 'string', optional: true },
    })
  })

  it('adds the attributes other blocks read but no block sets, as computed', async () => {
    const f = await file(
      'tf',
      `resource "random_password" "p" {
  length = 16
}
resource "aws_db_instance" "a" {
  password = random_password.p.result
}`,
    )
    expect(buildSchema([f]).random_password?.attributes).toEqual({
      length: { type: 'integer', optional: true },
      result: { type: 'string', optional: true, computed: true },
    })
  })
})

describe('computedRefs', () => {
  it('finds each attribute read from a resource of the same folder that it does not set', async () => {
    const root = await file(
      'tf',
      `resource "random_password" "p" {
  length = 16
}
resource "aws_db_instance" "a" {
  password = "x-\${random_password.p.result}"
  tags     = { a = aws_db_instance.b[0].arn, b = aws_db_instance.b[*].arn }
}
resource "aws_db_instance" "b" {
  password = random_password.p.length
}
output "o" {
  value = module.m.out
}`,
    )
    const child = await file(
      'modules/m',
      `output "out" {
  value = random_password.p.result
}`,
    )
    expect(computedRefs([root, child])).toEqual([
      { dir: 'tf', type: 'aws_db_instance', name: 'b', attr: 'arn' },
      { dir: 'tf', type: 'random_password', name: 'p', attr: 'result' },
    ])
  })
  // The association run makes each instance's value its own.
  it('says how a resource that is read repeats', async () => {
    const f = await file(
      'tf',
      `resource "aws_s3_bucket" "c" {
  count = 2
}
resource "aws_s3_bucket" "e" {
  for_each = toset(["x"])
}
resource "aws_s3_bucket_versioning" "v" {
  bucket = aws_s3_bucket.c[0].id
  tags   = { e = aws_s3_bucket.e["x"].id }
}`,
    )
    expect(computedRefs([f])).toEqual([
      {
        dir: 'tf',
        type: 'aws_s3_bucket',
        name: 'c',
        attr: 'id',
        each: 'count',
      },
      {
        dir: 'tf',
        type: 'aws_s3_bucket',
        name: 'e',
        attr: 'id',
        each: 'for_each',
      },
    ])
  })
})

describe('rootVariables', () => {
  it('gives each root variable its type, and whether a default sets it', async () => {
    const f = await file(
      'tf',
      `variable "c" {
  type = bool
}
variable "pw" {}
variable "n" {
  type    = number
  default = 3
}
variable "z" {
  default = null
}
variable "m" {
  type = map(string)
}`,
    )
    expect(rootVariables([f], 'tf')).toEqual([
      { name: 'c', type: 'bool', free: true },
      { name: 'm', type: 'map(string)', free: true },
      { name: 'n', type: 'number', free: false },
      { name: 'pw', type: undefined, free: true },
      { name: 'z', type: undefined, free: false },
    ])
  })

  // Terraform merges an override file into the declaration it names.
  it('reads a variable as an override file leaves it', async () => {
    const files = [
      await file('tf', 'variable "pw" {}\nvariable "t" { type = string }'),
      await file('tf', 'variable "pw" { default = "S3cret" }', 'a_override.tf'),
      await file('tf', 'variable "t" { type = number }', 'override.tf'),
      await file('tf', 'variable "u" {}', 'overrides.tf'),
      // hcl2json reads only native syntax: this is what a JSON file holds.
      {
        dir: 'tf',
        name: 'tf/z_override.tf.json',
        json: { variable: { u: { type: 'bool' } } },
      },
    ]
    expect(rootVariables(files, 'tf')).toEqual([
      { name: 'pw', type: undefined, free: false },
      { name: 't', type: 'number', free: true },
      { name: 'u', type: 'bool', free: true },
    ])
  })

  it('reads the override files last, whatever their order', async () => {
    const files = [
      await file('tf', 'variable "t" { type = number }', 'override.tf'),
      await file('tf', 'variable "t" { type = string }'),
    ]
    expect(rootVariables(files, 'tf')).toEqual([
      { name: 't', type: 'number', free: true },
    ])
  })
})
