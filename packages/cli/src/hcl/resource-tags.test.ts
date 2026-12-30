import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from '../engine/evaluate'
import { rule, type Rule } from '../spec/rule'
import { AwsResource, GcpResource } from '../vocabulary'
import { parseTf } from './parse'

/**
 * The tags that a resource has itself, where the call of a module gives them:
 * the names in the text of the call are the caller's, and the type of the
 * variable says which tags the module takes.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const RULES = [AwsResource.DbInstance, GcpResource.StorageBucket].map(
  (type) =>
    (
      rule()
        .id('owner')
        .resource(type)
        .mustHaveTags('owner')
        .message('owner')
        .validate(0) as { value: Rule }
    ).value,
)

async function resourcesOf(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-resource-tags-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

async function reportOn(files: Record<string, string>) {
  const resources = await resourcesOf(files)
  expect(resources).toHaveLength(1)
  return evaluate(RULES, resources)
}

/** What the rule for the tag `owner` says of the one resource. */
async function said(files: Record<string, string>): Promise<string> {
  const report = await reportOn(files)
  if (report.violations.length > 0) return 'violation'
  const [open] = report.couldNotEvaluate
  return open ? `not known: ${open.detail ?? open.reason}` : 'pass'
}

const variable = (name: string, value?: string, type?: string) => `
variable "${name}" {${type === undefined ? '' : `\n  type = ${type}`}${
  value === undefined ? '' : `\n  default = ${value}`
}
}`
const locals = (name: string, value: string) =>
  `\nlocals {\n  ${name} = ${value}\n}`
const db = (tags: string) =>
  `\nresource "aws_db_instance" "x" {\n  tags = ${tags}\n}`
const bucket = (labels: string) =>
  `\nresource "google_storage_bucket" "x" {\n  labels = ${labels}\n}`
const call = (tags: string, source = './m') =>
  `\nmodule "of" {\n  source = "${source}"\n  tags   = ${tags}\n}`

const KEY_IN = (name: string) => `pluvian does not know the value of ${name}`
const GIVEN =
  'not known: the call of this module gives var.tags no value that pluvian knows'

describe('the tags of a resource that the call of its module gives', () => {
  /** The module has `owner` in each name that the caller uses for other tags. */
  const files = (given: string, resource = db('var.tags')) => ({
    'main.tf':
      locals('common', '{ team = "a" }') +
      variable('extra', '{ team = "a" }') +
      call(given),
    'm/main.tf':
      variable('tags') +
      variable('extra', '{ owner = "b" }') +
      locals('common', '{ owner = "b" }') +
      resource,
  })

  it.each([
    'merge(local.common, { stage = "x" })',
    'merge({ stage = "x" }, local.common)',
    'merge(var.extra, { stage = "x" })',
    'merge(merge(local.common, {}), { stage = "x" })',
  ])('do not have a tag of the module’s own for it: %s', async (given) => {
    expect(await said(files(given))).toBe(GIVEN)
    expect(await said(files(given, bucket('var.tags')))).toBe(GIVEN)
    // Nor through a `merge` or a local of the module.
    expect(
      await said(files(given, db('merge(var.tags, { a = "b" })'))),
    ).toMatch(/^not known: /)
    expect(
      await said(files(given, locals('all', 'var.tags') + db('local.all'))),
    ).toMatch(/^not known: /)
  })

  it('have the tags that the expression writes itself', async () => {
    const own = 'merge(local.common, { owner = "a" })'
    expect(await said(files(own))).toBe('pass')
    expect(await said(files(own, db('merge(var.tags, { a = "b" })')))).toBe(
      'pass',
    )
  })

  it('have no other tag where every part of it writes its keys', async () => {
    expect(await said(files('merge({ stage = "x" }, { team = "a" })'))).toBe(
      'violation',
    )
    // A map that the caller works out is known, whatever the module has.
    expect(await said(files('local.common'))).toBe('violation')
    expect(
      await said(files('local.common', db('merge(var.tags, local.common)'))),
    ).toBe('pass')
  })

  it.each(['merge(local.common, { a = "b" })', 'var.open'])(
    'through one more module, whose names are not the caller’s either: %s',
    async (given) => {
      for (const passed of ['var.tags', 'merge(var.tags, { c = "d" })'])
        expect(
          await said({
            'main.tf':
              locals('common', '{ team = "a" }') +
              variable('open') +
              call(given),
            'm/main.tf':
              variable('tags') +
              locals('common', '{ owner = "b" }') +
              variable('open', '{ owner = "b" }') +
              call(passed, '../n'),
            'n/main.tf':
              variable('tags') +
              locals('common', '{ owner = "c" }') +
              variable('open', '{ owner = "c" }') +
              db('var.tags'),
          }),
        ).toMatch(/^not known: /)
    },
  )
})

describe('the tags of a resource through a variable with an object type', () => {
  const files = (given: string, type: string, resource = db('var.tags')) => ({
    'main.tf': call(given),
    'm/main.tf': variable('tags', undefined, type) + resource,
  })
  const TEAM = 'object({ team = string })'

  it.each([
    '{ team = "a", owner = "b" }',
    'merge({ team = "a" }, { owner = "b" })',
    'merge({ team = "a", owner = "b" }, {})',
  ])('are those that the type names: %s', async (given) => {
    expect(await said(files(given, TEAM))).toBe('violation')
    expect(
      await said(files(given, TEAM, db('merge(var.tags, { a = "b" })'))),
    ).toBe('violation')
    expect(
      await said(files(given, 'object({ team = string, owner = string })')),
    ).toBe('pass')
    expect(await said(files(given, 'map(string)'))).toBe('pass')
  })

  it('are not taken from a module that has the same text and no such type', async () => {
    const given = 'merge({ team = "a" }, { owner = "b" })'
    const both = (first: string, second: string) => ({
      'main.tf':
        `\nmodule "a" {\n  source = "./${first}"\n  tags   = ${given}\n}` +
        `\nmodule "b" {\n  source = "./${second}"\n  tags   = ${given}\n}`,
      'typed/main.tf': variable('tags', undefined, TEAM) + db('var.tags'),
      'any/main.tf': variable('tags') + bucket('var.tags'),
    })
    for (const files of [both('typed', 'any'), both('any', 'typed')]) {
      const report = evaluate(RULES, await resourcesOf(files))
      expect(report.violations.map((v) => v.resource)).toEqual([
        'aws_db_instance.x',
      ])
      expect(report.passed).toBe(1)
    }
  })
})

describe('the tags of a resource whose map has a key that is an expression', () => {
  const one = (map: string, resource = db(map)) => ({
    'main.tf': variable('k') + locals('t', map) + resource,
  })

  it.each([
    '{ team = "a", (var.k) = "c" }',
    '{ team = "a", "${var.k}" = "c" }',
  ])('are not all known: %s', async (map) => {
    for (const resource of [db(map), db('local.t'), db('merge(local.t, {})')])
      expect(await said(one(map, resource))).toMatch(/^not known: /)
  })

  it('are known where the key starts with other text', async () => {
    const map = '{ "kubernetes.io/cluster/${var.k}" = "owned" }'
    for (const resource of [db(map), db('local.t'), db('merge(local.t, {})')])
      expect(await said(one(map, resource))).toBe('violation')
    expect(
      await said(one('{ owner = "a", "kubernetes.io/${var.k}" = "owned" }')),
    ).toBe('pass')
  })
})

describe('a row of locals that each add a tag to the one before', () => {
  const row = (length: number) =>
    locals('c0', '{ owner = "a" }') +
    Array.from({ length }, (_, i) =>
      locals(`c${i + 1}`, `merge(local.c${i}, { t${i} = "x" })`),
    ).join('') +
    db(`local.c${length}`)

  it('is read seven locals deep', async () => {
    expect(await said({ 'main.tf': row(7) })).toBe('pass')
    expect(await said({ 'main.tf': row(8) })).toMatch(/^not known: /)
  })
})

describe('the keys of tags that many resources have', () => {
  /** The keys of each resource: the same list, not only an equal one. */
  const oneList = async (files: Record<string, string>, resources: number) => {
    const all = await resourcesOf(files)
    expect(all).toHaveLength(resources)
    const lists = all.map(({ tags }) => {
      expect(tags.kind).not.toBe('unresolved')
      return tags.kind === 'unresolved' ? [] : tags.keys
    })
    expect(lists[0]).toContain('owner')
    for (const list of lists) expect(list).toBe(lists[0])
  }
  const MERGE = 'merge({ owner = "a" }, merge({ team = "b" }, {}))'
  const counted = (tags: string) => db(tags).replace('{\n', '{\n  count = 3\n')
  const given = (tags: string) =>
    `\nprovider "aws" {\n  default_tags {\n    tags = ${tags}\n  }\n}`

  it('are read once for a text, whatever is made of it', async () => {
    await oneList({ 'main.tf': counted(MERGE) }, 3)
    const module = (body: string) => ({
      'main.tf':
        '\nmodule "of" {\n  source   = "./m"\n  for_each = toset(["a", "b"])\n}',
      'm/main.tf': body,
    })
    await oneList(module(db(MERGE)), 2)
    await oneList(module(given(MERGE) + db('{}')), 2)
    // Through a variable: the call gives each instance the same map.
    const shared = module(variable('tags') + db('var.tags'))
    shared['main.tf'] =
      locals('common', '{ owner = "a" }') +
      shared['main.tf'].replace('\n}', '\n  tags     = local.common\n}')
    await oneList(shared, 2)
    // Beside a part that is not known, too.
    const open = `merge(var.open, ${MERGE})`
    await oneList(module(variable('open') + db(open)), 2)
  })

  it('are kept once for a name, however many names away it is', async () => {
    const near = '\nresource "aws_db_instance" "near" {\n  tags = local.t0\n}'
    for (const tags of [
      'merge({ owner = "a" }, local.more)',
      'merge({ owner = "a" }, local.more, var.open)',
    ])
      await oneList(
        {
          'main.tf':
            variable('open') +
            locals('more', '{ team = "b" }') +
            locals('t0', tags) +
            locals('t1', 'local.t0') +
            near +
            db('local.t1'),
        },
        2,
      )
  })
})

describe('a name that is read near and far', () => {
  // `local.all` ends in a row of names. The resource "near" names it, and all of the
  // row is read. For "far" it is some names away, and the end of the row is not.
  const both = async (all: string, end: string) => {
    const row = Array.from({ length: 5 }, (_, i) =>
      locals(`r${i + 1}`, `local.r${i}`),
    ).join('')
    const resource = (name: string, tags: string) =>
      `\nresource "aws_db_instance" "${name}" {\n  tags = ${tags}\n}`
    const near = resource('near', 'local.all')
    const far = resource('far', 'local.f2')
    const said = async (resources: string) => {
      const found = await resourcesOf({
        'main.tf':
          variable('open') +
          locals('r0', end) +
          row +
          locals('all', all) +
          locals('f0', 'local.all') +
          locals('f1', 'local.f0') +
          locals('f2', 'local.f1') +
          resources,
      })
      const { violations, couldNotEvaluate } = evaluate(RULES, found)
      const of = (name: string) => {
        const is = ({ resource }: { resource: string }) =>
          resource === `aws_db_instance.${name}`
        if (violations.some(is)) return 'violation'
        return couldNotEvaluate.some(is) ? 'not known' : 'pass'
      }
      return { near: of('near'), far: of('far') }
    }
    // Which of the two is read first makes no difference.
    const answer = await said(near + far)
    expect(await said(far + near)).toEqual(answer)
    return answer
  }

  it.each([
    // The end has no tag, or it has the one, or any.
    ['merge({ team = "a" }, local.r5)', '{}', 'violation'],
    ['merge({ team = "a" }, local.r5)', '{ owner = "a" }', 'pass'],
    ['merge({ team = "a" }, local.r5, var.open)', '{ owner = "a" }', 'pass'],
    ['merge({ "k8s/${var.open}" = "a" }, local.r5)', '{}', 'violation'],
  ])('says of each what is known of it: %s, %s', async (all, end, near) => {
    expect(await both(all, end)).toEqual({ near, far: 'not known' })
  })
})

describe('a `merge` in a `merge`', () => {
  it('is read eight calls deep', async () => {
    const nested = (calls: number) =>
      `${'merge('.repeat(calls)}{ owner = "a" }${')'.repeat(calls)}`
    expect(await said({ 'main.tf': db(nested(8)) })).toBe('pass')
    expect(await said({ 'main.tf': db(nested(9)) })).toMatch(/^not known: /)
  })
})

describe('a long text', () => {
  it('is read as a short one is', async () => {
    const long = `merge({ a = "${'x'.repeat(20_000)}" }, { team = "a" })`
    const given = `\nprovider "aws" {\n  default_tags {\n    tags = ${long}\n  }\n}`
    for (const tf of [
      db(long),
      locals('t', long) + db('merge(local.t, {})'),
      given + db('{}'),
    ])
      expect(await said({ 'main.tf': tf })).toBe('violation')
  })
})

describe('why the tags of a resource are not all known', () => {
  const NOT_READ =
    'tag(s) not in the resolvable portion (a var/merge arg may add them): owner'
  const OPEN = 'var.open has no value in the project'
  const KEY = 'a key that pluvian does not work out'
  const files = (given: string, map: string, more = '') => ({
    'main.tf': locals('common', '{ team = "a" }') + variable('k') + call(given),
    'm/main.tf':
      variable('tags') +
      variable('open') +
      variable('none', 'null') +
      locals('common', '{ owner = "b" }') +
      locals('none', 'null') +
      more +
      db(map),
  })

  it.each([
    // The call gives an expression, and the module has a local of that name.
    ['merge(local.common, {})', 'merge(var.tags, { a = "b" })', GIVEN],
    ['{ (var.k) = "b" }', 'merge(var.tags, {})', KEY_IN('var.tags')],
    // What adds no tag is no reason.
    ['{ a = "b" }', 'merge(var.none, var.open)', OPEN],
    ['{ a = "b" }', 'merge(local.none, var.open)', OPEN],
    ['{ a = "b" }', 'merge(var.tags, var.open)', OPEN],
    ['merge(merge({ a = "b" }, {}), {})', 'merge(var.tags, var.open)', OPEN],
    ['{ a = "b" }', '{ (var.open) = "x" }', KEY],
    ['{ a = "b" }', 'merge({ (var.open) = "x" }, {})', KEY],
  ])('the call gives %s, and the module writes %s', async (given, map, why) => {
    expect(await said(files(given, map))).toBe(
      why.startsWith('not known') ? why : `not known: ${why}`,
    )
  })

  it('of a local with such a key, the local', async () => {
    const local = locals('all', '{ (var.open) = "x" }')
    for (const map of ['local.all', 'merge(local.all, {})'])
      expect(await said(files('{}', map, local))).toBe(
        `not known: ${KEY_IN('local.all')}`,
      )
  })

  it('calls only a reference of which nothing is known one', async () => {
    const reason = async (map: string, more = '') => {
      const { couldNotEvaluate } = await reportOn(files('{}', map, more))
      return couldNotEvaluate[0]?.reason
    }
    expect(await reason('var.open')).toBe('tags are an unresolved reference')
    // A list is no map, and Terraform refuses it.
    expect(await reason('[var.open]')).toBe('tags are an unresolved reference')
    // A `merge` in another expression is not read.
    expect(await reason('try(merge(var.open), var.open)')).toBe(
      'tags are an unresolved reference',
    )
    for (const map of [
      'merge(var.open)',
      `merge(var.open, ${' '.repeat(11_000)}var.open)`,
      '{ (var.open) = "x" }',
    ])
      expect(await reason(map)).toBe(NOT_READ)
    // Of these references something is known: no tags, and how the tag starts.
    const given =
      '\nprovider "aws" {\n  default_tags {\n    tags = var.open\n  }\n}'
    expect(await reason('var.tags', given)).toBe(NOT_READ)
    const start = locals('all', '{ "own${var.open}" = "x" }')
    expect(await reason('local.all', start)).toBe(NOT_READ)
  })
})

describe('a `null` that the call of a module gives for its tags', () => {
  // Terraform can have a default in its place: that of the variable, where the
  // variable says `nullable = false`, or that of an `optional(…)` in the caller.
  const NULL = 'not known: var.tags is null in the project'
  const PLATFORM = '{ owner = "platform" }'
  const NOT_NULLABLE = `\nvariable "tags" {\n  type     = map(string)\n  default  = ${PLATFORM}\n  nullable = false\n}`
  const RESOURCES = [
    db('var.tags'),
    db('merge({ Name = "x" }, var.tags)'),
    locals('all', 'merge(var.tags, { a = "b" })') + db('local.all'),
    bucket('var.tags'),
    // The default tags are read in the same way.
    '\nprovider "aws" {\n  default_tags {\n    tags = var.tags\n  }\n}' +
      db('{ Name = "x" }'),
  ]

  it.each(['null', 'var.none', 'local.none'])(
    'can be the default of the variable: %s',
    async (given) => {
      for (const resource of RESOURCES)
        expect(
          await said({
            'main.tf':
              variable('none', 'null') + locals('none', 'null') + call(given),
            'm/main.tf': NOT_NULLABLE + resource,
          }),
        ).toContain(NULL)
    },
  )

  it('can be that one through one more module', async () => {
    expect(
      await said({
        'main.tf': call('null'),
        'm/main.tf': variable('tags', 'null') + call('var.tags', '../n'),
        'n/main.tf': NOT_NULLABLE + db('var.tags'),
      }),
    ).toBe(NULL)
  })

  it('can be that one where the call gives a part of an element with a text', async () => {
    const files = {
      'main.tf':
        '\nmodule "of" {\n  source   = "./m"\n  for_each = { a = { n = "text", tags = null } }\n  tags     = each.value.tags\n}',
      'm/main.tf': NOT_NULLABLE + db('var.tags'),
    }
    expect(await said(files)).toBe(NULL)
  })

  it('can be the default of an attribute of the caller', async () => {
    const items = variable(
      'items',
      '{ a = { tags = null } }',
      `map(object({ tags = optional(map(string), ${PLATFORM}) }))`,
    )
    for (const declared of [variable('tags'), variable('tags', 'null')])
      expect(
        await said({
          'main.tf':
            items +
            '\nmodule "of" {\n  source   = "./m"\n  for_each = var.items\n  tags     = each.value.tags\n}',
          'm/main.tf': declared + db('merge(var.tags, { a = "b" })'),
        }),
      ).toBe(NULL)
    // And for the resource itself.
    expect(
      await said({
        'main.tf':
          items +
          '\nresource "aws_db_instance" "x" {\n  for_each = var.items\n  tags     = each.value.tags\n}',
      }),
    ).toMatch(/^not known: /)
  })
})

describe('no tags', () => {
  // As in Terraform: `merge` leaves out an argument that is null.
  it.each(['var.none', 'local.none'])(
    'is what `merge` takes of %s',
    async (none) => {
      const files = {
        'main.tf':
          variable('none', 'null') +
          locals('none', 'null') +
          db(`merge({ team = "a" }, ${none})`),
      }
      expect(await said(files)).toBe('violation')
    },
  )

  it.each(['null', 'local.none', 'var.none', '{}'])(
    'are none: %s',
    async (map) => {
      expect(
        await said({
          'main.tf':
            variable('none', 'null') + locals('none', 'null') + db(map),
        }),
      ).toBe('violation')
    },
  )
})
