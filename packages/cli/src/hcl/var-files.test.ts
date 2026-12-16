import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'
import { evaluate } from '../engine/evaluate'
import { rule, Rule } from '../spec/rule'
import { AwsAttribute, AwsResource, DataResource, Port } from '../vocabulary'
import { RESERVED_UNKNOWN_VARIABLE } from './unwritten'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

/** Writes the files. The root is `env`, beside the modules it calls. */
function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-var-files-'))
  made.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  return dir
}

const parse = (files: Record<string, string>) => {
  const dir = project(files)
  return parseTf(path.join(dir, 'env'), dir)
}

async function read(files: Record<string, string>) {
  const r = await parse(files)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.value
}

/** What `var.x` is, for a root that declares it like this. */
async function valueOf(
  variable: string,
  files: Record<string, string>,
): Promise<unknown> {
  const { resources } = await read({
    'env/main.tf': `${variable}\nresource "aws_instance" "i" {\n  ami = var.x\n}\n`,
    ...files,
  })
  const ami = resources[0]?.attributes.ami
  return ami?.kind === 'literal' ? ami.value : ami?.kind
}

const X = 'variable "x" {}'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.message('m').validate(0) as { ok: true; value: Rule }).value

/** What a rule says: its violations, what it cannot tell, or that it passes. */
async function says(
  b: ReturnType<typeof rule>,
  files: Record<string, string>,
): Promise<string[]> {
  const { resources } = await read(files)
  const report = evaluate([valid(b)], resources)
  return [
    ...report.violations.map((v) => `violation: ${v.detail}`),
    ...report.couldNotEvaluate.map(() => 'unknown'),
    ...(report.passed > 0 ? ['passed'] : []),
  ]
}

const noSsh = () =>
  rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH)
const noSecret = () =>
  rule().resource(AwsResource.DbInstance).denyLiteral(AwsAttribute.Password)

const OPEN = ['violation: port 22 open to 0.0.0.0/0']
const HARDCODED = ['violation: hardcoded value — use a reference: password']

const group = (from = 'cidr_blocks = var.from') => `
resource "aws_security_group" "g" {
  ingress {
    from_port = 22
    to_port   = 22
    protocol  = "tcp"
    ${from}
  }
}
`

describe('the files Terraform loads the values of variables from', () => {
  // As `collectVariableValues` of Terraform does (`internal/command/meta_vars.go`).
  it.each([
    ['terraform.tfvars', 'x = "two"', undefined, ''],
    ['terraform.tfvars.json', '{"x": "two"}', 'terraform.tfvars', 'x = "one"'],
    ['a.auto.tfvars', 'x = "two"', 'terraform.tfvars.json', '{"x": "one"}'],
    ['a.auto.tfvars.json', '{"x": "two"}', 'a.auto.tfvars', 'x = "one"'],
    ['b.auto.tfvars', 'x = "two"', 'a.auto.tfvars.json', '{"x": "one"}'],
    // In the order of the bytes, not of a language.
    ['a.auto.tfvars', 'x = "two"', 'B.auto.tfvars', 'x = "one"'],
    ['\u{1f600}.auto.tfvars', 'x = "two"', '\uff5e.auto.tfvars', 'x = "one"'],
    ['.auto.tfvars', 'x = "two"', 'terraform.tfvars', 'x = "one"'],
  ])('%s wins over what is before it', async (later, two, earlier, one) => {
    const files = {
      [`env/${later}`]: two,
      ...(earlier !== undefined && { [`env/${earlier}`]: one }),
    }
    expect(await valueOf('variable "x" { default = "zero" }', files)).toBe(
      'two',
    )
  })

  it.each([
    'prod.tfvars',
    'x.tfvars.json',
    'terraform.tfvars.bak',
    'auto.tfvars',
    'a.auto.tfvars.json.bak',
    'sub/terraform.tfvars',
    '../terraform.tfvars',
    'a.auto.tfvars/terraform.tfvars',
  ])('%s is none of them', async (file) => {
    expect(await valueOf(X, { [`env/${file}`]: 'x = "two"' })).toBe(
      'unresolved',
    )
  })

  // The tools ask the disk for the first two by name, so it decides. They look
  // through the names of the folder for the others.
  it.each([
    ['Terraform.TFVARS', 'x = "two"', 'terraform.tfvars'],
    ['terraform.tfvars.JSON', '{"x": "two"}', 'terraform.tfvars.json'],
    ['a.AUTO.tfvars', 'x = "two"', undefined],
  ])('%s is one if the disk says so', async (name, text, asked) => {
    const dir = project({ [`env/${name}`]: text })
    const found =
      asked !== undefined && fs.existsSync(path.join(dir, 'env', asked))
    expect(await valueOf(X, { [`env/${name}`]: text })).toBe(
      found ? 'two' : 'unresolved',
    )
  })

  it('may be reached by a link', async () => {
    const dir = project({
      'env/main.tf': `${X}\nresource "aws_instance" "i" {\n  ami = var.x\n}\n`,
      'common.tfvars': 'x = "two"',
    })
    fs.symlinkSync(
      '../common.tfvars',
      path.join(dir, 'env', 'common.auto.tfvars'),
    )
    // The file these lead to is often not committed: then there are no values.
    for (const name of ['terraform.tfvars', 'z.auto.tfvars'])
      fs.symlinkSync('nowhere', path.join(dir, 'env', name))
    const r = await parseTf(path.join(dir, 'env'), dir)
    expect(r.ok && r.value.resources[0]?.attributes.ami).toMatchObject({
      kind: 'literal',
      value: 'two',
    })
  })

  // Linux allows names that are no text. Node gives each such byte as this
  // character, so two files can have one name, and only one would be read.
  it('are not read where a name may be another one', async () => {
    const name = 'zz\ufffd.auto.tfvars'
    const r = await parse({ 'env/main.tf': X, [`env/${name}`]: 'x = 1' })
    if (r.ok || r.error.kind !== 'ParseFailed') throw new Error('no error')
    expect(path.basename(r.error.file)).toBe(name)
    expect(r.error.detail).toMatch(/name/)
  })

  it('set only the variables that the root declares', async () => {
    const files = { 'env/terraform.tfvars': 'other = "two"\nx = "one"' }
    expect(await valueOf(X, files)).toBe('one')
    expect(await valueOf('', files)).toBe('unresolved')
  })

  it('do not set the variables of a module, or of another root', async () => {
    const files = {
      'env/main.tf': 'module "m" {\n  source = "../m"\n}\n',
      'env/terraform.tfvars': 'from = ["0.0.0.0/0"]',
      'm/main.tf': `variable "from" {}${group()}`,
      'm/terraform.tfvars': 'from = ["0.0.0.0/0"]',
    }
    expect(await says(noSsh(), files)).toEqual(['unknown'])
  })
})

describe('the values in them', () => {
  it('decide, in place of the default', async () => {
    const main = `variable "from" {\n  default = ["DEFAULT"]\n}${group()}`
    const says_ = (def: string, given: string) =>
      says(noSsh(), {
        'env/main.tf': main.replace('DEFAULT', def),
        'env/terraform.tfvars': `from = ["${given}"]`,
      })
    expect(await says_('10.0.0.0/8', '0.0.0.0/0')).toEqual(OPEN)
    expect(await says_('0.0.0.0/0', '10.0.0.0/8')).toEqual(['passed'])
  })

  it('reach a module through its arguments', async () => {
    const files = {
      'env/main.tf':
        'variable "open" {}\nmodule "m" {\n  source = "../m"\n  from = var.open\n}\n',
      'env/terraform.tfvars': 'open = ["0.0.0.0/0"]',
      'm/main.tf': `variable "from" {}${group()}`,
    }
    expect(await says(noSsh(), files)).toEqual(OPEN)
  })

  it('reach the default tags of a provider', async () => {
    const tagged = (given?: string) =>
      says(
        rule()
          .resource(AwsResource.Instance)
          .mustHaveTags('team' as never, 'cost' as never),
        {
          'env/main.tf':
            'variable "tags" {\n  default = { team = "a", cost = "x" }\n}\n' +
            'provider "aws" {\n  default_tags {\n    tags = var.tags\n  }\n}\n' +
            'resource "aws_instance" "i" {}\n',
          ...(given && { 'env/terraform.tfvars': given }),
        },
      )
    expect(await tagged()).toEqual(['passed'])
    expect(await tagged('tags = { team = "a" }')).toEqual([
      expect.stringMatching(/^violation: .*cost/),
    ])
  })

  it('say how many there are of a resource', async () => {
    const main = (count: string) =>
      `variable "n" {}\nresource "aws_instance" "i" {\n  ${count}\n}\n`
    const made_ = async (count: string, given: string) =>
      (
        await read({
          'env/main.tf': main(count),
          'env/terraform.tfvars': given,
        })
      ).resources.length
    expect(await made_('count = var.n', 'n = 0')).toBe(0)
    expect(await made_('count = var.n', 'n = 2')).toBe(2)
    expect(await made_('count = var.n', 'n = "0"')).toBe(0)
    expect(await made_('count = var.n', 'n = "2"')).toBe(2)
    expect(await made_('for_each = var.n', 'n = { a = 1, b = 2, c = 3 }')).toBe(
      3,
    )
  })

  it('are what the type of the variable makes of them', async () => {
    const typed = (type: string, given: string) =>
      valueOf(`variable "x" {\n  type = ${type}\n}`, {
        'env/terraform.tfvars': `x = ${given}`,
      })
    expect(await typed('string', '22')).toBe('22')
    expect(await typed('string', 'true')).toBe('true')
    expect(await typed('"string"', '22')).toBe('22')
    expect(await typed('number', '"22"')).toBe(22)
    expect(await typed('number', '"-1.5"')).toBe(-1.5)
    expect(await typed('bool', '"true"')).toBe(true)
    expect(await typed('bool', '"0"')).toBe(false)
    // Terraform refuses these, and a type of `any` changes nothing.
    expect(await typed('number', '"many"')).toBe('many')
    expect(await typed('number', '""')).toBe('')
    expect(await typed('bool', '"yes"')).toBe('yes')
    expect(await typed('string', '["22"]')).toBe('unresolved')
    expect(await typed('string', 'null')).toBe('unresolved')
    expect(await typed('any', '"22"')).toBe('22')
  })

  // `1 == "1"` is not true in Terraform, and the branch would be the wrong one.
  it('are compared as their type', async () => {
    const files = {
      'env/main.tf':
        'variable "n" {\n  type = string\n}\n' +
        group('cidr_blocks = [var.n == "1" ? "0.0.0.0/0" : "10.0.0.0/8"]'),
      'env/terraform.tfvars': 'n = 1',
    }
    expect(await says(noSsh(), files)).toEqual(OPEN)
  })

  it('decide as what they are, also as a text', async () => {
    const database = (body: string) =>
      `resource "aws_db_instance" "d" {\n  ${body}\n}\n`
    const of = async (
      b: ReturnType<typeof rule>,
      attr: string,
      variable: string,
      given?: string,
    ) =>
      says(b.resource(AwsResource.DbInstance), {
        'env/main.tf': `variable "x" {\n  ${variable}\n}\n${database(`${attr} = var.x`)}`,
        ...(given !== undefined && {
          'env/terraform.tfvars': `x = ${given}`,
        }),
      })
    const open = (variable: string, given?: string) =>
      of(
        rule().denyWhenTrue(AwsAttribute.PubliclyAccessible),
        'publicly_accessible',
        variable,
        given,
      )
    const text = 'type = string\n  default = true'
    const isOpen = ['violation: must not be true: publicly_accessible']
    expect(await open(text)).toEqual(isOpen)
    for (const given of ['true', '"true"', '"1"'])
      for (const variable of [text, 'type = string', 'type = bool', ''])
        expect(await open(variable, given)).toEqual(isOpen)
    expect(await open(text, '"false"')).toEqual(['passed'])

    const kept = (variable: string, given: string) =>
      of(
        rule().mustBeAtLeast(AwsAttribute.BackupRetentionPeriod, 7),
        'backup_retention_period',
        variable,
        given,
      )
    for (const variable of ['type = string', 'type = number', '']) {
      expect(await kept(variable, '30')).toEqual(['passed'])
      expect(await kept(variable, '"30"')).toEqual(['passed'])
      expect(await kept(variable, '"3"')).toEqual([
        'violation: backup_retention_period must be >= 7',
      ])
    }
  })

  it('are the ports of a rule, also as a text', async () => {
    const main = `variable "p" {\n  type    = string\n  default = 22\n}\n${group(
      'cidr_blocks = ["0.0.0.0/0"]',
    ).replace('= 22', '= var.p')}`
    for (const p of ['22', '"22"'])
      expect(
        await says(noSsh(), {
          'env/main.tf': main,
          'env/terraform.tfvars': `p = ${p}`,
        }),
      ).toEqual(OPEN)
  })

  it('are not known where they are `null`', async () => {
    const files = { 'env/terraform.tfvars': 'x = null' }
    expect(await valueOf('variable "x" { default = "a" }', files)).toBe(
      'unresolved',
    )
    // Here Terraform takes the default.
    const variable = 'variable "x" {\n  default = "a"\n  nullable = false\n}'
    expect(await valueOf(variable, files)).toBe('a')
  })

  // It stands for what is not known: with a value, all that would be known.
  it('do not set the name that pluvian keeps for itself', async () => {
    const name = RESERVED_UNKNOWN_VARIABLE
    const { resources } = await read({
      'env/main.tf': `variable "${name}" {}\nresource "aws_instance" "i" {\n  ami = var.${name}\n}\n`,
      'env/terraform.tfvars': `${name} = "two"`,
    })
    expect(resources[0]?.attributes.ami?.kind).toBe('unresolved')
  })

  it('can name what is in every object of JavaScript', async () => {
    const files = {
      'env/main.tf':
        'variable "constructor" {}\nresource "aws_instance" "i" {\n  ami = var.constructor\n}\n',
      'env/terraform.tfvars': 'x = 1',
    }
    const { resources } = await read(files)
    expect(resources[0]?.attributes.ami?.kind).toBe('unresolved')
  })
})

describe('a secret in them', () => {
  const db = (password: string, more = '') =>
    `${more}\nresource "aws_db_instance" "d" {\n  ${password}\n}\n`
  const given = { 'env/terraform.tfvars': 'pw = "S3cret"' }

  // These files are mostly not committed, and pluvian cannot see whether one is.
  it('is not written in the `.tf` files', async () => {
    const pw = 'variable "pw" {}'
    const inLocal = `${pw}\nlocals {\n  pw = var.pw\n}`
    for (const main of [
      db('password = var.pw', pw),
      db('password = var.pw', 'variable "pw" { default = null }'),
      db('password = local.pw', inLocal),
      db('password = "${var.pw}"', pw),
    ])
      expect(await says(noSecret(), { 'env/main.tf': main, ...given })).toEqual(
        ['passed'],
      )
  })

  it('may also be an empty text, or a number', async () => {
    const main = db('password = var.pw', 'variable "pw" {}')
    for (const pw of ['""', '1234', 'true'])
      expect(
        await says(noSecret(), {
          'env/main.tf': main,
          'env/terraform.tfvars': `pw = ${pw}`,
        }),
      ).toEqual(['passed'])
  })

  it('leaves one that is the default in a `.tf` file', async () => {
    const main = (def: string) => ({
      'env/main.tf': db(
        'password = var.pw',
        `variable "pw" { default = ${def} }`,
      ),
    })
    const none = { 'env/terraform.tfvars': 'pw = null' }
    for (const def of ['"abc"', '""'])
      for (const file of [given, none])
        expect(await says(noSecret(), { ...main(def), ...file })).toEqual(
          HARDCODED,
        )
  })

  it('leaves one written beside it', async () => {
    const files = {
      'env/main.tf': db('password = "abc"', 'variable "pw" {}'),
      ...given,
    }
    expect(await says(noSecret(), files)).toEqual(HARDCODED)
    const others = 'variable "pw" {}\nlocals {\n  b = "abc"\n}'
    expect(
      await says(noSecret(), {
        'env/main.tf': db('password = "a-${local.b}"', others),
        ...given,
      }),
    ).toEqual(HARDCODED)
  })

  it('stays so in a module, and in one below it', async () => {
    const call = (source: string) =>
      `variable "pw" {}\nmodule "m" {\n  source = "${source}"\n  pw = var.pw\n}\n`
    const files = {
      'env/main.tf': call('../a'),
      'a/main.tf': call('../b'),
      'b/main.tf': db('password = var.pw', 'variable "pw" {}'),
      ...given,
    }
    expect(await says(noSecret(), files)).toEqual(['passed'])
  })

  // As it was before pluvian read these files.
  it('is not known in an element of a `for_each`', async () => {
    const users = {
      'env/terraform.tfvars': 'users = { a = { pw = "S3cret" } }',
    }
    const overUsers = 'for_each = var.users\n  password = each.value.pw'
    const declared = 'variable "users" {}'
    expect(
      await says(noSecret(), {
        'env/main.tf': db(overUsers, declared),
        ...users,
      }),
    ).toEqual(['unknown'])

    const call = (args: string) =>
      `${declared}\nmodule "m" {\n  source = "../m"\n  for_each = var.users\n  ${args}\n}\n`
    expect(
      await says(noSecret(), {
        'env/main.tf': call('pw = each.value.pw'),
        'm/main.tf': db('password = var.pw', 'variable "pw" {}'),
        ...users,
      }),
    ).toEqual(['unknown'])
    // An element that is written in the module.
    const own = 'for_each = { a = "abc" }\n  password = each.value'
    expect(
      await says(noSecret(), {
        'env/main.tf': call(''),
        'm/main.tf': db(own),
        ...users,
      }),
    ).toEqual(HARDCODED)
  })

  it('is not known with a written text around it, or beside it', async () => {
    const pw = 'variable "pw" {}'
    const mixed = `${pw}\nlocals {\n  pw = "a-${'$'}{var.pw}"\n}`
    const call = `${pw}\nmodule "m" {\n  source = "../m"\n  pw = "a-${'$'}{var.pw}"\n}\n`
    const module = db('password = var.pw', pw)
    const either = 'password = var.pw == "S3cret" ? var.pw : "abc"'
    const all: Record<string, string>[] = [
      { 'env/main.tf': db('password = "${var.pw}-a"', pw) },
      { 'env/main.tf': db('password = local.pw', mixed) },
      { 'env/main.tf': call, 'm/main.tf': module },
      { 'env/main.tf': db(either, pw) },
    ]
    for (const files of all)
      expect(await says(noSecret(), { ...files, ...given })).toEqual([
        'unknown',
      ])
  })

  // The same text can also be the value of another variable.
  it('does not hide one in a `.tf` file that is the same', async () => {
    const local = (pw: string) => `locals {\n  pw = "${pw}"\n}`
    const name = 'variable "name" {}'
    for (const [main, file] of [
      [db('password = local.pw', local('S3cret')), 'name = "S3cret"'],
      [db('password = local.pw', local('')), 'name = ""'],
      [
        db('password = var.pw', 'variable "pw" { default = "" }'),
        'name = ""\npw = ""',
      ],
      [db('count = 2\n  password = "Sup3r-${count.index}"'), 'name = 0'],
    ] as const) {
      const files = { 'env/main.tf': `${name}\n${main}` }
      const before = await says(noSecret(), files)
      expect(before).toContain(HARDCODED[0])
      expect(
        await says(noSecret(), { ...files, 'env/terraform.tfvars': file }),
      ).toEqual(before)
    }
  })

  // No text of such a default is in a `.tf` file, or only that of another one.
  it.each(['{}', '[]', '{ b = { pw = "abc" } }'])(
    'is not known where the default is %s',
    async (def) => {
      const users = `variable "users" { default = ${def} }`
      const overUsers = 'for_each = var.users'
      const call = `${users}\nmodule "m" {\n  source = "../m"\n  ${overUsers}\n  pw = PW\n}\n`
      const given = {
        'm/main.tf': db('password = var.pw', 'variable "pw" {}'),
        'env/terraform.tfvars': 'users = { a = { pw = "S3cret" } }',
      }
      for (const pw of ['each.value.pw', 'each.key', '"a-${each.value.pw}"'])
        for (const main of [
          db(`${overUsers}\n  password = ${pw}`, users),
          call.replace('PW', pw),
        ])
          expect(
            await says(noSecret(), { 'env/main.tf': main, ...given }),
          ).toEqual(['unknown'])
    },
  )

  it('is found where an element has a default, by its key', async () => {
    const users = 'variable "users" { default = { a = { pw = "abc" } } }'
    const overUsers = 'for_each = var.users'
    const call = `${users}\nmodule "m" {\n  source = "../m"\n  ${overUsers}\n  pw = each.value.pw\n}\n`
    for (const main of [
      db(`${overUsers}\n  password = each.value.pw`, users),
      call,
    ])
      expect(
        await says(noSecret(), {
          'env/main.tf': main,
          'm/main.tf': db('password = var.pw', 'variable "pw" {}'),
          'env/terraform.tfvars':
            'users = { a = { pw = "S3cret" }, b = { pw = "S3cret" } }',
        }),
      ).toEqual([...HARDCODED, 'unknown'])
  })

  // Its `each` is its own, and not that of the call.
  it('is not known in a data source with a `for_each`', async () => {
    const secret = rule()
      .resource(DataResource.AwsAmi)
      .denyLiteral(AwsAttribute.Password)
    const files = {
      'env/main.tf':
        'variable "users" { default = { a = "abc" } }\nmodule "m" {\n  source = "../m"\n  for_each = var.users\n}\n',
      'm/main.tf':
        'variable "x" {}\ndata "aws_ami" "d" {\n  for_each = var.x\n  password = each.value\n}\n',
      'env/terraform.tfvars': 'users = { a = "S3cret" }',
    }
    expect(await says(secret, files)).toEqual(['unknown'])
  })

  it('is found in a resource or a module that the file turns on', async () => {
    const on = { 'env/terraform.tfvars': 'n = 1\nnames = ["a"]' }
    const declared =
      'variable "n" { default = 0 }\nvariable "names" { default = [] }'
    const call = (how: string) =>
      `${declared}\nmodule "m" {\n  source = "../m"\n  ${how}\n}\n`
    const written = 'password = "abc"'
    for (const how of ['count = var.n', 'for_each = toset(var.names)'])
      for (const main of [db(`${how}\n  ${written}`, declared), call(how)]) {
        const files = { 'env/main.tf': main, 'm/main.tf': db(written) }
        expect(await says(noSecret(), files)).toEqual([])
        expect(await says(noSecret(), { ...files, ...on })).toEqual(HARDCODED)
      }
  })

  it('is judged the same in a block made by a `dynamic` one', async () => {
    const rules = () =>
      rule()
        .resource(AwsResource.MqBroker)
        .denyLiteral('user.password' as AwsAttribute)
    const broker = (users: string, password: string) => `
variable "users" {}
variable "pw" {}
variable "none" { default = [] }
variable "gone" { default = [1] }
variable "emptied" { default = [{ pw = "abc" }] }
resource "aws_mq_broker" "b" {
  dynamic "user" {
    for_each = ${users}
    content {
      password = ${password}
    }
  }
}
`
    const hardcoded = [
      'violation: hardcoded value — use a reference: user.password',
    ]
    const files = {
      'env/terraform.tfvars':
        'pw = "S3cret"\nusers = [{ pw = "S3cret" }]\nnone = [1]\ngone = []\nemptied = [{ pw = null }]',
    }
    for (const [users, password, expected, without] of [
      ['var.users', 'user.value.pw', ['unknown'], ['unknown']],
      ['var.users', '"abc"', hardcoded, hardcoded],
      ['var.users', '"S3cret"', hardcoded, hardcoded],
      ['[{ pw = var.pw }]', 'user.value.pw', ['passed'], ['passed']],
      ['[{ pw = "abc" }]', 'user.value.pw', hardcoded, hardcoded],
      ['var.users', '[user.value.pw]', ['unknown'], ['unknown']],
      ['var.users', '["S3cret", user.value.pw]', hardcoded, hardcoded],
      // A block that only the file makes.
      ['var.none', '"abc"', ['unknown'], ['passed']],
      ['var.none', '["abc"]', ['unknown'], ['passed']],
      // One that it leaves out, and one whose value it leaves out.
      ['var.gone', '"abc"', hardcoded, hardcoded],
      ['var.emptied', 'user.value.pw', hardcoded, hardcoded],
    ] as const) {
      const main = { 'env/main.tf': broker(users, password) }
      expect(await says(rules(), { ...main, ...files })).toEqual(expected)
      expect(await says(rules(), main)).toEqual(without)
    }
  })

  it('may be in a list', async () => {
    const rules = () =>
      rule()
        .resource(AwsResource.Instance)
        .denyLiteral('secrets' as AwsAttribute)
    const main = (list: string) =>
      `variable "pw" {}\nvariable "pws" {}\nresource "aws_instance" "i" {\n  secrets = ${list}\n}\n`
    const files = {
      'env/terraform.tfvars': 'pw = "S3cret"\npws = ["S3cret"]',
    }
    for (const [list, expected] of [
      ['[var.pw]', ['passed']],
      ['[var.pw, "abc"]', 1],
      ['concat(var.pws, [])', ['passed']],
    ] as const) {
      const got = await says(rules(), { 'env/main.tf': main(list), ...files })
      if (expected === 1) expect(got[0]).toMatch(/^violation: hardcoded/)
      else expect(got).toEqual(expected)
    }
  })

  it('is no written text in a `connection` block', async () => {
    const rules = () =>
      rule().resource(AwsResource.Instance).denyPlaintextConnectionSecret()
    const main = (variable: string) =>
      `${variable}\nresource "aws_instance" "i" {\n  connection {\n    password = var.pw\n  }\n}\n`
    expect(
      await says(rules(), {
        'env/main.tf': main('variable "pw" {}'),
        ...given,
      }),
    ).toEqual(['passed'])
    expect(
      await says(rules(), {
        'env/main.tf': main('variable "pw" { default = "abc" }'),
        ...given,
      }),
    ).toEqual([expect.stringMatching(/^violation: plaintext secret/)])
    const either = 'var.pw == "S3cret" ? "abc" : var.pw'
    const one = main('variable "pw" {}').replace('var.pw', either)
    expect(await says(rules(), { 'env/main.tf': one, ...given })).toEqual([
      'unknown',
    ])

    // With a `for_each`: the key `a` has a default, and `b` has none.
    const users = 'variable "users" { default = { a = { pw = "abc" } } }'
    const overUsers = 'for_each = var.users'
    const block = (pw: string, more = '') =>
      `resource "aws_instance" "i" {\n  ${more}\n  connection {\n    password = ${pw}\n  }\n}\n`
    for (const pw of ['each.value.pw', '"${each.key}-abc"'])
      for (const files of [
        { 'env/main.tf': `${users}\n${block(pw, overUsers)}` },
        {
          'env/main.tf': `${users}\nmodule "m" {\n  source = "../m"\n  ${overUsers}\n  pw = ${pw}\n}\n`,
          'm/main.tf': `variable "pw" {}\n${block('var.pw')}`,
        },
      ])
        expect(
          await says(rules(), {
            ...(files as Record<string, string>),
            'env/terraform.tfvars': 'users = { a = {}, b = { pw = "S3cret" } }',
          }),
        ).toEqual([expect.stringMatching(/^violation: plaintext/), 'unknown'])
  })

  it('is none where a module gets a generated one, by way of `each`', async () => {
    const files = (value: string) => ({
      'env/main.tf':
        'resource "random_password" "p" {}\n' +
        `module "m" {\n  source = "../m"\n  for_each = { a = ${value} }\n  pw = trimspace(each.value)\n}\n`,
      'm/main.tf':
        'variable "pw" {}\nresource "aws_instance" "i" {\n  connection {\n    password = var.pw\n  }\n}\n',
    })
    const b = () =>
      rule().resource(AwsResource.Instance).denyPlaintextConnectionSecret()
    expect(await says(b(), files('random_password.p.result'))).toEqual([
      'passed',
    ])
    expect(await says(b(), files('upper("S3cret")'))).toEqual(['unknown'])
  })
})

describe('one in JSON', () => {
  const json = (text: string, variable = X) =>
    valueOf(variable, { 'env/terraform.tfvars.json': text })

  it('is read word for word', async () => {
    // No reference: Terraform gives the text as it stands.
    const text = '${var.y}'
    const main = `${X}\nvariable "y" { default = "abc" }`
    expect(await json(JSON.stringify({ x: text }), main)).not.toBe('abc')
    expect(await json('{"x": "two"}')).toBe('two')
    expect(await json('{"x": 22}')).toBe(22)
    expect(await json('{"x": null}', 'variable "x" { default = 1 }')).toBe(
      'unresolved',
    )
  })

  it('may be a list of objects, with comments', async () => {
    expect(await json('[{"//": "a"}, {"//": "b", "x": "two"}]')).toBe('two')
  })
})

describe('one that cannot be read', () => {
  it.each([
    ['terraform.tfvars', 'x = "S3cret" 1', 'terraform.tfvars:1,14-15: '],
    ['a.auto.tfvars', '\0GITCRYPT\0', 'a.auto.tfvars:1,1-2: '],
    ['terraform.tfvars.json', '{\n  "x": ', 'terraform.tfvars.json:2,8-8: '],
    ['terraform.tfvars.json', '"S3cret"', 'terraform.tfvars.json:1,1-9: '],
    ['terraform.tfvars.json', 'null', 'terraform.tfvars.json:1,1-5: '],
    [
      'a.auto.tfvars.json',
      '{"x": 1, "x": 2}',
      'a.auto.tfvars.json:1,10-13: "x" is set twice.',
    ],
  ])('%s: %j is an error', async (name, text, place) => {
    const r = await parse({ 'env/main.tf': X, [`env/${name}`]: text })
    if (r.ok || r.error.kind !== 'ParseFailed') throw new Error('no error')
    expect(path.basename(r.error.file)).toBe(name)
    expect(r.error.detail).toContain(place)
    expect(r.error.detail).not.toContain('S3cret')
  })
  it('may be a link to itself, or to a folder', async () => {
    for (const to of ['terraform.tfvars', '.']) {
      const dir = project({ 'env/main.tf': X })
      fs.symlinkSync(to, path.join(dir, 'env', 'terraform.tfvars'))
      const r = await parseTf(path.join(dir, 'env'), dir)
      expect(r.ok ? 'read' : r.error.kind).toBe('ParseFailed')
    }
  })
})
