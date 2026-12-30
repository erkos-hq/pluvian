import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  buildScope,
  resolveRaw,
  type Hcl2JsonRoot,
  type Scope,
} from './normalize'
import { parseTf } from './parse'
import {
  asVariable,
  bindVariable,
  declaredVariables,
  isOnlyLeftOut,
  mayHaveDefaults,
  comparesUnlike,
} from './variables'

const OPTIONAL = '${object({ a = optional(string) })}'

const scopeOf = (
  variable: Record<string, unknown[]>,
  locals: Record<string, unknown> = {},
): Scope => buildScope([{ variable, locals: [locals] } as Hcl2JsonRoot])

describe('what a folder says of its variables', () => {
  it('is replaced argument by argument, by each block that comes later', () => {
    const declared = declaredVariables([
      { variable: { x: [{ type: '${bool}', default: false }] } },
      { variable: { x: [{ default: 1 }, { default: true }] } },
      { variable: { y: [null] } },
    ] as never)
    expect(Object.fromEntries(declared.get('x')!)).toEqual({
      type: '${bool}',
      default: true,
    })
    expect(declared.get('y')?.size).toBe(0)
  })
})

describe('a value that each instance of a module is given', () => {
  it.each([
    [{ x: { a: '1', b: '2' } }, { x: { a: '1' } }],
    [{ x: { a: '1' } }, { x: { a: '1' } }],
  ])(
    'is gone through once, where nothing of its type is optional: %j',
    (value, expected) => {
      let reads = 0
      const given = new Proxy(value, {
        ownKeys: (v) => (reads++, Reflect.ownKeys(v)),
      })
      const roots = [
        { variable: { v: [{ type: '${map(object({ a = string }))}' }] } },
      ] as unknown as Hcl2JsonRoot[]
      const bind = () => {
        const scope = buildScope(roots)
        bindVariable(scope, 'v', given)
        return scope.get('var.v')
      }
      const first = bind()
      expect(reads).toBe(1)
      expect(bind()).toBe(first)
      expect(reads).toBe(1)
      expect(first).toEqual(expected)
    },
  )
})

describe('a value of a variable', () => {
  it.each([
    ['${string}', true, 'true'],
    ['${string}', 3, '3'],
    ['${string}', 0.5, '0.5'],
    ['string', 3, '3'],
    // These have lost digits, or Terraform writes them in another way.
    ['${string}', 12345678901234567890, 12345678901234567890],
    ['${string}', 1e-7, 1e-7],
    ['${string}', 0.12345678901234568, 0.12345678901234568],
    ['${string}', 4111111111111111, '4111111111111111'],
    ['${string}', null, null],
    ['${number}', '3', 3],
    ['${number}', '-2.50', -2.5],
    ['${number}', 'x', 'x'],
    ['${number}', '-0', '-0'],
    // A number would lose digits of these, and be equal to another one.
    ['${number}', '4111111111111111111', '4111111111111111111'],
    ['${number}', '5.0000000000000001', '5.0000000000000001'],
    ['${bool}', 'true', true],
    ['${bool}', '0', false],
    ['${bool}', 1, true],
    ['${any}', '3', '3'],
    [undefined, 3, 3],
    ['${list(string)}', 3, 3],
  ])('is one of its type: %s, %s', (type, value, expected) => {
    const scope = scopeOf({ x: [{ type, default: value }] })
    expect(asVariable(scope, 'x', value)).toBe(expected)
    expect(scope.get('var.x')).toBe(expected)
  })
})

describe('a condition on a variable that is not held as one of its type', () => {
  it.each([
    ['${number}', '1e3', true],
    ['${number}', '3', false],
    ['${number}', null, false],
    // Of what is not known, nothing is known of its type either.
    ['${number}', '${upper("a")}', false],
    ['${string}', '${var.unknown}', false],
    ['string', 1e-7, true],
    ['${string}', 'a', false],
    ['${string}', null, false],
    ['${bool}', 'x', false],
    ['${list(number)}', '1e3', false],
    [undefined, '1e3', false],
  ])('is one on %s, %s', (type, value, expected) => {
    const scope = scopeOf(
      { x: [{ type, default: value }], y: [{ default: 1 }] },
      {
        x: '${local.z}',
        y: '${var.y}',
        z: '${var.x}',
        compares: '${var.y == 1 || local.x == 1}',
      },
    )
    expect([
      comparesUnlike('var.y == 1 && var.x == 1', scope),
      comparesUnlike('local.x != "a"', scope),
      comparesUnlike('var.y != "${var.x}"', scope),
      comparesUnlike('local.compares', scope),
      // These compare it with nothing.
      comparesUnlike('var.y == 1 && var.x', scope),
      comparesUnlike('local.x || local.y == 1', scope),
    ]).toEqual([expected, expected, expected, expected, false, false])
  })

  it('reads a long local once, and is not slow for locals in a circle', () => {
    const ring = Object.fromEntries(
      Array.from({ length: 30 }, (_, n) => [
        `r${n}`,
        `\${${Array.from({ length: 30 }, (_, m) => `local.r${m}`).join(' && ')}}`,
      ]),
    )
    const scope = scopeOf(
      { x: [{ type: '${number}', default: '1e3' }] },
      { long: '${local.part == 1}', part: '${var.y}', ...ring },
    )
    const get = vi.spyOn(scope, 'get')
    const reads = () => get.mock.calls.filter(([key]) => key === 'local.part')
    for (const other of ['var.a', 'var.b', 'var.c'])
      expect(comparesUnlike(`local.long && ${other}`, scope)).toBe(false)
    expect(reads()).toHaveLength(1)
    expect(comparesUnlike('local.r0', scope)).toBe(true)
  })
})

describe('an empty map', () => {
  const empty = (type: string) => [{ type, default: {} }]
  const scope = scopeOf(
    {
      object: empty(OPTIONAL),
      closed: empty('${object({})}'),
      spaced: empty('${object ({ a = optional (string) })}'),
      map: empty('${map(object({ a = optional(string) }))}'),
      inner: empty('${object({ a = optional(list(string)) })}'),
      noted: empty('${object/* a */({ a = optional # b\n(string) })}'),
      json: empty('/* a */ object({ a = optional(string) })'),
      any: empty('${any}'),
    },
    { alias: '${var.object}', written: {} },
  )
  it.each([
    ['${var.object}', true],
    ['${local.alias}', true],
    ['${var.spaced}', true],
    ['${var.inner}', true],
    ['${var.noted}', true],
    ['${var.json}', true],
    ['${var.closed}', false],
    ['${var.map}', false],
    ['${var.any}', false],
    ['${local.written}', false],
  ])('may have something in it as the value of %s', (raw, expected) => {
    expect(isOnlyLeftOut(resolveRaw(raw, scope), scope)).toBe(expected)
  })
})

describe('a null in a list or a map', () => {
  const scope = scopeOf(
    {
      map: [{ type: `\${map(${OPTIONAL.slice(2, -1)})}` }],
      plain: [{ type: '${map(string)}' }],
    },
    {
      alias: '${var.map}',
      written: { x: { a: null } },
      a: '${local.b}',
      b: '${local.a}',
    },
  )
  it.each([
    ['${var.map}', true],
    ['${local.alias}', true],
    ['${values(var.map)}', true],
    ['${concat([], values(local.alias))}', true],
    // An element of a `for_each` can be one of `var.map`.
    ['${each.value}', true],
    ['${var.plain}', false],
    ['${local.written}', false],
    ['${local.a}', false],
    ['${merge(module.var.map, {})}', false],
    ['${each.values}', false],
  ])('can have a default in its place in %s', (raw, expected) => {
    expect(mayHaveDefaults(raw, scope)).toBe(expected)
  })

  it('has none where no type says so', () => {
    const plain = scopeOf({ map: [{ type: '${map(any)}' }] })
    expect(mayHaveDefaults('${each.value}', plain)).toBe(false)
  })

  it('is asked of a long local once', () => {
    const long = Array.from({ length: 1_000 }, (_, n) => `\${var.o[${n}]}`)
    const other = scopeOf({ map: [{ type: OPTIONAL }] }, { long })
    const get = vi.spyOn(other, 'get')
    for (const raw of ['${concat(local.long)}', '${concat(local.long)}'])
      expect(mayHaveDefaults(raw, other)).toBe(false)
    expect(get.mock.calls.filter(([key]) => key === 'local.long')).toHaveLength(
      1,
    )
  })
})

describe('an argument of a module call', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  async function resourcesOf(files: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-variables-'))
    dirs.push(dir)
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true })
      fs.writeFileSync(path.join(dir, name), content)
    }
    const parsed = await parseTf(path.join(dir, 'env'), dir)
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
    return parsed.value.resources
  }

  it('may have more in it, whatever the module says of its type', async () => {
    const read = async (type: string) => {
      const [group] = await resourcesOf({
        'env/main.tf': `variable "x" {\n  type = ${type}\n  default = {}\n}\nmodule "m" {\n  source = "../m"\n  x = var.x\n}\n`,
        'm/main.tf':
          'variable "x" {}\nresource "aws_eks_node_group" "r" {\n  dynamic "remote_access" {\n    for_each = var.x\n    content {}\n  }\n}\n',
      })
      return group?.conditionalBlocks ?? 'none'
    }
    expect(await read('object({ a = optional(string) })')).toEqual([
      'remote_access',
    ])
    expect(await read('map(string)')).toBe('none')
  })

  it('has what the caller left out, also without what the type of the module drops', async () => {
    const variable = (type: string) =>
      `variable "x" {\n  type = ${type}\n  default = { b = "1" }\n}\n`
    const group =
      'resource "aws_eks_node_group" "r" {\n  dynamic "remote_access" {\n    for_each = var.x\n    content {}\n  }\n}\n'
    const [inModule] = await resourcesOf({
      'env/main.tf': `${variable('object({ a = optional(string), b = string })')}module "m" {\n  source = "../m"\n  x = var.x\n}\n`,
      'm/main.tf': `variable "x" {\n  type = object({ a = string })\n}\n${group}`,
    })
    // `a` is `null` there, so there is a block for it.
    expect(inModule?.conditionalBlocks).toEqual(['remote_access'])
    // The same where one type does both.
    const [own] = await resourcesOf({
      'env/main.tf': variable('object({ a = optional(string) })') + group,
    })
    expect(own?.conditionalBlocks).toEqual(['remote_access'])
  })

  it('has no element that its type does not name, for a dynamic block', async () => {
    const portsWith = async (type: string) => {
      const [group] = await resourcesOf({
        'env/main.tf': `variable "x" {\n  type = ${type}\n  default = { web = 443, ssh = 22 }\n}\nresource "aws_security_group" "g" {\n  dynamic "ingress" {\n    for_each = var.x\n    content {\n      from_port = ingress.value\n      to_port = ingress.value\n      protocol = "tcp"\n      cidr_blocks = ["0.0.0.0/0"]\n    }\n  }\n}\n`,
      })
      return group?.ingress.map((i) => i.fromPort)
    }
    const port = (value: number) => ({ kind: 'literal', value })
    expect(await portsWith('object({ web = number })')).toEqual([port(443)])
    expect(await portsWith('map(number)')).toHaveLength(2)
  })

  describe('that a `for_each` goes over', () => {
    const BUCKET = 'resource "aws_s3_bucket" "b" {\n  for_each = var.x\n}\n'
    const variable = (type: string, value?: string) =>
      `variable "x" {\n  type = ${type}\n${value === undefined ? '' : `  default = ${value}\n`}}\n`
    const call = (args: string) =>
      `module "m" {\n  source = "../m"\n  ${args}\n}\n`
    /** The keys of the instances: `?` for one that is not known. */
    const instances = async (files: Record<string, string>) =>
      (await resourcesOf(files)).map((r) =>
        r.maybeNone ? '?' : (r.instanceKey ?? r.file.split(' (')[1]),
      )
    const O = 'object({ a = optional(string), b = optional(string) })'

    it.each([
      // Terraform has an element for each attribute that is left out.
      ['{ aa = "1" }', ['?']],
      ['{ a = "1", bb = "2" }', ['a', '?']],
      ['{ a = "1", b = null }', ['a', 'b']],
      ['{ a = "1", b = "2", c = "3" }', ['a', 'b']],
    ])(
      'has one that is not known for a key that the type drops: %s',
      async (value, expected) => {
        const root = variable(O, value)
        expect(await instances({ 'env/main.tf': root + BUCKET })).toEqual(
          expected,
        )
        const local = `locals {\n  l = var.x\n}\n${BUCKET.replace('var.x', 'local.l')}`
        expect(await instances({ 'env/main.tf': root + local })).toEqual(
          expected,
        )
        // The module's own type, and that of the caller for a module without one.
        expect(
          await instances({
            'env/main.tf': call(`x = ${value}`),
            'm/main.tf': variable(O) + BUCKET,
          }),
        ).toEqual(expected)
        expect(
          await instances({
            'env/main.tf': root + call('x = var.x'),
            'm/main.tf': 'variable "x" {}\n' + BUCKET,
          }),
        ).toEqual(expected)
      },
    )

    it('makes a module for one that is not known', async () => {
      const inModule = async (value: string) =>
        (
          await resourcesOf({
            'env/main.tf': variable(O, value) + call('for_each = var.x'),
            'm/main.tf': 'resource "aws_s3_bucket" "b" {}\n',
          })
        ).map((r) => /\(m(.*)\)$/.exec(r.file)?.[1])
      expect(await inModule('{ aa = "1" }')).toEqual([''])
      expect(await inModule('{ a = "1", bb = "2" }')).toEqual(['[a]', ''])
      expect(await inModule('{ a = "1", b = "2" }')).toEqual(['[a]', '[b]'])
    })

    it('has one for what the caller left out, where the module drops the rest', async () => {
      expect(
        await instances({
          'env/main.tf':
            variable(
              'object({ a = optional(string), b = string })',
              '{ b = "1" }',
            ) + call('x = var.x'),
          'm/main.tf': variable('object({ a = string })') + BUCKET,
        }),
      ).toEqual(['?'])
    })

    it('has it in a module too, whose type drops something else', async () => {
      const type = (inner: string) =>
        `object({ a = optional(object({ ${inner} })), b = optional(string) })`
      expect(
        await instances({
          'env/main.tf':
            variable(
              type('k = string, j = string'),
              '{ a = { k = "1", j = "2" }, bb = "3" }',
            ) + call('x = var.x'),
          'm/main.tf': variable(type('k = string')) + BUCKET,
        }),
      ).toEqual(['a', '?'])
    })

    it('goes by its own type, not by that of another variable with the same value', async () => {
      const both = (value: string, type: string) =>
        instances({
          'env/main.tf': `locals {\n  l = ${value}\n}\n${call('x = local.l\n  y = local.l')}`,
          'm/main.tf':
            variable(type) + variable(O).replace('"x"', '"y"') + BUCKET,
        })
      expect(await both('{}', 'map(string)')).toEqual([])
      expect(await both('{ aa = "1" }', 'map(string)')).toEqual(['aa'])
      expect(await both('{ a = "1" }', 'object({ a = string })')).toEqual(['a'])
      // What the caller leaves out and the module does not take is not there.
      expect(
        await instances({
          'env/main.tf': variable(O, '{ a = "1" }') + call('x = var.x'),
          'm/main.tf': variable('object({ a = string })') + BUCKET,
        }),
      ).toEqual(['a'])
    })

    it('has no other one where only an object in it loses a key', async () => {
      const type =
        'object({ a = optional(object({ k = string })), b = optional(string) })'
      const root = variable(type, '{ a = { k = "1", j = "2" } }')
      expect(await instances({ 'env/main.tf': root + BUCKET })).toEqual(['a'])
      // Nor in a module that is given it.
      expect(
        await instances({
          'env/main.tf': root + call('x = var.x'),
          'm/main.tf': 'variable "x" {}\n' + BUCKET,
        }),
      ).toEqual(['a'])
    })

    it('has no other one where nothing is left out', async () => {
      for (const [type, value] of [
        ['object({})', '{ a = "1" }'],
        ['map(string)', '{}'],
        ['map(object({ a = optional(string) }))', '{}'],
      ] as const)
        expect(
          await instances({ 'env/main.tf': variable(type, value) + BUCKET }),
        ).toEqual([])
      expect(
        await instances({
          'env/main.tf':
            variable('map(object({ a = optional(string) }))', '{ k = {} }') +
            BUCKET,
        }),
      ).toEqual(['k'])
    })
  })

  it('is of its type too without what the call gave', async () => {
    // `given` is not known in `m`, which does not matter for what it gives `n`.
    const [vpc] = await resourcesOf({
      'env/main.tf':
        'module "m" {\n  source = "../m"\n  given = upper("a")\n}\n',
      'm/main.tf':
        'variable "given" {}\nvariable "on" {\n  default = true\n}\nmodule "n" {\n  source = "../n"\n  stage = var.on ? 1 : var.given\n}\n',
      'n/main.tf':
        'variable "stage" {\n  type = string\n}\nresource "aws_vpc" "r" {\n  tags = {\n    Environment = var.stage\n  }\n}\n',
    })
    expect(vpc?.environment).toEqual({ kind: 'literal', value: '1' })
  })
})
