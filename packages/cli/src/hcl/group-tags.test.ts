import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from '../engine/evaluate'
import { rule, type Rule, type RuleBuilder } from '../spec/rule'
import { AwsAttribute, AwsResource, Environment } from '../vocabulary'
import { parseTf } from './parse'

/**
 * The tags of an Auto Scaling group: it writes them in `tag` blocks, each with a
 * `key` and a `value`, and it has none of the default tags of its provider (the
 * documentation of the AWS provider, `default_tags`).
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const valid = (builder: RuleBuilder) =>
  (builder.validate(0) as { value: Rule }).value
const OWNER = [AwsResource.AutoscalingGroup, AwsResource.DbInstance].map(
  (type) =>
    valid(
      rule().id('owner').resource(type).mustHaveTags('owner').message('owner'),
    ),
)

async function resourcesOf(files: Record<string, string> | string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-group-tags-'))
  dirs.push(dir)
  const all = typeof files === 'string' ? { 'main.tf': files } : files
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

/** What the rule for the tag `owner` says of the one resource. */
async function said(files: Record<string, string> | string): Promise<string> {
  const resources = await resourcesOf(files)
  expect(resources).toHaveLength(1)
  const { violations, couldNotEvaluate } = evaluate(OWNER, resources)
  if (violations[0]) return violations[0].detail ?? ''
  const [open] = couldNotEvaluate
  return open ? `not known: ${open.detail ?? open.reason}` : 'pass'
}

async function environmentOf(files: Record<string, string> | string) {
  const resources = await resourcesOf(files)
  expect(resources).toHaveLength(1)
  return resources[0]?.environment
}

const MISSING = 'missing tags: owner'
const variable = (name: string, value?: string) =>
  `\nvariable "${name}" {${value === undefined ? '' : `\n  default = ${value}\n`}}`
const locals = (name: string, value: string) =>
  `\nlocals {\n  ${name} = ${value}\n}`
const defaults = (tags: string) =>
  `\nprovider "aws" {\n  default_tags {\n    tags = ${tags}\n  }\n}`
const group = (...body: string[]) =>
  `\nresource "aws_autoscaling_group" "x" {\n  max_size = 1\n${body.join('\n')}\n}`
const tag = (key: string, value = '"a"') =>
  `  tag {\n    key                 = ${key}\n    value               = ${value}\n    propagate_at_launch = true\n  }`
const each = (
  forEach: string,
  { key = 'tag.key', value = 'tag.value', iterator = '' } = {},
) =>
  `  dynamic "tag" {\n    for_each = ${forEach}\n${iterator && `    iterator = ${iterator}\n`}    content {\n      key                 = ${key}\n      value               = ${value}\n      propagate_at_launch = true\n    }\n  }`

describe('the default tags of the provider', () => {
  const TAGS = defaults('{ owner = "a", environment = "development" }')

  it('are not those of an Auto Scaling group', async () => {
    expect(await said(TAGS + group())).toBe(MISSING)
    expect(await said(TAGS + group(tag('"team"')))).toBe(MISSING)
    expect(await environmentOf(TAGS + group())).toBeUndefined()
    const open = variable('open') + defaults('var.open')
    expect(await said(open + group())).toBe(MISSING)
  })

  it('are those of another resource', async () => {
    const db = '\nresource "aws_db_instance" "x" {\n}'
    expect(await said(TAGS + db)).toBe('pass')
    expect(await environmentOf(TAGS + db)).toEqual({
      kind: 'literal',
      value: 'development',
    })
  })
})

describe('a `tag` block', () => {
  it('is a tag of the group', async () => {
    expect(await said(group(tag('"owner"')))).toBe('pass')
    expect(await said(group(tag('"team"'), tag('"owner"')))).toBe('pass')
    expect(await said(group(tag('"team"')))).toBe(MISSING)
    // A tag has the letter case that is written.
    expect(await said(group(tag('"Owner"')))).toBe(MISSING)
  })

  it('has a key that a reference gives', async () => {
    expect(await said(variable('k', '"owner"') + group(tag('var.k')))).toBe(
      'pass',
    )
    expect(await said(variable('k', '"team"') + group(tag('var.k')))).toBe(
      MISSING,
    )
    expect(await said(variable('k') + group(tag('var.k')))).toBe(
      'not known: var.k has no value in the project',
    )
    expect(await said(variable('k') + group(tag('"own${var.k}"')))).toMatch(
      /^not known: .*var\.k$/,
    )
    // A key that starts with other text is another tag.
    expect(
      await said(
        variable('k') + group(tag('"kubernetes.io/cluster/${var.k}"')),
      ),
    ).toBe(MISSING)
  })

  it('can be one for each element of the group itself', async () => {
    const resources = await resourcesOf(
      `\nresource "aws_autoscaling_group" "x" {\n  for_each = { a = "owner", b = "team" }\n${tag('each.value')}\n}`,
    )
    const { violations, passed } = evaluate(OWNER, resources)
    expect(violations.map((v) => v.resource)).toEqual([
      'aws_autoscaling_group.x[b]',
    ])
    expect(passed).toBe(1)
  })

  it('is read in a `.tf.json` file', async () => {
    const json = (tags: unknown) => ({
      'main.tf.json': JSON.stringify({
        resource: { aws_autoscaling_group: { x: { max_size: 1, tag: tags } } },
      }),
    })
    const one = { key: 'owner', value: 'a', propagate_at_launch: true }
    expect(await said(json(one))).toBe('pass')
    expect(await said(json([{ ...one, key: 'team' }, one]))).toBe('pass')
    expect(await said(json({ ...one, key: 'team' }))).toBe(MISSING)
  })
})

describe('a dynamic `tag` block', () => {
  const COMMON = locals('common', '{ owner = "a", team = "b" }')

  it.each([
    'local.common',
    'merge(local.common, { Name = "x" })',
    '{ owner = "a" }',
    'merge({ Name = "x" }, local.common)',
  ])('makes a tag of each key of a map: %s', async (map) => {
    expect(await said(COMMON + group(each(map)))).toBe('pass')
    expect(
      await said(
        COMMON +
          group(each(map, { key: 't.key', value: 't.value', iterator: 't' })),
      ),
    ).toBe('pass')
  })

  it('makes no other tag', async () => {
    expect(await said(group(each('{ team = "a" }')))).toBe(MISSING)
    expect(await said(group(each('{}')))).toBe(MISSING)
    const off = variable('on', 'false') + COMMON
    expect(await said(off + group(each('var.on ? local.common : {}')))).toBe(
      MISSING,
    )
  })

  it('is not known where the map is not', async () => {
    const open = variable('open')
    const why = 'not known: var.open has no value in the project'
    expect(await said(open + group(each('var.open')))).toBe(why)
    expect(
      await said(open + group(each('merge(var.open, { team = "a" })'))),
    ).toBe(why)
    expect(await said(open + group(tag('"team"'), each('var.open')))).toBe(why)
    // A block beside it, and a part of the map, are known all the same.
    expect(await said(open + group(tag('"owner"'), each('var.open')))).toBe(
      'pass',
    )
    expect(
      await said(open + group(each('merge(var.open, { owner = "a" })'))),
    ).toBe('pass')
  })

  it('is read from a list of keys and values', async () => {
    const list = (key: string) =>
      locals(
        'list',
        `[{ key = "team", value = "a" }, { key = ${key}, value = "b" }]`,
      )
    for (const block of [
      each('local.list', { key: 'tag.value.key', value: 'tag.value.value' }),
      each('local.list', {
        key: 't.value.key',
        value: 't.value.value',
        iterator: 't',
      }),
    ]) {
      expect(await said(list('"owner"') + group(block))).toBe('pass')
      expect(await said(list('"Name"') + group(block))).toBe(MISSING)
    }
    expect(
      await said(
        variable('open') + group(each('var.open', { key: 'tag.value.key' })),
      ),
    ).toBe('not known: var.open has no value in the project')
    // Such a part of an element is read in no `dynamic` block.
    expect(
      await said(
        list('"owner"') +
          group(each('local.list', { key: 'tag.value["key"]' })),
      ),
    ).toMatch(/^not known: .*tag\.value/)
    const keys = { key: 'tag.value', value: '"x"' }
    expect(await said(group(each('toset(["owner"])', keys)))).toBe('pass')
    expect(await said(group(each('toset(["team"])', keys)))).toBe(MISSING)
  })

  it('can be there or not, with one key', async () => {
    const files = (key: string, on?: string) =>
      variable('on', on) +
      group(each('var.on ? [1] : []', { key, value: '"a"' }))
    expect(await said(files('"owner"', 'true'))).toBe('pass')
    expect(await said(files('"owner"', 'false'))).toBe(MISSING)
    expect(await said(files('"owner"'))).toMatch(/^not known: /)
    expect(await said(files('"team"'))).toBe(MISSING)
    // It is there, whatever the element is.
    const some = each('var.on ? [upper(var.open)] : []', { key: '"owner"' })
    expect(
      await said(variable('on', 'true') + variable('open') + group(some)),
    ).toBe('pass')
  })

  it('does not follow a name of the caller in the module', async () => {
    const files = (tags: string) => ({
      'main.tf':
        locals('common', '{ team = "a" }') +
        `\nmodule "m" {\n  source = "./m"\n  tags   = ${tags}\n}`,
      'm/main.tf':
        variable('tags') +
        locals('common', '{ owner = "b" }') +
        group(each('var.tags')),
    })
    expect(await said(files('merge(local.common, { a = "b" })'))).toMatch(
      /^not known: /,
    )
    expect(await said(files('merge(local.common, { owner = "b" })'))).toBe(
      'pass',
    )
    expect(await said(files('local.common'))).toBe(MISSING)
    expect(await said(files('null'))).toMatch(/^not known: /)
  })
})

it('has the tag of an attribute that the value of its variable leaves out', async () => {
  // Terraform goes over it too, as a `null`: only a value that is not `tag.value`
  // makes a tag of it.
  const files = (
    of: string,
    name: string,
    value?: string,
    has = 'team = "a"',
  ) =>
    `\nvariable "t" {\n  type    = object({ ${name} = optional(string), team = optional(string) })\n  default = { ${has} }\n}` +
    locals('more', 'merge(var.t, { x = "y" })') +
    group(tag('"Environment"', '"staging"'), each(of, value ? { value } : {}))
  const orNone = 'coalesce(tag.value, "production")'
  const why = 'an expression that pluvian does not work out'
  for (const of of ['var.t', 'local.more', 'merge({ x = "y" }, var.t)']) {
    expect(await said(files(of, 'owner', orNone))).toBe(`not known: ${why}`)
    expect(await said(files(of, 'owner'))).toBe(MISSING)
    // One that it has is there all the same.
    expect(await said(files(of, 'owner', orNone, 'owner = "a"'))).toBe('pass')
    expect(await environmentOf(files(of, 'environment', orNone))).toEqual(
      expect.objectContaining({ kind: 'unresolved', because: why }),
    )
    expect(await environmentOf(files(of, 'environment'))).toEqual({
      kind: 'literal',
      value: 'staging',
    })
  }
})

it.each([' local', 'local ', 'local\n', 'local/**/', 'each '])(
  'does not know the tags with the iterator %j, which JSON can have',
  async (iterator) => {
    // OpenTofu takes each of them for the name without what is beside it.
    const name = iterator.replace('/**/', '').trim()
    const files = {
      'main.tf.json': JSON.stringify({
        locals: { key: 'environment', value: 'development' },
        resource: {
          aws_autoscaling_group: {
            x: {
              for_each: { environment: 'development' },
              dynamic: {
                tag: {
                  for_each: { environment: 'production' },
                  iterator,
                  content: {
                    key: `\${${name}.key}`,
                    value: `\${${name}.value}`,
                  },
                },
              },
            },
          },
        },
      }),
    }
    expect(await environmentOf(files)).toEqual(
      expect.objectContaining({ kind: 'unresolved' }),
    )
    expect(await said(files)).toMatch(/^not known: /)
  },
)

it('knows the keys of a map, whatever is made of its values', async () => {
  const upper = { value: 'upper(tag.value)' }
  expect(await said(group(each('{ team = "a" }', upper)))).toBe(MISSING)
  expect(await said(group(each('{ owner = "a" }', upper)))).toBe('pass')
})

it('does not know a key that a directive makes', async () => {
  const key = '"%{ if true }owner%{ endif }"'
  const inList = { key: 'tag.value.key', value: 'tag.value.value' }
  for (const body of [
    tag(key),
    each(`[{ key = ${key}, value = "a" }]`, inList),
    tag('local.key'),
  ])
    expect(await said(locals('key', key) + group(body))).toMatch(/^not known: /)
  // Of the text before it something is known.
  expect(await said(group(tag('"x/%{ if true }owner%{ endif }"')))).toBe(
    MISSING,
  )
  expect(
    await environmentOf(
      group(
        tag('"%{ if true }environment%{ endif }"', '"production"'),
        tag('"Environment"', '"development"'),
      ),
    ),
  ).toEqual(expect.objectContaining({ kind: 'unresolved' }))
})

it('reads no more elements than for the attributes, in all its dynamic blocks', async () => {
  const count = 6_000
  const elements = Array.from({ length: count }, () => '{ k = "x", v = "a" }')
  const long = each('local.long', { key: 'tag.value.k', value: 'tag.value.v' })
  const files = (blocks: number) =>
    locals('long', `[${elements.join(', ')}]`) +
    group(...Array.from({ length: blocks }, () => long))
  expect(await said(files(1))).toBe(MISSING)
  // More than are read may have any tag.
  expect(await said(files(12))).toMatch(/^not known: /)
})

it('has the tags of each of its dynamic blocks', async () => {
  const team = each('{ team = "a" }')
  expect(await said(group(team, each('{ owner = "a" }')))).toBe('pass')
  expect(await said(group(team, team))).toBe(MISSING)
  expect(await said(variable('open') + group(team, each('var.open')))).toMatch(
    /^not known: /,
  )
})

it.each(['each', 'var', 'local'])(
  'an iterator with the name `%s` hides what has that name outside',
  async (iterator) => {
    const own =
      variable('key', '"own"') +
      variable('value', '"own"') +
      locals('key', '"own"') +
      locals('value', '"own"')
    const each_ = (forEach: string, content: { key: string; value?: string }) =>
      own +
      group(
        '  for_each = { own = "own" }',
        each(forEach, { iterator, ...content }),
      )
    const key = `"\${${iterator}.key}er"`
    expect(await said(each_('{ team = "a" }', { key }))).toBe(
      'not known: an expression that pluvian does not work out',
    )
    const value = `${iterator}.key`
    expect(
      await environmentOf(each_('["a"]', { key: '"environment"', value })),
    ).toEqual(
      expect.objectContaining({
        kind: 'unresolved',
        because: 'an expression that pluvian does not work out',
      }),
    )
    // One of the two names is enough.
    for (const part of ['key', 'value'])
      expect(
        await said(
          variable(part, '"own"') +
            locals(part, '"own"') +
            group(
              '  for_each = toset(["own"])',
              each('["a"]', { iterator, key: `"\${${iterator}.${part}}er"` }),
            ),
        ),
      ).toMatch(/^not known: /)
    // The map of tags is read as with any other name.
    expect(
      await said(each_('{ owner = "a" }', { key: `${iterator}.key` })),
    ).toBe('pass')
  },
)

describe('a text in what the call of a module gives to a `tag` block', () => {
  // The names in it are the caller's. The module has a `k` of its own, and an `on`.
  const files = (given: string, ...body: string[]) => ({
    'main.tf':
      variable('k') +
      variable('on') +
      `\nmodule "m" {\n  source = "./m"\n  given  = ${given}\n}`,
    'm/main.tf':
      variable('given') +
      variable('k', '"own"') +
      variable('on', 'true') +
      group(...body),
  })
  const inList = each('var.given', {
    key: 'tag.value.key',
    value: 'tag.value.value',
  })
  const CALLERS =
    'the call of this module gives a value that pluvian does not know'

  it.each([
    'var.k',
    '"${var.k}er"',
    'var.on ? "owner" : "team"',
    '"${var.on ? "owner" : "team"}"',
  ])('is no key of the module: %s', async (key) => {
    const list = files(`[{ key = ${key}, value = "a" }]`, inList)
    expect(await said(list)).toBe(`not known: ${CALLERS}`)
    expect(await said(files(key, tag('var.given')))).toMatch(/^not known: /)
  })

  it.each(['var.k', '"${var.k}"', 'var.on ? "production" : "development"'])(
    'is no environment of the module: %s',
    async (value) => {
      const open = expect.objectContaining({
        kind: 'unresolved',
        because: CALLERS,
      })
      const key = '"environment"'
      expect(
        await environmentOf(
          files(`[{ key = ${key}, value = ${value} }]`, inList),
        ),
      ).toEqual(open)
      expect(
        await environmentOf(
          files(`{ environment = ${value} }`, each('var.given')),
        ),
      ).toEqual(open)
    },
  )

  it('is read where it has no name', async () => {
    const list = files(
      '[{ key = "owner", value = "a" }, { key = "environment", value = "staging" }]',
      inList,
    )
    expect(await said(list)).toBe('pass')
    expect(await environmentOf(list)).toEqual({
      kind: 'literal',
      value: 'staging',
    })
  })

  it('is one of the module where a local of it is the list', async () => {
    const own = files(
      '"x"',
      each('local.own', { key: 'tag.value.key', value: 'tag.value.value' }),
    )
    own['m/main.tf'] += locals('own', '[{ key = "${var.k}er", value = "a" }]')
    expect(await said(own)).toBe('pass')
  })
})

describe('the list `tags`, which the provider took up to version 4', () => {
  it('is not read, and the default tags do not count beside it', async () => {
    const files =
      defaults('{ owner = "a" }') +
      group('  tags = [{ key = "team", value = "a" }]')
    expect(await said(files)).toMatch(/^not known: /)
  })
})

describe('the environment of an Auto Scaling group', () => {
  const DEVELOPMENT = defaults('{ environment = "development" }')
  const known = (value: string) => ({ kind: 'literal', value })
  const notKnown = (because?: string) =>
    expect.objectContaining({
      kind: 'unresolved',
      ...(because !== undefined && { because }),
    })
  const production = tag('"environment"', '"production"')

  it('is what its `tag` block says', async () => {
    expect(await environmentOf(DEVELOPMENT + group(production))).toEqual(
      known('production'),
    )
    expect(
      await environmentOf(group(tag('"Environment"', '"production"'))),
    ).toEqual(known('production'))
    const env = tag('"environment"', 'var.env')
    expect(
      await environmentOf(variable('env', '"staging"') + group(env)),
    ).toEqual(known('staging'))
    expect(await environmentOf(variable('env') + group(env))).toEqual(
      notKnown('var.env has no value in the project'),
    )
    expect(await environmentOf(group(tag('"team"')))).toBeUndefined()
  })

  it('is what a map says that a dynamic block goes over', async () => {
    const common = locals('common', '{ environment = "production" }')
    for (const map of ['local.common', 'merge(local.common, { a = "b" })'])
      expect(
        await environmentOf(DEVELOPMENT + common + group(each(map))),
      ).toEqual(known('production'))
    // Another value than that of the map is not worked out.
    expect(
      await environmentOf(
        common + group(each('local.common', { value: 'upper(tag.value)' })),
      ),
    ).toEqual(notKnown('an expression that pluvian does not work out'))
    expect(
      await environmentOf(
        group(each('{ Environment = "a" }', { value: 'upper(tag.value)' })),
      ),
    ).toEqual(notKnown('an expression that pluvian does not work out'))
    expect(
      await environmentOf(
        group(
          each('[{ k = "environment", v = "staging" }]', {
            key: 'tag.value.k',
            value: 'tag.value.v',
          }),
        ),
      ),
    ).toEqual(known('staging'))
  })

  it('is not known where a block can say another one', async () => {
    const open = variable('open')
    const why = 'var.open has no value in the project'
    for (const body of [
      [production, each('var.open')],
      [each('var.open'), production],
      [each('var.open')],
      [tag('var.open'), production],
    ])
      expect(await environmentOf(open + group(...body))).toEqual(notKnown(why))
    // The same for the key in another letter case.
    const other = tag('"Environment"', '"production"')
    for (const body of [
      [other, each('var.open')],
      [each('var.open'), other],
      [other, tag('var.open')],
      [tag('var.open'), other],
    ])
      expect(await environmentOf(open + group(...body))).toEqual(notKnown(why))
    expect(
      await environmentOf(
        group(other, tag('"Environment"', '"staging"'), tag('"a"')),
      ),
    ).toEqual(notKnown('two `tag` blocks write the tag'))
    expect(await environmentOf(group(tag('"a"'), other))).toEqual(
      known('production'),
    )
    // Blocks have no order, so no one of two is the later one.
    for (const second of [
      tag('"environment"', '"staging"'),
      each('{ environment = "staging" }'),
    ])
      expect(await environmentOf(group(production, second))).toEqual(
        notKnown('two `tag` blocks write the tag'),
      )
    // A key that starts with other text is no such tag, and nor is another key in a
    // block that may be there.
    const maybe = (key: string) =>
      each('var.open ? [1] : []', { key, value: '"a"' })
    expect(
      await environmentOf(open + group(other, maybe('"Environment"'))),
    ).toEqual(expect.objectContaining({ kind: 'unresolved' }))
    for (const second of [tag('"k8s/${var.open}"'), maybe('"env"')])
      expect(await environmentOf(open + group(production, second))).toEqual(
        known('production'),
      )
  })

  it('says whether a rule for production is for the group', async () => {
    const encrypted = valid(
      rule()
        .id('protected')
        .resource(AwsResource.AutoscalingGroup)
        .environment(Environment.Production)
        .mustBeTrue('protect_from_scale_in' as AwsAttribute)
        .message('protected'),
    )
    const report = async (files: string) =>
      evaluate([encrypted], await resourcesOf(files))
    const off = '  protect_from_scale_in = false'
    expect(
      (await report(DEVELOPMENT + group(off, production))).violations,
    ).toHaveLength(1)
    const staging = await report(
      defaults('{ environment = "production" }') +
        group(off, tag('"environment"', '"staging"')),
    )
    expect(staging.violations).toEqual([])
    expect(staging.couldNotEvaluate).toEqual([])
    // Nothing of the group says it.
    expect(
      (await report(DEVELOPMENT + group(off))).couldNotEvaluate,
    ).toHaveLength(1)
  })
})
