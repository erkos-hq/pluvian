import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from '../engine/evaluate'
import { rule, type Rule } from '../spec/rule'
import {
  AwsAttribute,
  AwsResource,
  Environment,
  GcpAttribute,
  GcpResource,
} from '../vocabulary'
import { parseTf } from './parse'

/**
 * A provider block gives its default tags to the resources of its own
 * configuration, with the names of the folder that has the block. So it does
 * for a module that has no block of that name.
 */
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const valid = (r: { validate: (i: number) => unknown }): Rule =>
  (r.validate(0) as { value: Rule }).value

const RULES = [
  ...[AwsResource.DbInstance, GcpResource.StorageBucket].map((type) =>
    valid(
      rule().id('owner').resource(type).mustHaveTags('owner').message('owner'),
    ),
  ),
  valid(
    rule()
      .id('production')
      .resource(AwsResource.DbInstance)
      .environment(Environment.Production)
      .mustBeTrue(AwsAttribute.StorageEncrypted)
      .message('encrypted in production'),
  ),
  valid(
    rule()
      .id('production')
      .resource(GcpResource.StorageBucket)
      .environment(Environment.Production)
      .mustBeTrue(GcpAttribute.UniformBucketLevelAccess)
      .message('uniform in production'),
  ),
  valid(
    rule()
      .id('region')
      .resource(AwsResource.DbInstance)
      .denyNonApprovedRegion('eu-west-1')
      .message('in the EU'),
  ),
]

type Files = Record<string, string> | string

/** What the rule says of the one resource: a violation, a pass or neither. */
async function said(
  id: 'owner' | 'production' | 'region',
  files: Files,
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-provider-tags-'))
  dirs.push(dir)
  const all = typeof files === 'string' ? { 'main.tf': files } : files
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  const { resources } = parsed.value
  expect(resources).toHaveLength(1)
  const report = evaluate(
    RULES.filter((r) => r.id === id),
    resources,
  )
  if (report.violations.length > 0) return 'violation'
  const [open] = report.couldNotEvaluate
  return open ? `not known: ${open.detail ?? open.reason}` : 'pass'
}

const tags = (map: string) => `
  default_tags {
    tags = ${map}
  }`
const aws = (body = '') => `
provider "aws" {${body}
}`
const OWNER = tags('{ owner = "a" }')
const PRODUCTION = tags('{ environment = "production" }')
const DEVELOPMENT = tags('{ environment = "development" }')
const US = '\n  alias = "us"'
const ON_US = 'provider = aws.us'
const variable = (name: string, value?: string) => `
variable "${name}" {${value === undefined ? '' : `\n  default = ${value}`}
}`
const db = (body = '') => `
resource "aws_db_instance" "x" {
  storage_encrypted = false
  ${body}
}`
const bucket = (body = '') => `
resource "google_storage_bucket" "x" {
  uniform_bucket_level_access = false
  ${body}
}`
const call = (body = '') => `
module "m" {
  source = "./m"
  ${body}
}`
const GIVES_US = 'providers = { aws = aws.us }'
/** Of a rule on production: nothing says which environment the resource is in. */
const NO_ENVIRONMENT = expect.stringMatching(
  /^not known: no environment (tag|label)/,
)

describe('the default tags of a provider block', () => {
  describe('are those of the resources of its configuration', () => {
    it.each<[string, string, string]>([
      [
        'the default block, a resource on another one',
        aws(OWNER) + aws(US) + db(ON_US),
        'violation',
      ],
      [
        'another block, a resource on it',
        aws() + aws(US + OWNER) + db(ON_US),
        'pass',
      ],
      [
        'another block, a resource on the default one',
        aws() + aws(US + OWNER) + db(),
        'violation',
      ],
      [
        'another block, and none for the default one',
        aws(US + OWNER) + db(),
        'violation',
      ],
      [
        'the default block, a resource on it',
        aws(OWNER) + aws(US) + db(),
        'pass',
      ],
      [
        'the default block, a resource that names it',
        aws(OWNER) + aws(US) + db('provider = aws'),
        'pass',
      ],
      ['both blocks', aws(OWNER) + aws(US + OWNER) + db(ON_US), 'pass'],
    ])('%s', async (_, tf, answer) => {
      expect(await said('owner', tf)).toBe(answer)
    })

    it('of its provider only', async () => {
      const google = '\nprovider "google" {\n}'
      expect(await said('owner', aws(OWNER) + google + bucket())).toBe(
        'violation',
      )
      expect(await said('owner', aws(OWNER) + bucket())).toBe('violation')
      expect(await said('production', aws(PRODUCTION) + bucket())).toEqual(
        NO_ENVIRONMENT,
      )
    })

    it('whichever of the blocks is written last', async () => {
      const blocks = [aws(PRODUCTION), aws(US + DEVELOPMENT)]
      for (const both of [blocks.join(''), blocks.reverse().join('')]) {
        expect(await said('production', both + db())).toBe('violation')
        expect(await said('production', both + db(ON_US))).toBe('pass')
      }
    })

    it('and say no environment of a resource on a block without them', async () => {
      expect(
        await said('production', aws(PRODUCTION) + aws(US) + db(ON_US)),
      ).toEqual(NO_ENVIRONMENT)
      expect(
        await said('production', aws() + aws(US + PRODUCTION) + db()),
      ).toEqual(NO_ENVIRONMENT)
    })
  })

  describe('are worked out with the names of the folder that has the block', () => {
    const tagged = tags('{ environment = var.env }')
    const inModule = variable('env', '"development"') + db()

    it('a variable of the root, where the module has one of that name', async () => {
      const root = variable('env', '"production"') + aws(tagged)
      expect(
        await said('production', {
          'main.tf': root + call(),
          'm/main.tf': inModule,
        }),
      ).toBe('violation')
      expect(
        await said('production', {
          'main.tf': variable('env', '"development"') + aws(tagged) + call(),
          'm/main.tf': variable('env', '"production"') + db(),
        }),
      ).toBe('pass')
      // And where the module has none of that name.
      expect(
        await said('production', {
          'main.tf': root + call(),
          'm/main.tf': db(),
        }),
      ).toBe('violation')
    })

    it('through one more module', async () => {
      expect(
        await said('production', {
          'main.tf': variable('env', '"production"') + aws(tagged) + call(),
          'm/main.tf': '\nmodule "n" {\n  source = "../n"\n}',
          'n/main.tf': inModule,
        }),
      ).toBe('violation')
    })

    it('a local, and a map in a local with such a name in it', async () => {
      const own = (env: string) => `\nlocals {\n  env = "${env}"\n}`
      expect(
        await said('production', {
          'main.tf':
            own('production') +
            aws(tags('{ environment = local.env }')) +
            call(),
          'm/main.tf': own('development') + db(),
        }),
      ).toBe('violation')
      const map = '\nlocals {\n  tags = { environment = var.env }\n}'
      expect(
        await said('production', {
          'main.tf':
            variable('env', '"production"') +
            map +
            aws(tags('local.tags')) +
            call(),
          'm/main.tf': inModule,
        }),
      ).toBe('violation')
    })

    it('a value that a file of variables gives', async () => {
      expect(
        await said('production', {
          'main.tf': variable('env', '"development"') + aws(tagged) + call(),
          'terraform.tfvars': 'env = "production"\n',
          'm/main.tf': inModule,
        }),
      ).toBe('violation')
    })

    it('and are not known where the root has no value, whatever the module has', async () => {
      expect(
        await said('production', {
          'main.tf': variable('env') + aws(tagged) + call(),
          'm/main.tf': inModule,
        }),
      ).toContain('var.env has no value in the project')
    })

    it.each<[string, string, string]>([
      ['a text with a name in it', '"${var.pre}uction"', '"x"'],
      [
        'a text that the names of the module complete',
        '"${var.pre}uction"',
        '"prod"',
      ],
      [
        'a conditional',
        'var.pre == "x" ? "production" : "development"',
        '"prod"',
      ],
    ])(
      'nor where the call gives the map to the block of the module: %s',
      async (_, value, inTheModule) => {
        expect(
          await said('production', {
            'main.tf': `${variable('pre')}${call(`tags = { environment = ${value} }`)}`,
            'm/main.tf':
              variable('pre', inTheModule) +
              variable('tags', '{}') +
              aws(tags('var.tags')) +
              db(),
          }),
        ).toMatch(/^not known: /)
      },
    )
  })

  // The module holds the text of the call. A name in it is the caller's, and the
  // module can have a local or a variable of that name with other keys.
  describe('whose map the call gives as an expression', () => {
    const files = (given: string, map = 'var.tags', shared = 'owner') => ({
      'main.tf':
        '\nlocals {\n  common = { team = "a" }\n}' +
        variable('extra', '{ team = "a" }') +
        call(`tags = ${given}`),
      'm/main.tf':
        variable('tags') +
        variable('extra', `{ ${shared} = "b" }`) +
        `\nlocals {\n  common = { ${shared} = "b" }\n}` +
        aws(tags(map)) +
        db(),
    })
    const GIVEN =
      'not known: the call of this module gives var.tags no value that pluvian knows'

    it.each([
      'merge(local.common, { stage = "x" })',
      'merge({ stage = "x" }, local.common)',
      'merge(var.extra, { stage = "x" })',
      'merge(merge(local.common, {}), { stage = "x" })',
    ])('do not have a key of the module’s own for it: %s', async (given) => {
      expect(await said('owner', files(given))).toBe(GIVEN)
      expect(
        await said('owner', files(given, 'merge(var.tags, { a = "b" })')),
      ).toMatch(/^not known: /)
      // Nor through a local of the module.
      const through = files(given, 'local.all')
      through['m/main.tf'] += '\nlocals {\n  all = var.tags\n}'
      expect(await said('owner', through)).toMatch(/^not known: /)
    })

    it('have the keys that the expression writes itself', async () => {
      expect(
        await said('owner', files('merge(local.common, { owner = "a" })')),
      ).toBe('pass')
      expect(
        await said(
          'owner',
          files('merge({ stage = "x" }, { owner = "a" })', 'var.tags', 'x'),
        ),
      ).toBe('pass')
    })

    it('have no other key where every part of it writes its keys', async () => {
      expect(
        await said('owner', files('merge({ stage = "x" }, { team = "a" })')),
      ).toBe('violation')
      // A map that the caller works out is known, whatever the module has.
      expect(await said('owner', files('local.common'))).toBe('violation')
    })

    it('say for the environment that the call gives it, through one more module', async () => {
      expect(
        await said('production', {
          'main.tf': variable('open') + call('tags = var.open'),
          'm/main.tf':
            variable('tags') +
            '\nmodule "n" {\n  source = "../n"\n  tags   = merge(var.tags, { a = "b" })\n}',
          'n/main.tf': variable('tags') + aws(tags('var.tags')) + db(),
        }),
      ).toContain(
        'the call of this module gives a value that pluvian does not know',
      )
    })

    it('through one more module, whose names are not the caller’s either', async () => {
      const two = (given: string, passed: string) => ({
        'main.tf':
          '\nlocals {\n  common = { team = "a" }\n}' +
          variable('open') +
          call(`tags = ${given}`),
        'm/main.tf':
          variable('tags') +
          '\nlocals {\n  common = { owner = "b" }\n}' +
          variable('open', '{ owner = "b" }') +
          `\nmodule "n" {\n  source = "../n"\n  tags   = ${passed}\n}`,
        'n/main.tf':
          variable('tags') +
          '\nlocals {\n  common = { owner = "c" }\n}' +
          variable('open', '{ owner = "c" }') +
          aws(tags('var.tags')) +
          db(),
      })
      for (const given of ['merge(local.common, { a = "b" })', 'var.open'])
        for (const passed of ['var.tags', 'merge(var.tags, { c = "d" })'])
          expect(await said('owner', two(given, passed))).toMatch(
            /^not known: /,
          )
    })
  })

  describe('in a module', () => {
    const files = (root: string, inModule = db(), body = '') => ({
      'main.tf': root + call(body),
      'm/main.tf': inModule,
    })

    it('are the caller’s where it has no block of its own', async () => {
      expect(await said('owner', files(aws(OWNER)))).toBe('pass')
      expect(await said('owner', files(aws()))).toBe('violation')
      // A block of another name leaves the default one as it is.
      expect(await said('owner', files(aws(OWNER), aws(US) + db()))).toBe(
        'pass',
      )
    })

    it('are those of its own block, and nothing of the caller’s', async () => {
      expect(await said('owner', files(aws(OWNER), aws() + db()))).toBe(
        'violation',
      )
      const team = aws(tags('{ team = "b" }'))
      expect(await said('owner', files(aws(OWNER), team + db()))).toBe(
        'violation',
      )
      expect(await said('owner', files(aws(), aws(OWNER) + db()))).toBe('pass')
      expect(
        await said('production', files(aws(PRODUCTION), aws() + db())),
      ).toEqual(NO_ENVIRONMENT)
    })

    it('are those of the configuration that the call gives', async () => {
      const given = (root: string) => files(root, db(), GIVES_US)
      expect(await said('owner', given(aws(OWNER) + aws(US)))).toBe('violation')
      expect(await said('owner', given(aws() + aws(US + OWNER)))).toBe('pass')
      expect(
        await said(
          'production',
          given(aws(US + DEVELOPMENT) + aws(PRODUCTION)),
        ),
      ).toBe('pass')
      // Under another name of the module.
      const replica = (root: string) =>
        files(
          root,
          db('provider = aws.replica'),
          'providers = { aws.replica = aws.us }',
        )
      expect(await said('owner', replica(aws(OWNER) + aws(US)))).toBe(
        'violation',
      )
      expect(await said('owner', replica(aws() + aws(US + OWNER)))).toBe('pass')
    })
  })

  // Terraform drops what a value has and the object type of its variable does not name.
  describe('through a variable with an object type', () => {
    const typed = (type = 'object({ team = string })') =>
      `\nvariable "tags" {\n  type = ${type}\n}`
    const GIVEN = { 'terraform.tfvars': 'tags = { team = "a", owner = "x" }\n' }
    const MAPS = ['var.tags', 'merge(var.tags, { managed = "a" })']

    it.each(MAPS)('do not have a key that the type drops: %s', async (map) => {
      const main = aws(tags(map)) + db()
      expect(await said('owner', { 'main.tf': typed() + main, ...GIVEN })).toBe(
        'violation',
      )
      for (const type of [
        'map(string)',
        'any',
        'object({ team = string, owner = string })',
        'object({ team = string, owner = optional(string) })',
      ])
        expect(
          await said('owner', { 'main.tf': typed(type) + main, ...GIVEN }),
        ).toBe('pass')
    })

    it.each(MAPS)('nor do the tags of the resource: %s', async (map) => {
      const own = db(`tags = ${map}`)
      expect(await said('owner', { 'main.tf': typed() + own, ...GIVEN })).toBe(
        'violation',
      )
      expect(
        await said('owner', {
          'main.tf': typed('map(string)') + own,
          ...GIVEN,
        }),
      ).toBe('pass')
    })

    it.each(MAPS)(
      'nor in the module that the call gives them: %s',
      async (map) => {
        expect(
          await said('owner', {
            'main.tf': typed() + call('tags = var.tags'),
            ...GIVEN,
            'm/main.tf': typed('map(string)') + aws(tags(map)) + db(),
          }),
        ).toBe('violation')
      },
    )

    it.each<[string, string, string]>([
      ['{ team = "a", owner = "x" }', 'violation', '"a"'],
      ['merge({ team = "a" }, { owner = "x" })', 'violation', '"a"'],
      ['{ team = var.open, owner = "x" }', 'violation', '"a"'],
      ['{ team = "a", owner = var.open }', 'violation', '"a"'],
      // The other part can have any key, for all that is read of it.
      ['merge(var.open, { owner = "x" })', 'not known', '{ team = "a" }'],
    ])(
      'that the variable of a module has: %s',
      async (given, expected, open) => {
        const files = (type: string) => ({
          'main.tf': variable('open') + call(`tags = ${given}`),
          'm/main.tf': typed(type) + aws(tags(MAPS[1]!)) + db(),
        })
        expect(
          await said('owner', files('object({ team = string })')),
        ).toContain(expected)
        expect(await said('owner', files('map(string)'))).toBe('pass')
        // And where the caller was given a part of it.
        const two = (type: string) => ({
          'main.tf':
            variable('open') +
            call(`open = ${open}`).replace('"m"', '"o"').replace('./m', './o'),
          'o/main.tf':
            variable('open') + call(`tags = ${given}`).replace('./m', '../m'),
          'm/main.tf': files(type)['m/main.tf'],
        })
        expect(await said('owner', two('object({ team = string })'))).toContain(
          expected,
        )
        expect(await said('owner', two('map(string)'))).toBe('pass')
      },
    )

    it('nor name the environment under such a key', async () => {
      const files = (type: string, given: string) => ({
        'main.tf': call(`tags = ${given}`),
        'm/main.tf': typed(type) + aws(tags('var.tags')) + db(),
      })
      const TEAM = 'object({ team = string })'
      const production = '{ team = "a", environment = "production" }'
      for (const given of [
        production,
        `merge({ team = "b" }, ${production})`,
      ]) {
        expect(await said('production', files(TEAM, given))).toEqual(
          NO_ENVIRONMENT,
        )
        expect(await said('production', files('map(string)', given))).toBe(
          'violation',
        )
      }
      const other = 'merge({ team = "b" }, { Environment = "production" })'
      expect(await said('production', files(TEAM, other))).toEqual(
        NO_ENVIRONMENT,
      )
      // Where the caller was given a part of it, too.
      for (const key of ['environment', 'Environment']) {
        const two = (type: string) => ({
          'main.tf': variable('open') + call('team = var.open'),
          'm/main.tf':
            variable('team') +
            `\nmodule "n" {\n  source = "../n"\n  tags   = merge({ ${key} = "production" }, { team = var.team })\n}`,
          'n/main.tf': typed(type) + aws(tags('var.tags')) + db(),
        })
        expect(await said('production', two(TEAM))).toEqual(NO_ENVIRONMENT)
        expect(await said('production', two('map(string)'))).toBe('violation')
      }
      // The other one of two keys that name it is left.
      const both =
        'merge({ environment = "development" }, { Environment = "production" })'
      expect(await said('production', files('map(string)', both))).toBe('pass')
      expect(
        await said(
          'production',
          files('object({ Environment = string })', both),
        ),
      ).toBe('violation')
      expect(
        await said(
          'production',
          files('object({ environment = string })', both),
        ),
      ).toBe('pass')
    })

    it('can have a key that is an expression', async () => {
      const files = (type: string, given: string) => ({
        'main.tf': variable('k') + call(`tags = ${given}`),
        'm/main.tf': typed(type) + aws(tags('var.tags')) + db(),
      })
      const OWNER_ONLY = 'object({ owner = string })'
      expect(
        await said('owner', files(OWNER_ONLY, '{ "own${var.k}" = "x" }')),
      ).toMatch(/^not known: /)
      expect(
        await said(
          'production',
          files(
            'object({ environment = string })',
            '{ "environ${var.k}" = "production" }',
          ),
        ),
      ).not.toEqual(NO_ENVIRONMENT)
      // One that starts with other text is not the tag.
      expect(
        await said(
          'owner',
          files(
            'map(string)',
            'merge({ "app/${var.k}" = "x" }, { team = "a" })',
          ),
        ),
      ).toBe('violation')
    })

    it('can have two keys that name the environment', async () => {
      const both = `
variable "tags" {
  type    = map(string)
  default = { Environment = "development", ENVIRONMENT = "development" }
}`
      const map = 'merge(var.tags, { Environment = "production" })'
      expect(await said('production', both + aws(tags(map)) + db())).toContain(
        'more than one tag names the environment',
      )
    })
  })

  describe('that are not known as a whole', () => {
    it('say that the tag may be there, with the reason', async () => {
      const NO_VALUE = 'not known: var.extra has no value in the project'
      const extra = variable('extra')
      for (const map of ['var.extra', 'merge(var.extra, { team = "a" })'])
        for (const own of ['', 'tags = { Name = "x" }', 'tags = {}'])
          expect(await said('owner', extra + aws(tags(map)) + db(own))).toBe(
            NO_VALUE,
          )
    })

    it('give the tags that are known', async () => {
      const extra = variable('extra')
      const merged = 'merge(var.extra, { owner = "a" })'
      expect(await said('owner', extra + aws(tags(merged)) + db())).toBe('pass')
      // A `merge` of which every part is known is known.
      const common = '\nlocals {\n  common = { team = "a" }\n}'
      expect(
        await said(
          'owner',
          common + aws(tags('merge(local.common, { owner = "a" })')) + db(),
        ),
      ).toBe('pass')
      expect(
        await said(
          'owner',
          common + aws(tags('merge(local.common, { Name = "x" })')) + db(),
        ),
      ).toBe('violation')
    })

    it.each([
      'var.open == "a" ? { owner = "a" } : {}',
      'tomap({ owner = "a" })',
      '{ for k in ["owner"] : k => "a" }',
      'local.maps.first',
      'merge({ first = { owner = "a" } }["first"], {})',
      'merge(tomap({ owner = "a" }), { team = "a" })',
    ])('in a form that is not read: %s', async (map) => {
      const maps = '\nlocals {\n  maps = { first = { owner = "a" } }\n}'
      expect(
        await said('owner', variable('open') + maps + aws(tags(map)) + db()),
      ).toMatch(/^not known: /)
    })

    it.each<[string, string]>([
      ['merge(merge({ a = "b" }, { owner = "a" }), { c = "d" })', 'pass'],
      ['merge(merge({ a = "b" }, { team = "a" }), { c = "d" })', 'violation'],
      ['merge({ "own\\u0065r" = "a" }, {})', 'pass'],
    ])('are where all of it is read: %s', async (map, expected) => {
      expect(await said('owner', aws(tags(map)) + db())).toBe(expected)
    })

    // Eight names and calls deep. What is read at one depth is not taken for another.
    it('behind a long row of names', async () => {
      const row = (length: number) =>
        `\nlocals {\n  l0 = { owner = "a" }${Array.from(
          { length },
          (_, n) => `\n  l${n + 1} = local.l${n}`,
        ).join('')}\n}`
      const at = (length: number, map = `local.l${length}`) =>
        said('owner', row(length) + aws(tags(map)) + db())
      expect(await at(7)).toBe('pass')
      expect(await at(8)).toMatch(/^not known: /)
      expect(await at(6, 'merge(merge(merge(local.l6)), local.l6)')).toBe(
        'pass',
      )
      // The last one can be a variable, with an expression that the call gives.
      const given = (length: number) =>
        said('owner', {
          'main.tf': call('tags = merge({ a = "b" }, { owner = "x" })'),
          'm/main.tf':
            variable('tags') +
            row(length).replace('{ owner = "a" }', 'var.tags') +
            aws(tags(`local.l${length}`)) +
            db(),
        })
      expect(await given(5)).toBe('pass')
      expect(await given(6)).toMatch(/^not known: /)
    })

    // Terraform refuses these.
    it.each([
      ['a = local.b', 'b = local.a'],
      ['a = merge(local.b, { c = "d" })', 'b = merge(local.a, { e = "f" })'],
    ])('behind locals in a circle: %s, %s', async (a, b) => {
      const circle = `\nlocals {\n  ${a}\n  ${b}\n}`
      expect(await said('owner', circle + aws(tags('local.a')) + db())).toMatch(
        /^not known: /,
      )
    })

    it('in a text that is too long to read', async () => {
      const long = (length: number) =>
        aws(tags(`merge({ a = "${'x'.repeat(length)}" }, { team = "a" })`))
      expect(await said('owner', long(9_000) + db())).toBe('violation')
      expect(await said('owner', long(11_000) + db())).toMatch(/^not known: /)
    })

    it('leave a tag that the resource writes itself as it is', async () => {
      const tf = variable('extra') + aws(tags('var.extra'))
      expect(await said('owner', tf + db('tags = { owner = "a" }'))).toBe(
        'pass',
      )
    })

    it('give both reasons where the tags of the resource are not known either', async () => {
      const tf = variable('extra') + variable('own') + aws(tags('var.extra'))
      expect(await said('owner', tf + db('tags = var.own'))).toBe(
        'not known: var.own has no value in the project; var.extra has no value in the project',
      )
    })

    it('give their own reason alone where the tags of the resource are known', async () => {
      const common = '\nlocals {\n  common = { team = "a" }\n}'
      expect(
        await said(
          'owner',
          variable('extra') +
            common +
            aws(tags('var.extra')) +
            db('tags = merge(local.common, { Name = "x" })'),
        ),
      ).toBe('not known: var.extra has no value in the project')
    })

    it('say no environment where two of their keys name it', async () => {
      const both = tags(
        '{ Environment = "development", ENVIRONMENT = "development" }',
      )
      for (const own of ['', 'tags = { Environment = "production" }'])
        expect(await said('production', aws(both) + db(own))).toContain(
          'more than one tag names the environment',
        )
    })

    it('can have the tag under a key that is an expression', async () => {
      const key = variable('k')
      const KEY = 'not known: a key that pluvian does not work out'
      expect(
        await said('owner', key + aws(tags('{ (var.k) = "a" }')) + db()),
      ).toBe(KEY)
      expect(
        await said(
          'owner',
          key + aws(tags('{ (var.k) = "a", owner = "b" }')) + db(),
        ),
      ).toBe('pass')
      expect(
        await said('owner', key + aws(tags('{ "own${var.k}" = "a" }')) + db()),
      ).toBe(KEY)
      // Through a local, in a `merge`.
      const common = '\nlocals {\n  common = { (var.k) = "a" }\n}'
      expect(
        await said(
          'owner',
          key +
            common +
            aws(tags('merge(local.common, { team = "a" })')) +
            db(),
        ),
      ).toBe(
        'not known: an expression that pluvian does not work out, with local.common',
      )
    })

    it('do not have it where every such key starts with other text', async () => {
      const key = variable('k')
      const cluster = '{ "kubernetes.io/${var.k}" = "owned" }'
      expect(await said('owner', key + aws(tags(cluster)) + db())).toBe(
        'violation',
      )
      // The tags of the resource are another part, and any key can be in it.
      for (const map of [
        cluster,
        '{ team = "a", "kubernetes.io/${var.k}" = "owned" }',
      ])
        expect(
          await said(
            'owner',
            key + variable('own') + aws(tags(map)) + db('tags = var.own'),
          ),
        ).toMatch(/^not known: var\.own has no value/)
      expect(
        await said(
          'owner',
          key +
            aws(tags(cluster)) +
            db('tags = merge({ "own${var.k}" = "a" }, { team = "a" })'),
        ),
      ).toMatch(/^not known: /)
      expect(
        await said(
          'owner',
          key +
            aws(tags(cluster)) +
            db('tags = merge({ "app/${var.k}" = "a" }, { team = "a" })'),
        ),
      ).toBe('violation')
    })

    it('that a dynamic block makes', async () => {
      const made = `
  dynamic "default_tags" {
    for_each = [1]
    content {
      tags = { owner = "a" }
    }
  }`
      expect(await said('owner', aws(made) + db())).toBe(
        'not known: a dynamic block makes the default tags of this provider configuration',
      )
      expect(await said('owner', aws(made) + aws(US) + db(ON_US))).toBe(
        'violation',
      )
    })

    // Terraform refuses two such blocks, but for a block in an override file.
    it('that two blocks of one configuration write', async () => {
      const files = (second: string) => ({
        'main.tf': aws(OWNER) + db(),
        'second.tf': aws(second),
      })
      expect(await said('owner', files(tags('{ team = "b" }')))).toBe(
        'not known: two blocks of this provider configuration write default tags',
      )
      expect(await said('owner', files('\n  region = "eu-west-1"'))).toBe(
        'pass',
      )
      // As a `.tf.json` file can write that there are none.
      expect(
        await said('owner', {
          'main.tf': aws(OWNER) + db(),
          'second.tf.json':
            '{ "provider": { "aws": { "default_tags": null } } }',
        }),
      ).toBe('pass')
      // So it does two of them in one provider block.
      expect(
        await said('owner', aws(OWNER + tags('{ team = "b" }')) + db()),
      ).toMatch(/^not known: two blocks/)
    })
  })

  it('are none where the block has none, or `null`', async () => {
    for (const body of ['', tags('null'), tags('{}'), '\n  default_tags {}'])
      expect(await said('owner', aws(body) + db())).toBe('violation')
    // Also through a name, and in a `merge`, which leaves it out.
    const none = variable('none', 'null') + '\nlocals {\n  none = null\n}'
    for (const map of [
      'var.none',
      'local.none',
      'merge(var.none, { a = "b" })',
    ])
      expect(await said('owner', none + aws(tags(map)) + db())).toBe(
        'violation',
      )
  })
})

describe('the default labels of a Google provider block', () => {
  const google = (labels: string, name = 'google') => `
provider "${name}" {
  default_labels = ${labels}
}`
  const LABELS = '{ owner = "a", environment = "production" }'

  it('are an argument, read as the tags of an AWS block are', async () => {
    expect(await said('owner', google(LABELS) + bucket())).toBe('pass')
    expect(await said('production', google(LABELS) + bucket())).toBe(
      'violation',
    )
    expect(await said('owner', google('{ team = "a" }') + bucket())).toBe(
      'violation',
    )
    expect(await said('owner', google('null') + bucket())).toBe('violation')
  })

  it('in a `.tf.json` file too, as the tags of an AWS block', async () => {
    const files = (provider: object, resource: string) => ({
      'main.tf': resource,
      'providers.tf.json': JSON.stringify({ provider }),
    })
    const map = { owner: 'a' }
    for (const google of [{ default_labels: map }, [{ default_labels: map }]])
      expect(await said('owner', files({ google }, bucket()))).toBe('pass')
    for (const default_tags of [{ tags: map }, [{ tags: map }]])
      expect(await said('owner', files({ aws: { default_tags } }, db()))).toBe(
        'pass',
      )
    // No blocks of default tags.
    expect(
      await said('owner', files({ aws: { default_tags: [] } }, db())),
    ).toBe('violation')
  })

  it('through a variable, and in a `merge`', async () => {
    const labels = (value?: string) => variable('labels', value)
    expect(
      await said('owner', labels(LABELS) + google('var.labels') + bucket()),
    ).toBe('pass')
    expect(
      await said('owner', labels() + google('var.labels') + bucket()),
    ).toBe('not known: var.labels has no value in the project')
    expect(
      await said(
        'owner',
        labels() + google('merge(var.labels, { owner = "a" })') + bucket(),
      ),
    ).toBe('pass')
  })

  it('are those of the provider that the resource is on: google or google-beta', async () => {
    const onBeta = bucket('provider = google-beta')
    const bare = (name: string) => `\nprovider "${name}" {\n}`
    const beta = google(LABELS, 'google-beta')
    expect(await said('owner', bare('google') + beta + onBeta)).toBe('pass')
    expect(await said('production', bare('google') + beta + onBeta)).toBe(
      'violation',
    )
    expect(await said('owner', bare('google') + beta + bucket())).toBe(
      'violation',
    )
    expect(
      await said('owner', google(LABELS) + bare('google-beta') + onBeta),
    ).toBe('violation')
  })

  // No version of the provider has such a block: Terraform refuses it.
  it('are not read where they are a block', async () => {
    const block = `
provider "google" {
  default_labels {
    labels = ${LABELS}
  }
}`
    expect(await said('owner', block + bucket())).toMatch(/^not known: /)
  })

  it('are not known where two blocks of one configuration write them', async () => {
    expect(
      await said('owner', {
        'main.tf': google(LABELS) + bucket(),
        'second.tf': google('{ team = "a" }'),
      }),
    ).toBe(
      'not known: two blocks of this provider configuration write default labels',
    )
    // An override file takes them away so.
    expect(
      await said('owner', {
        'main.tf': google(LABELS) + bucket(),
        'second.tf': google('null'),
      }),
    ).toMatch(/^not known: two blocks/)
    expect(
      await said('owner', {
        'main.tf': google('null') + bucket(),
        'second.tf': google('null'),
      }),
    ).toContain('write default labels')
  })
})

describe('the region of a provider block', () => {
  const EU = '\n  region = "eu-west-1"'
  const files = (inModule: string, body = '') => ({
    'main.tf': aws(EU) + aws(`${US}\n  region = "us-east-1"`) + call(body),
    'm/main.tf': inModule,
  })

  it('is not that of the caller where the block of a module has none', async () => {
    expect(await said('region', files(db()))).toBe('pass')
    expect(await said('region', files(aws() + db()))).toMatch(/^not known: /)
    expect(
      await said('region', files(aws('\n  region = null') + db())),
    ).toMatch(/^not known: /)
    // The block of another name leaves the default one as it is.
    expect(await said('region', files(aws('\n  alias = "b"') + db()))).toBe(
      'pass',
    )
  })

  it('is that of the configuration that the call gives, also beside a block with the alias alone', async () => {
    expect(await said('region', files(db(), GIVES_US))).toBe('violation')
    expect(
      await said(
        'region',
        files(
          aws('\n  alias = "replica"') + db('provider = aws.replica'),
          'providers = { aws.replica = aws }',
        ),
      ),
    ).toBe('pass')
  })
})
