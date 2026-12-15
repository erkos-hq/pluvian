import { describe, expect, it } from 'vitest'
import { rule, RuleBuilder } from './rule'
import {
  Acl,
  Approver,
  AwsAttribute,
  AwsResource,
  Block,
  Effect,
  Environment,
  Port,
  Provisioner,
  Tag,
} from '../vocabulary'

// jiti strips a spec's types without checking them, so what an editor marks as
// an error (a misspelled enum member, most of all) reaches the builder.

type Method = Exclude<keyof RuleBuilder, 'validate'>

/**
 * A correct call of each method, with two values for a list. A new method of the
 * builder does not compile until it is here, and then every test below runs on
 * each of its arguments.
 */
const CALLS: {
  readonly [M in Method]: Required<Parameters<RuleBuilder[M]>>
} = {
  resource: [AwsResource.S3Bucket, AwsResource.DbInstance],
  allResources: [],
  id: ['a-rule'],
  environment: [Environment.Production],
  providerAlias: ['dr'],
  region: ['eu-west-1', 'eu-central-1'],
  onViolation: [Effect.Warn],
  approvers: [Approver.SRE, Approver.FinOps],
  message: ['m'],
  rationale: ['why'],
  couldNotEvaluateWhenLeftOut: ['the default changed'],
  denyIngress: [Port.SSH, Port.RDP],
  denyEgress: [Port.SSH, Port.RDP],
  mustHaveTags: [Tag.Team, Tag.Environment],
  mustBeTrue: [AwsAttribute.StorageEncrypted, AwsAttribute.Encrypted],
  mustBeFalse: [AwsAttribute.PubliclyAccessible, AwsAttribute.Encrypted],
  mustBeSet: [AwsAttribute.KmsKeyId, AwsAttribute.Encrypted],
  denyWhenTrue: [AwsAttribute.PubliclyAccessible, AwsAttribute.Encrypted],
  denyAcl: [Acl.PublicRead, Acl.PublicReadWrite],
  mustEqual: [AwsAttribute.Protocol, 'HTTPS'],
  mustBeAtLeast: [AwsAttribute.BackupRetentionPeriod, 7],
  mustBeAtMost: [AwsAttribute.MaxPasswordAge, 90],
  denyIamWildcard: [],
  denyPublicPrincipal: [],
  requireSslOnlyPolicy: [],
  listContains: [AwsAttribute.PublicAccessCidrs, '0.0.0.0/0', '::/0'],
  listMustInclude: [AwsAttribute.EnabledClusterLogTypes, 'api', 'audit'],
  denyValue: [AwsAttribute.Protocol, 'HTTP', 'TCP'],
  mustBeOneOf: [AwsAttribute.Protocol, 'HTTPS', 'TLS'],
  denyPlaintextListener: [],
  denyPrivilegedContainers: [],
  denyPlaintextEnvSecrets: [],
  denyLiteral: [AwsAttribute.Password, AwsAttribute.MasterPassword],
  mustHaveAssociated: [AwsResource.S3BucketVersioning, AwsAttribute.Bucket],
  denyIfAssociated: [AwsResource.S3BucketVersioning, AwsAttribute.Bucket],
  mustHaveBlock: [Block.Logging],
  denyBlockPresence: [Block.RemoteAccess],
  denyIgnoreChanges: ['tags', 'engine'],
  denyProvisioner: [Provisioner.LocalExec, Provisioner.RemoteExec],
  denyInsensitiveSecretOutput: ['aws_db_instance.password', 'a_b.secret'],
  denyInsensitiveVariable: [],
  denyPlaintextLocalSecret: [],
  requireExactTerraformVersion: [],
  denyFloatingProviderVersion: ['aws', 'google'],
  requireEncryptedBackend: [],
  denyLocalBackend: [],
  denyPlaintextConnectionSecret: [],
  denyFloatingModuleVersion: [],
  denyNonApprovedRegion: ['eu-west-1', 'eu-central-1'],
  requireResource: [AwsResource.AccessAnalyzer],
  denyIfReachable: [AwsResource.InternetGateway, 'forward'],
  denyIfSharedWith: [AwsResource.SecurityGroup, AwsResource.Lb],
  denyIfReachableAttr: [AwsResource.KmsKey, AwsAttribute.KeyManager, 'AWS', 7],
}

const METHODS = Object.keys(CALLS) as Method[]

/** The problems of a rule that is complete, plus this call, as untyped code. */
const problemsOf = (method: Method, args: readonly unknown[]): string[] => {
  const b = rule()
    .resource(AwsResource.DbInstance)
    .message('m')
    .mustEqual(AwsAttribute.Protocol, 'HTTPS')
  const untyped = b as unknown as Record<
    Method,
    (...args: readonly unknown[]) => unknown
  >
  untyped[method](...args)
  const r = b.validate(0)
  return r.ok ? [] : r.error.map((e) => e.problem)
}

/** The word for one of them, for a method that needs at least one value. */
const ONE: Partial<Record<Method, string>> = {
  region: 'region',
  denyIngress: 'port',
  denyEgress: 'port',
  mustHaveTags: 'tag',
  mustBeTrue: 'attribute',
  mustBeFalse: 'attribute',
  mustBeSet: 'attribute',
  denyWhenTrue: 'attribute',
  denyAcl: 'ACL',
  listContains: 'value',
  listMustInclude: 'value',
  denyValue: 'value',
  mustBeOneOf: 'value',
  denyLiteral: 'attribute',
  denyIgnoreChanges: 'attribute',
  denyProvisioner: 'name',
  denyInsensitiveSecretOutput: 'attribute',
  denyFloatingProviderVersion: 'name',
  denyNonApprovedRegion: 'region',
  denyIfReachableAttr: 'value',
}

const LISTS = [...Object.keys(ONE), 'resource', 'approvers']

// Text that is compared or printed as it is. Other text has to be a name.
const FREE: Partial<Record<Method, number>> = {
  message: 1,
  rationale: 1,
  couldNotEvaluateWhenLeftOut: 1,
  mustEqual: 2,
  listContains: 2,
  listMustInclude: 2,
  denyValue: 2,
  mustBeOneOf: 2,
}

const MISSPELLED = 'Is an enum member misspelled, or no longer there?'

describe('the arguments of every method of the builder', () => {
  it.each(METHODS)('.%s() takes a correct call', (method) => {
    expect(problemsOf(method, CALLS[method])).toEqual([])
  })

  const POSITIONS = METHODS.flatMap((method) =>
    CALLS[method].map((good: unknown, at) => {
      const nth = at + 1
      const what =
        method === 'onViolation'
          ? 'one of "block", "warn", "require_approval"'
          : method === 'denyIfReachable' && nth === 2
            ? 'one of "forward", "reverse", "both"'
            : method === 'denyIfReachableAttr' && nth > 2
              ? 'text or a number'
              : method === 'denyFloatingProviderVersion'
                ? 'a name as in required_providers, such as "aws"'
                : typeof good === 'number'
                  ? 'a number'
                  : nth >= (FREE[method] ?? Infinity)
                    ? 'text'
                    : 'a name'
      return { method, nth, good, what }
    }),
  )

  // Two messages are older, and say what is missing.
  const own = (method: Method, value: unknown): string | undefined =>
    method === 'couldNotEvaluateWhenLeftOut'
      ? '.couldNotEvaluateWhenLeftOut() needs a reason'
      : method === 'message' && !value
        ? 'missing .message()'
        : undefined

  const refuses = (
    { method, nth }: { method: Method; nth: number },
    value: unknown,
    problem: string,
  ) => {
    const args: unknown[] = [...CALLS[method]]
    args[nth - 1] = value
    expect(problemsOf(method, args)).toEqual([
      own(method, value) ?? `.${method}(): argument ${nth} ${problem}`,
    ])
  }

  // `denyIfReachable` has the one argument that may be left out.
  it.each(
    POSITIONS.filter((p) => !(p.method === 'denyIfReachable' && p.nth === 2)),
  )('.$method() refuses undefined for argument $nth', (p) => {
    refuses(p, undefined, `is undefined. ${MISSPELLED}`)
  })

  it.each(POSITIONS)(
    '.$method() refuses any other type for argument $nth',
    (p) => {
      const wrong: [unknown, string][] = [
        [null, 'null'],
        [true, 'true'],
        [[p.good], 'a list'],
        [{ good: p.good }, 'an object'],
        [NaN, 'NaN'],
        [() => p.good, 'a function'],
      ]
      if (p.what === 'a number') wrong.push(['22', '"22"'])
      else if (p.what !== 'text or a number') wrong.push([5, '5'])
      for (const [value, got] of wrong)
        refuses(p, value, `must be ${p.what} (got ${got})`)
    },
  )

  it.each(POSITIONS.filter((p) => p.what.startsWith('a name')))(
    '.$method() refuses text that cannot be a name for argument $nth',
    (p) => {
      refuses(p, '', `must be ${p.what} (got "")`)
      // The word is as good as another in an id of one's own.
      if (p.method !== 'id')
        refuses(
          p,
          'undefined',
          `must be ${p.what} (got "undefined"). ${MISSPELLED}`,
        )
    },
  )

  it.each(METHODS.filter((m) => !LISTS.includes(m)))(
    '.%s() refuses an argument it does not have',
    (method) => {
      const n = CALLS[method].length
      const takes = ['no arguments', '1 argument'][n] ?? `${n} arguments`
      for (const extra of ['more', undefined])
        expect(problemsOf(method, [...CALLS[method], extra])).toEqual([
          `.${method}() takes ${takes} (got ${n + 1})`,
        ])
    },
  )
})

describe('a method that takes a list', () => {
  it.each(Object.entries(ONE) as [Method, string][])(
    '.%s() needs at least one %s',
    (method, one) => {
      // `CALLS` has two values for a list.
      expect(problemsOf(method, CALLS[method].slice(0, -2))).toEqual([
        `.${method}() needs at least one ${one}`,
      ])
    },
  )

  it('.resource() with nothing is a missing target', () => {
    expect(problemsOf('resource', [])).toEqual([
      'missing .resource() or .allResources()',
    ])
  })

  it('.approvers() with nothing is the same as none', () => {
    expect(problemsOf('approvers', [])).toEqual([])
  })
})

describe('a name put together from the vocabulary', () => {
  it.each([
    'aws_db_instance.undefined',
    'undefined.password',
    'aws_undefined',
    'undefined_enabled',
    'org:undefined',
  ])('%s is refused: a member of it is undefined', (name) => {
    expect(problemsOf('denyInsensitiveSecretOutput', [name])).toEqual([
      `.denyInsensitiveSecretOutput(): argument 1 must be a name (got "${name}"). ${MISSPELLED}`,
    ])
  })

  it('a word that only contains it is another word', () => {
    expect(problemsOf('mustHaveTags', ['undefinedness'])).toEqual([])
  })

  it('an id may have the word in it', () => {
    expect(problemsOf('id', ['no-undefined-tags'])).toEqual([])
  })

  it('a compared value is taken as it is', () => {
    expect(
      problemsOf('denyValue', [AwsAttribute.Protocol, '', 'undefined']),
    ).toEqual([])
  })
})

describe('a few texts only', () => {
  it('an effect the engine does not have is refused', () => {
    expect(problemsOf('onViolation', ['blokc'])).toEqual([
      '.onViolation(): argument 1 must be one of "block", "warn", "require_approval" (got "blokc")',
    ])
  })

  it('so is a direction', () => {
    expect(
      problemsOf('denyIfReachable', [AwsResource.InternetGateway, 'bothh']),
    ).toEqual([
      '.denyIfReachable(): argument 2 must be one of "forward", "reverse", "both" (got "bothh")',
    ])
  })

  it('a direction may be left out', () => {
    expect(
      problemsOf('denyIfReachable', [AwsResource.InternetGateway]),
    ).toEqual([])
  })

  // A spec may name what pluvian does not know: a new resource type, its own tag.
  it('any other text is taken as it is', () => {
    expect(problemsOf('resource', ['aws_brand_new'])).toEqual([])
    expect(problemsOf('environment', ['qa'])).toEqual([])
    expect(problemsOf('approvers', ['data-office'])).toEqual([])
    expect(problemsOf('denyWhenTrue', ['brand_new'])).toEqual([])
  })
})

describe('the problems of a rule', () => {
  it('are reported together, each with its method and argument', () => {
    const undefinedMember = (AwsAttribute as Record<string, string>)
      .Pasword as AwsAttribute
    const r = rule()
      .id('no-secrets')
      .resource(AwsResource.DbInstance)
      .environment(undefined as unknown as Environment)
      .denyLiteral(AwsAttribute.Password, undefinedMember)
      .mustBeAtLeast(undefinedMember, '7' as unknown as number)
      .validate(4)
    expect(r).toEqual({
      ok: false,
      error: [
        'missing .message()',
        `.environment(): argument 1 is undefined. ${MISSPELLED}`,
        `.denyLiteral(): argument 2 is undefined. ${MISSPELLED}`,
        `.mustBeAtLeast(): argument 1 is undefined. ${MISSPELLED}`,
        '.mustBeAtLeast(): argument 2 must be a number (got "7")',
      ].map((problem) => ({ ruleIndex: 4, ruleId: 'no-secrets', problem })),
    })
  })

  it('name no id where the rule has none, or not a valid one', () => {
    for (const id of [undefined, 'Not Valid']) {
      const b = rule()
      if (id !== undefined) b.id(id)
      const r = b.validate(0)
      expect(r.ok).toBe(false)
      if (!r.ok)
        expect(r.error.map((e) => e.ruleId)).toEqual(
          r.error.map(() => undefined),
        )
    }
  })
})
