import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true })
})

/** For a file that is a link to `b.json` of the project. */
const LINK = Symbol('link')

/** Reads `tf/` of a project with these files: text, or what a JSON file says. */
async function read(files: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-tfjson-'))
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (content === LINK) {
      fs.symlinkSync(path.join(dir, 'b.json'), file)
      continue
    }
    const text =
      typeof content === 'string' ? content : JSON.stringify(content, null, 2)
    fs.writeFileSync(file, text)
  }
  return parseTf(path.join(dir, 'tf'), dir)
}

async function readOk(files: Record<string, unknown>) {
  const r = await read(files)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.value
}

describe('parseTf — .tf.json files', () => {
  it('reads them together with the .tf files of the folder', async () => {
    const { resources } = await readOk({
      'tf/main.tf': 'resource "aws_s3_bucket" "b" {\n  acl = var.acl\n}\n',
      'tf/vars.tf.json': { variable: { acl: { default: 'public-read' } } },
      'tf/more.tf.json': {
        resource: { aws_s3_bucket: { c: { acl: '${var.acl}' } } },
      },
    })
    expect(
      resources.map((r) => [r.name, r.file, r.line, r.attributes.acl]),
    ).toEqual([
      ['b', 'tf/main.tf', 1, { kind: 'literal', value: 'public-read' }],
      ['c', 'tf/more.tf.json', 4, { kind: 'literal', value: 'public-read' }],
    ])
  })

  it('follows a module called from one, and one that only has them', async () => {
    const { resources, skips, moduleCalls } = await readOk({
      'tf/main.tf.json': {
        module: {
          m: {
            source: '../m',
            for_each: { a: 'private' },
            acl: '${each.value}',
          },
          far: { source: 'acme/vpc/aws', version: '1.0.0' },
        },
      },
      'm/main.tf.json': {
        variable: { acl: {} },
        resource: { aws_s3_bucket: { b: { acl: '${var.acl}' } } },
      },
    })
    expect(resources).toMatchObject([
      {
        file: 'tf › m/main.tf.json (m[a])',
        line: 7,
        attributes: { acl: { kind: 'literal', value: 'private' } },
      },
    ])
    expect(skips).toMatchObject([{ label: 'far', line: 10 }])
    expect(moduleCalls.map((c) => [c.label, c.version, c.line])).toEqual([
      ['m', undefined, 3],
      ['far', '1.0.0', 10],
    ])
  })

  it('reads the settings, also those of an override file', async () => {
    const { settings } = await readOk({
      'tf/main.tf.json': {
        terraform: {
          required_version: '1.9.8',
          backend: { s3: { encrypt: true, use_lockfile: true } },
        },
        provider: { google: {} },
      },
      'tf/x_override.tf.json': { terraform: [{ required_version: '1.9.9' }] },
    })
    expect(settings.blocks).toMatchObject([
      {
        requiredVersion: '1.9.8',
        backends: [{ type: 's3', encrypted: true, locked: true }],
        override: false,
        line: 2,
      },
      { requiredVersion: '1.9.9', override: true, line: 3 },
    ])
    expect([...settings.providers]).toEqual(['google'])
  })

  it('files the directives of a module under each call of it', async () => {
    const { ignores } = await readOk({
      'tf/main.tf.json': {
        module: { m: { '//': 'pluvian:ignore', source: '../m' } },
      },
      'm/main.tf.json': {
        resource: {
          aws_s3_bucket: { b: { '//': 'pluvian:ignore rule-1: fine' } },
        },
      },
    })
    expect(ignores).toContainEqual({ file: 'tf/main.tf.json', line: 3 })
    expect(ignores).toContainEqual({
      file: 'tf › m/main.tf.json (m)',
      line: 4,
      ruleId: 'rule-1',
      reason: 'fine',
    })
  })

  it('expands a `dynamic` block by the name of its iterator, also inside `for_each`', async () => {
    const { resources } = await readOk({
      'tf/main.tf.json': {
        resource: {
          aws_security_group: {
            g: {
              for_each: { a: '10.0.0.0/8' },
              dynamic: {
                ingress: {
                  for_each: ['0.0.0.0/0'],
                  iterator: 'each',
                  content: {
                    from_port: 22,
                    to_port: 22,
                    cidr_blocks: ['${each.value}'],
                  },
                },
              },
            },
          },
        },
      },
    })
    expect(resources[0]?.ingress).toMatchObject([
      { cidrBlocks: [{ kind: 'literal', value: '0.0.0.0/0' }] },
    ])
  })

  it('says where a file is wrong', async () => {
    const r = await read({ 'tf/main.tf.json': '{\n  "resource": {\n' })
    expect(r).toMatchObject({
      ok: false,
      error: {
        kind: 'ParseFailed',
        detail: 'main.tf.json:3,1-1: Invalid JSON; the file ends too early.',
      },
    })
  })

  it('leaves out other JSON files, and hidden ones', async () => {
    const { resources } = await readOk({
      'tf/package.json': 'no JSON',
      'tf/.hidden.tf.json': 'no JSON',
      'tf/main.tf': '',
    })
    expect(resources).toEqual([])
  })

  it('reads a file that is a link', async () => {
    const { resources } = await readOk({
      'b.json': { resource: { aws_s3_bucket: { b: {} } } },
      'tf/main.tf.json': LINK,
    })
    expect(resources.map((r) => r.name)).toEqual(['b'])
  })

  it('leaves out a folder with such a name, as Terraform does', async () => {
    const { resources } = await readOk({
      'tf/a.tf.json/main.tf.json': 'no JSON',
      'tf/b.tf/main.tf': 'no HCL',
      'tf/main.tf.json': { resource: { aws_s3_bucket: { b: {} } } },
    })
    expect(resources.map((r) => r.name)).toEqual(['b'])
  })
})
