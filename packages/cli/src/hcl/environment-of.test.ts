import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'
import type { NormalizedValue } from './model'

/**
 * The environment of a resource is what its `environment` tag says: written on
 * the resource, in a map that a reference names, or in a `merge` of such. A
 * rule with `.environment()` goes by it.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** The environment of each resource, by its name. */
async function environmentsOf(
  files: Record<string, string> | string,
  mapped?: string,
): Promise<Map<string, NormalizedValue | undefined>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-environment-'))
  dirs.push(dir)
  const all = typeof files === 'string' ? { 'main.tf': files } : files
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir, mapped)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return new Map(parsed.value.resources.map((r) => [r.name, r.environment]))
}

/** The environment of the resource `x`. */
async function environmentOf(
  files: Record<string, string> | string,
  mapped?: string,
): Promise<NormalizedValue | undefined> {
  return (await environmentsOf(files, mapped)).get('x')
}

const db = (tags?: string, field = 'tags') => `
resource "aws_db_instance" "x" {
  engine = "postgres"${tags === undefined ? '' : `\n  ${field} = ${tags}`}
}`
const known = (value: string) => ({ kind: 'literal', value })
const KEY_NOT_KNOWN = 'a key that pluvian does not work out'
const TWICE = 'a map writes the tag twice'
const CALLERS_VALUE =
  'the call of this module gives a value that pluvian does not know'
const NO_VALUE = (name: string) =>
  `the call of this module gives ${name} no value that pluvian knows`
const notKnown = (because?: unknown) =>
  because === undefined
    ? expect.objectContaining({ kind: 'unresolved' })
    : expect.objectContaining({ kind: 'unresolved', because })

describe('the environment tag written on the resource', () => {
  it('is its value', async () => {
    expect(await environmentOf(db('{ environment = "production" }'))).toEqual(
      known('production'),
    )
  })

  it('is none without tags, and none without that tag', async () => {
    expect(await environmentOf(db())).toBeUndefined()
    expect(await environmentOf(db('{ team = "a" }'))).toBeUndefined()
    expect(await environmentOf(db('{}'))).toBeUndefined()
    expect(await environmentOf(db('null'))).toBeUndefined()
  })

  it.each(['Environment', 'ENVIRONMENT', 'eNvironment'])(
    'is read from the key %s too',
    async (key) => {
      expect(await environmentOf(db(`{ ${key} = "production" }`))).toEqual(
        known('production'),
      )
    },
  )

  it('is the key `environment` itself, where another letter case is there too', async () => {
    const tags = '{ Environment = "staging", environment = "production" }'
    expect(await environmentOf(db(tags))).toEqual(known('production'))
  })

  it('is not known where two keys in another letter case name it', async () => {
    const tags = '{ Environment = "staging", ENVIRONMENT = "production" }'
    expect(await environmentOf(db(tags))).toEqual(
      notKnown('more than one tag names the environment'),
    )
  })

  it.each(['env', 'Env', 'stage', 'environment_name', 'my-environment'])(
    'is not read from the key %s',
    async (key) => {
      expect(
        await environmentOf(db(`{ "${key}" = "production" }`)),
      ).toBeUndefined()
    },
  )

  it.each(['(var.k)', '"${var.k}"', '"Env${var.k}"', '"%{if var.k}e%{endif}"'])(
    'is not known where a key of the map is not known and can be the tag: %s',
    async (key) => {
      const tf = `variable "k" {}${db(`{ environment = "dev", ${key} = "production" }`)}`
      expect(await environmentOf(tf)).toEqual(notKnown(KEY_NOT_KNOWN))
      const none = `variable "k" {}${db(`{ Name = "x", ${key} = "production" }`)}`
      expect(await environmentOf(none)).toEqual(notKnown(KEY_NOT_KNOWN))
    },
  )

  it.each(['"kubernetes.io/${var.k}"', '"$${var.k}"', '"%%{if var.k}"'])(
    'is known where such a key starts with other text, or is no template: %s',
    async (key) => {
      const tf = `variable "k" {}${db(`{ environment = "dev", ${key} = "x" }`)}`
      expect(await environmentOf(tf)).toEqual(known('dev'))
      const none = `variable "k" {}${db(`{ Name = "x", ${key} = "x" }`)}`
      expect(await environmentOf(none)).toBeUndefined()
    },
  )

  it('is a label of a Google resource', async () => {
    const tf = `
      resource "google_sql_database_instance" "x" {
        database_version = "POSTGRES_15"
        labels           = { Environment = "production" }
      }`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('follows the value to a variable, and says why it is not known', async () => {
    const tags = '{ environment = var.env }'
    expect(
      await environmentOf(`variable "env" { default = "staging" }${db(tags)}`),
    ).toEqual(known('staging'))
    expect(await environmentOf(`variable "env" {}${db(tags)}`)).toEqual(
      notKnown('var.env has no value in the project'),
    )
  })
})

describe('tags that a reference names', () => {
  it('a local that is a map', async () => {
    const tf = `locals { tags = { Environment = "production", team = "a" } }${db('local.tags')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('a variable whose default is a map', async () => {
    const tf = `variable "tags" { default = { environment = "production" } }${db('var.tags')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('a local that names another, with the value in a variable', async () => {
    const tf = `
      variable "env" { default = "production" }
      locals {
        common = { environment = var.env }
        tags   = local.common
      }${db('local.tags')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('a map without the tag has none', async () => {
    const tf = `locals { tags = { team = "a" } }${db('local.tags')}`
    expect(await environmentOf(tf)).toBeUndefined()
  })

  it('a variable without a value is not known, and says so', async () => {
    expect(await environmentOf(`variable "tags" {}${db('var.tags')}`)).toEqual({
      kind: 'unresolved',
      expr: '${var.tags}',
      because: 'var.tags has no value in the project',
    })
  })

  it('a variable that the .tfvars file sets', async () => {
    const files = {
      'main.tf': `variable "tags" {}${db('var.tags')}`,
      'terraform.tfvars': 'tags = { environment = "production" }\n',
    }
    expect(await environmentOf(files)).toEqual(known('production'))
  })

  it('what the call gives a module', async () => {
    const files = {
      'main.tf': `
        locals { common = { environment = "production" } }
        module "m" {
          source = "./m"
          tags   = local.common
        }`,
      'm/main.tf': `variable "tags" {}${db('var.tags')}`,
    }
    expect(await environmentOf(files)).toEqual(known('production'))
  })
})

describe('tags that a merge makes', () => {
  const COMMON = 'locals { common = { environment = "production" } }'

  it('the tag of a map in it', async () => {
    const tf = `${COMMON}${db('merge(local.common, { Name = "x" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('the tag written in it, after a map that is not known', async () => {
    const tf = `variable "tags" {}${db('merge(var.tags, { environment = "production" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('is not known where a map that is not known comes after it', async () => {
    const tf = `variable "tags" {}${db('merge({ environment = "production" }, var.tags)')}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.tags has no value in the project'),
    )
  })

  it('the later of two', async () => {
    const tf = `
      locals {
        a = { environment = "staging" }
        b = { environment = "production" }
      }${db('merge(local.a, local.b)')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('the earlier one, where the later map is known and has none', async () => {
    const tf = `
      locals {
        a = { environment = "staging" }
        b = { team = "a" }
      }${db('merge(local.a, local.b, {})')}`
    expect(await environmentOf(tf)).toEqual(known('staging'))
  })

  it('none, where no map in it has the tag', async () => {
    const tf = `locals { a = { team = "a" } }${db('merge(local.a, { Name = "x" })')}`
    expect(await environmentOf(tf)).toBeUndefined()
  })

  it('a merge that is written with a space before the bracket', async () => {
    const tags = 'merge ({ environment = "production" }, { Name = "x" })'
    expect(await environmentOf(db(tags))).toEqual(known('production'))
    const two = 'merge  ({ environment = "production" }, { Name = "x" })'
    expect(await environmentOf(db(two))).toEqual(known('production'))
    const inner = `merge({ Name = "x" }, merge\t( { environment = "staging" } ))`
    expect(await environmentOf(db(inner))).toEqual(known('staging'))
  })

  it('a merge in a merge, and a local that is a merge', async () => {
    const tf = `
      variable "extra" {}
      locals {
        base = merge(var.extra, { environment = "production" })
      }${db('merge(merge(local.base, { team = "a" }), { Name = "x" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it.each(['(var.k)', '"${var.k}"', '"env${var.k}"', '"Env${var.k}"'])(
    'is not known where a key of a later map is not known and can be the tag: %s',
    async (key) => {
      const tf = `
        variable "k" {}
        ${COMMON}${db(`merge(local.common, { ${key} = "x" })`)}`
      expect((await environmentOf(tf))?.kind).toBe('unresolved')
    },
  )

  it('is known where the keys that are not known start with other text', async () => {
    const tf = `
      variable "k" {}
      ${COMMON}${db('merge(local.common, { "kubernetes.io/${var.k}" = "x" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('follows a reference that is the value written in it', async () => {
    const tf = `variable "env" { default = "production" }${db('merge({ Name = "x" }, { environment = var.env })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
    const text = `variable "env" { default = "prod" }${db('merge({ Name = "x" }, { environment = "${var.env}uction" })')}`
    expect(await environmentOf(text)).toEqual(known('production'))
  })

  it('says which value is missing for such a reference', async () => {
    const tf = `variable "env" {}${db('merge({ Name = "x" }, { environment = var.env })')}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.env has no value in the project'),
    )
  })

  it('reads the tag beside a value that it does not work out', async () => {
    const tf = `
      variable "name" {}
      variable "tags" {}
      ${db('merge(var.tags, { environment = "prod", Name = var.name })')}`
    expect(await environmentOf(tf)).toEqual(known('prod'))
    const text = `
      variable "name" {}
      ${db('merge({ Name = "${var.name}-db" }, { Name = upper(var.name), environment = "prod" })')}`
    expect(await environmentOf(text)).toEqual(known('prod'))
  })

  it('does not take what a comment or a text in the map says', async () => {
    const tf = `
      variable "env" {}
      ${db(`merge({ Name = "x" }, {
        # environment = "staging"
        note = "environment = \\"staging\\""
        doc  = <<-EOT
          environment = "staging"
        EOT
        environment = var.env /* environment = "staging" */
      })`)}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.env has no value in the project'),
    )
  })

  it('is not known where one map writes the tag twice', async () => {
    const tf = db(
      'merge({ Name = "x" }, { environment = "staging", environment = "production" })',
    )
    expect(await environmentOf(tf)).toEqual(notKnown(TWICE))
    const escaped = db(
      'merge({ Name = "x" }, { environment = "staging", "environ\\u006dent" = "production" })',
    )
    expect(await environmentOf(escaped)).toEqual(notKnown(TWICE))
    const other = db(
      'merge({ Name = "x" }, { Environment = "staging", Environment = "production" })',
    )
    expect(await environmentOf(other)).toEqual(notKnown(TWICE))
  })

  it('names the part that is not read, where one comes after such a map', async () => {
    const tf = `variable "more" {}${db(
      'merge({ environment = "staging", environment = "production" }, var.more)',
    )}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.more has no value in the project'),
    )
  })

  it.each(['(var.k)', '"${var.k}"'])(
    'is not known where a map that a local holds has a key that can be the tag: %s',
    async (key) => {
      const tf = `
        variable "k" {}
        locals { more = { ${key} = "production" } }
        ${db('merge({ environment = "dev" }, local.more)')}`
      expect((await environmentOf(tf))?.kind).toBe('unresolved')
    },
  )

  it('is not known where a key of the same map is not known and can be the tag', async () => {
    const tf = `
      variable "k" {}
      ${db('merge({ Name = "x" }, { environment = "production", (var.k) = "staging" })')}`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  it('is not known where a map in it is more than a map', async () => {
    const tf = `${COMMON}${db('merge(local.common, { a = { environment = "staging" } }["a"])')}`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  it('is not known for a text too long to read', async () => {
    const tf = db(
      `merge({ environment = "production" }, { note = "${'n'.repeat(10_000)}" })`,
    )
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  it('a part that is not read stays so, where a local has a tag after it', async () => {
    const tf = `
      variable "more" {}
      locals {
        b = merge(var.more, { Environment = "dev" })
      }${db('merge({ environment = "development" }, local.b)')}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.more has no value in the project (through local.b)'),
    )
  })

  it('is not known for a call that is no merge', async () => {
    const tf = `${COMMON}${db('tomap(local.common)')}`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  // `merge` keeps both keys, as they differ: the map is the one of the test
  // 'the key `environment` itself comes first'.
  it('the key `environment` itself comes first, also where another map names it in another letter case', async () => {
    const maps = `
      locals {
        a = { environment = "production" }
        b = { Environment = "staging" }
      }`
    expect(
      await environmentOf(`${maps}${db('merge(local.a, local.b)')}`),
    ).toEqual(known('production'))
    expect(
      await environmentOf(`${maps}${db('merge(local.b, local.a)')}`),
    ).toEqual(known('production'))
  })

  it('a later map replaces the same key', async () => {
    const tf = `
      locals {
        a = { Environment = "production" }
        b = { Environment = "staging" }
      }${db('merge(local.a, local.b)')}`
    expect(await environmentOf(tf)).toEqual(known('staging'))
  })

  it('is not known where two maps name it with two keys in another letter case', async () => {
    const more = notKnown('more than one tag names the environment')
    const two = `
      locals {
        a = { environment = "production" }
        b = { Environment = "staging", ENVIRONMENT = "development" }
        c = { Environment = "staging" }
        d = { ENVIRONMENT = "development" }
      }`
    expect(
      await environmentOf(`${two}${db('merge(local.c, local.d)')}`),
    ).toEqual(more)
    expect(await environmentOf(`${two}${db('local.b')}`)).toEqual(more)
    // A `merge` takes no key away: two stay two, whatever map comes before
    // or after them, and whichever of the two it writes again.
    for (const tags of [
      'merge(local.b, local.c)',
      'merge(local.c, local.b)',
      'merge({ Name = "x" }, local.b)',
      'merge(local.b, { Name = "x" })',
    ])
      expect(await environmentOf(`${two}${db(tags)}`)).toEqual(more)
    // With `environment` itself among them, that one counts.
    for (const tags of ['merge(local.a, local.b)', 'merge(local.b, local.a)'])
      expect(await environmentOf(`${two}${db(tags)}`)).toEqual(
        known('production'),
      )
  })

  it('is not known where a part that is not read comes after the key that counts', async () => {
    const tf = (tags: string) => `variable "more" {}${db(tags)}`
    // `environment` counts, and `var.more` can give it another value.
    expect(
      (
        await environmentOf(
          tf(
            'merge({ environment = "production" }, var.more, { Environment = "staging" })',
          ),
        )
      )?.kind,
    ).toBe('unresolved')
    // The same for the key in another letter case.
    expect(
      await environmentOf(
        tf('merge({ Environment = "production" }, var.more)'),
      ),
    ).toEqual(notKnown('var.more has no value in the project'))
    // Written again after it, `environment` itself is known.
    expect(
      await environmentOf(
        tf(
          'merge({ environment = "staging" }, var.more, { environment = "production" })',
        ),
      ),
    ).toEqual(known('production'))
    expect(
      await environmentOf(
        tf(
          'merge({ Environment = "staging" }, var.more, { environment = "production" })',
        ),
      ),
    ).toEqual(known('production'))
  })

  it('is the tag written last, where a key before it is not known', async () => {
    const tf = `
      variable "k" {}
      ${db('merge({ (var.k) = "x" }, { environment = "production" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })
})

describe('the key in another letter case beside a part that is not read', () => {
  // `environment` itself counts where both keys are there, and a part that
  // is not read can hold it. So `Environment` is known only where every
  // part is read.
  const tf = (tags: string) => `
    variable "more" {}
    locals {
      common = { team = "a" }
    }${db(tags)}`
  const NO_VALUE_OF_MORE = 'var.more has no value in the project'

  it.each([
    'merge(var.more, { Environment = "dev" })',
    'merge({ Environment = "dev" }, var.more)',
    'merge(var.more, { Environment = "dev" }, { Name = "x" })',
    'merge({ Environment = "staging" }, var.more, { Environment = "dev" })',
    'merge(merge(var.more, { team = "a" }), { Environment = "dev" })',
  ])('is not known: %s', async (tags) => {
    expect(await environmentOf(tf(tags))).toEqual(notKnown(NO_VALUE_OF_MORE))
  })

  it('is not known after a part in a form that pluvian does not read', async () => {
    for (const part of [
      'tomap({ environment = "production" })',
      'var.on ? { environment = "production" } : {}',
      '{ for k in ["environment"] : k => "production" }',
    ])
      expect(
        (
          await environmentOf(
            `variable "on" {}${db(`merge(${part}, { Environment = "dev" })`)}`,
          )
        )?.kind,
      ).toBe('unresolved')
  })

  it('is known where every part is read', async () => {
    for (const tags of [
      '{ Environment = "dev" }',
      'merge(local.common, { Environment = "dev" })',
      'merge({ Environment = "dev" }, local.common)',
      'merge({ Environment = "staging" }, local.common, { Environment = "dev" })',
    ])
      expect(await environmentOf(tf(tags))).toEqual(known('dev'))
  })

  it('does not hold for the key `environment` itself, written after such a part', async () => {
    expect(
      await environmentOf(tf('merge(var.more, { environment = "dev" })')),
    ).toEqual(known('dev'))
    expect(
      await environmentOf(
        tf(
          'merge(var.more, { Environment = "staging" }, { environment = "dev" })',
        ),
      ),
    ).toEqual(known('dev'))
  })

  describe('where the part is the tags of the provider', () => {
    const provider = (tags: string) => `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = ${tags}
        }
      }`
    const NO_VALUE_OF_EXTRA = 'var.extra has no value in the project'
    const onResource = db('{ Environment = "dev" }')

    it('is not known on the resource, under provider tags that are not read', async () => {
      for (const tags of [
        'var.extra',
        'merge(var.extra, { Name = "x" })',
        'merge({ Name = "x" }, var.extra)',
      ])
        expect(await environmentOf(provider(tags) + onResource)).toEqual(
          notKnown(NO_VALUE_OF_EXTRA),
        )
    })

    it('is not known in the provider tags, after a part of them that is not read', async () => {
      const tags = provider('merge(var.extra, { Environment = "production" })')
      expect(await environmentOf(tags + db())).toEqual(
        notKnown(NO_VALUE_OF_EXTRA),
      )
      expect(await environmentOf(tags + db('{ team = "a" }'))).toEqual(
        notKnown(NO_VALUE_OF_EXTRA),
      )
      // `environment` itself on the resource replaces whatever they hold.
      expect(
        await environmentOf(tags + db('{ environment = "staging" }')),
      ).toEqual(known('staging'))
    })

    it('is known on the resource, under provider tags that are read', async () => {
      for (const tags of [
        '{ team = "a" }',
        'merge({ team = "a" }, { b = "c" })',
      ])
        expect(await environmentOf(provider(tags) + onResource)).toEqual(
          known('dev'),
        )
    })
  })
})

describe('a part of a merge that pluvian does not read', () => {
  const PRODUCTION = '{ environment = "production" }'

  it.each([
    'module.shared.tags',
    'aws_db_instance.other.tags',
    '{ for k, v in var.more : k => v }',
    'var.more["a"]',
    'tomap(var.more)',
  ])('can give another value if it comes later: %s', async (part) => {
    const tf = `variable "more" {}${db(`merge(${PRODUCTION}, ${part})`)}`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  it.each([
    'module.shared.tags',
    'aws_db_instance.other.tags',
    '{ for k, v in var.more : k => v }',
    'var.more["a"]',
    'tomap(var.more)',
  ])('does not count if the tag is written after it: %s', async (part) => {
    const tf = `variable "more" {}${db(`merge(${part}, ${PRODUCTION})`)}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('a comma at the end adds no part', async () => {
    const tf = db(`merge(${PRODUCTION}, { Name = "x" }, )`)
    expect(await environmentOf(tf)).toEqual(known('production'))
  })
})

describe('a row of locals, each a merge over the one before', () => {
  // `var.more` has no value, so no local of the row is a plain map: each is
  // read where it is named. The tag is in the first one, after what is not known.
  const locals = (n: number) => `
    variable "more" {}
    locals {
      m0 = { environment = "production" }
      ${Array.from(
        { length: n },
        (_, i) => `m${i + 1} = merge(var.more, local.m${i})`,
      ).join('\n')}
    }`
  const row = (n: number) =>
    `${locals(n)}${db(`merge(local.m${n}, { Name = "x" })`)}`

  it('is followed for seven of them', async () => {
    expect(await environmentOf(row(7))).toEqual(known('production'))
  })

  it('is not known for more, and never another value', async () => {
    expect((await environmentOf(row(8)))?.kind).toBe('unresolved')
    expect((await environmentOf(row(40)))?.kind).toBe('unresolved')
  })

  // What one resource reads of a local stands for another only at the same
  // depth, so the answer for a resource does not hang on the ones before it.
  it.each([
    ['m8', 'm1'],
    ['m1', 'm8'],
  ])(
    'is the same after another resource read the row: %s, then %s',
    async (first, second) => {
      const tf = `${locals(8)}
        resource "aws_db_instance" "${first}" {
          tags = merge(local.${first}, { Name = "a" })
        }
        resource "aws_db_instance" "${second}" {
          tags = merge(local.${second}, { Name = "b" })
        }`
      const read = await environmentsOf(tf)
      expect(read.get('m1')).toEqual(known('production'))
      expect(read.get('m8')?.kind).toBe('unresolved')
    },
  )

  it('a local that names itself is not known', async () => {
    const tf = `
      locals {
        a = merge(local.b, { team = "a" })
        b = merge(local.a, { team = "b" })
      }${db('merge({ environment = "production" }, local.a)')}`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })
})

describe('the tags of the provider, and the mapping of pluvian.json', () => {
  const PROVIDER = (key = 'environment') => `
    provider "aws" {
      default_tags {
        tags = { ${key} = "production" }
      }
    }`

  it('give the environment to a resource without the tag', async () => {
    expect(await environmentOf(`${PROVIDER()}${db()}`)).toEqual(
      known('production'),
    )
    expect(await environmentOf(`${PROVIDER()}${db('{ team = "a" }')}`)).toEqual(
      known('production'),
    )
  })

  it('in any letter case of the key', async () => {
    expect(await environmentOf(`${PROVIDER('Environment')}${db()}`)).toEqual(
      known('production'),
    )
  })

  it('a tag of the resource replaces the same key of the provider', async () => {
    const tf = `${PROVIDER()}${db('{ environment = "staging" }')}`
    expect(await environmentOf(tf)).toEqual(known('staging'))
    const other = `${PROVIDER('Environment')}${db('{ Environment = "staging" }')}`
    expect(await environmentOf(other)).toEqual(known('staging'))
  })

  // The resource has both tags then, as their keys differ: the key
  // `environment` itself counts, as in one map.
  it('the key `environment` itself counts, whichever of the two writes it', async () => {
    const tf = `${PROVIDER()}${db('{ Environment = "dev" }')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
    const merged = `
      locals { common = { team = "a" } }
      ${PROVIDER()}${db('merge(local.common, { Environment = "dev" })')}`
    expect(await environmentOf(merged)).toEqual(known('production'))
    const own = `${PROVIDER('Environment')}${db('{ environment = "dev" }')}`
    expect(await environmentOf(own)).toEqual(known('dev'))
    const two = '{ Environment = "staging", ENVIRONMENT = "development" }'
    expect(await environmentOf(`${PROVIDER()}${db(two)}`)).toEqual(
      known('production'),
    )
  })

  it('is not known where the two name it with two keys in another letter case', async () => {
    const tf = `${PROVIDER('ENVIRONMENT')}${db('{ Environment = "staging" }')}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('more than one tag names the environment'),
    )
  })

  // The tags of a resource replace the provider's, so tags that are not known
  // can name another environment. 2.8.2 took the provider's here.
  it.each([
    ['var.tags', 'var.tags has no value in the project'],
    ['merge(var.tags, { Name = "x" })', 'var.tags has no value in the project'],
    [
      'merge({ environment = "staging" }, var.tags)',
      'var.tags has no value in the project',
    ],
    ['merge({ environment = "staging" }, { (var.tags) = "x" })', undefined],
    [
      'merge(var.tags, { Environment = "dev" })',
      'var.tags has no value in the project',
    ],
  ])(
    'do not count where the tags of the resource are not known: %s',
    async (tags, why) => {
      const tf = `variable "tags" {}${PROVIDER()}${db(tags)}`
      expect(await environmentOf(tf)).toEqual(notKnown(why))
    },
  )

  it('nor where the provider writes the key in another letter case', async () => {
    const tf = `variable "tags" {}${PROVIDER('Environment')}${db('var.tags')}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.tags has no value in the project'),
    )
  })

  it('do not count for a resource whose tags are those of a `for_each` element', async () => {
    const tf = `${PROVIDER()}
      resource "aws_db_instance" "x" {
        for_each = { a = { environment = "staging" } }
        tags     = each.value
      }`
    expect((await environmentOf(tf))?.kind).toBe('unresolved')
  })

  it('count where the tags of the resource are known and have no such tag', async () => {
    const tf = `
      variable "tags" {
        default = { team = "a" }
      }${PROVIDER()}${db('merge(var.tags, { Name = "x" })')}`
    expect(await environmentOf(tf)).toEqual(known('production'))
  })

  it('are not known where their value is a reference without a value', async () => {
    const tf = `
      variable "env" {}
      provider "aws" {
        default_tags {
          tags = { environment = var.env }
        }
      }${db()}`
    expect(await environmentOf(tf)).toEqual(
      notKnown('var.env has no value in the project'),
    )
  })

  it('are not known where a key of theirs is not known and can be the tag', async () => {
    const provider = (tags: string) => `
      variable "k" {}
      provider "aws" {
        default_tags {
          tags = ${tags}
        }
      }`
    const open = provider('{ environment = "production", (var.k) = "dev" }')
    expect(await environmentOf(`${open}${db()}`)).toEqual(
      notKnown(KEY_NOT_KNOWN),
    )
    // A tag of the resource comes after it, and is the one that counts.
    expect(
      await environmentOf(`${open}${db('{ environment = "staging" }')}`),
    ).toEqual(known('staging'))
    expect(
      await environmentOf(`${open}${db('merge({ a = "1" }, { b = "2" })')}`),
    ).toEqual(notKnown(KEY_NOT_KNOWN))
    const other = provider('{ environment = "production", "k8s/${var.k}" = 1 }')
    expect(await environmentOf(`${other}${db()}`)).toEqual(known('production'))
  })

  describe('that are not written as one map', () => {
    // 2.8.2 read the tags of a provider only where they are one map that it
    // knows, and took any other form for no tags at all. They are read as
    // the tags of a resource are: part by part.
    const provider = (tags: string) => `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = ${tags}
        }
      }`
    const NO_VALUE_OF_EXTRA = 'var.extra has no value in the project'

    it('count where the tag is written after a part that is not known', async () => {
      const after = provider('merge(var.extra, { environment = "production" })')
      expect(await environmentOf(`${after}${db()}`)).toEqual(
        known('production'),
      )
      // The key `environment` itself counts, beside another letter case.
      expect(
        await environmentOf(`${after}${db('{ Environment = "dev" }')}`),
      ).toEqual(known('production'))
      expect(
        await environmentOf(`${after}${db('{ environment = "staging" }')}`),
      ).toEqual(known('staging'))
    })

    it('are not known where a part that is not known comes after the tag', async () => {
      const before = provider(
        'merge({ environment = "production" }, var.extra)',
      )
      expect(await environmentOf(`${before}${db()}`)).toEqual(
        notKnown(NO_VALUE_OF_EXTRA),
      )
      expect(
        await environmentOf(`${before}${db('{ Environment = "dev" }')}`),
      ).toEqual(notKnown(NO_VALUE_OF_EXTRA))
      // The tag of the resource replaces whatever the provider has.
      expect(
        await environmentOf(`${before}${db('{ environment = "staging" }')}`),
      ).toEqual(known('staging'))
    })

    it('are not known where none of them is read, for a resource without the tag', async () => {
      for (const tags of ['var.extra', 'merge(var.extra, { Name = "x" })']) {
        const none = provider(tags)
        expect(await environmentOf(`${none}${db()}`)).toEqual(
          notKnown(NO_VALUE_OF_EXTRA),
        )
        expect(await environmentOf(`${none}${db('{ team = "a" }')}`)).toEqual(
          notKnown(NO_VALUE_OF_EXTRA),
        )
        expect(
          await environmentOf(`${none}${db('{ environment = "staging" }')}`),
        ).toEqual(known('staging'))
      }
    })

    it('are read through a local, and in a module that has no provider block of its own', async () => {
      const files = {
        'main.tf': `
      variable "extra" {
        type = map(string)
      }
      locals {
        tags = merge(var.extra, { environment = "production" })
      }
      provider "aws" {
        default_tags {
          tags = local.tags
        }
      }
      module "m" {
        source = "./m"
      }`,
        'm/main.tf': db('{ Environment = "dev" }'),
      }
      expect(await environmentOf(files)).toEqual(known('production'))
    })

    it('of a module that has its own block are the ones of its resources', async () => {
      const files = (inModule: string) => ({
        'main.tf': `
      provider "aws" {
        default_tags {
          tags = { environment = "production" }
        }
      }
      module "m" {
        source = "./m"
      }`,
        'm/main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = ${inModule}
        }
      }${db()}`,
      })
      expect(
        await environmentOf(
          files('merge(var.extra, { environment = "staging" })'),
        ),
      ).toEqual(known('staging'))
      expect(await environmentOf(files('var.extra'))).toEqual(
        notKnown('var.extra has no value in the project'),
      )
    })

    it('of the caller come before those of a module that writes its own as one map', async () => {
      const files = {
        'main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = merge(var.extra, { environment = "production" })
        }
      }
      module "m" {
        source = "./m"
      }`,
        'm/main.tf': `
      provider "aws" {
        default_tags {
          tags = { environment = "staging" }
        }
      }${db()}`,
      }
      expect(await environmentOf(files)).toEqual(known('staging'))
    })

    describe('of the block that the resource takes', () => {
      const PRODUCTION = 'merge(var.extra, { environment = "production" })'
      const STAGING = 'merge(var.extra, { environment = "staging" })'
      const tagsOf = (tags?: string) =>
        tags === undefined
          ? ''
          : `
        default_tags {${tags === '' ? '' : `\n          tags = ${tags}`}
        }`
      const blocks = (first: string | undefined, other: string | undefined) => `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {${tagsOf(first)}
      }
      provider "aws" {
        alias = "other"${tagsOf(other)}
      }`
      const onOther = db('aws.other', 'provider')

      it('each block for its own resources', async () => {
        const tf = blocks(PRODUCTION, STAGING)
        expect(await environmentOf(tf + db())).toEqual(known('production'))
        expect(await environmentOf(tf + onOther)).toEqual(known('staging'))
        // Also with a tag in another letter case on the resource.
        const beside = blocks(PRODUCTION, '{ team = "a" }')
        expect(
          await environmentOf(beside + db('{ Environment = "dev" }')),
        ).toEqual(known('production'))
      })

      it('not those of another block, whose map is not known as a whole', async () => {
        // The default block says it in a map that pluvian knows, as on 2.8.2.
        const whole = blocks('{ environment = "production" }', STAGING)
        expect(await environmentOf(whole + db())).toEqual(known('production'))
        expect(await environmentOf(whole + onOther)).toEqual(known('staging'))
        // The default block has no tags, so its resource has none.
        const bare = blocks(undefined, PRODUCTION)
        expect(await environmentOf(bare + db())).toBeUndefined()
        expect(await environmentOf(bare + onOther)).toEqual(known('production'))
        // And the other way round.
        const none = blocks(PRODUCTION, undefined)
        expect(await environmentOf(none + db())).toEqual(known('production'))
        expect(await environmentOf(none + onOther)).toBeUndefined()
        // A block that is read in full and has no such tag gives none.
        const full = blocks(
          '{ environment = "production" }',
          'merge({ team = "a" }, { Name = "x" })',
        )
        expect(await environmentOf(full + db())).toEqual(known('production'))
        expect(await environmentOf(full + onOther)).toBeUndefined()
      })

      it('not where two blocks of one name have tags', async () => {
        const TWO =
          'two blocks of this provider configuration write default tags'
        const files = (
          first: string | undefined,
          second: string | undefined,
          resource = db(),
        ) => ({
          'main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {${tagsOf(first)}
      }${resource}`,
          'second.tf': `
      provider "aws" {${tagsOf(second)}
      }`,
        })
        const WHOLE = '{ environment = "development" }'
        // Neither is read, whichever of the two is such a map.
        expect(await environmentOf(files(PRODUCTION, WHOLE))).toEqual(
          notKnown(TWO),
        )
        expect(await environmentOf(files(WHOLE, PRODUCTION))).toEqual(
          notKnown(TWO),
        )
        expect(await environmentOf(files(PRODUCTION, STAGING))).toEqual(
          notKnown(TWO),
        )
        // The tag of the resource counts, as it replaces the provider's.
        expect(
          await environmentOf(
            files(PRODUCTION, STAGING, db('{ environment = "development" }')),
          ),
        ).toEqual(known('development'))
        // So it is where the second one has the block and nothing in it.
        expect(await environmentOf(files(PRODUCTION, ''))).toEqual(
          notKnown(TWO),
        )
        // One block with tags is read, whichever of the two it is.
        expect(await environmentOf(files(PRODUCTION, undefined))).toEqual(
          known('production'),
        )
        expect(await environmentOf(files(undefined, STAGING))).toEqual(
          known('staging'),
        )
      })

      it('not where a dynamic block makes them', async () => {
        const MADE =
          'a dynamic block makes the default tags of this provider configuration'
        const provider = (alias = '') => `
      provider "aws" {${alias}
        dynamic "default_tags" {
          for_each = [1]
          content {
            tags = { environment = "production" }
          }
        }
      }`
        const tf = provider()
        expect(await environmentOf(tf + db())).toEqual(notKnown(MADE))
        // A key in another letter case is not enough beside them.
        expect(await environmentOf(tf + db('{ Environment = "dev" }'))).toEqual(
          notKnown(MADE),
        )
        // The tag of the resource replaces whatever they hold.
        expect(
          await environmentOf(tf + db('{ environment = "staging" }')),
        ).toEqual(known('staging'))
        // In a block with an alias, for the resources of that block.
        const west = `provider "aws" {}${provider('\n        alias = "west"')}`
        expect(
          await environmentOf(west + db('{ Environment = "dev" }')),
        ).toEqual(known('dev'))
        expect(
          await environmentOf(west + onOther.replace('aws.other', 'aws.west')),
        ).toEqual(notKnown(MADE))
        // And in a module that has no block of its own.
        expect(
          await environmentOf({
            'main.tf': `${tf}
      module "m" {
        source = "./m"
      }`,
            'm/main.tf': db('{ Environment = "dev" }'),
          }),
        ).toEqual(notKnown(MADE))
      })

      it('none where the dynamic block has another name', async () => {
        const tf = `
      provider "aws" {
        dynamic "assume_role" {
          for_each = [1]
          content {
            role_arn = "arn:aws:iam::123456789012:role/x"
          }
        }
      }`
        expect(await environmentOf(tf + db())).toBeUndefined()
        expect(await environmentOf(tf + db('{ Environment = "dev" }'))).toEqual(
          known('dev'),
        )
      })

      it('not those of a block of another provider', async () => {
        const tf = `${blocks(PRODUCTION, undefined)}
      resource "google_sql_database_instance" "x" {
        database_version = "POSTGRES_15"
      }`
        expect(await environmentOf(tf)).toBeUndefined()
      })

      it('in a module, the default block of the caller where the module has a block of another name', async () => {
        const files = {
          'main.tf': `
      provider "aws" {
        default_tags {
          tags = { environment = "production" }
        }
      }
      module "m" {
        source = "./m"
      }`,
          'm/main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        alias = "sandbox"
        default_tags {
          tags = ${STAGING}
        }
      }${db()}`,
        }
        expect(await environmentOf(files)).toEqual(known('production'))
      })

      it('in a module, none of the caller where the module has a block of that name with no tags', async () => {
        const files = (inModule: string) => ({
          'main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = ${PRODUCTION}
        }
      }
      module "m" {
        source = "./m"
      }`,
          'm/main.tf': `${inModule}${db()}`,
        })
        expect(await environmentOf(files(''))).toEqual(known('production'))
        expect(await environmentOf(files('provider "aws" {}'))).toBeUndefined()
        // A block of another name leaves the default one as it is.
        expect(
          await environmentOf(files('provider "aws" {\n alias = "b"\n}')),
        ).toEqual(known('production'))
        // The block can be in any file of the module.
        expect(
          await environmentOf({
            ...files(''),
            'm/providers.tf': 'provider "aws" {}',
            'm/variables.tf': 'variable "unused" {}',
          }),
        ).toBeUndefined()
      })

      describe('in a module that the call gives its configurations', () => {
        const files = (
          providers: string,
          resource: string,
          west = STAGING,
        ) => ({
          'main.tf': `
      variable "extra" {
        type = map(string)
      }
      provider "aws" {
        default_tags {
          tags = ${PRODUCTION}
        }
      }
      provider "aws" {
        alias = "west"
        default_tags {
          tags = ${west}
        }
      }
      module "m" {
        source    = "./m"
        providers = ${providers}
      }`,
          'm/main.tf': resource,
        })
        const replica = db('aws.replica', 'provider')

        it('the default one of the module is the one that the call gives', async () => {
          expect(
            await environmentOf(files('{ aws = aws.west }', db())),
          ).toEqual(known('staging'))
          expect(await environmentOf(files('{ aws = aws }', db()))).toEqual(
            known('production'),
          )
        })

        it('one with a name of the module is the one that the call gives', async () => {
          const given = '{ aws.replica = aws.west }'
          expect(await environmentOf(files(given, replica))).toEqual(
            known('staging'),
          )
          // The default one is still the caller's default.
          expect(await environmentOf(files(given, db()))).toEqual(
            known('production'),
          )
          expect(
            await environmentOf(files('{ aws.replica = aws }', replica)),
          ).toEqual(known('production'))
        })

        it('one whose tags the caller knows as a whole is not read part by part', async () => {
          const whole = '{ environment = "staging" }'
          expect(
            await environmentOf(files('{ aws = aws.west }', db(), whole)),
          ).toEqual(known('staging'))
        })

        it('one that the module has a block for, with the alias and nothing else', async () => {
          // The older way for a module to say that it takes a configuration.
          const takes = (alias: string) => `
      provider "aws" {
        alias = "${alias}"
      }`
          expect(
            await environmentOf(
              files(
                '{ aws.west = aws.west }',
                takes('west') + db('aws.west', 'provider'),
              ),
            ),
          ).toEqual(known('staging'))
          expect(
            await environmentOf(
              files('{ aws.replica = aws.west }', takes('replica') + replica),
            ),
          ).toEqual(known('staging'))
        })

        it('through one more module', async () => {
          const two = {
            ...files(
              '{ aws = aws.west }',
              `
      module "inner" {
        source    = "./inner"
        providers = { aws.replica = aws }
      }`,
            ),
            'm/inner/main.tf': replica,
          }
          expect(await environmentOf(two)).toEqual(known('staging'))
        })
      })
    })

    it('are read where every part is known too', async () => {
      // No `merge(...)` in a provider block was read up to 2.8.2.
      const tf = (resource: string) => `
      locals {
        tags = { environment = "production", team = "a" }
      }
      provider "aws" {
        default_tags {
          tags = local.tags
        }
      }
      provider "aws" {
        alias = "use1"
        default_tags {
          tags = merge(local.tags, { Region = "us-east-1" })
        }
      }${resource}`
      expect(await environmentOf(tf(db()))).toEqual(known('production'))
      expect(await environmentOf(tf(db('aws.use1', 'provider')))).toEqual(
        known('production'),
      )
      const one = `
      provider "aws" {
        default_tags {
          tags = merge({ team = "a" }, { Name = "x" })
        }
      }`
      expect(await environmentOf(one + db())).toBeUndefined()
      expect(await environmentOf(one + db('{ Environment = "dev" }'))).toEqual(
        known('dev'),
      )
    })

    it('are followed through locals, as deep as the tags of a resource', async () => {
      const tf = `
      variable "extra" {
        type = map(string)
      }
      locals {
        a = { environment = "production" }
        b = merge(local.a, { team = "a" })
        c = merge(local.b, { owner = "b" })
        d = merge(var.extra, local.c)
      }
      provider "aws" {
        default_tags {
          tags = merge(local.d, { Name = "x" })
        }
      }${db()}`
      expect(await environmentOf(tf)).toEqual(known('production'))
    })

    it('say why a tag in them has no value', async () => {
      const twice =
        'merge(var.extra, { environment = "production", environment = "staging" })'
      expect(await environmentOf(provider(twice) + db())).toEqual(
        notKnown(TWICE),
      )
    })

    it('can have a value that the root works out', async () => {
      const files = (variable: string) => `
      variable "extra" {
        type = map(string)
      }
      ${variable}
      provider "aws" {
        default_tags {
          tags = merge(var.extra, { environment = var.env })
        }
      }${db()}`
      expect(
        await environmentOf(files('variable "env" { default = "prod" }')),
      ).toEqual(known('prod'))
      expect(await environmentOf(files('variable "env" {}'))).toEqual(
        notKnown('var.env has no value in the project'),
      )
    })

    describe('in a module that has the provider block', () => {
      const files = (call: string, tags: string) => ({
        'main.tf': `
      variable "prefix" {}
      variable "extra" {
        type = map(string)
      }
      locals {
        common = { team = "a" }
      }
      module "m" {
        source = "./m"
        extra  = var.extra
        ${call}
      }`,
        'm/main.tf': `
      variable "env" {
        default = "staging"
      }
      variable "extra" {
        type = map(string)
      }
      variable "tags" {
        default = {}
      }
      variable "prefix" {
        default = ""
      }
      provider "aws" {
        default_tags {
          tags = ${tags}
        }
      }${db()}`,
      })
      const TAGS = 'merge(var.extra, { environment = var.env })'

      it('have the value that the call gives the tag', async () => {
        expect(await environmentOf(files('env = "production"', TAGS))).toEqual(
          known('production'),
        )
        expect(await environmentOf(files('', TAGS))).toEqual(known('staging'))
      })

      it('have no value that the names of the module make of what the call gives', async () => {
        const call = 'env = "${var.prefix}production"'
        expect(await environmentOf(files(call, TAGS))).toEqual(
          notKnown(CALLERS_VALUE),
        )
      })

      it('say that the call gives the value, where the tag that it writes is a name of the caller', async () => {
        const call = 'tags = merge(var.extra, { environment = var.prefix })'
        expect(await environmentOf(files(call, 'var.tags'))).toEqual(
          notKnown(CALLERS_VALUE),
        )
      })

      it('say that the call gives them, where it gives the map as an expression', async () => {
        const call = 'tags = merge(local.common, var.extra)'
        expect(await environmentOf(files(call, 'var.tags'))).toEqual(
          notKnown(NO_VALUE('var.tags')),
        )
        const written =
          'tags = merge(var.extra, { environment = "production" })'
        expect(await environmentOf(files(written, 'var.tags'))).toEqual(
          known('production'),
        )
      })
    })

    it('are the labels of a Google provider block too', async () => {
      const tf = `
      variable "extra" {
        type = map(string)
      }
      provider "google" {
        default_labels = merge(var.extra, { environment = "production" })
      }
      resource "google_sql_database_instance" "x" {
        database_version = "POSTGRES_15"
        labels           = { Environment = "dev" }
      }`
      expect(await environmentOf(tf)).toEqual(known('production'))
    })
  })

  it('the mapping comes before everything', async () => {
    const tf = `${PROVIDER()}${db('{ environment = "staging" }')}`
    expect(await environmentOf(tf, 'development')).toEqual(known('development'))
  })
})

describe('tags that the call of a module gives as an expression', () => {
  // The module gets the text of the call. Its names are the caller's: the
  // module can have a local or a variable of the same name, with another value.
  const called = (tags: string, inModule = db('var.tags')) => ({
    'main.tf': `
      variable "x" {}
      variable "env" {}
      variable "pre" {}
      locals {
        c = { environment = "production" }
      }
      module "m" {
        source = "./m"
        tags   = ${tags}
      }`,
    'm/main.tf': `
      variable "tags" {}
      variable "x" {
        default = { environment = "development" }
      }
      variable "env" {
        default = "development"
      }
      variable "pre" {
        default = "prod"
      }
      locals {
        c = { environment = "development" }
        t = var.tags
      }${inModule}`,
  })

  /** The module passes the tags on to a module that it calls, which has the resource. */
  const calledTwice = (tags: string, passedOn: string) => ({
    ...called(
      tags,
      `
      module "n" {
        source = "./n"
        tags   = ${passedOn}
      }`,
    ),
    'm/n/main.tf': `variable "tags" {}${db('var.tags')}`,
  })

  it.each([
    'merge(var.x, local.c)',
    'merge(local.c, { Name = "x" })',
    'merge(local.c, var.x)',
    'merge({ Name = "x" }, var.x)',
    'merge(merge(local.c, {}), { Name = "x" })',
  ])('does not read a name of the caller in the module: %s', async (tags) => {
    expect((await environmentOf(called(tags)))?.kind).toBe('unresolved')
  })

  it('reads the tag that the call writes', async () => {
    expect(
      await environmentOf(
        called('merge(var.x, { environment = "production" })'),
      ),
    ).toEqual(known('production'))
    // In another letter case it is not enough: no name of the caller is
    // followed, and `local.c` can hold `environment` itself.
    expect(
      (
        await environmentOf(
          called('merge(local.c, { Environment = "staging" })'),
        )
      )?.kind,
    ).toBe('unresolved')
    // A map that the call writes whole is read, in any letter case.
    expect(
      await environmentOf(called('{ Environment = "staging", Name = "x" }')),
    ).toEqual(known('staging'))
  })

  it('reads the tag that the call writes beside a name of the caller', async () => {
    expect(
      await environmentOf(
        called('merge(var.x, { environment = "production", Name = var.env })'),
      ),
    ).toEqual(known('production'))
  })

  it('is not known where the tag that the call writes is a name of the caller', async () => {
    expect(
      await environmentOf(called('merge(var.x, { environment = var.env })')),
    ).toEqual(notKnown(CALLERS_VALUE))
  })

  it('the same through a local of the module', async () => {
    expect(
      (await environmentOf(called('merge(var.x, local.c)', db('local.t'))))
        ?.kind,
    ).toBe('unresolved')
    expect(
      await environmentOf(
        called('merge(var.x, { environment = "production" })', db('local.t')),
      ),
    ).toEqual(known('production'))
  })

  it('the same in a merge of the module', async () => {
    const own = (more: string) => db(`merge(var.tags, ${more})`)
    expect(
      (
        await environmentOf(
          called('merge(var.x, local.c)', own('{ Name = "x" }')),
        )
      )?.kind,
    ).toBe('unresolved')
    expect(
      await environmentOf(
        called('merge(var.x, local.c)', own('{ environment = "staging" }')),
      ),
    ).toEqual(known('staging'))
    // A local of the module is the module's own, and is read.
    expect(
      await environmentOf(
        called('merge(var.x, { Name = "x" })', db('merge(var.tags, local.c)')),
      ),
    ).toEqual(known('development'))
  })

  // The values of a map that the call gives are the caller's too: the module
  // has variables of the same names, with which each of these is a name.
  describe.each([
    'var.env == "x" ? "production" : "development"',
    '"${var.pre}uction"',
    'lower(var.env)',
  ])('an expression of the caller as a value in a map: %s', (value) => {
    const given = `{ environment = ${value} }`

    it('is not worked out in the module', async () => {
      expect(await environmentOf(called(given))).toEqual(
        notKnown(CALLERS_VALUE),
      )
    })

    it('nor through a local or a merge of the module', async () => {
      expect(await environmentOf(called(given, db('local.t')))).toEqual(
        notKnown(CALLERS_VALUE),
      )
      expect(
        await environmentOf(
          called(given, db('merge(var.tags, { Name = "x" })')),
        ),
      ).toEqual(notKnown(CALLERS_VALUE))
    })

    it('and it replaces a tag that the module writes before it', async () => {
      expect(
        await environmentOf(
          called(given, db('merge({ environment = "staging" }, var.tags)')),
        ),
      ).toEqual(notKnown(CALLERS_VALUE))
    })

    it('a tag beside it is read', async () => {
      expect(
        await environmentOf(
          called(`{ environment = "production", Name = ${value} }`),
        ),
      ).toEqual(known('production'))
    })

    // The module in between has variables of the same names too: what the
    // call gave it goes on as it was given.
    it.each(['var.tags', 'local.t', '{ environment = var.tags.environment }'])(
      'nor in a module that the module calls with it: %s',
      async (passedOn) => {
        expect(await environmentOf(calledTwice(given, passedOn))).toEqual(
          notKnown(CALLERS_VALUE),
        )
      },
    )

    it('nor where the module calls one for each element of a map that it was given', async () => {
      const files = (forEach: string) => ({
        'main.tf': `
          variable "env" {}
          variable "pre" {}
          module "m" {
            source = "./m"
            sets   = { a = ${given} }
          }`,
        'm/main.tf': `
          variable "sets" {}
          variable "env" {
            default = "development"
          }
          variable "pre" {
            default = "prod"
          }
          locals {
            s = var.sets
          }
          module "n" {
            source   = "./n"
            for_each = ${forEach}
            tags     = each.value
          }`,
        'm/n/main.tf': `variable "tags" {}${db('var.tags')}`,
      })
      for (const forEach of ['var.sets', 'local.s'])
        expect(await environmentOf(files(forEach))).toEqual(
          notKnown(CALLERS_VALUE),
        )
    })

    it('nor for each element of a list that it was given', async () => {
      const files = (named: string, forEach = 'var.envs') => ({
        'main.tf': `
          variable "env" {}
          variable "pre" {}
          module "m" {
            source = "./m"
            envs   = [${value}]
          }`,
        'm/main.tf': `
          variable "envs" {}
          variable "env" {
            default = "development"
          }
          variable "pre" {
            default = "prod"
          }
          module "n" {
            source   = "./n"
            for_each = ${forEach}
            tags     = { environment = ${named} }
          }`,
        'm/n/main.tf': `variable "tags" {}${db('var.tags')}`,
      })
      // In a set the key of an element is the element.
      for (const named of ['each.value', 'each.key', '"${each.key}"'])
        expect((await environmentOf(files(named)))?.kind).toBe('unresolved')
      // And however the module makes the set of it.
      for (const forEach of [
        'toset(var.envs)',
        'toset(concat(var.envs, []))',
        '{ for e in var.envs : e => e }',
      ])
        expect((await environmentOf(files('each.key', forEach)))?.kind).toBe(
          'unresolved',
        )
    })

    it('nor through one more module, however each of them passes it on', async () => {
      const files = (first: string, second: string) => ({
        ...calledTwice(given, first),
        'm/n/main.tf': `
          variable "tags" {}
          variable "env" {
            default = "development"
          }
          variable "pre" {
            default = "prod"
          }
          module "o" {
            source = "./o"
            tags   = ${second}
          }`,
        'm/n/o/main.tf': `variable "tags" {}${db('var.tags')}`,
      })
      expect(await environmentOf(files('var.tags', 'var.tags'))).toEqual(
        notKnown(CALLERS_VALUE),
      )
      for (const [first, second] of [
        ['var.tags', 'merge(var.tags, { Name = "x" })'],
        ['merge(var.tags, { Name = "x" })', 'var.tags'],
        ['{ environment = var.tags.environment }', 'var.tags'],
      ] as const)
        expect((await environmentOf(files(first, second)))?.kind).toBe(
          'unresolved',
        )
    })

    it('a tag beside it is read there too', async () => {
      expect(
        await environmentOf(
          calledTwice(
            `{ environment = "production", Name = ${value} }`,
            'var.tags',
          ),
        ),
      ).toEqual(known('production'))
    })
  })

  it('nor by the key of an element, where the key names a variable of the caller', async () => {
    const files = {
      'main.tf': `
        variable "pre" {}
        module "m" {
          source = "./m"
          sets   = { "\${var.pre}uction" = "x" }
        }`,
      'm/main.tf': `
        variable "sets" {}
        variable "pre" {
          default = "prod"
        }
        module "n" {
          source   = "./n"
          for_each = var.sets
          tags     = { environment = each.key }
        }`,
      'm/n/main.tf': `variable "tags" {}${db('var.tags')}`,
    }
    expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
  })

  it("a map that a local of the module writes is the module's own, for each element too", async () => {
    const files = {
      'main.tf': `
        module "m" {
          source = "./m"
        }`,
      'm/main.tf': `
        variable "env" {
          default = "staging"
        }
        locals {
          own = { a = { environment = var.env } }
        }
        module "n" {
          source   = "./n"
          for_each = local.own
          tags     = each.value
        }`,
      'm/n/main.tf': `variable "tags" {}${db('var.tags')}`,
    }
    expect(await environmentOf(files)).toEqual(known('staging'))
  })

  it('does not look through a tag of such a map that is too long a text', async () => {
    const long = 'x'.repeat(10_001)
    expect(
      await environmentOf(
        called(`{ environment = "${long}", Name = var.env }`),
      ),
    ).toEqual(notKnown(CALLERS_VALUE))
    // With no expression beside it, the map is the module's to read.
    expect(
      (await environmentOf(called(`{ environment = "${long}" }`)))?.kind,
    ).toBe('literal')
  })

  it('reads what the module in between writes itself in the call, as one module deep', async () => {
    // What the root gives has a value that it does not work out, beside the tag.
    const given = '{ environment = "production", Name = "${var.pre}x" }'
    const inner = (passedOn: string) => calledTwice(given, passedOn)
    // The tag that the call writes.
    expect(
      await environmentOf(
        inner('merge(var.tags, { environment = "staging" })'),
      ),
    ).toEqual(known('staging'))
    expect(
      await environmentOf(
        inner('{ environment = "staging", Name = var.tags.Name }'),
      ),
    ).toEqual(known('staging'))
    // A value of the module in between, beside one that it was given.
    expect(
      await environmentOf(
        inner('{ environment = var.env, Name = var.tags.Name }'),
      ),
    ).toEqual(known('development'))
    // No name in it is followed in the inner module.
    expect(
      (await environmentOf(inner('merge(var.tags, { Name = "y" })')))?.kind,
    ).toBe('unresolved')
    expect(
      await environmentOf(
        inner('{ environment = lower(var.tags.environment) }'),
      ),
    ).toEqual(notKnown(CALLERS_VALUE))
  })

  it('gives the reason of another part, where all of such a map is read', async () => {
    const files = {
      ...calledTwice(
        '{ environment = "production", Name = "${var.pre}x" }',
        'var.tags',
      ),
      'm/n/main.tf': `
        variable "tags" {}
        variable "k" {}${db('merge(var.tags, { (var.k) = "x" })')}`,
    }
    expect(await environmentOf(files)).toEqual(notKnown(KEY_NOT_KNOWN))
  })

  it('says that the call gives it, where such a map is one part of a merge', async () => {
    // The module in between makes a map of what it was given: the inner
    // module has nothing to read in its place.
    const inner = (tags: string) => ({
      ...calledTwice(
        '{ environment = "${var.pre}uction" }',
        'merge(var.tags, { Name = "x" })',
      ),
      'm/n/main.tf': `
        variable "tags" {}
        variable "k" {}${db(tags)}`,
    })
    // After a tag that the inner module writes: it can replace the tag.
    expect(
      await environmentOf(
        inner('merge({ environment = "staging" }, var.tags)'),
      ),
    ).toEqual(notKnown(CALLERS_VALUE))
    // Before a part that is not read for another reason: both are named.
    expect(
      await environmentOf(inner('merge(var.tags, { (var.k) = "x" })')),
    ).toEqual(notKnown(`${NO_VALUE('var.tags')}; ${KEY_NOT_KNOWN}`))
    // Before a tag that the inner module writes, that one counts.
    expect(
      await environmentOf(
        inner('merge(var.tags, { environment = "staging" })'),
      ),
    ).toEqual(known('staging'))
  })

  it('a map that the call gives whole is read as before', async () => {
    expect(await environmentOf(called('local.c'))).toEqual(known('production'))
    expect(await environmentOf(calledTwice('local.c', 'var.tags'))).toEqual(
      known('production'),
    )
    expect(
      await environmentOf(called('{ environment = "production" }')),
    ).toEqual(known('production'))
  })
})

describe('a map of tags that many resources share', () => {
  const times = <T>(n: number, of: (i: number) => T): T[] =>
    Array.from({ length: n }, (_, i) => of(i))
  // A large map, and a row of `merge` calls over it: each resource adds a tag
  // of its own, so no two of them have the same text.
  const project = (n: number) => `
    variable "extra" {}
    locals {
      m0 = { ${times(5_000, (i) => `k${i} = "v"`).join(', ')}, environment = "prod" }
      ${times(5, (i) => `m${i + 1} = merge(local.m${i}, { a${i} = "b" })`).join('\n')}
    }
    ${times(
      n,
      (i) => `resource "aws_db_instance" "${i === 0 ? 'x' : `d${i}`}" {
        tags = merge(local.m5, { Name = "db-${i}" })
      }`,
    ).join('\n')}`

  it('is read once, not for each of them', async () => {
    // Forty resources and four thousand of them, on the same machine: how slow
    // that is, or how busy, is in both times. Reading the row again for each
    // resource makes it some thirty times; reading it once, some five.
    const time = async (n: number): Promise<number> => {
      const started = performance.now()
      expect(await environmentOf(project(n))).toEqual(known('prod'))
      return performance.now() - started
    }
    await time(1)
    const few = await time(40)
    expect((await time(4_000)) / few).toBeLessThan(15)
  }, 120_000)

  it('is not slower where the map has the key in every letter case', async () => {
    // A map with 2,048 keys, and locals that join it with many parts that are
    // not known. Each resource names its local at seven depths, so the local is
    // read seven times. The keys are the 2,048 ways to write `environment`, or one of
    // them and 2,047 other keys: what a reading keeps of them is small in both.
    // Keeping each key that names the environment made the first some twenty
    // times as slow as the second.
    const spelled = times(2_048, (i) =>
      [...'environment']
        .map((c, at) => ((i >> at) & 1 ? c.toUpperCase() : c))
        .join(''),
    )
    const plain = ['environment', ...times(2_047, (i) => `k${i}`)]
    const joined = (keys: string[]) => `
      variable "u" {}
      locals {
        big = { ${keys.map((k) => `${k} = "prod"`).join(', ')} }
        ${times(10, (i) => `l${i} = merge(local.big, ${times(1_300, () => 'var.u').join(', ')})`).join('\n')}
      }
      ${times(
        10,
        (i) => `resource "aws_db_instance" "${i === 0 ? 'x' : `d${i}`}" {
          tags = ${times(7, () => `merge(local.l${i}, `).join('')}{ Name = "db" }${')'.repeat(7)}
        }`,
      ).join('\n')}`
    const time = async (keys: string[]): Promise<number> => {
      const started = performance.now()
      expect((await environmentOf(joined(keys)))?.kind).toBe('unresolved')
      return performance.now() - started
    }
    await time(plain)
    const few = await time(plain)
    expect((await time(spelled)) / few).toBeLessThan(5)
  }, 120_000)
})

describe('a `null` that the call of a module gives for its tags', () => {
  // Terraform can have a default in its place: that of the variable, where the
  // variable says `nullable = false`, or that of an `optional(…)` in the caller.
  const NULL = 'var.tags is null in the project'
  const variable = (type: string, value: string) =>
    `\nvariable "tags" {\n  type     = ${type}\n  default  = ${value}\n  nullable = false\n}`
  const MAP = variable('map(string)', '{ environment = "production" }')
  const OBJECT = variable(
    'object({ environment = optional(string) })',
    '{ environment = "production" }',
  )
  const DEVELOPMENT = '{ environment = "development" }'
  const NONE =
    '\nvariable "none" {\n  default = null\n}\nlocals {\n  none = null\n}'
  const call = (tags: string, source = './m', more = '') =>
    `\nmodule "of" {\n  source = "${source}"${more}\n  tags   = ${tags}\n}`
  const defaults = (tags: string) =>
    `\nprovider "aws" {\n  default_tags {\n    tags = ${tags}\n  }\n}`
  const all = (map: string) => `\nlocals {\n  all = ${map}\n}`

  const RESOURCES = [
    db('var.tags'),
    defaults(DEVELOPMENT) + db('var.tags'),
    db(`merge(${DEVELOPMENT}, var.tags)`),
    db('merge(var.tags, { team = "a" })'),
    all(`merge(${DEVELOPMENT}, var.tags)`) + db('local.all'),
    // The default tags are read in the same way.
    defaults('var.tags') + db(),
    defaults(`merge(${DEVELOPMENT}, var.tags)`) + db('{ team = "a" }'),
    '\nresource "google_storage_bucket" "x" {\n  labels = var.tags\n}',
  ]

  it.each(['null', 'var.none', 'local.none'])(
    'can be the default of the variable: %s',
    async (given) => {
      for (const declared of [MAP, OBJECT])
        for (const resource of RESOURCES)
          expect(
            await environmentOf({
              'main.tf': NONE + call(given),
              'm/main.tf': declared + resource,
            }),
          ).toEqual(notKnown(expect.stringContaining(NULL)))
    },
  )

  it('can be that one through one more module, and in an element', async () => {
    const nullable = '\nvariable "tags" {\n  default = null\n}'
    const inModule = MAP + db(`merge(${DEVELOPMENT}, var.tags)`)
    expect(
      await environmentOf({
        'main.tf': call('null'),
        'm/main.tf': nullable + call('var.tags', '../n'),
        'n/main.tf': inModule,
      }),
    ).toEqual(notKnown(NULL))
    // With a text beside it in the element, too.
    for (const element of ['{ tags = null }', '{ n = "x", tags = null }'])
      expect(
        await environmentOf({
          'main.tf': call(
            'each.value.tags',
            './m',
            `\n  for_each = { a = ${element} }`,
          ),
          'm/main.tf': inModule,
        }),
      ).toEqual(notKnown(NULL))
  })

  it('does not count where the module writes the tag after it', async () => {
    expect(
      await environmentOf({
        'main.tf': call('null'),
        'm/main.tf': MAP + db(`merge(var.tags, ${DEVELOPMENT})`),
      }),
    ).toEqual(known('development'))
  })

  it('is no tags where no call gives it', async () => {
    const map = `merge(${DEVELOPMENT}, var.none, local.none)`
    expect(await environmentOf(NONE + db(map))).toEqual(known('development'))
    expect(
      await environmentOf({
        'main.tf': '\nmodule "of" {\n  source = "./m"\n}',
        'm/main.tf': NONE + db(map),
      }),
    ).toEqual(known('development'))
  })
})

describe('a value of the tag that reads a text that the call of the module gives', () => {
  // The call gives one text that the root does not work out. The module has a
  // variable `pre` of its own, with which the text would be a name.
  const called = (inModule: string, env = '"${var.pre}uction"') => ({
    'main.tf': `
      variable "pre" {}
      locals {
        e = "production"
      }
      module "m" {
        source = "./m"
        env    = ${env}
        envs   = [${env}]
      }`,
    'm/main.tf': `
      variable "env" {}
      variable "envs" {}
      variable "pre" {
        default = "prod"
      }
      variable "own" {
        default = "staging"
      }
      locals {
        e    = var.env
        c    = { environment = var.env }
        owns = [var.own]
      }${inModule}`,
  })
  const passedOn = (env: string, first?: string) => ({
    ...called(
      `
      module "n" {
        source = "./n"
        env    = ${env}
      }`,
      first,
    ),
    'm/n/main.tf': `variable "env" {}${db('{ environment = var.env }')}`,
  })

  it.each([
    '{ environment = var.env }',
    '{ environment = local.e }',
    '{ environment = "${var.env}" }',
    'local.c',
    'merge(local.c, { Name = "x" })',
    'merge({ Name = "x" }, { environment = var.env })',
    '{ environment = "%{ if var.env == "x" }production%{ else }development%{ endif }" }',
  ])('is not worked out in the module: %s', async (tags) => {
    expect(await environmentOf(called(db(tags)))).toEqual(
      notKnown(CALLERS_VALUE),
    )
  })

  it.each(['var.env', 'local.e', '"${var.env}"'])(
    'nor in a module that the module calls with it: %s',
    async (env) => {
      expect(await environmentOf(passedOn(env))).toEqual(
        notKnown(CALLERS_VALUE),
      )
    },
  )

  it('keeps the reason of a value that pluvian does not work out anyway', async () => {
    // No function of a text is worked out, whoever gives the text.
    expect(
      await environmentOf(called(db('{ environment = lower(var.env) }'))),
    ).toEqual(
      notKnown('an expression that pluvian does not work out, with var.env'),
    )
    // The call of the inner module leaves such an argument as written.
    expect(await environmentOf(passedOn('lower(var.env)'))).toEqual(
      notKnown(NO_VALUE('var.env')),
    )
  })

  it.each(['var.envs', 'toset(var.envs)'])(
    'nor for each element of what the module was given: %s',
    async (forEach) => {
      for (const named of ['each.key', 'each.value'])
        expect(
          await environmentOf(
            called(`
      resource "aws_db_instance" "x" {
        for_each = ${forEach}
        engine   = "postgres"
        tags     = { environment = ${named} }
      }`),
          ),
        ).toEqual(notKnown(CALLERS_VALUE))
    },
  )

  it('a value that the call works out is read as before', async () => {
    expect(
      await environmentOf(called(db('{ environment = var.env }'), 'local.e')),
    ).toEqual(known('production'))
    expect(await environmentOf(passedOn('var.env', 'local.e'))).toEqual(
      known('production'),
    )
    expect(await environmentOf(passedOn('local.e', '"production"'))).toEqual(
      known('production'),
    )
  })

  it('a value of the module itself is read as before, for each element too', async () => {
    expect(
      await environmentOf(called(db('{ environment = var.own }'))),
    ).toEqual(known('staging'))
    expect(
      await environmentOf(
        called(`
      resource "aws_db_instance" "x" {
        for_each = toset(local.owns)
        engine   = "postgres"
        tags     = { environment = each.key }
      }`),
      ),
    ).toEqual(known('staging'))
  })

  it('a tag beside it is read', async () => {
    expect(
      await environmentOf(
        called(db('{ environment = "staging", Name = var.env }')),
      ),
    ).toEqual(known('staging'))
  })
})

describe('a part of what the call gives that the root works out, beside one that it does not', () => {
  // The root writes the environment as plain text. Beside it is a value that
  // it does not work out: the address of a key, or a text with its own `pre`.
  const root = (args: string) => `
      variable "pre" {}
      resource "aws_kms_key" "k" {}
      module "m" {
        source = "./m"
        ${args}
      }`
  const OWN = `
      variable "pre" {
        default = "prod"
      }`
  const forEach = (named: string, over = 'var.dbs') => `
      variable "dbs" {}${OWN}
      resource "aws_db_instance" "x" {
        for_each = ${over}
        engine   = "postgres"
        tags     = { environment = ${named} }
      }`
  /** The environment of each instance of `x`, by its key. */
  const instancesOf = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-environment-'))
    dirs.push(dir)
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      fs.writeFileSync(path.join(dir, name), text)
    }
    const parsed = await parseTf(dir, dir)
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
    return Object.fromEntries(
      parsed.value.resources
        .filter((r) => r.name === 'x')
        .map((r) => [r.instanceKey ?? '', r.environment]),
    )
  }

  it('the key of an element is the one that the root writes', async () => {
    const files = {
      'main.tf': root('dbs = { production = { key = aws_kms_key.k.arn } }'),
      'm/main.tf': forEach('each.key'),
    }
    expect(await environmentOf(files)).toEqual(known('production'))
  })

  it('a field of an element is read beside one that is not worked out', async () => {
    const files = (env: string) => ({
      'main.tf': root(
        `dbs = { orders = { env = ${env}, key = aws_kms_key.k.arn } }`,
      ),
      'm/main.tf': forEach('each.value.env'),
    })
    expect(await environmentOf(files('"production"'))).toEqual(
      known('production'),
    )
    // The field itself is the text that the root does not work out.
    expect(await environmentOf(files('"${var.pre}uction"'))).toEqual(
      notKnown(CALLERS_VALUE),
    )
  })

  it('an element is read beside one that is not worked out', async () => {
    const map = await instancesOf({
      'main.tf': root('dbs = { a = "${var.pre}uction", b = "staging" }'),
      'm/main.tf': forEach('each.value'),
    })
    expect(map.b).toEqual(known('staging'))
    expect(map.a).toEqual(notKnown(CALLERS_VALUE))
    for (const over of ['var.dbs', 'toset(var.dbs)']) {
      const list = await instancesOf({
        'main.tf': root('dbs = ["staging", "${var.pre}uction"]'),
        'm/main.tf': forEach('each.key', over),
      })
      expect(list.staging).toEqual(known('staging'))
      expect(Object.entries(list).filter(([key]) => key !== 'staging')).toEqual(
        [[expect.any(String), notKnown(CALLERS_VALUE)]],
      )
    }
  })

  /** The environment of each `x`, in the order of the report. */
  const everyOf = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-environment-'))
    dirs.push(dir)
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      fs.writeFileSync(path.join(dir, name), text)
    }
    const parsed = await parseTf(dir, dir)
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
    return parsed.value.resources
      .filter((r) => r.name === 'x')
      .map((r) => r.environment)
  }
  const INNER = `
      variable "env" {}${db('{ environment = var.env }')}`

  it('a key that the root writes is known beside a key that it does not work out', async () => {
    const dbs = 'dbs = { production = { n = 1 }, "${var.pre}x" = { n = 2 } }'
    expect(
      await instancesOf({
        'main.tf': root(dbs),
        'm/main.tf': forEach('each.key'),
      }),
    ).toEqual({
      production: known('production'),
      '${var.pre}x': notKnown(CALLERS_VALUE),
    })
    // The same where the module calls a module for each of them.
    expect(
      await everyOf({
        'main.tf': root(dbs),
        'm/main.tf': `
      variable "dbs" {}${OWN}
      module "n" {
        source   = "./n"
        for_each = var.dbs
        env      = each.key
      }`,
        'm/n/main.tf': INNER,
      }),
      // hcl2json gives the keys of a map in their sort order: `$` is first.
    ).toEqual([notKnown(CALLERS_VALUE), known('production')])
  })

  it('the value of an element is read where only its key is a text that is not worked out there', async () => {
    // The root knows the key, and the call leaves a key as it is written.
    const files = (named: string) => ({
      'main.tf': `
      locals {
        name = "shop"
      }
      module "m" {
        source = "./m"
        dbs    = { "\${local.name}-orders" = { env = "production" } }
      }`,
      'm/main.tf': forEach(named),
    })
    expect(Object.values(await instancesOf(files('each.value.env')))).toEqual([
      known('production'),
    ])
    // The module has no `local.name`: the key is not worked out there.
    expect(Object.values(await instancesOf(files('each.key')))).toEqual([
      notKnown('pluvian does not know the value of each.key'),
    ])
  })

  it('a key that is written with the name of the unknown after it gives no element the value of another', async () => {
    // pluvian keeps a key that the root does not work out with the unknown
    // after it. The root can write that very key beside it: the two are one
    // key then, and no element of the map is known, also one beside them.
    const UNKNOWN = 'var.__pluvian_unknown_module_argument__'
    const files = (first: string, second: string) => ({
      'main.tf': `
      variable "pre" {}
      variable "__pluvian_unknown_module_argument__" {
        default = "z"
      }
      module "m" {
        source = "./m"
        dbs = {
          "\${var.pre}a"             = { env = ${first} }
          "\${var.pre}a\${${UNKNOWN}}" = { env = ${second} }
          plain                      = { env = "production" }
        }
      }`,
      'm/main.tf': forEach('each.value.env'),
    })
    const none = {
      '${var.pre}a': notKnown(CALLERS_VALUE),
      [`\${var.pre}a\${${UNKNOWN}}`]: notKnown(CALLERS_VALUE),
      plain: notKnown(CALLERS_VALUE),
    }
    // Only the `pre` of the module makes production of the first one.
    expect(
      await instancesOf(files('"${var.pre}uction"', '"production"')),
    ).toEqual(none)
    // Here the first would have another value than its own: that alone
    // leaves it not known (`scopingValueOf`).
    expect(await instancesOf(files('"production"', '"staging"'))).toEqual(none)
  })

  it('a key that the module writes itself is worked out there, beside one that the call gives', async () => {
    expect(
      await instancesOf({
        'main.tf': root('given = "${var.pre}x"'),
        'm/main.tf': `
      variable "given" {}
      variable "own" {
        default = "production"
      }${OWN}
      resource "aws_db_instance" "x" {
        for_each = { "\${var.own}" = 1, "\${var.given}" = 2 }
        engine   = "postgres"
        tags     = { environment = each.key }
      }`,
      }),
    ).toEqual({
      '${var.own}': known('production'),
      '${var.given}': notKnown(CALLERS_VALUE),
    })
  })

  describe('an element that the module in between worked out with a name of its own', () => {
    // The root does not say which environment `env` is. The module in between
    // has a `live` of its own, so its call gives the inner module a plain
    // "development": the same text as the element that is written beside it.
    const outer = {
      'main.tf': `
      variable "live" {}
      module "m" {
        source = "./m"
        env    = var.live ? "production" : "development"
      }`,
    }
    const between = (call: string) => `
      variable "env" {}
      variable "live" {
        default = false
      }
      module "n" {
        source = "./n"
        ${call}
      }`
    const each = (over: string) => `
      variable "names" {}
      resource "aws_db_instance" "x" {
        for_each = ${over}
        engine   = "postgres"
        tags     = { environment = each.key }
      }`

    it('does not take the value of an element with the same key', async () => {
      expect(
        await everyOf({
          ...outer,
          'm/main.tf': between('names = [var.env, "development"]'),
          'm/n/main.tf': each('toset(var.names)'),
        }),
      ).toEqual([notKnown(CALLERS_VALUE), notKnown(CALLERS_VALUE)])
    })

    it('nor where the module adds an element with that key itself', async () => {
      expect(
        await everyOf({
          ...outer,
          'm/main.tf': between('names = [var.env]'),
          'm/n/main.tf': each('toset(concat(var.names, ["development"]))'),
        }),
      ).toEqual([notKnown(CALLERS_VALUE), notKnown(CALLERS_VALUE)])
    })

    it('nor in a module that is called for each of them', async () => {
      expect(
        await everyOf({
          ...outer,
          'm/main.tf': between('names = [var.env, "development"]'),
          'm/n/main.tf': `
      variable "names" {}
      module "o" {
        source   = "./o"
        for_each = toset(var.names)
        env      = each.value
      }`,
          'm/n/o/main.tf': INNER,
        }),
      ).toEqual([notKnown(CALLERS_VALUE), notKnown(CALLERS_VALUE)])
    })

    it('reads an element that is written beside it under another key', async () => {
      expect(
        await instancesOf({
          ...outer,
          'm/main.tf': between('names = [var.env, "staging"]'),
          'm/n/main.tf': each('toset(var.names)'),
        }),
      ).toEqual({
        development: notKnown(CALLERS_VALUE),
        staging: known('staging'),
      })
    })
  })

  it('an item of a list that the module writes is read beside one that names what the call gives', async () => {
    const files = (over: string) => ({
      'main.tf': root('b = "${var.pre}-b"'),
      'm/main.tf': `
      variable "b" {}${OWN}
      module "n" {
        source = "./n"
        a      = "production"
        b      = var.b
      }`,
      'm/n/main.tf': `
      variable "a" {}
      variable "b" {}
      resource "aws_db_instance" "x" {
        for_each = ${over}
        engine   = "postgres"
        tags     = { environment = each.key }
      }`,
    })
    // In either order: the item that is not known keeps its place.
    for (const over of [
      'toset([var.a, var.b])',
      'toset([var.b, var.a])',
      'toset(concat([var.a], [var.b]))',
      'toset(concat([var.b], [var.a]))',
    ])
      expect(await instancesOf(files(over))).toEqual({
        production: known('production'),
        'prod-b': notKnown(CALLERS_VALUE),
      })
  })

  it('a part of a variable is not known, as in a root: pluvian reads no part of one', async () => {
    const files = (env: string) => ({
      'main.tf': root(`cfg = { env = ${env}, key = aws_kms_key.k.arn }`),
      'm/main.tf': `
      variable "cfg" {}${OWN}${db('{ environment = var.cfg.env }')}`,
    })
    for (const env of ['"production"', '"${var.pre}uction"'])
      expect(await environmentOf(files(env))).toEqual(
        notKnown('pluvian does not know the value of var.cfg.env'),
      )
  })

  it('the same in a module that the module calls with the part', async () => {
    const files = (call: string, inner = db('{ environment = var.env }')) => ({
      'main.tf': root(`
        cfg = { env = "production", key = aws_kms_key.k.arn }
        dbs = {
          staging = {
            env  = "development"
            pre  = "\${var.pre}uction"
            tags = { environment = "production", owner = aws_kms_key.k.arn }
          }
        }`),
      'm/main.tf': `
      variable "cfg" {}
      variable "dbs" {}${OWN}
      module "n" {
        source = "./n"
        ${call}
      }`,
      'm/n/main.tf': `
      variable "env" {
        default = null
      }
      variable "tags" {
        default = null
      }${OWN}${inner}`,
    })
    const each = (args: string) => `for_each = var.dbs\n        ${args}`
    expect(await environmentOf(files(each('env = each.key')))).toEqual(
      known('staging'),
    )
    expect(await environmentOf(files(each('env = each.value.env')))).toEqual(
      known('development'),
    )
    expect(
      await environmentOf(
        files(
          each('tags = { environment = each.value.env, Name = each.key }'),
          db('var.tags'),
        ),
      ),
    ).toEqual(known('development'))
    expect(
      await environmentOf(
        files(each('tags = each.value.tags'), db('var.tags')),
      ),
    ).toEqual(known('production'))
    // The field that the root does not work out stays so.
    expect(await environmentOf(files(each('env = each.value.pre')))).toEqual(
      notKnown(CALLERS_VALUE),
    )
  })
})

describe('a key of a map that the module writes, where the key is a text that the call gives', () => {
  // The root gives a text that it does not work out. The module in between
  // has a variable `live` of its own, with which the text would be a name.
  const ROOT = `
      variable "live" {}
      module "m" {
        source = "./m"
        e      = var.live ? "production" : "development"
      }`
  const MID = `
      variable "e" {}
      variable "live" {
        default = false
      }
      variable "own" {
        default = "staging"
      }`
  const each = (key: string, tags = '{ environment = each.key }') => `
      resource "aws_db_instance" "x" {
        for_each = { ${key} = 1 }
        engine   = "postgres"
        tags     = ${tags}
      }`

  it.each(['"${var.e}"', '"${var.e}"  '])(
    'is not known as the key of an element of a resource: %s',
    async (key) => {
      const files = { 'main.tf': ROOT, 'm/main.tf': MID + each(key) }
      expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
    },
  )

  it('nor as a key in parentheses, which pluvian works out nowhere', async () => {
    const files = { 'main.tf': ROOT, 'm/main.tf': MID + each('(var.e)') }
    expect(await environmentOf(files)).toEqual(
      notKnown('pluvian does not know the value of each.key'),
    )
  })

  it('nor through a local, nor in a merge', async () => {
    const local = `
      locals {
        sets = { "\${var.e}" = 1 }
        c    = { Name = "x" }
      }
      resource "aws_db_instance" "x" {
        for_each = local.sets
        engine   = "postgres"
        tags     = merge(local.c, { environment = each.key })
      }`
    const files = { 'main.tf': ROOT, 'm/main.tf': MID + local }
    expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
  })

  it.each(['var.tags', 'merge(var.tags, { Name = "x" })'])(
    'nor as the key of an element of a call, in the module that is called: %s',
    async (tags) => {
      const files = {
        'main.tf': ROOT,
        'm/main.tf': `${MID}
      module "n" {
        source   = "./n"
        for_each = { "\${var.e}" = { n = 1 } }
        tags     = { environment = each.key }
      }`,
        'm/n/main.tf': `variable "tags" {}${db(tags)}`,
      }
      expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
    },
  )

  it("is read where the key has the module's own name", async () => {
    const files = { 'main.tf': ROOT, 'm/main.tf': MID + each('"${var.own}"') }
    expect(await environmentOf(files)).toEqual(known('staging'))
  })
})

describe('tags that the root does not know, passed on by a module in between', () => {
  const files = (leaf: string, root = '') => ({
    'main.tf': `
      variable "anytags" {}${root}
      module "mid" {
        source = "./mid"
        tags   = var.anytags
      }`,
    'mid/main.tf': `
      variable "tags" {}
      locals {
        t = var.tags
      }
      module "leaf" {
        source = "../leaf"
        tags   = local.t
      }`,
    'leaf/main.tf': `variable "tags" {}${db(leaf)}`,
  })

  it('are not known in the module that gets them', async () => {
    expect(await environmentOf(files('var.tags'))).toEqual(
      notKnown(CALLERS_VALUE),
    )
    // Nor before a map that this module writes without the tag.
    expect(
      await environmentOf(files('merge(var.tags, { Name = "x" })')),
    ).toEqual(notKnown(CALLERS_VALUE))
  })

  it('can replace a tag that this module writes before them', async () => {
    expect(
      await environmentOf(
        files('merge({ environment = "development" }, var.tags)'),
      ),
    ).toEqual(notKnown(CALLERS_VALUE))
    // A tag that it writes after them counts.
    expect(
      await environmentOf(
        files('merge(var.tags, { environment = "development" })'),
      ),
    ).toEqual(known('development'))
  })

  it('can replace a tag of the provider', async () => {
    const provider = `
      provider "aws" {
        default_tags {
          tags = { environment = "development" }
        }
      }`
    expect(await environmentOf(files('var.tags', provider))).toEqual(
      notKnown(CALLERS_VALUE),
    )
  })
})

describe('a map of tags that a call writes with a key that is a text, passed on by the module', () => {
  // As in the module that the call gives it to: a key that starts with other
  // text is not the tag, and a key that can be the tag can replace it.
  const files = (key: string) => ({
    'main.tf': `
      variable "name" {}
      module "mid" {
        source = "./mid"
        tags   = { environment = "production", ${key} = "owned" }
      }`,
    'mid/main.tf': `
      variable "tags" {}
      variable "name" {
        default = "environment"
      }
      module "leaf" {
        source = "../leaf"
        tags   = var.tags
      }`,
    'leaf/main.tf': `variable "tags" {}${db('var.tags')}`,
  })

  it('is read where the key starts with other text', async () => {
    expect(
      await environmentOf(files('"kubernetes.io/cluster/${var.name}"')),
    ).toEqual(known('production'))
  })

  it('is not known where the key can be the tag', async () => {
    expect(await environmentOf(files('"${var.name}"'))).toEqual(
      notKnown(CALLERS_VALUE),
    )
  })
})

describe('why a tag is not known, where more than one part of a merge is not read', () => {
  it('names the part after the tag, not one before it', async () => {
    // What the call gives comes before the tag, so the tag replaces it. The
    // local after the tag is what leaves the environment not known.
    const files = {
      'main.tf': `
      variable "pre" {}
      module "m" {
        source = "./m"
        tags   = { Name = "\${var.pre}x" }
      }`,
      'm/main.tf': `
      variable "tags" {}
      module "n" {
        source = "./n"
        tags   = merge(var.tags, { Name = "y" })
      }`,
      'm/n/main.tf': `
      variable "tags" {}
      locals {
        fn = tomap({})
      }${db('merge(var.tags, { environment = "production" }, local.fn)')}`,
    }
    const environment = await environmentOf(files)
    expect(environment).toEqual(notKnown())
    expect(environment).toEqual(
      expect.objectContaining({ because: expect.stringContaining('local.fn') }),
    )
  })

  it('keeps the reason of the part that is not read, where a part read in full comes after it', async () => {
    // What the call gives can replace the tag before it. The map after it is
    // read in full and names the environment by another key: it replaces
    // neither, so the reason stays the one of what the call gives.
    const files = {
      'main.tf': `
      variable "pre" {}
      module "m" {
        source = "./m"
        tags   = { Name = "\${var.pre}x" }
      }`,
      'm/main.tf': `
      variable "tags" {}
      module "n" {
        source = "./n"
        tags   = merge(var.tags, { Name = "y" })
      }`,
      'm/n/main.tf': `variable "tags" {}${db('merge({ environment = "production" }, var.tags, { Environment = "dev" })')}`,
    }
    expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
  })

  it('says which variable the call gives no value, for a value that is one', async () => {
    const files = {
      'main.tf': `
      variable "env" {}
      module "m" {
        source = "./m"
        env    = var.env
      }`,
      'm/main.tf': `variable "env" {}${db('{ environment = var.env }')}`,
    }
    expect(await environmentOf(files)).toEqual(
      notKnown(
        'the call of this module gives var.env no value that pluvian knows',
      ),
    )
  })
})

describe('the name that stands for a value that is not known', () => {
  // pluvian writes `var.__pluvian_unknown_module_argument__` where a value is
  // not known. A call can have an argument of that name: it must not give the
  // unknown a value.
  const UNKNOWN = '__pluvian_unknown_module_argument__'

  it('gets no value from an argument of a call that has its name', async () => {
    const files = {
      'main.tf': `
      variable "pre" {}
      module "mid" {
        source = "./mid"
        sets   = { staging = "\${var.pre}uction" }
      }`,
      'mid/main.tf': `
      variable "sets" {}
      variable "pre" {
        default = "prod"
      }
      module "leaf" {
        source   = "./leaf"
        for_each = var.sets
        env      = each.value
        ${UNKNOWN} = each.key
      }`,
      'mid/leaf/main.tf': `
      variable "env" {}
      variable "${UNKNOWN}" {
        default = null
      }${db('{ environment = var.env }')}`,
    }
    expect(await environmentOf(files)).toEqual(notKnown(CALLERS_VALUE))
  })
})

describe('the tags of a provider block of the module, and an element of its own', () => {
  const called = (inModule: string) => ({
    'main.tf': `
      variable "pre" {}
      module "m" {
        source = "./m"
        env    = "\${var.pre}uction"
        sets   = { a = "\${var.pre}x" }
      }`,
    'm/main.tf': `
      variable "env" {}
      variable "sets" {}
      variable "pre" {
        default = "prod"
      }
      variable "own" {
        default = "staging"
      }${inModule}`,
  })
  const provider = (value: string) => `
      provider "aws" {
        default_tags {
          tags = { environment = ${value} }
        }
      }${db()}`

  it('a tag of the provider that reads what the call gives is not worked out', async () => {
    expect(await environmentOf(called(provider('var.env')))).toEqual(
      notKnown(CALLERS_VALUE),
    )
    expect(await environmentOf(called(provider('var.own')))).toEqual(
      known('staging'),
    )
  })

  it('nor is it in a block with instances (OpenTofu)', async () => {
    const keyed = (value: string) => `
      provider "aws" {
        alias    = "by"
        for_each = toset(["a"])
        default_tags {
          tags = { environment = ${value} }
        }
      }
      resource "aws_db_instance" "x" {
        provider = aws.by["a"]
      }`
    expect(await environmentOf(called(keyed('var.env')))).toEqual(
      notKnown(CALLERS_VALUE),
    )
    expect(await environmentOf(called(keyed('var.own')))).toEqual(
      known('staging'),
    )
  })

  it('an element of a resource of its own is read, in a module called for each element of what was given', async () => {
    const files = {
      ...called(`
      module "n" {
        source   = "./n"
        for_each = var.sets
        name     = each.value
      }`),
      'm/n/main.tf': `
      variable "name" {}
      resource "aws_db_instance" "x" {
        for_each = toset(["production"])
        engine   = "postgres"
        tags     = { environment = each.key }
      }`,
    }
    expect(await environmentOf(files)).toEqual(known('production'))
  })
})
