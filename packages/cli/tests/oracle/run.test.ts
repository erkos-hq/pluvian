import { parse } from '@cdktf/hcl2json'
import { describe, expect, it } from 'vitest'
import {
  cutShort,
  diagnosticsOf,
  labelCase,
  moduleOutside,
  unsupported,
} from '../../scripts/oracle/run'
import type { Tools } from '../../scripts/oracle/tools'
import type { Condition, Rule } from '../../src/spec/rule'
import { AwsAttribute, AwsResource, Effect, Tag } from '../../src/vocabulary'
import type { ParsedFile } from '../../scripts/oracle/schema'

const parsed = async (files: Record<string, string>): Promise<ParsedFile[]> => {
  const out: ParsedFile[] = []
  for (const [name, text] of Object.entries(files))
    out.push({
      dir: name.slice(0, name.lastIndexOf('/')),
      name,
      json: (await parse(name, text)) as Record<string, unknown>,
    })
  return out
}

const READS = 'the name of a function that reads a file'

const why = async (files: Record<string, string>) =>
  unsupported(files, await parsed(files), 'tf')

// The whole case is left unlabelled: the oracle does not model it, or running
// it would reach outside the workspace.
describe('unsupported', () => {
  it('takes a case with resources and local modules', async () => {
    expect(
      await why({
        'tf/main.tf': `module "a" {
  source = "./m"
}
module "b" {
  source = "../shared"
}
resource "aws_db_instance" "d" {
  password = var.pw
}`,
        'tf/m/main.tf': 'variable "x" {}',
        'shared/main.tf': 'variable "y" {}',
      }),
    ).toBeUndefined()
  })

  it.each([
    ['a data source', 'data "aws_caller_identity" "me" {}'],
    ['an ephemeral resource', 'ephemeral "random_password" "p" {}'],
  ])('refuses %s', async (reason, text) => {
    expect(await why({ 'tf/main.tf': text })).toBe(reason)
  })

  it.each([
    'terraform-aws-modules/vpc/aws',
    'git::ssh://git@example.com/x.git',
    'https://example.com/m.zip',
    '/abs/m',
    '../../outside',
    // OpenTofu reads a backslash in a local source as a slash.
    './a\\\\..\\\\..\\\\outside',
    // OpenTofu evaluates a source built from a local, a variable or a
    // function; hcl2json leaves it as written.
    './${local.p}',
    './${var.p}',
    '../${lower("X")}',
    './%{if true}m%{endif}',
    './m ',
  ])('refuses a module from %s', async (source) => {
    expect(
      await why({ 'tf/main.tf': `module "m" {\n  source = "${source}"\n}` }),
    ).toBe('a module from outside the case')
  })

  // A path in a local, a template that reads another file: only refusing
  // every one keeps a file outside the case from being read. OpenTofu skips
  // a comment between the name and its `(`, so the name alone refuses.
  it.each([
    'file("/etc/hosts")',
    'file(local.p)',
    'file("x.txt")',
    'filebase64("x")',
    'fileset(path.module, "*")',
    'templatefile("${path.module}/t.tftpl", {})',
    'templatestring(local.t, {})',
    'abspath("x")',
    'pathexpand("~")',
    'core::file("/etc/hosts")',
    'file /* c */ ("/etc/hosts")',
    '(file # c\n  ("/etc/hosts"))',
    'templatefile/**/("/etc/hosts", {})',
  ])('refuses a function that reads a file: %s', async (call) => {
    expect(
      await why({
        'tf/main.tf': `resource "aws_db_instance" "d" {\n  password = ${call}\n}`,
      }),
    ).toBe(READS)
  })

  it('refuses the name of one in a comment, or in a file it does not parse', async () => {
    expect(
      await why({ 'tf/main.tf': '# reads file("x") one day\nvariable "x" {}' }),
    ).toBe(READS)
    expect(unsupported({ 'tf/t.tftpl': '${file("x")}' }, [], 'tf')).toBe(READS)
  })

  // The oracle's own marks: a case could forge a reference or a link.
  it('refuses text shaped like a sentinel, in any file', async () => {
    const SHAPED = 'text shaped like the oracle’s sentinels'
    expect(
      await why({
        'tf/main.tf': 'resource "aws_iam_user" "u" {\n  name = "⟦1000001⟧"\n}',
      }),
    ).toBe(SHAPED)
    expect(unsupported({ 'tf/notes.txt': 'a ⟧' }, [], 'tf')).toBe(SHAPED)
    expect(unsupported({ 'tf/notes.txt': '⟪ and ⟫' }, [], 'tf')).toBe(SHAPED)
  })

  // macOS's disk keeps one of the two; the gate's Linux reads both.
  it.each([
    ['tf/b.tf', 'tf/B.tf'],
    ['tf/m/main.tf', 'tf/M/main.tf'],
    ['tf/caf\u00e9.tf', 'tf/cafe\u0301.tf'],
    ['tf/stra\u00dfe.tf', 'tf/STRASSE.tf'],
  ])('refuses %s beside %s: one file on a disk that folds names', (a, b) => {
    expect(unsupported({ [a]: '', [b]: '' }, [], 'tf')).toBe(
      'two files one name on a disk that ignores case or Unicode form',
    )
  })

  // The oracle writes this file in a folder of the case: it would replace one.
  it.each([
    'tf/zzzz_pluvian_oracle_override.tf',
    'tf/m/ZZZZ_pluvian_oracle_override.tf',
    'tf/zzzz_pluvian_oracle_override.tf/main.tf',
  ])('refuses %s: the name of the oracle’s own file', (name) => {
    expect(unsupported({ [name]: '' }, [], 'tf')).toBe(
      'a file named as the oracle’s own override file',
    )
  })

  // Writing a file drops a trailing `/` and resolves `.` and `..`, so the disk
  // would hold a name the oracle did not read as written; and OpenTofu applies
  // override files in an order JavaScript's sort does not always follow outside
  // ASCII (an emoji against a full-width letter, for one).
  const PLAIN =
    'a path the oracle does not take: only the letters a to z in either case, the digits 0 to 9, ".", "_" and "-", in steps joined by one "/"'
  it.each([
    'tf/main.tf/',
    'tf/main.tf/.',
    'tf/main.tofu/',
    './tf/main.tf',
    'tf/./o_override.tf',
    'tf/./terraform.tfvars',
    './tf/x.auto.tfvars',
    './tf/.a.tf',
    'tf//main.tf',
    'tf/m/../main.tf',
    '/tf/main.tf',
    '../main.tf',
    'tf/main .tf',
    `tf/a${String.fromCharCode(92)}b.tf`,
    `tf/${String.fromCodePoint(0x1f600)}_override.tf`,
    `tf/${String.fromCodePoint(0xff41)}_override.tf`,
  ])('refuses %j: not a plain path', (name) => {
    expect(unsupported({ [name]: '' }, [], 'tf')).toBe(PLAIN)
  })

  it.each(['./tf', 'tf/', '.', 'tf/../env', ''])(
    'refuses the root %j: not a plain path',
    (root) => {
      expect(unsupported({ 'tf/main.tf': '' }, [], root)).toBe(PLAIN)
    },
  )

  // OpenTofu keeps its own working files in `.terraform`, which the oracle
  // does not model: no folder of the case may start with a dot.
  const DOT =
    'a folder whose name starts with a dot (OpenTofu keeps its own files in .terraform)'
  it.each([
    'tf/.terraform/terraform.tfstate',
    'tf/.Terraform/environment',
    'tf/m/.cache/main.tf',
    '.terraform/environment',
  ])('refuses %s: a folder whose name starts with a dot', (name) => {
    expect(unsupported({ [name]: '', 'tf/main.tf': '' }, [], 'tf')).toBe(DOT)
  })

  // A root's files carry its folders, so the files' check refuses it too.
  it('refuses a root whose folder starts with a dot', () => {
    expect(unsupported({ 'x/.tf/main.tf': '' }, [], 'x/.tf')).toBe(DOT)
  })

  it('takes plain paths of a to z, 0 to 9, ".", "_" and "-"', () => {
    expect(
      unsupported(
        { 'tf/m-1/My_main.v2.tf': '', 'tf/.terraform-docs.yml': '' },
        [],
        'tf',
      ),
    ).toBeUndefined()
  })

  it('takes files that differ in more than case', () => {
    expect(
      unsupported({ 'tf/a.tf': '', 'tf/b.tf': '', 'tf/m/a.tf': '' }, [], 'tf'),
    ).toBeUndefined()
  })

  // A data source in a check block is read at plan time, as any other.
  it('refuses a check block', async () => {
    expect(
      await why({
        'tf/main.tf': `check "c" {
  data "terraform_remote_state" "s" {
    backend = "local"
  }
  assert {
    condition     = true
    error_message = "x"
  }
}`,
      }),
    ).toBe('a check block')
  })

  it.each([
    ['tf/main.tofu', 'an OpenTofu file'],
    ['tf/terraform.tfvars', 'a .tfvars file in the root'],
    ['tf/x.auto.tfvars', 'a .tfvars file in the root'],
    // A disk that ignores case finds the first two by the names OpenTofu
    // opens; OpenTofu matches an `.auto.tfvars` ending in lowercase only, so
    // the third is refused only to be strict.
    ['tf/terraform.TFVARS', 'a .tfvars file in the root'],
    ['tf/terraform.tfvars.JSON', 'a .tfvars file in the root'],
    ['tf/X.Auto.Tfvars', 'a .tfvars file in the root'],
    // The disk on macOS does not tell TF from tf.
    ['TF/terraform.tfvars.json', 'a .tfvars file in the root'],
  ])('refuses %s', async (name, reason) => {
    expect(unsupported({ [name]: '' }, [], 'tf')).toBe(reason)
  })

  // OpenTofu skips a file whose name starts with a dot; the oracle would read it.
  it.each(['tf/.hidden.tf', 'tf/m/.x.tf.json'])(
    'refuses %s: a file OpenTofu skips',
    (name) => {
      expect(unsupported({ [name]: '' }, [], 'tf')).toBe(
        'a file OpenTofu skips',
      )
    },
  )

  it.each(['tf/.terraform.lock.hcl', 'tf/.notes.md'])(
    'takes %s: a dot file that is not a configuration file',
    (name) => {
      expect(unsupported({ [name]: '' }, [], 'tf')).toBeUndefined()
    },
  )
})

// A world is refused only by an error diagnostic; anything else stops the case.
describe('diagnosticsOf', () => {
  const line = (o: unknown) => JSON.stringify(o)

  it('gives each error diagnostic of plan -json, once, with where it is', () => {
    const stdout = [
      line({ '@level': 'info', '@message': 'planning' }),
      line({
        '@level': 'error',
        diagnostic: {
          summary: 'Invalid index',
          detail: 'The given key\n  does not identify an element.',
          range: { filename: 'case/tf/main.tf', start: { line: 4 } },
        },
      }),
      line({
        '@level': 'error',
        diagnostic: {
          summary: 'Invalid index',
          detail: 'The given key\n  does not identify an element.',
          range: { filename: 'case/tf/main.tf', start: { line: 4 } },
        },
      }),
      line({
        '@level': 'error',
        diagnostic: { summary: 'Missing required argument' },
      }),
      'not json',
    ].join('\n')
    expect(diagnosticsOf({ stdout })).toBe(
      'Invalid index: The given key does not identify an element. (case/tf/main.tf:4) | Missing required argument: ',
    )
  })

  it('gives nothing for a failure without one', () => {
    expect(diagnosticsOf({ stdout: 'panic: runtime error' })).toBeUndefined()
    expect(diagnosticsOf(new Error('x'))).toBeUndefined()
  })
})

describe('cutShort', () => {
  it('tells a run out of time from one with too much output', () => {
    expect(cutShort({ killed: true, truncated: false })).toMatch(/^over \d+ s$/)
    expect(cutShort({ killed: false, truncated: true })).toBe(
      'output over the buffer',
    )
  })

  it('gives nothing for a run that ended by itself', () => {
    expect(cutShort({ killed: false, truncated: false })).toBeUndefined()
    expect(cutShort('x')).toBeUndefined()
  })
})

// What `tofu get` did, not how the sources are written: a module of the case
// must be in the case's folder.
describe('moduleOutside', () => {
  const ws = '/w/ws'
  const list = (...dirs: [string, string][]) => ({
    Modules: dirs.map(([Key, Dir]) => ({ Key, Source: '', Dir })),
  })

  it('takes the wrapper and the modules in the case', () => {
    expect(
      moduleOutside(
        list(
          ['', '.'],
          ['w0', 'case/tf'],
          ['w0.m', 'case/tf/m'],
          ['w1.s', 'case/shared'],
        ),
        ws,
      ),
    ).toBeUndefined()
  })

  it.each([
    ['a folder outside the workspace', ['w0.m', '../../outside']],
    ['an absolute folder', ['w0.m', '/private/tmp/outside']],
    ['a folder beside the case', ['w0.m', 'casex']],
    ['a downloaded module', ['w0.m', '.terraform/modules/w0.m']],
    ['the workspace, but not as the root', ['w0.m', '.']],
  ])('names %s', (_, dir) => {
    expect(
      moduleOutside(
        list(['', '.'], ['w0', 'case/tf'], dir as [string, string]),
        ws,
      ),
    ).toBe(dir[1])
  })

  it('refuses a list it cannot read', () => {
    expect(moduleOutside(undefined, ws)).toBe('no module list')
    expect(moduleOutside({ Modules: [{ Key: 'w0' }] }, ws)).toBe(
      'no module list',
    )
  })
})

// No world and no input makes a resource of a type no block names: such a
// rule is labelled without OpenTofu, whatever its condition.
describe('labelCase — a rule with nothing to judge', () => {
  const tags: Condition = { kind: 'mustHaveTags', tags: [Tag.Environment] }
  const rule = (id: string, type: AwsResource): Rule => ({
    id,
    target: { kind: 'resource', types: [type] },
    conditions: [tags],
    effect: Effect.Block,
    message: id,
  })
  const NO_TOOLS = {} as Tools
  const label = (files: Record<string, string>) =>
    labelCase(
      { id: 'c', root: 'tf', files },
      [rule('bucket', AwsResource.S3Bucket), rule('user', AwsResource.IamUser)],
      NO_TOOLS,
      '/nonexistent',
    )

  it('passes the rule whose types the case does not declare', async () => {
    expect(
      await label({
        'tf/main.tf': 'resource "aws_iam_user" "u" {\n  name = "u"\n}',
      }),
    ).toEqual({
      labels: { bucket: 'P' },
      notes: { user: 'mustHaveTags is not read by the oracle' },
      refused: [],
    })
  })

  // The oracle reads a rule by its id: two that share one would mix.
  it('labels no rule whose id another rule shares', async () => {
    const out = await labelCase(
      {
        id: 'c',
        root: 'tf',
        files: { 'tf/main.tf': 'resource "aws_db_instance" "d" {}' },
      },
      [
        rule('shared', AwsResource.S3Bucket),
        rule('shared', AwsResource.DbInstance),
        rule('bucket', AwsResource.S3Bucket),
      ],
      NO_TOOLS,
      '/nonexistent',
    )
    expect(out.labels).toEqual({ bucket: 'P' })
    expect(out.notes).toEqual({
      shared: 'two rules share this id: the oracle reads a rule by its id',
    })
  })

  // The engine's table of the separate resources a rule judges with its types
  // is the one the oracle reads: a P from it cannot question the table.
  it('does not pass a rule beside a type named like its own', async () => {
    const out = await label({
      'tf/main.tf': [
        'resource "aws_s3_bucket_versioning" "v" {}',
        'resource "aws_kms_key" "k" {}',
      ].join('\n'),
    })
    expect(out.labels).toEqual({ user: 'P' })
    expect(out.notes).toEqual({
      bucket:
        'the case declares aws_s3_bucket_versioning, named like aws_s3_bucket: the oracle does not know whether the rule judges it',
    })
  })

  it('counts a type a module of the case declares', async () => {
    const out = await label({
      'tf/main.tf': 'module "m" {\n  source = "./m"\n}',
      'tf/m/main.tf': 'resource "aws_s3_bucket" "b" {}',
    })
    expect(out.labels).toEqual({ user: 'P' })
    expect(out.notes).toEqual({
      bucket: 'mustHaveTags is not read by the oracle',
    })
  })

  const one = (cond: Condition, type: AwsResource, tf: string) =>
    labelCase(
      { id: 'c', root: 'tf', files: { 'tf/main.tf': tf } },
      [{ ...rule('r', type), conditions: [cond] }],
      NO_TOOLS,
      '/nonexistent',
    )

  // The engine checks it in a pass of its own, whatever the rule is on.
  it('does not pass a rule whose condition is on the project', async () => {
    const out = await one(
      { kind: 'requireResource', type: AwsResource.AccessAnalyzer },
      AwsResource.S3Bucket,
      'resource "aws_iam_user" "u" {\n  name = "u"\n}',
    )
    expect(out.labels).toEqual({})
    expect(out.notes).toEqual({
      r: 'requireResource is not read by the oracle',
    })
  })

  // A rule on security groups judges their separate rule resources too.
  it('does not pass, nor plan, a rule that judges a child it does not read', async () => {
    const ingress: Condition = { kind: 'denyIngress', ports: [], from: [] }
    for (const tf of [
      'resource "aws_vpc_security_group_ingress_rule" "i" {}',
      'resource "aws_security_group" "g" {}\nresource "aws_security_group_rule" "i" {}',
    ]) {
      const out = await one(ingress, AwsResource.SecurityGroup, tf)
      expect(out.labels).toEqual({})
      expect(out.notes.r).toMatch(
        /^a rule on aws_security_group judges aws_(vpc_)?security_group_(ingress_)?rule too, which the oracle does not read$/,
      )
    }
  })

  // It would plan a resource that the rule leaves out, and label it `V`.
  it('labels no rule that an attribute can leave a resource out of', async () => {
    const label = (tf: string) =>
      labelCase(
        { id: 'c', root: 'tf', files: { 'tf/main.tf': tf } },
        [
          {
            ...rule('r', AwsResource.DbInstance),
            conditions: [
              { kind: 'mustBeTrue', attrs: [AwsAttribute.StorageEncrypted] },
            ],
            unlessTrue: AwsAttribute.PubliclyAccessible,
          },
        ],
        NO_TOOLS,
        '/nonexistent',
      )
    const out = await label('resource "aws_db_instance" "d" {}')
    expect(out.labels).toEqual({})
    expect(out.notes).toEqual({
      r: 'left out where publicly_accessible is true, which the oracle does not read',
    })
    // With nothing to judge, there is nothing to leave out.
    const none = await label('resource "aws_iam_user" "u" {}')
    expect(none).toMatchObject({ labels: { r: 'P' }, notes: {} })
  })

  const policy: Condition = {
    kind: 'denyIfAssociated',
    childType: AwsResource.IamUserPolicy,
    via: AwsAttribute.User,
  }

  // A name in one account or region names nothing in another.
  it('does not link by name across provider configurations', async () => {
    for (const tf of [
      'provider "aws" {\n  alias = "west"\n}\nresource "aws_iam_user" "u" {}',
      'resource "aws_iam_user" "u" {\n  provider = aws.west\n}',
      'resource "aws_iam_user" "u" {}\nmodule "m" {\n  source = "./m"\n  providers = { aws = aws }\n}',
    ]) {
      const out = await one(policy, AwsResource.IamUser, tf)
      expect(out.labels).toEqual({})
      expect(out.notes).toEqual({
        r: 'names in more than one provider configuration: one may be in another account or region',
      })
    }
  })

  it('does not link a parent type it does not know the names of', async () => {
    const out = await one(
      policy,
      AwsResource.IamRole,
      'resource "aws_iam_role" "r" {}',
    )
    expect(out.labels).toEqual({})
    expect(out.notes).toEqual({
      r: 'what aws_iam_user_policy.user names on aws_iam_role is not known',
    })
  })

  // A module from a registry may declare anything.
  it('labels nothing in a case it does not model', async () => {
    const out = await label({
      'tf/main.tf':
        'module "m" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n}',
    })
    expect(out.labels).toEqual({})
    expect(out.notes).toEqual({
      bucket: 'a module from outside the case',
      user: 'a module from outside the case',
    })
  })
})
