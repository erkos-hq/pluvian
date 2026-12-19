import { describe, it, expect } from 'vitest'
import {
  normalize,
  buildScope,
  givenProviderDefaults,
  providerBlocks,
  providerDefaults,
  mergeProviderDefaults,
} from './normalize'
import { argumentGiven } from './outside'
import { rule } from '../spec/rule'
import { AwsResource, Environment, AwsAttribute } from '../vocabulary'

const raw = `resource "aws_db_instance" "d" {}`

describe('normalize — environment tag extraction', () => {
  it('reads the tags of the provider once for a folder, not for each resource', () => {
    let read = 0
    const tagValues = new Proxy(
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
    const all = normalize(
      parsed,
      'main.tf',
      raw,
      buildScope([parsed]),
      undefined,
      { tagKeys: ['environment'], tagValues },
    )
    expect(all).toHaveLength(50)
    for (const r of all)
      expect(r.environment).toEqual({ kind: 'literal', value: 'production' })
    expect(read).toBe(1)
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
  it('reads what a map says of the environment once, wherever the map is read', () => {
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
    expect(read).toBe(1)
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

describe('providerDefaults — a map that is not known as a whole', () => {
  // A tag of a map that is read part by part: its value is worked out there.
  const worked = (value: object, open = false) => ({ raw: { value }, open })
  const PRODUCTION = '${merge(var.extra, { environment = "production" })}'
  const STAGING = '${merge(var.extra, { environment = "staging" })}'
  const WHY = 'var.extra has no value in the project'
  const block = (tags?: unknown, alias?: string) => ({
    ...(alias !== undefined && { alias }),
    ...(tags !== undefined && { default_tags: [{ tags }] }),
  })
  const parsedWith = (...aws: object[]) => ({
    variable: { extra: [{}], env: [{ default: 'production' }], stage: [{}] },
    provider: { aws },
  })
  const defaults = (...aws: object[]) => {
    const parsed = parsedWith(...aws)
    return providerDefaults([parsed], buildScope([parsed]))
  }
  const inParts = (pd: ReturnType<typeof defaults>) =>
    Object.fromEntries(pd?.readInParts ?? [])

  it('has no reading in parts where every map is known as a whole', () => {
    expect(defaults(block({ environment: 'production', team: 'a' }))).toEqual({
      tagKeys: ['environment', 'team'],
      tagValues: { environment: 'production', team: 'a' },
    })
    expect(defaults()).toBeUndefined()
    expect(defaults(block())).toBeUndefined()
    // A value that is no map and no text says nothing, as before.
    expect(defaults(block(7))).toBeUndefined()
  })

  it('gives no key for such a map, and reads it part by part', () => {
    const pd = defaults(block(PRODUCTION))
    expect(pd).toMatchObject({ tagKeys: [], tagValues: {} })
    expect(inParts(pd)).toMatchObject({
      aws: {
        exact: worked({ kind: 'literal', value: 'production' }),
        unread: true,
        whyUnread: WHY,
      },
    })
  })

  it('reads the block of default tags where it is no list, as a `.tf.json` file can write it', () => {
    const pd = defaults({ default_tags: { tags: PRODUCTION } })
    expect(inParts(pd).aws?.exact).toMatchObject(
      worked({ kind: 'literal', value: 'production' }),
    )
    expect(defaults({ default_tags: { tags: { team: 'a' } } })).toEqual({
      tagKeys: ['team'],
      tagValues: { team: 'a' },
    })
  })

  it('works the value of the tag out where the map is written', () => {
    const tags = (value: string) =>
      inParts(
        defaults(block(`\${merge(var.extra, { environment = ${value} })}`)),
      ).aws
    expect(tags('var.env')?.exact).toMatchObject(
      worked({ kind: 'literal', value: 'production' }),
    )
    expect(tags('"${var.env}"')?.exact).toMatchObject(
      worked({ kind: 'literal', value: 'production' }),
    )
    expect(tags('var.stage')?.exact).toMatchObject(
      worked({
        kind: 'unresolved',
        because: 'var.stage has no value in the project',
      }),
    )
    // The key in another letter case too.
    expect(
      inParts(defaults(block('${merge(var.extra, { Environment = var.env })}')))
        .aws?.other,
    ).toMatchObject(worked({ kind: 'literal', value: 'production' }))
  })

  it('gives a resource the value of the tag as the block works it out', () => {
    const resource = { resource: { aws_db_instance: { d: [{}] } } }
    const environmentWith = (env: object) => {
      const root = {
        variable: { extra: [{}], env: [env] },
        provider: {
          aws: [block('${merge(var.extra, { environment = var.env })}')],
        },
      }
      const pd = providerDefaults([root], buildScope([root]))
      const own = { ...resource, variable: { env: [{ default: 'staging' }] } }
      return normalize(own, 'main.tf', raw, buildScope([own]), undefined, pd)[0]
        ?.environment
    }
    expect(environmentWith({ default: 'production' })).toEqual({
      kind: 'literal',
      value: 'production',
    })
    expect(environmentWith({})).toMatchObject({
      kind: 'unresolved',
      because: 'var.env has no value in the project',
    })
  })

  it('keeps the reading of each block by the name of its configuration, and none for a map that is known', () => {
    const pd = defaults(
      block(PRODUCTION),
      block(STAGING, 'other'),
      block({ environment: 'development' }, 'whole'),
      block(undefined, 'bare'),
    )
    expect(Object.keys(inParts(pd))).toEqual(['aws', 'aws.other'])
    expect(inParts(pd)).toMatchObject({
      aws: { exact: worked({ kind: 'literal', value: 'production' }) },
      'aws.other': { exact: worked({ kind: 'literal', value: 'staging' }) },
    })
    // The keys are those of the maps that are known, as before.
    expect(pd).toMatchObject({
      tagKeys: ['environment'],
      tagValues: { environment: 'development' },
    })
  })

  it('reads a map that is not read at all as a part that is not read', () => {
    expect(inParts(defaults(block('${var.extra}')))).toEqual({
      aws: {
        exact: undefined,
        other: undefined,
        more: false,
        unread: true,
        whyUnread: WHY,
      },
    })
  })

  describe('with two blocks of one name', () => {
    const TWO = {
      exact: undefined,
      other: undefined,
      more: false,
      unread: true,
      whyUnread: 'two blocks of this provider configuration write default tags',
    }

    it('reads neither where both have tags, and one is such a map', () => {
      const whole = block({ environment: 'development' })
      expect(inParts(defaults(whole, block(STAGING)))).toEqual({ aws: TWO })
      expect(inParts(defaults(block(STAGING), whole))).toEqual({ aws: TWO })
      expect(inParts(defaults(block(PRODUCTION), block(STAGING)))).toEqual({
        aws: TWO,
      })
      // The keys of the map that is known are kept, as before.
      expect(defaults(block(STAGING), whole)).toMatchObject({
        tagKeys: ['environment'],
        tagValues: { environment: 'development' },
      })
    })

    it('counts the blocks of each name for itself', () => {
      const pd = defaults(
        block(PRODUCTION),
        block(STAGING, 'other'),
        block({ team: 'a' }, 'other'),
      )
      expect(inParts(pd)).toMatchObject({
        aws: { exact: worked({ kind: 'literal', value: 'production' }) },
        'aws.other': TWO,
      })
    })

    it('reads the one map of a name beside a block without tags', () => {
      expect(
        inParts(defaults(block(undefined), block(STAGING))).aws?.exact,
      ).toMatchObject(worked({ kind: 'literal', value: 'staging' }))
      expect(
        inParts(defaults(block(PRODUCTION), block(undefined))).aws?.exact,
      ).toMatchObject(worked({ kind: 'literal', value: 'production' }))
    })

    it('counts a block that has the block of default tags, whatever is in it', () => {
      const empty = { default_tags: [{}] }
      for (const second of [empty, block(null), block({})])
        expect(inParts(defaults(block(STAGING), second))).toEqual({ aws: TWO })
      expect(inParts(defaults(empty, block(STAGING)))).toEqual({ aws: TWO })
      // Alone, such a block says nothing, as before.
      expect(defaults(empty)).toBeUndefined()
    })

    it('says labels for a Google provider', () => {
      const labels = (labels: unknown, alias?: string) => ({
        ...(alias !== undefined && { alias }),
        default_labels: [{ labels }],
      })
      const parsed = {
        variable: { extra: [{}] },
        provider: {
          google: [
            labels(STAGING),
            labels({ team: 'a' }),
            labels(STAGING, 'west'),
            labels({ team: 'a' }, 'west'),
          ],
        },
      }
      const pd = providerDefaults([parsed], buildScope([parsed]))
      const two = {
        ...TWO,
        whyUnread:
          'two blocks of this provider configuration write default labels',
      }
      // By the provider, also for a configuration with an alias.
      expect(inParts(pd)).toEqual({ google: two, 'google.west': two })
    })

    it('leaves two maps that are known as a whole as they were', () => {
      expect(
        defaults(
          block({ environment: 'development' }),
          block({ environment: 'production', team: 'a' }),
        ),
      ).toEqual({
        tagKeys: ['environment', 'team'],
        tagValues: { environment: 'production', team: 'a' },
      })
    })
  })

  describe('with the default tags in a dynamic block', () => {
    const made = (tags: unknown, alias?: string) => ({
      ...(alias !== undefined && { alias }),
      dynamic: { default_tags: [{ for_each: [1], content: [{ tags }] }] },
    })
    const unread = (whyUnread: string) => ({
      exact: undefined,
      other: undefined,
      more: false,
      unread: true,
      whyUnread,
    })
    const MADE = unread(
      'a dynamic block makes the default tags of this provider configuration',
    )
    const TWO = unread(
      'two blocks of this provider configuration write default tags',
    )

    it('reads them as a part that is not read, and gives no key', () => {
      const pd = defaults(made({ environment: 'production' }))
      expect(inParts(pd)).toEqual({ aws: MADE })
      expect(pd).toMatchObject({ tagKeys: [], tagValues: {} })
    })

    it('keeps that by the name of the configuration', () => {
      expect(
        inParts(
          defaults(block(PRODUCTION), made({ environment: 'staging' }, 'west')),
        ),
      ).toMatchObject({
        aws: { exact: worked({ kind: 'literal', value: 'production' }) },
        'aws.west': MADE,
      })
    })

    it('counts such a block as one that has default tags', () => {
      const dynamic = made({ environment: 'production' })
      expect(inParts(defaults(dynamic, block({ team: 'a' })))).toEqual({
        aws: TWO,
      })
      expect(inParts(defaults(block(STAGING), dynamic))).toEqual({ aws: TWO })
      expect(inParts(defaults(dynamic, block(undefined)))).toEqual({
        aws: MADE,
      })
      // Two such blocks of one name are two blocks.
      expect(inParts(defaults(dynamic, made({})))).toEqual({ aws: TWO })
    })

    it('takes a dynamic block of another name for no default tags', () => {
      const other = {
        dynamic: {
          assume_role: [{ for_each: [1], content: [{ role_arn: 'x' }] }],
        },
      }
      expect(defaults(other)).toBeUndefined()
      // Nor is it a block that is counted beside one that has them.
      expect(inParts(defaults(other, block(PRODUCTION)))).toMatchObject({
        aws: { exact: worked({ kind: 'literal', value: 'production' }) },
      })
      // The name of the labels of Google is no name of the tags of AWS.
      expect(
        defaults({
          dynamic: {
            default_labels: [{ for_each: [1], content: [{ labels: {} }] }],
          },
        }),
      ).toBeUndefined()
    })

    it('keeps the keys of a map that the same block writes', () => {
      const both = { ...made({ a: '1' }), ...block({ team: 'a' }) }
      const pd = defaults(both)
      expect(inParts(pd)).toEqual({ aws: MADE })
      expect(pd).toMatchObject({ tagKeys: ['team'], tagValues: { team: 'a' } })
      // Also where that map is not known as a whole.
      expect(inParts(defaults({ ...made({}), ...block(STAGING) }))).toEqual({
        aws: MADE,
      })
    })

    it('says labels for a Google provider', () => {
      const parsed = {
        provider: {
          google: [
            {
              alias: 'west',
              dynamic: {
                default_labels: [{ for_each: [1], content: [{ labels: {} }] }],
              },
            },
          ],
        },
      }
      const pd = providerDefaults([parsed], buildScope([parsed]))
      expect(inParts(pd)).toEqual({
        'google.west': unread(
          'a dynamic block makes the default labels of this provider configuration',
        ),
      })
    })
  })

  it('names the configurations of a folder', () => {
    const parsed = {
      provider: {
        aws: [block(), block(PRODUCTION, 'other')],
        google: [{ region: 'europe-west1' }],
      },
    }
    // Each file of the folder is read.
    const second = { provider: { aws: [block(), block(undefined, 'late')] } }
    expect(providerBlocks([parsed, second, {}])).toEqual([
      'aws',
      'aws.other',
      'google',
      'aws.late',
    ])
    expect(providerBlocks([{}])).toEqual([])
  })
})

describe('mergeProviderDefaults — nested-module inheritance', () => {
  it('returns the child when there is no parent', () => {
    const child = { tagKeys: ['Env'], tagValues: { Env: 'prod' } }
    expect(mergeProviderDefaults(undefined, child)).toEqual(child)
  })

  it('returns the parent when there is no child', () => {
    const parent = { tagKeys: ['Env'], tagValues: { Env: 'prod' } }
    // The parent itself: its instances share what was read in it.
    expect(mergeProviderDefaults(parent, undefined)).toBe(parent)
    expect(mergeProviderDefaults(parent, undefined, ['aws'])).toBe(parent)
  })

  it('returns undefined when neither declares defaults', () => {
    expect(mergeProviderDefaults(undefined, undefined)).toBeUndefined()
  })

  it('unions keys (both levels guarantee presence)', () => {
    const parent = { tagKeys: ['Env'], tagValues: { Env: 'prod' } }
    const child = { tagKeys: ['Team'], tagValues: { Team: 'infra' } }
    expect(mergeProviderDefaults(parent, child)).toEqual({
      tagKeys: ['Env', 'Team'],
      tagValues: { Env: 'prod', Team: 'infra' },
    })
  })

  it('the child value wins on a key conflict', () => {
    const parent = { tagKeys: ['Env'], tagValues: { Env: 'prod' } }
    const child = { tagKeys: ['Env'], tagValues: { Env: 'dev' } }
    expect(mergeProviderDefaults(parent, child)).toEqual({
      tagKeys: ['Env'],
      tagValues: { Env: 'dev' },
    })
  })

  describe('with maps that are read part by part', () => {
    const read = (why: string) => ({
      exact: undefined,
      other: undefined,
      more: false,
      unread: true,
      whyUnread: why,
    })
    const parts = (entries: Record<string, string>, keys: string[] = []) => ({
      tagKeys: keys,
      tagValues: Object.fromEntries(keys.map((k) => [k, 'x'])),
      readInParts: new Map(
        Object.entries(entries).map(([name, why]) => [name, read(why)]),
      ),
    })
    const names = (pd: ReturnType<typeof mergeProviderDefaults>) =>
      Object.fromEntries(
        [...(pd?.readInParts ?? [])].map(([name, r]) => [name, r.whyUnread]),
      )

    it('the module has those of the caller, and its own under their names', () => {
      const merged = mergeProviderDefaults(
        parts({ aws: 'caller', 'aws.west': 'caller west' }),
        parts({ aws: 'own', 'aws.east': 'own east' }),
        ['aws', 'aws.east'],
      )
      expect(names(merged)).toEqual({
        aws: 'own',
        'aws.west': 'caller west',
        'aws.east': 'own east',
      })
    })

    it('a block of the module with tags that are known, or with none, takes the reading of that name away', () => {
      const caller = parts({ aws: 'caller', 'aws.west': 'caller west' }, ['a'])
      // The module has a block `aws` and no default tags that say something.
      expect(names(mergeProviderDefaults(caller, undefined, ['aws']))).toEqual({
        'aws.west': 'caller west',
      })
      const whole = { tagKeys: ['b'], tagValues: { b: 'x' } }
      const merged = mergeProviderDefaults(caller, whole, ['aws'])
      expect(names(merged)).toEqual({ 'aws.west': 'caller west' })
      expect(merged?.tagKeys).toEqual(['a', 'b'])
      // A block of another name takes nothing away.
      expect(
        names(mergeProviderDefaults(caller, undefined, ['aws.other'])),
      ).toEqual({ aws: 'caller', 'aws.west': 'caller west' })
    })

    it('is nothing where nothing is left', () => {
      expect(
        mergeProviderDefaults(parts({ aws: 'caller' }), undefined, ['aws']),
      ).toBeUndefined()
      expect(
        mergeProviderDefaults(parts({ aws: 'caller' }, ['a']), undefined, [
          'aws',
        ]),
      ).toEqual({ tagKeys: ['a'], tagValues: { a: 'x' } })
    })

    it('the configurations that the call gives the module have the readings of the caller', () => {
      const caller = parts({ aws: 'default', 'aws.west': 'west' }, ['a'])
      const given = (providers: unknown, pd = caller) =>
        names(givenProviderDefaults(pd, caller, providers))
      // No `providers`: as it is.
      expect(given(undefined)).toEqual({ aws: 'default', 'aws.west': 'west' })
      expect(givenProviderDefaults(caller, caller, undefined)).toBe(caller)
      // The default one of the module is another one of the caller.
      expect(given({ aws: '${aws.west}' })).toEqual({
        aws: 'west',
        'aws.west': 'west',
      })
      // A name of the module's own.
      expect(given({ 'aws.replica': 'aws.west' })).toEqual({
        aws: 'default',
        'aws.west': 'west',
        'aws.replica': 'west',
      })
      // One of the caller that is not read in parts: none for that name.
      expect(given({ aws: 'aws.whole' })).toEqual({ 'aws.west': 'west' })
      // What is no reference says nothing.
      expect(given({ aws: 7 })).toEqual({ aws: 'default', 'aws.west': 'west' })
      // The keys are kept.
      expect(
        givenProviderDefaults(caller, caller, { aws: 'aws.whole' })?.tagKeys,
      ).toEqual(['a'])
      // The reading is the caller's, not one that the module had of that name.
      const own = parts({ aws: 'own' })
      expect(names(givenProviderDefaults(own, caller, { aws: 'aws' }))).toEqual(
        { aws: 'default' },
      )
      expect(
        givenProviderDefaults(own, undefined, { aws: 'aws' }),
      ).toBeUndefined()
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
