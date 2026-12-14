import { parse } from '@cdktf/hcl2json'
import { describe, expect, it } from 'vitest'
import {
  cutShort,
  diagnosticsOf,
  moduleOutside,
  unsupported,
} from '../../scripts/oracle/run'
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
    ['tf/./terraform.tfvars', 'a .tfvars file in the root'],
    ['./tf/x.auto.tfvars', 'a .tfvars file in the root'],
    // The disk on macOS does not tell TF from tf.
    ['TF/terraform.tfvars.json', 'a .tfvars file in the root'],
  ])('refuses %s', async (name, reason) => {
    expect(unsupported({ [name]: '' }, [], 'tf')).toBe(reason)
  })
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
