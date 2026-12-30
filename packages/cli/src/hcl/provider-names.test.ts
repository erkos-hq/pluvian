import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'
import type { NormalizedResource } from './model'
import { providerName, withProviderNames } from './provider-names'
import { providerDefaults, type Hcl2JsonRoot } from './normalize'

/**
 * The name of a provider configuration, however it is spelled. Which spellings
 * are accepted was tried with OpenTofu 1.13.11, whose plan says which
 * configuration a resource gets.
 */
describe('providerName', () => {
  it.each([
    ['as Terraform formats it', '${aws.west}', 'aws.west'],
    ['the default one', '${aws}', 'aws'],
    ['another provider', '${google-beta.eu}', 'google-beta.eu'],
    ['spaces round the dot', '${aws . west}', 'aws.west'],
    ['a space before it', '${aws .west}', 'aws.west'],
    ['a space after it', '${aws. west}', 'aws.west'],
    ['tabs', '${aws\t.\twest}', 'aws.west'],
    ['a comment', '${aws /* c */ . west}', 'aws.west'],
    ['a comment after the dot', '${aws./* a.b */west}', 'aws.west'],
    ['a comment with a line end', '${aws /* a\n  . b } */ . west}', 'aws.west'],
    ['quoted', 'aws.west', 'aws.west'],
    ['quoted, with spaces', ' aws . west ', 'aws.west'],
    ['quoted, with a comment', 'aws /* c */ . west', 'aws.west'],
    ['a dash in the alias', '${aws . us-west-2}', 'aws.us-west-2'],
    ['letters of any alphabet', '${aws . évora_1}', 'aws.évora_1'],
    ['an instance key', '${aws.west["a"]}', 'aws.west'],
    ['an instance key by a name', '${aws . west [ each.key ]}', 'aws.west'],
    ['a key with a bracket in it', '${aws.west["a]"]}', 'aws.west'],
    ['a key after a dot', '${aws.west.10}', 'aws.west'],
    ['a key after a dot, with spaces', '${aws . west . 0}', 'aws.west'],
  ])('reads %s', (_, written, name) => {
    expect(providerName(written)).toBe(name)
  })

  // Terraform and OpenTofu refuse these.
  it.each([
    ['in parentheses', '${(aws.west)}'],
    ['the alias as a key', '${aws["west"]}'],
    ['a step after the alias', '${aws.west.x}'],
    ['a step after the key', '${aws.west["a"].x}'],
    ['two keys', '${aws.west["a"]["b"]}'],
    ['two keys after dots', '${aws.west.0.0}'],
    ['a key of each kind', '${aws.west.0["a"]}'],
    ['two names', '${aws west}'],
    ['a sign before the name', '${!aws.west}'],
    ['a key that does not end', 'aws.west["a"'],
    ['a comment that does not end', 'aws /* . west'],
    ['a name in quotes', '${aws."west"}'],
    ['nothing', ''],
    ['only a comment', '/* aws.west */'],
  ])('gives no name for %s', (_, written) => {
    expect(providerName(written)).toBeUndefined()
  })
})

describe('withProviderNames', () => {
  it('writes the names where a block refers to a provider configuration, and nothing else', () => {
    const nested = { network_policy: [{ provider: 'CALICO . X' }] }
    const root = {
      resource: {
        aws_s3_bucket: { a: [{ provider: '${aws . west}', bucket: 'a . b' }] },
        google_container_cluster: { c: [nested] },
      },
      data: { aws_ami: { d: [{ provider: 'aws . west' }] } },
      ephemeral: { aws_x: { e: [{ provider: '${aws. west}' }] } },
      action: { aws_y: { f: [{ provider: '${aws .west}' }] } },
      check: {
        k: [{ data: { aws_ami: { g: [{ provider: '${aws . west}' }] } } }],
      },
      import: [{ to: '${aws_s3_bucket.a}', provider: ' aws . west' }],
      module: {
        m: [
          {
            source: './m',
            providers: { 'aws . replica': '${aws . west}', aws: '${aws}' },
          },
        ],
        n: [{ source: './n', providers: { aws: '${aws . west}' } }],
      },
    } as unknown as Hcl2JsonRoot
    expect(withProviderNames(root)).toEqual({
      resource: {
        aws_s3_bucket: { a: [{ provider: 'aws.west', bucket: 'a . b' }] },
        google_container_cluster: { c: [nested] },
      },
      data: { aws_ami: { d: [{ provider: 'aws.west' }] } },
      ephemeral: { aws_x: { e: [{ provider: 'aws.west' }] } },
      action: { aws_y: { f: [{ provider: 'aws.west' }] } },
      check: { k: [{ data: { aws_ami: { g: [{ provider: 'aws.west' }] } } }] },
      import: [{ to: '${aws_s3_bucket.a}', provider: 'aws.west' }],
      module: {
        m: [
          {
            source: './m',
            providers: { 'aws.replica': 'aws.west', aws: 'aws' },
          },
        ],
        n: [{ source: './n', providers: { aws: 'aws.west' } }],
      },
    })
  })

  it('leaves what is no name as it is', () => {
    const root = {
      resource: {
        aws_s3_bucket: {
          a: [{ provider: '${(aws.west)}' }],
          b: [{ provider: 7 }],
          c: [{ provider: null }],
          d: [{}],
        },
      },
      module: {
        m: [
          { providers: { '(aws)': '${aws["west"]}', aws: 7 } },
          { providers: '${var.p}' },
          { providers: ['aws'] },
          { providers: null },
          {},
        ],
      },
    } as unknown as Hcl2JsonRoot
    const before = structuredClone(root)
    expect(withProviderNames(root)).toStrictEqual(before)
  })

  it.each([
    ['in quotes', 'west', 'west'],
    ['in parentheses', '${("us-west-2")}', 'us-west-2'],
    ['in more of them, with a comment', '${( ("west") /* c */ )}', 'west'],
    ['a call', '${lower("WEST")}'],
    ['a sum', '${"west"+1}'],
    ['a reference', '${var.alias}'],
    ['a text that does not end', '${"west" /* }'],
  ])('the alias of a provider block: %s', (_, written, read = written) => {
    const root = { provider: { aws: [{ alias: written }, {}] } }
    expect(
      withProviderNames(root as unknown as Hcl2JsonRoot).provider,
    ).toStrictEqual({ aws: [{ alias: read }, {}] })
  })

  it('keeps a name that JavaScript has a meaning for as a name', () => {
    const providers = JSON.parse('{"__proto__": "${aws . west}"}') as object
    const root = { module: { m: [{ providers }] } } as unknown as Hcl2JsonRoot
    const read = withProviderNames(root).module?.m?.[0] as {
      providers: object
    }
    expect(Object.entries(read.providers)).toEqual([['__proto__', 'aws.west']])
  })
})

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function resourcesOf(
  files: Record<string, string>,
): Promise<NormalizedResource[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-provider-names-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

/** What scopes each resource: its alias, its region and its environment. */
const scopes = async (files: Record<string, string>): Promise<string[]> =>
  (await resourcesOf(files)).map((r) => {
    const said = (v: NormalizedResource['environment']) =>
      v?.kind === 'literal' ? String(v.value) : 'not known'
    return [
      r.providerAlias ?? 'no alias',
      said(r.providerRegion),
      said(r.environment),
    ].join(', ')
  })

// The default tags of `west` are read in parts, so by configuration. Those of
// the default one say another environment: a wrong configuration shows.
const PROVIDERS = `
variable "extra" {}
provider "aws" {
  region = "eu-west-1"
  default_tags {
    tags = { environment = "development" }
  }
}
provider "aws" {
  alias  = "west"
  region = "us-west-2"
  default_tags {
    tags = merge(var.extra, { environment = "production" })
  }
}
`
const DB = (extra = '') => `
resource "aws_db_instance" "x" {
  engine = "postgres"
  ${extra}
}
`
const CALL = (providers: string) => `
module "m" {
  source = "./m"
  providers = {
    ${providers}
  }
}
`
const WEST = 'west, us-west-2, production'

describe('parseTf: the name of a provider configuration', () => {
  it.each([
    'aws.west',
    'aws . west',
    'aws .west',
    'aws. west',
    'aws /* c */ . west',
    '"aws . west"',
    'aws.west["a"]',
  ])('a resource on %s is on the configuration west', async (ref) => {
    expect(
      await scopes({ 'main.tf': PROVIDERS + DB(`provider = ${ref}`) }),
    ).toEqual([WEST])
  })

  it('goes for each instance, and for a data source', async () => {
    const provider = 'provider = aws . west'
    expect(
      await scopes({
        'main.tf': `${PROVIDERS}${DB(`count = 2\n  ${provider}`)}
data "aws_ami" "a" {
  ${provider}
}`,
      }),
    ).toEqual([WEST, WEST, WEST])
  })

  it('goes for .tf.json', async () => {
    const block = { engine: 'postgres', provider: 'aws . west' }
    expect(
      await scopes({
        'main.tf': PROVIDERS,
        'db.tf.json': JSON.stringify({
          resource: { aws_db_instance: { x: block } },
        }),
      }),
    ).toEqual([WEST])
  })

  // Unicode has two ways to write an é: as one character, and as an e with its
  // accent apart. In JSON Terraform takes them for the same name.
  it('is the same in .tf.json with the accent of a letter apart', async () => {
    const [one, apart] = ['w\u00e9st', 'we\u0301st']
    const west = (alias: string) => ({ aws: [{ alias, region: 'us-west-2' }] })
    const on = (provider: string) => ({
      aws_db_instance: { x: { engine: 'postgres', provider } },
    })
    const read = async (provider: object, resource: object) =>
      scopes({ 'main.tf.json': JSON.stringify({ provider, resource }) })
    for (const [alias, ref] of [
      [one, apart],
      [apart, one],
      [apart, apart],
    ] as const)
      expect(await read(west(alias), on(`aws.${ref}`))).toEqual([
        `${one}, us-west-2, not known`,
      ])
    expect(
      await scopes({
        'main.tf': PROVIDERS,
        'm.tf.json': JSON.stringify({
          module: {
            m: { source: './m', providers: { [`aws.${apart}`]: 'aws.west' } },
          },
        }),
        'm/main.tf': DB(`provider = aws.${one}`),
      }),
    ).toEqual([`${one}, us-west-2, production`])
  })

  it('leaves the other texts of a .tf.json file as they are', async () => {
    const apart = 'we\u0301st'
    expect(
      await scopes({
        'main.tf.json': JSON.stringify({
          locals: { name: apart },
          resource: {
            aws_db_instance: {
              x: {
                engine: 'postgres',
                tags: {
                  environment: `\${local.name == "${apart}" ? "production" : "staging"}`,
                },
              },
            },
          },
        }),
      }),
    ).toEqual(['no alias, not known, production'])
  })

  // In .tf they are two names where there are no quotes, and a call can give
  // both.
  it('is another one in .tf with the accent of a letter apart', async () => {
    const [one, apart] = ['w\u00e9', 'we\u0301']
    expect(
      await scopes({
        'main.tf':
          PROVIDERS + CALL(`aws.${one} = aws.west\n    aws . ${apart} = aws`),
        'm/main.tf':
          DB(`provider = aws.${one}`) +
          DB(`provider = aws . ${apart}`).replace('"x"', '"y"'),
      }),
    ).toEqual([
      `${one}, us-west-2, production`,
      `${apart}, eu-west-1, development`,
    ])
  })

  it('is read in what the call of a module gives', async () => {
    for (const ref of ['aws.west', 'aws . west', 'aws .west', '"aws . west"'])
      expect(
        await scopes({
          'main.tf': PROVIDERS + CALL(`aws = ${ref}`),
          'm/main.tf': DB(),
        }),
        ref,
      ).toEqual([WEST])
  })

  it('is read in the names that the call gives, also where the root has that name itself', async () => {
    const replica = `
provider "aws" {
  alias  = "replica"
  region = "eu-central-1"
}
`
    for (const name of [
      'aws.replica',
      'aws . replica',
      'aws .replica',
      'aws /* c */ . replica',
      '"aws . replica"',
    ])
      for (const root of [PROVIDERS, PROVIDERS + replica])
        expect(
          await scopes({
            'main.tf': root + CALL(`${name} = aws.west`),
            'm/main.tf': DB('provider = aws . replica'),
          }),
          name,
        ).toEqual(['replica, us-west-2, production'])
  })

  it('the default one that the call gives has no alias', async () => {
    expect(
      await scopes({
        'main.tf': PROVIDERS + CALL('aws = aws'),
        'm/main.tf': DB(),
      }),
    ).toEqual(['no alias, eu-west-1, development'])
  })

  it('is read in the name of the default one that the call gives', async () => {
    expect(
      await scopes({
        'main.tf': PROVIDERS + CALL('"aws " = aws.west'),
        'm/main.tf': DB(),
      }),
    ).toEqual([WEST])
  })

  it('is read in the alias of a provider block', async () => {
    for (const alias of ['("west")', '(("west"))', '"${"west"}"'])
      expect(
        await scopes({
          'main.tf':
            PROVIDERS.replace('"west"', alias) + DB('provider = aws.west'),
        }),
        alias,
      ).toEqual([WEST])
  })

  it('an alias that is not known does not make the block the default one', async () => {
    expect(
      await scopes({
        'main.tf': `
provider "aws" {
  alias  = var.alias
  region = "us-west-2"
}
${DB()}`,
      }),
    ).toEqual(['no alias, not known, not known'])
  })

  it('a key leaves open what the provider block takes from it', async () => {
    expect(
      await scopes({
        'main.tf': `
provider "aws" {
  alias    = "by_region"
  for_each = toset(["eu-west-1", "us-west-2"])
  region   = each.value
  default_tags {
    tags = { environment = each.key }
  }
}
resource "aws_db_instance" "x" {
  for_each = toset(["eu-west-1"])
  provider = aws.by_region[each.key]
}`,
      }),
    ).toEqual(['by_region, not known, not known'])
  })

  it('an environment that the block does not take from its key is known', async () => {
    expect(
      await scopes({
        'main.tf': `
locals {
  env = "production"
}
provider "aws" {
  alias    = "by_region"
  for_each = toset(["eu-west-1", "us-west-2"])
  region   = "eu-west-1"
  default_tags {
    tags = { environment = local.env }
  }
}
${DB('provider = aws.by_region["us-west-2"]')}`,
      }),
    ).toEqual(['by_region, eu-west-1, production'])
  })

  it('reads many default tags of a block with a key beside many names in time', () => {
    const numbers = Array.from({ length: 4_000 }, (_, i) => i)
    const scope = new Map(numbers.map((i) => [`local.l${i}`, i]))
    const tags = Object.fromEntries(numbers.map((i) => [`t${i}`, 'x']))
    const block = { alias: 'a', for_each: '${b}', default_tags: [{ tags }] }
    const start = performance.now()
    const read = providerDefaults([{ provider: { aws: [block] } }], scope)
    expect(performance.now() - start).toBeLessThan(300)
    expect(read.get('aws.a')?.keys?.keys).toHaveLength(4_000)
  })
})
