import { describe, it, expect } from 'vitest'
import {
  normalize,
  buildScope,
  configurationsIn,
  providerDefaults,
} from './normalize'
import { argumentGiven } from './outside'
import { rule } from '../spec/rule'
import { AwsResource, Environment, AwsAttribute } from '../vocabulary'

const raw = `resource "aws_db_instance" "d" {}`

describe('normalize — environment tag extraction', () => {
  it('reads the tags of the provider once for a folder, not for each resource', () => {
    let read = 0
    const tags = new Proxy(
      { environment: 'production' },
      {
        ownKeys(target) {
          read++
          return Reflect.ownKeys(target)
        },
      },
    )
    const parsed = {
      resource: {
        aws_db_instance: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `d${i}`,
            [{ tags: { Name: 'x' } }],
          ]),
        ),
      },
    }
    const scope = buildScope([parsed])
    const pd = providerDefaults(
      [{ provider: { aws: [{ default_tags: [{ tags }] }] } }],
      scope,
    )
    // By the block: its keys, and what they say of the environment.
    const byBlock = read
    const all = normalize(parsed, 'main.tf', raw, scope, undefined, pd)
    expect(all).toHaveLength(50)
    for (const r of all)
      expect(r.environment).toEqual({ kind: 'literal', value: 'production' })
    expect(byBlock).toBeGreaterThan(0)
    expect(read).toBe(byBlock)
  })

  // A module with many instances gets one object from the call, in a scope
  // for each instance, and a resource can name the variable at several depths.
  it('looks through a map that a variable holds once, not for each reading of it', () => {
    let read = 0
    const note = new Proxy(
      { a: 'x' },
      {
        ownKeys(target) {
          read++
          return Reflect.ownKeys(target)
        },
      },
    )
    const tags = { environment: 'production', note }
    const parsed = {
      variable: { tags: [{}] },
      resource: {
        aws_db_instance: Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [
            `d${i}`,
            [{ tags: '${merge(var.tags, merge(var.tags, { Name = "x" }))}' }],
          ]),
        ),
      },
    }
    for (let instance = 0; instance < 3; instance++) {
      const scope = buildScope([parsed])
      scope.set('var.tags', tags)
      const all = normalize(parsed, 'main.tf', raw, scope)
      expect(all).toHaveLength(5)
      for (const r of all)
        expect(r.environment).toEqual({ kind: 'literal', value: 'production' })
    }
    expect(read).toBe(1)
  })

  // Only the reading of the environment looks at what a variable is marked
  // with (`argumentGiven`), so each look at this map is one of its own.
  it('reads a map once for the environment and once for its keys, wherever it is read', () => {
    let read = 0
    const kept = new Proxy(
      { environment: 'production', a: 'x' },
      {
        ownKeys(target) {
          read++
          return Reflect.ownKeys(target)
        },
      },
    )
    const parsed = {
      variable: { tags: [{}] },
      resource: {
        aws_db_instance: Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [
            `d${i}`,
            [{ tags: '${merge(var.tags, merge(var.tags, { Name = "x" }))}' }],
          ]),
        ),
      },
    }
    for (let instance = 0; instance < 3; instance++) {
      const scope = buildScope([parsed])
      scope.set('var.tags', { environment: 'development' })
      scope.set(argumentGiven('tags'), kept)
      const all = normalize(parsed, 'main.tf', raw, scope)
      expect(all).toHaveLength(5)
      for (const r of all)
        expect(r.environment).toEqual({ kind: 'literal', value: 'production' })
    }
    expect(read).toBe(2)
  })

  it("keeps what a map says as the map of a call apart from what it says as the module's own", () => {
    // One object, held by a local (its expression is the module's) and by a
    // variable (its expression is the caller's).
    const map = { environment: '${var.env}' }
    const environment = (name: string) => {
      const parsed = {
        variable: { tags: [{}], env: [{ default: 'staging' }] },
        resource: { aws_db_instance: { d: [{ tags: '${' + name + '}' }] } },
      }
      const scope = buildScope([parsed])
      scope.set(name, map)
      return normalize(parsed, 'main.tf', raw, scope)[0]?.environment
    }
    // Twice: each reading comes after the other one too.
    for (let round = 0; round < 2; round++) {
      expect(environment('local.c')).toEqual({
        kind: 'literal',
        value: 'staging',
      })
      expect(environment('var.tags')).toMatchObject({ kind: 'unresolved' })
    }
  })

  it('extracts a literal environment tag value', () => {
    const parsed = {
      resource: {
        aws_db_instance: { d: [{ tags: { environment: 'production' } }] },
      },
    }
    const d = normalize(parsed, 'main.tf', raw).find((r) => r.name === 'd')
    expect(d?.environment).toEqual({ kind: 'literal', value: 'production' })
  })

  it('resolves an environment tag that references a var', () => {
    const parsed = {
      variable: { env: [{ default: 'staging' }] },
      resource: {
        aws_db_instance: { d: [{ tags: { environment: '${var.env}' } }] },
      },
    }
    const scope = buildScope([parsed])
    const d = normalize(parsed, 'main.tf', raw, scope).find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toEqual({ kind: 'literal', value: 'staging' })
  })

  it('leaves environment undefined when there is no environment tag', () => {
    const parsed = {
      resource: { aws_db_instance: { d: [{ tags: { team: 'core' } }] } },
    }
    const d = normalize(parsed, 'main.tf', raw).find((r) => r.name === 'd')
    expect(d?.environment).toBeUndefined()
  })

  it('an environment override (from the root) wins over the tag', () => {
    const parsed = {
      resource: {
        aws_db_instance: { d: [{ tags: { environment: 'staging' } }] },
      },
    }
    const d = normalize(parsed, 'main.tf', raw, new Map(), 'production').find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toEqual({ kind: 'literal', value: 'production' })
  })
})

describe('normalize — environment from provider default_tags', () => {
  const raw = `resource "aws_db_instance" "d" {}`

  it('falls back to the provider default_tags environment when the resource has none', () => {
    const parsed = {
      provider: {
        aws: [{ default_tags: [{ tags: { environment: 'production' } }] }],
      },
      resource: { aws_db_instance: { d: [{}] } },
    }
    const scope = buildScope([parsed])
    const pd = providerDefaults([parsed], scope)
    const d = normalize(parsed, 'main.tf', raw, scope, undefined, pd).find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toEqual({ kind: 'literal', value: 'production' })
  })

  it('a resource-level environment tag wins over the provider default', () => {
    const parsed = {
      provider: {
        aws: [{ default_tags: [{ tags: { environment: 'production' } }] }],
      },
      resource: {
        aws_db_instance: { d: [{ tags: { environment: 'staging' } }] },
      },
    }
    const scope = buildScope([parsed])
    const pd = providerDefaults([parsed], scope)
    const d = normalize(parsed, 'main.tf', raw, scope, undefined, pd).find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toEqual({ kind: 'literal', value: 'staging' })
  })

  it('a root environment override wins over the provider default', () => {
    const parsed = {
      provider: {
        aws: [{ default_tags: [{ tags: { environment: 'production' } }] }],
      },
      resource: { aws_db_instance: { d: [{}] } },
    }
    const scope = buildScope([parsed])
    const pd = providerDefaults([parsed], scope)
    const d = normalize(parsed, 'main.tf', raw, scope, 'development', pd).find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toEqual({ kind: 'literal', value: 'development' })
  })

  it('environment stays undefined when neither resource nor provider supplies it', () => {
    const parsed = {
      provider: { aws: [{ default_tags: [{ tags: { team: 'core' } }] }] },
      resource: { aws_db_instance: { d: [{}] } },
    }
    const scope = buildScope([parsed])
    const pd = providerDefaults([parsed], scope)
    const d = normalize(parsed, 'main.tf', raw, scope, undefined, pd).find(
      (r) => r.name === 'd',
    )
    expect(d?.environment).toBeUndefined()
  })
})

describe('providerDefaults — what each provider block gives', () => {
  // The value of a tag is worked out there, with the names of the block.
  const worked = (value: object, open = false) => ({ raw: { value }, open })
  const literal = (value: string) => worked({ kind: 'literal', value })
  const PRODUCTION = '${merge(var.extra, { environment = "production" })}'
  const STAGING = '${merge(var.extra, { environment = "staging" })}'
  const WHY = 'var.extra has no value in the project'
  const block = (tags?: unknown, alias?: string) => ({
    ...(alias !== undefined && { alias }),
    ...(tags !== undefined && { default_tags: [{ tags }] }),
  })
  const defaultsIn = (
    provider: Record<string, object[]>,
    ...more: object[]
  ) => {
    const roots = [
      {
        variable: {
          extra: [{}],
          env: [{ default: 'production' }],
          stage: [{}],
        },
        provider,
      },
      ...more,
    ]
    return Object.fromEntries(providerDefaults(roots, buildScope(roots)))
  }
  const defaults = (...aws: object[]) => defaultsIn({ aws })
  const NOTHING = {
    exact: undefined,
    other: undefined,
    more: false,
    unread: false,
  }
  const BARE = { keys: { keys: [], complete: true }, environment: NOTHING }
  const NONE_KNOWN = { keys: [], complete: false }
  const notRead = (because: string) => ({
    keys: NONE_KNOWN,
    because,
    environment: { ...NOTHING, unread: true, whyUnread: because },
  })

  it('gives the keys and the environment of a map that is known, by the name of the configuration', () => {
    expect(
      defaults(
        block({ environment: 'production', team: 'a' }),
        block({ Environment: 'dev' }, 'west'),
      ),
    ).toMatchObject({
      aws: {
        keys: { keys: ['environment', 'team'], complete: true },
        environment: { exact: literal('production'), unread: false },
      },
      'aws.west': {
        keys: { keys: ['Environment'], complete: true },
        environment: { exact: undefined, other: literal('dev') },
      },
    })
  })

  it('has an entry for a block without default tags, and none without a block', () => {
    expect(defaults(block(), block(undefined, 'west'))).toEqual({
      aws: BARE,
      'aws.west': BARE,
    })
    for (const none of [null, {}])
      expect(defaults(block(none))).toEqual({ aws: BARE })
    // A `.tf.json` file can write a list of no blocks.
    expect(defaults({ default_tags: [] })).toEqual({ aws: BARE })
    expect(defaultsIn({})).toEqual({})
    // Each file of the folder is read, and a file can have no such block.
    expect(
      defaultsIn(
        { aws: [block()] },
        {},
        {
          provider: { google: [{ alias: 'b' }] },
        },
      ),
    ).toEqual({ aws: BARE, 'google.b': BARE })
  })

  it('gives the known keys of a map that is not known as a whole, with the reason', () => {
    expect(defaults(block(PRODUCTION))).toMatchObject({
      aws: {
        keys: { keys: ['environment'], complete: false },
        because: WHY,
        environment: {
          exact: literal('production'),
          unread: true,
          whyUnread: WHY,
        },
      },
    })
    // Nothing is known of a map that is not read at all.
    expect(defaults(block('${var.extra}'))).toEqual({ aws: notRead(WHY) })
  })

  it('has no reason where every key is known', () => {
    const { aws } = defaults(block({ team: 'a' }))
    expect(aws).not.toHaveProperty('because')
  })

  it('does not take a value that is no map for one', () => {
    for (const other of [7, ['a']]) {
      const { aws } = defaults(block(other))
      expect(aws).toMatchObject({
        keys: NONE_KNOWN,
        environment: { unread: true },
      })
      expect(aws).not.toHaveProperty('because')
    }
  })

  it('reads the block of default tags where it is no list, as a `.tf.json` file can write it', () => {
    expect(defaults({ default_tags: { tags: PRODUCTION } })).toEqual(
      defaults(block(PRODUCTION)),
    )
    expect(defaults({ default_tags: { tags: { team: 'a' } } })).toEqual(
      defaults(block({ team: 'a' })),
    )
  })

  it('works the value of the tag out where the map is written', () => {
    const tags = (value: string) =>
      defaults(block(`\${merge(var.extra, { environment = ${value} })}`)).aws
        ?.environment
    expect(tags('var.env')?.exact).toMatchObject(literal('production'))
    expect(tags('"${var.env}"')?.exact).toMatchObject(literal('production'))
    expect(tags('var.stage')?.exact).toMatchObject(
      worked({
        kind: 'unresolved',
        because: 'var.stage has no value in the project',
      }),
    )
    // The key in another letter case too, and in a map that is known.
    expect(
      defaults(block('${merge(var.extra, { Environment = var.env })}')).aws
        ?.environment.other,
    ).toMatchObject(literal('production'))
    expect(
      defaults(block({ environment: '${var.env}' })).aws?.environment.exact,
    ).toMatchObject(literal('production'))
  })

  it.each<[string, unknown]>([
    ['a map', { environment: '${var.env}' }],
    ['a `merge`', '${merge(var.extra, { environment = var.env })}'],
  ])(
    'gives a resource the value of the tag as the block works it out: %s',
    (_, tags) => {
      const resource = { resource: { aws_db_instance: { d: [{}] } } }
      const environmentWith = (env: object) => {
        const root = {
          variable: { extra: [{}], env: [env] },
          provider: { aws: [block(tags)] },
        }
        const pd = providerDefaults([root], buildScope([root]))
        const own = { ...resource, variable: { env: [{ default: 'staging' }] } }
        return normalize(
          own,
          'main.tf',
          raw,
          buildScope([own]),
          undefined,
          pd,
        )[0]?.environment
      }
      expect(environmentWith({ default: 'production' })).toEqual({
        kind: 'literal',
        value: 'production',
      })
      expect(environmentWith({})).toMatchObject({
        kind: 'unresolved',
        because: 'var.env has no value in the project',
      })
    },
  )

  it('reads a long row of `merge` calls in time', () => {
    // Three names, each a `merge` of 200 references to the next one.
    const row = (name: string) =>
      `\${merge(${Array(200).fill(name).join(', ')})}`
    const root = {
      locals: [
        { a: row('local.b'), b: row('local.c'), c: row('local.d') },
        { d: { owner: 'a' } },
      ],
      provider: { aws: [block('${merge(local.a, { team = "a" })}')] },
    }
    const start = performance.now()
    const pd = providerDefaults([root], buildScope([root]))
    expect(performance.now() - start).toBeLessThan(300)
    expect(pd.get('aws')?.keys).toEqual({
      keys: ['team', 'owner'],
      complete: true,
    })
  })

  describe('with a key that is an expression', () => {
    const keysOf = (tags: unknown) => defaults(block(tags)).aws

    it('does not count it as a key, and any key can be there', () => {
      expect(keysOf({ team: 'a', '${(var.stage)}': 'b' })).toMatchObject({
        keys: { keys: ['team'], complete: false },
        because: 'a key that pluvian does not work out',
      })
      expect(
        keysOf({ team: 'a', '${(var.stage)}': 'b' })?.keys,
      ).not.toHaveProperty('unknownPrefixes')
    })

    it('knows the text that each such key starts with', () => {
      expect(
        keysOf({ 'k8s/${var.stage}': 'a', 'app/${var.stage}': 'b' })?.keys,
      ).toEqual({
        keys: [],
        complete: false,
        unknownPrefixes: ['k8s', 'app'],
      })
      // One that can be anything is enough.
      expect(
        keysOf({ 'k8s/${var.stage}': 'a', '${(var.stage)}': 'b' })?.keys,
      ).toEqual({ keys: [], complete: false })
      // So is a part that is not known.
      expect(
        keysOf('${merge(var.extra, { "k8s/${var.stage}" = "a" })}')?.keys,
      ).toEqual({ keys: [], complete: false })
      expect(
        keysOf('${merge({ team = "a" }, { "k8s/${var.stage}" = "a" })}')?.keys,
      ).toEqual({ keys: ['team'], complete: false, unknownPrefixes: ['k8s'] })
    })
  })

  describe('with two blocks of one name', () => {
    const TWO = notRead(
      'two blocks of this provider configuration write default tags',
    )

    it('reads neither where both have default tags', () => {
      const whole = block({ environment: 'development' })
      for (const two of [
        [whole, block(STAGING)],
        [block(STAGING), whole],
        [block(PRODUCTION), block(STAGING)],
        [whole, block({ team: 'a' })],
        [whole, block(STAGING), whole],
      ])
        expect(defaults(...two)).toEqual({ aws: TWO })
    })

    it('counts the blocks of each name for itself', () => {
      expect(
        defaults(
          block(PRODUCTION),
          block(STAGING, 'other'),
          block({ team: 'a' }, 'other'),
        ),
      ).toMatchObject({
        aws: { environment: { exact: literal('production') } },
        'aws.other': TWO,
      })
    })

    it('counts two blocks of default tags in one provider block too', () => {
      expect(
        defaults({ default_tags: [{ tags: { team: 'a' } }, { tags: {} }] }),
      ).toEqual({ aws: TWO })
    })

    it('reads the one map of a name beside a block without tags', () => {
      const staging = defaults(block(STAGING))
      expect(defaults(block(undefined), block(STAGING))).toEqual(staging)
      expect(defaults(block(STAGING), block(undefined))).toEqual(staging)
    })

    it('counts a block that has the block of default tags, whatever is in it', () => {
      const empty = { default_tags: [{}] }
      for (const second of [empty, block(null), block({})])
        expect(defaults(block(STAGING), second)).toEqual({ aws: TWO })
      expect(defaults(empty, block(STAGING))).toEqual({ aws: TWO })
      // Alone, such a block gives nothing.
      expect(defaults(empty)).toEqual({ aws: BARE })
    })

    it('says labels for a Google provider', () => {
      const labels = (default_labels: unknown, alias?: string) => ({
        ...(alias !== undefined && { alias }),
        default_labels,
      })
      const two = notRead(
        'two blocks of this provider configuration write default labels',
      )
      expect(
        defaultsIn({
          google: [
            labels(STAGING),
            labels({ team: 'a' }),
            labels(STAGING, 'west'),
            labels(null, 'west'),
          ],
        }),
      ).toEqual({ google: two, 'google.west': two })
    })
  })

  describe('with the default tags in a dynamic block', () => {
    const made = (tags: unknown, alias?: string) => ({
      ...(alias !== undefined && { alias }),
      dynamic: { default_tags: [{ for_each: [1], content: [{ tags }] }] },
    })
    const MADE = notRead(
      'a dynamic block makes the default tags of this provider configuration',
    )
    const TWO = notRead(
      'two blocks of this provider configuration write default tags',
    )

    it('does not read them, by the name of the configuration', () => {
      expect(defaults(made({ environment: 'production' }))).toEqual({
        aws: MADE,
      })
      expect(
        defaults(block(PRODUCTION), made({ environment: 'staging' }, 'west')),
      ).toMatchObject({
        aws: { environment: { exact: literal('production') } },
        'aws.west': MADE,
      })
      // Nor with what the same block writes beside it: Terraform takes one only.
      expect(defaults({ ...made({}), ...block({ team: 'a' }) })).toEqual({
        aws: TWO,
      })
    })

    it('counts such a block as one that has default tags', () => {
      const dynamic = made({ environment: 'production' })
      expect(defaults(dynamic, block({ team: 'a' }))).toEqual({ aws: TWO })
      expect(defaults(block(STAGING), dynamic)).toEqual({ aws: TWO })
      expect(defaults(dynamic, block(undefined))).toEqual({ aws: MADE })
      // Two such blocks of one name are two blocks.
      expect(defaults(dynamic, made({}))).toEqual({ aws: TWO })
    })

    it('takes a dynamic block of another name for no default tags', () => {
      const other = {
        dynamic: {
          assume_role: [{ for_each: [1], content: [{ role_arn: 'x' }] }],
        },
      }
      expect(defaults(other)).toEqual({ aws: BARE })
      // Nor is it a block that is counted beside one that has them.
      expect(defaults(other, block(PRODUCTION))).toEqual(
        defaults(block(PRODUCTION)),
      )
    })
  })

  describe('of a Google provider', () => {
    const google = (labels: unknown) =>
      defaultsIn({ google: [{ default_labels: labels }] }).google

    it('reads the argument `default_labels`, as the tags of an AWS block', () => {
      for (const map of [
        { environment: 'production', team: 'a' },
        PRODUCTION,
        '${var.extra}',
        null,
      ])
        expect(google(map)).toEqual(defaults(block(map)).aws)
    })

    it('does not read a block of that name, which no version of the provider has', () => {
      expect(google([{ labels: { team: 'a' } }])).toMatchObject({
        keys: NONE_KNOWN,
        environment: { unread: true },
      })
    })
  })
})

describe('configurationsIn — the provider configurations of a module', () => {
  const caller = new Map([
    ['aws', 'default'],
    ['aws.west', 'west'],
  ])
  const inModule = (
    own: Record<string, string | undefined>,
    providers?: unknown,
    callers: ReadonlyMap<string, string | undefined> = caller,
  ) =>
    Object.fromEntries(
      configurationsIn(new Map(Object.entries(own)), callers, providers),
    )

  it('are the caller’s, but for those that the module has a block for', () => {
    expect(inModule({})).toEqual({ aws: 'default', 'aws.west': 'west' })
    expect(inModule({ aws: 'own', 'aws.east': 'own east' })).toEqual({
      aws: 'own',
      'aws.west': 'west',
      'aws.east': 'own east',
    })
    // A block that gives nothing takes nothing from the caller's either.
    expect(inModule({ aws: undefined }).aws).toBeUndefined()
    expect(inModule({ aws: 'own' }, undefined, new Map())).toEqual({
      aws: 'own',
    })
  })

  it('are the ones that the call gives, under the names of the module', () => {
    // The default one of the module is another one of the caller.
    expect(inModule({}, { aws: 'aws.west' })).toEqual({
      aws: 'west',
      'aws.west': 'west',
    })
    expect(inModule({}, { 'aws.replica': 'aws.west' })).toEqual({
      aws: 'default',
      'aws.west': 'west',
      'aws.replica': 'west',
    })
    // Two that change places: each is the caller's, not one given before.
    expect(inModule({}, { aws: 'aws.west', 'aws.west': 'aws' })).toEqual({
      aws: 'west',
      'aws.west': 'default',
    })
    // One that the module has a block for, with the alias alone.
    expect(inModule({ aws: 'own' }, { aws: 'aws' }).aws).toBe('default')
  })

  it('give nothing where the caller has none of that name', () => {
    expect(inModule({}, { aws: 'aws.none' })).toEqual({ 'aws.west': 'west' })
    expect(inModule({ aws: 'own' }, { aws: 'aws' }, new Map())).toEqual({})
  })

  it('are as they are where `providers` is no map, or names nothing', () => {
    for (const providers of [undefined, null, 7, ['aws'], { aws: 7 }])
      expect(inModule({}, providers)).toEqual({
        aws: 'default',
        'aws.west': 'west',
      })
  })
})

describe('RuleBuilder.environment', () => {
  it('sets the environment scope on the validated rule', () => {
    const r = rule()
      .resource(AwsResource.DbInstance)
      .environment(Environment.Production)
      .mustBeTrue(AwsAttribute.DeletionProtection)
      .message('m')
      .validate(0)
    expect(r.ok && r.value.environment).toBe(Environment.Production)
  })
})
