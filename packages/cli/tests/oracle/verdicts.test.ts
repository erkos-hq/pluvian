import { describe, expect, it } from 'vitest'
import { UNKNOWN, sentinel } from '../../scripts/oracle/classify'
import { literalVerdict, valueVerdict } from '../../scripts/oracle/verdicts'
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

  it('denyWhenTrue: true violates, false or left out passes', () => {
    expect(valueVerdict(pub, db, { publicly_accessible: true })).toBe('V')
    expect(valueVerdict(pub, db, { publicly_accessible: false })).toBe('P')
    expect(valueVerdict(pub, db, {})).toBe('P')
    expect(valueVerdict(pub, db, { publicly_accessible: UNKNOWN })).toBe('C')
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
