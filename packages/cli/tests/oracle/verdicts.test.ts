import { describe, expect, it } from 'vitest'
import { UNKNOWN, sentinel, type Value } from '../../scripts/oracle/classify'
import {
  associationLinks,
  associationVerdict,
  identifiedBy,
  literalVerdict,
  valueVerdict,
  type Parent,
} from '../../scripts/oracle/verdicts'
import { isWide, rangeOf } from '../../src/engine/ranges'
import type { Condition } from '../../src/spec/rule'
import {
  AwsAttribute,
  AwsResource,
  Cidr,
  Port,
  Tag,
} from '../../src/vocabulary'

const ssh: Condition = {
  kind: 'denyIngress',
  ports: [Port.SSH],
  from: [Cidr.Internet, Cidr.InternetV6],
}
const sg = (...ingress: unknown[]) => ({ ingress })
const rule = (over: Record<string, unknown> = {}) => ({
  from_port: 22,
  to_port: 22,
  protocol: 'tcp',
  cidr_blocks: ['0.0.0.0/0'],
  ipv6_cidr_blocks: null,
  ...over,
})
const SG: string = AwsResource.SecurityGroup

describe('denyIngress on an aws_security_group', () => {
  it('flags the port open to the internet, over IPv4 or IPv6', () => {
    expect(valueVerdict(ssh, SG, sg(rule()))).toBe('V')
    expect(
      valueVerdict(
        ssh,
        SG,
        sg(rule({ cidr_blocks: [], ipv6_cidr_blocks: ['::0/0'] })),
      ),
    ).toBe('V')
  })

  it('passes another port, another source, a rule without ports, no rule', () => {
    expect(
      valueVerdict(ssh, SG, sg(rule({ from_port: 80, to_port: 80 }))),
    ).toBe('P')
    expect(
      valueVerdict(ssh, SG, sg(rule({ cidr_blocks: ['10.0.0.0/8'] }))),
    ).toBe('P')
    expect(valueVerdict(ssh, SG, sg(rule({ protocol: 'ICMP' })))).toBe('P')
    expect(valueVerdict(ssh, SG, { ingress: [] })).toBe('P')
    expect(valueVerdict(ssh, SG, { ingress: null })).toBe('P')
  })

  it('reads all traffic as every port, by name or number', () => {
    for (const protocol of ['-1', 'all', 'ALL'])
      expect(
        valueVerdict(ssh, SG, sg(rule({ protocol, from_port: 0, to_port: 0 }))),
      ).toBe('V')
    expect(
      valueVerdict(
        ssh,
        SG,
        sg(rule({ protocol: '6', from_port: 0, to_port: 0 })),
      ),
    ).toBe('P')
  })

  it('cannot tell when a value that decides is unknown', () => {
    expect(valueVerdict(ssh, SG, sg(rule({ cidr_blocks: UNKNOWN })))).toBe('C')
    expect(valueVerdict(ssh, SG, sg(rule({ cidr_blocks: [UNKNOWN] })))).toBe(
      'C',
    )
    expect(valueVerdict(ssh, SG, sg(rule({ from_port: UNKNOWN })))).toBe('C')
    expect(valueVerdict(ssh, SG, { ingress: UNKNOWN })).toBe('C')
    // Another port, but the protocol may be all traffic.
    expect(
      valueVerdict(
        ssh,
        SG,
        sg(rule({ protocol: UNKNOWN, from_port: 80, to_port: 80 })),
      ),
    ).toBe('C')
  })

  it('needs no unknown that cannot open the port', () => {
    expect(
      valueVerdict(
        ssh,
        SG,
        sg(rule({ from_port: 80, to_port: 80, cidr_blocks: UNKNOWN })),
      ),
    ).toBe('P')
    expect(
      valueVerdict(
        ssh,
        SG,
        sg(rule({ protocol: 'icmp', cidr_blocks: UNKNOWN })),
      ),
    ).toBe('P')
  })

  it('lets one open rule decide over an unknown one', () => {
    expect(
      valueVerdict(ssh, SG, sg(rule({ cidr_blocks: UNKNOWN }), rule())),
    ).toBe('V')
  })

  it('is not read on a resource type the oracle does not know', () => {
    expect(valueVerdict(ssh, AwsResource.NetworkAcl, sg(rule()))).toBe('?')
  })
})

describe('the internet for denyIngress', () => {
  const v4 = (cidr: string, c: Condition = ssh) =>
    valueVerdict(c, SG, sg(rule({ cidr_blocks: [cidr] })))
  const v6 = (cidr: string, c: Condition = ssh) =>
    valueVerdict(c, SG, sg(rule({ cidr_blocks: [], ipv6_cidr_blocks: [cidr] })))

  it('is a source with more public addresses than a /8 of IPv4', () => {
    for (const cidr of [
      '0.0.0.0/0',
      '0.0.0.0/1',
      '128.0.0.0/1',
      '8.0.0.0/5',
      '8.0.0.0/7',
      '0.0.0.0/5',
      '100.0.0.0/7',
      // A length with zeros before it is the same number.
      '0.0.0.0/00',
      '0.0.0.0/0000',
    ])
      expect([cidr, v4(cidr)]).toEqual([cidr, 'V'])
    for (const cidr of [
      '17.0.0.0/8',
      '203.0.113.0/24',
      '10.0.0.0/8',
      '10.0.0.0/7',
      '126.0.0.0/7',
      '224.0.0.0/3',
      '0.0.0.0',
      '/0',
      '0.0.0.0/33',
      '0.0.0.0/033',
      '256.0.0.0/1',
      '0.256.0.0/1',
      '0000.0.0.0/0',
      // 10.0.0.0/7, written by an address inside it.
      '11.0.0.0/7',
      '0.0.0.0/0/5',
      '0.0.0.0/',
      // The length is digits and no more.
      '0.0.0.0/+0',
      '0.0.0.0/ 0',
      '0.0.0.0/0 ',
      '0.0.0.0/0.0',
      // A /8, whatever the zeros before the 8.
      '10.0.0.0/0008',
      '16.0.0.0/0008',
    ])
      expect([cidr, v4(cidr)]).toEqual([cidr, 'P'])
  })

  it('is a source with more public addresses than a /16 of IPv6', () => {
    for (const cidr of [
      '::/0',
      '0:0:0:0:0:0:0:0/0',
      '2000::/3',
      '::/1',
      '2a00::/12',
      '3ffe::/15',
      // Two /16, the least that is wide.
      '2000::/15',
      // A plan can hold capital letters.
      '2A00::/12',
      '2000::/003',
    ])
      expect([cidr, v6(cidr)]).toEqual([cidr, 'V'])
    for (const cidr of [
      '2a00::/16',
      '2001:db8::/32',
      '8000::/1',
      'fc00::/7',
      '1ffe::/15',
      '::',
      '::/129',
      '2000:zz::/3',
      '2000::/3/3',
    ])
      expect([cidr, v6(cidr)]).toEqual([cidr, 'P'])
  })

  // The engine takes a text with a colon that ends in `/0` for `::/0`, as it
  // did up to 2.8.1 (`evaluate.widesources.test.ts`). The oracle reads what a
  // plan holds, and no provider lets such a text into one.
  it('is not a text that no plan can hold, though the engine reports it', () => {
    for (const cidr of ['[::]/0', ' ::/0', 'x:y/0', '::x/0', ':1/0'])
      expect([cidr, v6(cidr)]).toEqual([cidr, 'P'])
  })

  it('is of a family that the rule names', () => {
    const only = (from: Cidr): Condition => ({ ...ssh, from: [from] })
    expect(v6('2000::/3', only(Cidr.Internet))).toBe('P')
    expect(v4('0.0.0.0/1', only(Cidr.Internet))).toBe('V')
    expect(v4('0.0.0.0/1', only(Cidr.InternetV6))).toBe('P')
    expect(v6('2000::/3', only(Cidr.InternetV6))).toBe('V')
  })

  it('is what the engine takes for it, counted in another way', () => {
    // The oracle counts by the first number of the address, the engine with
    // ranges (`src/engine/ranges.ts`). Every network down to a /10 of IPv4 and
    // a /15 of IPv6, each with the address that follows its first one.
    const differ: string[] = []
    const compare = (cidr: string, verdict: string) => {
      const range = rangeOf(cidr)
      if (!range || (verdict === 'V') !== isWide([range])) differ.push(cidr)
    }
    for (let length = 0; length <= 10; length++)
      for (let n = 0; n < 2 ** length; n++) {
        const first = n * 2 ** (32 - length)
        for (const at of [first, first + 1]) {
          const cidr = `${Math.floor(at / 2 ** 24)}.${Math.floor(at / 2 ** 16) % 256}.${Math.floor(at / 256) % 256}.${at % 256}/${length}`
          compare(cidr, v4(cidr))
        }
      }
    for (let length = 0; length <= 15; length++)
      for (let n = 0; n < 2 ** length; n++) {
        const group = (n * 2 ** (16 - length)).toString(16)
        for (const cidr of [`${group}::/${length}`, `${group}::1/${length}`])
          compare(cidr, v6(cidr))
      }
    expect(differ).toEqual([])
  })
})

describe('denyIngress on an aws_security_group_rule', () => {
  const R: string = AwsResource.SecurityGroupRule
  it('reads the rule itself, ingress only', () => {
    expect(valueVerdict(ssh, R, { type: 'ingress', ...rule() })).toBe('V')
    expect(valueVerdict(ssh, R, { type: 'egress', ...rule() })).toBe('P')
    expect(valueVerdict(ssh, R, { type: UNKNOWN, ...rule() })).toBe('C')
    expect(
      valueVerdict(ssh, R, {
        type: UNKNOWN,
        ...rule({ from_port: 80, to_port: 80 }),
      }),
    ).toBe('P')
  })
})

describe('boolean and number conditions', () => {
  const enc: Condition = {
    kind: 'mustBeTrue',
    attrs: [AwsAttribute.StorageEncrypted],
  }
  const pub: Condition = {
    kind: 'denyWhenTrue',
    attrs: [AwsAttribute.PubliclyAccessible],
  }
  const ret: Extract<Condition, { kind: 'mustBeAtLeast' }> = {
    kind: 'mustBeAtLeast',
    attr: AwsAttribute.BackupRetentionPeriod,
    min: 7,
  }
  const db: string = AwsResource.DbInstance

  it('mustBeTrue: true passes, false or left out violates', () => {
    expect(valueVerdict(enc, db, { storage_encrypted: true })).toBe('P')
    expect(valueVerdict(enc, db, { storage_encrypted: false })).toBe('V')
    expect(valueVerdict(enc, db, { storage_encrypted: null })).toBe('V')
    expect(valueVerdict(enc, db, { storage_encrypted: UNKNOWN })).toBe('C')
  })

  // The oracle models no provider's defaults.
  it('denyWhenTrue: true violates, false passes, left out is not read', () => {
    expect(valueVerdict(pub, db, { publicly_accessible: true })).toBe('V')
    expect(valueVerdict(pub, db, { publicly_accessible: false })).toBe('P')
    expect(valueVerdict(pub, db, {})).toBe('?')
    expect(valueVerdict(pub, db, { publicly_accessible: null })).toBe('?')
    expect(valueVerdict(pub, db, { publicly_accessible: UNKNOWN })).toBe('C')
  })

  // A block left out is an empty list in the plan: the value is left out too.
  it('reads a value in a block left out as left out', () => {
    const pip: Condition = {
      kind: 'denyWhenTrue',
      attrs: [AwsAttribute.AssignPublicIp],
    }
    const svc: string = AwsResource.EcsService
    const at = (networkConfiguration: Value) => ({
      network_configuration: networkConfiguration,
    })
    expect(valueVerdict(pip, svc, at([]))).toBe('?')
    expect(valueVerdict(pip, svc, at([{ assign_public_ip: false }]))).toBe('P')
    expect(valueVerdict(pip, svc, at([{ assign_public_ip: true }]))).toBe('V')
    expect(valueVerdict({ ...pip, kind: 'mustBeTrue' }, svc, at([]))).toBe('V')
    // No number of the vocabulary sits in a block: the path is what is read.
    const least: Condition = {
      kind: 'mustBeAtLeast',
      attr: AwsAttribute.AssignPublicIp,
      min: 1,
    }
    expect(valueVerdict(least, svc, at([]))).toBe('V')
  })

  it('mustBeAtLeast: below or left out violates, unless the rule says otherwise', () => {
    expect(valueVerdict(ret, db, { backup_retention_period: 7 })).toBe('P')
    expect(valueVerdict(ret, db, { backup_retention_period: 6 })).toBe('V')
    expect(valueVerdict(ret, db, { backup_retention_period: null })).toBe('V')
    expect(
      valueVerdict({ ...ret, leftOutReason: 'r' }, db, {
        backup_retention_period: null,
      }),
    ).toBe('C')
    expect(valueVerdict(ret, db, { backup_retention_period: UNKNOWN })).toBe(
      'C',
    )
  })

  it('reads no other condition', () => {
    expect(
      valueVerdict({ kind: 'mustHaveTags', tags: [Tag.Environment] }, db, {
        tags: {},
      }),
    ).toBe('?')
  })
})

describe('literalVerdict — denyLiteral, from the two sentinel runs', () => {
  const s = sentinel
  it('pairs the leaves of both runs', () => {
    expect(
      literalVerdict(
        ['password'],
        { password: 'S3cret' },
        { password: 'S3cret' },
      ),
    ).toBe('V')
    expect(
      literalVerdict(
        ['password'],
        { password: s(1, 1) },
        { password: s(2, 1) },
      ),
    ).toBe('P')
    expect(
      literalVerdict(
        ['password'],
        { password: `x${s(1, 1)}` },
        { password: `x${s(2, 1)}` },
      ),
    ).toBe('C')
    expect(literalVerdict(['password'], {}, {})).toBe('P')
  })

  it('reads every block on the path, and every attribute of the rule', () => {
    const one = { user: [{ password: s(1, 1) }, { password: 'a' }] }
    const two = { user: [{ password: s(2, 1) }, { password: 'a' }] }
    expect(literalVerdict(['user.password'], one, two)).toBe('V')
    expect(
      literalVerdict(
        ['password', 'master'],
        { password: s(1, 1), master: 'x' },
        { password: s(2, 1), master: 'x' },
      ),
    ).toBe('V')
  })

  it('takes a leaf only one run has as mixed: an input decided its shape', () => {
    expect(
      literalVerdict(
        ['user.password'],
        { user: [{ password: s(1, 1) }] },
        { user: [] },
      ),
    ).toBe('C')
  })

  it('cannot tell a bool given from outside from the text "true" written in the file', () => {
    expect(
      literalVerdict(
        ['password'],
        { password: 'true' },
        { password: 'true' },
        true,
      ),
    ).toBe('?')
    expect(
      literalVerdict(['password'], { password: 'true' }, { password: 'true' }),
    ).toBe('V')
  })

  it('cannot tell when a run did not know the value', () => {
    expect(
      literalVerdict(['password'], { password: UNKNOWN }, { password: 'a' }),
    ).toBe('?')
  })
})

// What a child's `via` value names, in one world: the cloud's reading, not
// the engine's. A name the parent's block writes, an ID the provider makes.
describe('identifiedBy', () => {
  it('knows the attributes each association names on its parent', () => {
    expect(
      identifiedBy(
        AwsResource.IamUser,
        AwsResource.IamUserPolicy,
        AwsAttribute.User,
      ),
    ).toEqual(['name', 'id'])
    expect(
      identifiedBy(
        AwsResource.S3Bucket,
        AwsResource.S3BucketServerSideEncryptionConfiguration,
        AwsAttribute.Bucket,
      ),
    ).toEqual([AwsAttribute.Bucket, 'id'])
    // A load balancer's ID is its ARN.
    expect(
      identifiedBy(
        AwsResource.Lb,
        AwsResource.Wafv2WebAclAssociation,
        AwsAttribute.ResourceArn,
      ),
    ).toEqual(['arn', 'id'])
  })

  it('knows no other', () => {
    expect(
      identifiedBy(
        AwsResource.IamUser,
        AwsResource.IamUserPolicy,
        AwsAttribute.Role,
      ),
    ).toBe(undefined)
    // An instance's ID is not its ARN.
    expect(
      identifiedBy(
        AwsResource.Instance,
        AwsResource.Wafv2WebAclAssociation,
        AwsAttribute.ResourceArn,
      ),
    ).toBe(undefined)
  })
})

describe('associationLinks — one world', () => {
  const s = sentinel
  const INPUT = s(1, 1)
  const fromInput = (text: string) => text.includes(INPUT)
  const attrs = ['name', 'id']
  const user = (name: Value, sets: string[] = ['name']): Parent => ({
    value: { name, id: UNKNOWN },
    sets: new Set(sets),
    attrs,
  })
  const links = (
    parents: Record<string, Parent>,
    children: Value[],
  ): Record<string, string> =>
    Object.fromEntries(
      associationLinks(
        new Map(Object.entries(parents)),
        children,
        AwsAttribute.User,
        fromInput,
      ),
    )

  it('links the one parent a child names, and no other', () => {
    expect(links({ a: user('a'), b: user('b') }, [{ user: 'a' }])).toEqual({
      a: 'linked',
      b: 'not',
    })
  })

  it('links by an ID the provider makes, through its sentinel', () => {
    const id = `${s(1, 4)}/0`
    expect(
      links(
        {
          'b[0]': { value: { id }, sets: new Set(), attrs },
          'b[1]': { value: { id: `${s(1, 4)}/1` }, sets: new Set(), attrs },
        },
        [{ user: id }],
      ),
    ).toEqual({ 'b[0]': 'linked', 'b[1]': 'not' })
  })

  it('links nothing without a child, or with one that names none', () => {
    expect(links({ a: user('a') }, [])).toEqual({ a: 'not' })
    expect(links({ a: user('a') }, [{ user: null }, { user: 'z' }])).toEqual({
      a: 'not',
    })
  })

  // A value the provider makes may be a name: a login profile's ID is
  // its user's name.
  it('cannot tell which parent a value the provider makes names', () => {
    for (const made of [s(1, 7), `${s(1, 7)}/0`, `x-${s(1, 7)}`])
      expect(links({ a: user('a'), b: user('b') }, [{ user: made }])).toEqual({
        a: '?',
        b: '?',
      })
  })

  // AWS does not tell IAM names apart by case.
  it('cannot tell a name that differs from a parent’s only in case', () => {
    expect(
      links({ a: user('Alice'), b: user('bob') }, [{ user: 'alice' }]),
    ).toEqual({ a: '?', b: 'not' })
  })

  it('cannot tell which of two parents of one name', () => {
    expect(links({ a: user('x'), b: user('x') }, [{ user: 'x' }])).toEqual({
      a: '?',
      b: '?',
    })
  })

  // What the user gives can name any parent: the engine cannot know.
  it('may link any parent to a name given from outside', () => {
    expect(links({ a: user('a'), b: user('b') }, [{ user: INPUT }])).toEqual({
      a: 'maybe',
      b: 'maybe',
    })
    expect(links({ a: user(INPUT), b: user('b') }, [{ user: 'b' }])).toEqual({
      a: 'maybe',
      b: 'linked',
    })
  })

  it('links the parent that has the same input as its name', () => {
    expect(links({ a: user(INPUT), b: user('b') }, [{ user: INPUT }])).toEqual({
      a: 'linked',
      b: 'maybe',
    })
  })

  // A name the provider makes (a bucket with none given) is never a text
  // written in the files; one the block sets from an unknown may be.
  it('cannot tell for a name its block sets but OpenTofu does not know', () => {
    expect(
      links({ a: user(UNKNOWN), b: user(UNKNOWN, []) }, [{ user: 'b' }]),
    ).toEqual({ a: '?', b: 'not' })
  })

  it('cannot tell a child it cannot read', () => {
    expect(links({ a: user('a') }, [{ user: UNKNOWN }])).toEqual({ a: '?' })
    expect(links({ a: user('a') }, [{ user: ['a'] }])).toEqual({ a: '?' })
  })

  it('takes a link over a child it cannot read, and that over an input', () => {
    expect(links({ a: user('a') }, [{ user: UNKNOWN }, { user: 'a' }])).toEqual(
      { a: 'linked' },
    )
    expect(
      links({ a: user('a') }, [{ user: INPUT }, { user: UNKNOWN }]),
    ).toEqual({ a: '?' })
  })
})

describe('associationVerdict', () => {
  it('reads a link as each condition means it', () => {
    const deny = (l: Parameters<typeof associationVerdict>[1]) =>
      associationVerdict('denyIfAssociated', l)
    const must = (l: Parameters<typeof associationVerdict>[1]) =>
      associationVerdict('mustHaveAssociated', l)
    expect([deny('linked'), deny('maybe'), deny('not'), deny('?')]).toEqual([
      'V',
      'C',
      'P',
      '?',
    ])
    expect([must('linked'), must('maybe'), must('not'), must('?')]).toEqual([
      'P',
      'C',
      'V',
      '?',
    ])
  })
})
