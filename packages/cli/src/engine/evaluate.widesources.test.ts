import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { buildScope, normalize, Hcl2JsonRoot } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import {
  AwsResource,
  AzureResource,
  Cidr,
  GcpResource,
  Port,
} from '../vocabulary'

/**
 * A port is open to the internet when a source holds more public addresses than
 * a /8 of IPv4 or a /16 of IPv6: hardly any organisation has more. Not only when
 * the source is every address (`0.0.0.0/0`, `::/0`).
 */

const VARIABLES = `
variable "unknown" {}
variable "other" {}
variable "halves" {
  default = ["0.0.0.0/1", "128.0.0.0/1"]
}
`

const TYPES = [
  AwsResource.SecurityGroup,
  AwsResource.DefaultSecurityGroup,
  AwsResource.SecurityGroupRule,
  AwsResource.VpcSecurityGroupIngressRule,
  AwsResource.VpcSecurityGroupEgressRule,
  AwsResource.NetworkAcl,
  AwsResource.DefaultNetworkAcl,
  AwsResource.NetworkAclRule,
  AzureResource.NetworkSecurityGroup,
  AzureResource.NetworkSecurityRule,
  GcpResource.ComputeFirewall,
]

const valid = (r: ReturnType<typeof rule>): Rule =>
  (r.message('m').validate(0) as { ok: true; value: Rule }).value

const RULES = [
  valid(
    rule()
      .resource(...TYPES)
      .denyIngress(Port.SSH),
  ),
  valid(
    rule()
      .resource(...TYPES)
      .denyEgress(Port.SSH),
  ),
]

async function reportOn(hcl: string, rules: readonly Rule[]) {
  const text = VARIABLES + hcl
  const root = (await hcl2json('main.tf', text)) as Hcl2JsonRoot
  const scope = buildScope([root])
  scope.set(ROOT_SCOPE, true)
  return evaluate([...rules], normalize(root, 'main.tf', text, scope))
}

/** What the rules on SSH say of the resources in `hcl`. */
async function verdicts(hcl: string, rules = RULES): Promise<string[]> {
  const report = await reportOn(hcl, rules)
  return [
    ...report.violations.map((v) => v.detail ?? ''),
    ...report.couldNotEvaluate.map((c) => `unknown: ${c.reason}`),
  ]
}

/** What they say is behind each thing they could not evaluate. */
const behind = async (hcl: string): Promise<(string | undefined)[]> =>
  (await reportOn(hcl, RULES)).couldNotEvaluate.map((c) => c.detail)

const list = (sources: readonly string[]) =>
  `[${sources.map((s) => `"${s}"`).join(', ')}]`
const ssh = (rest: string, protocol = '"tcp"') =>
  `from_port = 22\n to_port = 22\n protocol = ${protocol}\n ${rest}`
const group = (...blocks: string[]) =>
  `resource "aws_security_group" "g" {\n${blocks.join('\n')}\n}`
const ingress = (...sources: string[]) =>
  `ingress {\n ${ssh(`cidr_blocks = ${list(sources)}`)}\n}`
const ingress6 = (...sources: string[]) =>
  `ingress {\n ${ssh(`ipv6_cidr_blocks = ${list(sources)}`)}\n}`

const WIDE = ' (a public range wider than /8)'
const WIDE6 = ' (a public range wider than /16)'
const open = (source: string, why = '') => `port 22 open to ${source}${why}`
const HALVES = ['0.0.0.0/1', '128.0.0.0/1'] as const
// Every IPv4 address but 10.0.0.0/8, 172.16.0.0/12 and 192.168.0.0/16.
const ALL_BUT_PRIVATE = [
  '0.0.0.0/5',
  '8.0.0.0/7',
  '11.0.0.0/8',
  '12.0.0.0/6',
  '16.0.0.0/4',
  '32.0.0.0/3',
  '64.0.0.0/2',
  '128.0.0.0/3',
  '160.0.0.0/5',
  '168.0.0.0/6',
  '172.0.0.0/12',
  '172.32.0.0/11',
  '172.64.0.0/10',
  '172.128.0.0/9',
  '173.0.0.0/8',
  '174.0.0.0/7',
  '176.0.0.0/4',
  '192.0.0.0/9',
  '192.128.0.0/11',
  '192.160.0.0/13',
  '192.169.0.0/16',
  '192.170.0.0/15',
  '192.172.0.0/14',
  '192.176.0.0/12',
  '192.192.0.0/10',
  '193.0.0.0/8',
  '194.0.0.0/7',
  '196.0.0.0/6',
  '200.0.0.0/5',
  '208.0.0.0/4',
  '224.0.0.0/3',
]

describe('a source of a security group that is wide, but not every address', () => {
  it('opens the port: the first such source of a rule is named', async () => {
    expect(await verdicts(group(ingress(...HALVES)))).toEqual([
      open('0.0.0.0/1', WIDE),
    ])
    expect(await verdicts(group(ingress('128.0.0.0/1')))).toEqual([
      open('128.0.0.0/1', WIDE),
    ])
    expect(await verdicts(group(ingress('8.0.0.0/5')))).toEqual([
      open('8.0.0.0/5', WIDE),
    ])
    expect(await verdicts(group(ingress('10.0.0.0/8', '8.0.0.0/7')))).toEqual([
      open('8.0.0.0/7', WIDE),
    ])
    expect(
      await verdicts(
        group(ingress('0.0.0.0/2', '64.0.0.0/2', '128.0.0.0/2', '192.0.0.0/2')),
      ),
    ).toEqual([open('0.0.0.0/2', WIDE)])
    expect(await verdicts(group(ingress(...ALL_BUT_PRIVATE)))).toEqual([
      open('0.0.0.0/5', WIDE),
    ])
  })

  it('opens it in each rule that has one', async () => {
    expect(
      await verdicts(group(ingress(HALVES[0]), ingress(HALVES[1]))),
    ).toEqual([`${open('0.0.0.0/1', WIDE)}; ${open('128.0.0.0/1', WIDE)}`])
  })

  it('opens it when it comes from a variable, and is not known when the variable has no value', async () => {
    expect(
      await verdicts(
        group(`ingress {\n ${ssh('cidr_blocks = var.halves')}\n}`),
      ),
    ).toEqual([open('0.0.0.0/1', WIDE)])
    expect(
      await verdicts(
        group(`ingress {\n ${ssh('cidr_blocks = [var.unknown]')}\n}`),
      ),
    ).toEqual(['unknown: ingress port or cidr is an unresolved reference'])
  })

  it('says so beside all traffic', async () => {
    expect(
      await verdicts(
        group(`ingress {\n ${ssh(`cidr_blocks = ${list(HALVES)}`, '"-1"')}\n}`),
      ),
    ).toEqual([
      'port 22 open to 0.0.0.0/1 (a public range wider than /8, all traffic)',
    ])
    expect(
      await verdicts(
        group(`ingress {\n ${ssh('cidr_blocks = ["0.0.0.0/0"]', '"-1"')}\n}`),
      ),
    ).toEqual(['port 22 open to 0.0.0.0/0 (all traffic)'])
    expect(
      await verdicts(
        group(
          `ingress {\n ${ssh('ipv6_cidr_blocks = ["2000::/3"]', '"-1"')}\n}`,
        ),
      ),
    ).toEqual([
      'port 22 open to 2000::/3 (a public range wider than /16, all traffic)',
    ])
  })

  it('says so after every port of the rule that it opens', async () => {
    const both = valid(
      rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH, Port.RDP),
    )
    expect(
      await verdicts(
        group(
          'ingress {\n from_port = 22\n to_port = 3389\n protocol = "tcp"\n cidr_blocks = ["0.0.0.0/1"]\n}',
        ),
        [both],
      ),
    ).toEqual(['port 22/3389 open to 0.0.0.0/1 (a public range wider than /8)'])
  })

  it('opens the port of a default security group', async () => {
    expect(
      await verdicts(
        `resource "aws_default_security_group" "d" {\n${ingress('128.0.0.0/1')}\n}`,
      ),
    ).toEqual([open('128.0.0.0/1', WIDE)])
  })

  it('does not open it when it is a /8 of IPv4 or narrower, or not public', async () => {
    for (const source of [
      '17.0.0.0/8',
      '52.0.0.0/11',
      '203.0.113.0/24',
      '10.0.0.0/8',
      '172.16.0.0/12',
      '100.64.0.0/10',
      // Its public part is 11.0.0.0/8 alone.
      '10.0.0.0/7',
      '224.0.0.0/3',
    ])
      expect([source, await verdicts(group(ingress(source)))]).toEqual([
        source,
        [],
      ])
  })

  it('is not added to the other sources', async () => {
    // Three /8 are more addresses than one, and each is no wider than a /8.
    expect(
      await verdicts(group(ingress('17.0.0.0/8', '18.0.0.0/8', '19.0.0.0/8'))),
    ).toEqual([])
  })

  it('is every address however that is written, with the text of the file', async () => {
    for (const source of [
      '0.0.0.0/0',
      '0.0.0.0/00',
      '0.0.0.0/0000',
      '1.2.3.4/0',
    ])
      expect(await verdicts(group(ingress(source)))).toEqual([open(source)])
    for (const source of [
      '::/0',
      '::/00',
      '0::0/0',
      '2001:db8::1/0',
      '::ffff:0.0.0.0/0',
    ])
      expect(await verdicts(group(ingress6(source)))).toEqual([open(source)])
  })

  // No cloud takes these. Versions up to 2.8.1 read them as `::/0`, and a
  // finding is not lost for the way a range is read now.
  it('is every IPv6 address when a text with a colon ends in /0, as before', async () => {
    for (const source of [
      ' ::/0',
      '[::]/0',
      '::%eth0/0',
      '::x/0',
      '0:0:0:0::0:0:0:0/0',
      // One colon is enough.
      'x:y/0',
      '1:2:3:4:5:6:7:8:9/0',
      // Whatever else it holds.
      '::/1/0',
    ]) {
      expect(await verdicts(group(ingress6(source)))).toEqual([open(source)])
      expect(await verdicts(group(ingress(source)))).toEqual([open(source)])
    }
  })

  it('is none when the text is no network', async () => {
    for (const source of [
      '0.0.0.0',
      '/0',
      '0/0',
      '*',
      '0.0.0.0/33',
      'any',
      ' 0.0.0.0/0',
      '0.0.0.0/0/5',
      'x/0.0.0.0/0',
      '0.256.0.0/1',
      '0000.0.0.0/0',
    ])
      expect([source, await verdicts(group(ingress(source)))]).toEqual([
        source,
        [],
      ])
    for (const source of ['::', '::/129', ' ::/00', '::x/1', '2000:zz::/3'])
      expect([source, await verdicts(group(ingress6(source)))]).toEqual([
        source,
        [],
      ])
  })

  it('is of the family that its text says, whatever the argument', async () => {
    expect(await verdicts(group(ingress('2000::/3')))).toEqual([
      open('2000::/3', WIDE6),
    ])
    expect(await verdicts(group(ingress6('0.0.0.0/1')))).toEqual([
      open('0.0.0.0/1', WIDE),
    ])
  })

  it('is wide in IPv6 when it has more public addresses than a /16', async () => {
    for (const source of ['2000::/3', '::/1', '2000::/4', '2a00::/12'])
      expect(await verdicts(group(ingress6(source)))).toEqual([
        open(source, WIDE6),
      ])
    for (const source of [
      '2a00::/16',
      '2001:db8::/32',
      '8000::/1',
      'fc00::/7',
      'fe80::/10',
    ])
      expect([source, await verdicts(group(ingress6(source)))]).toEqual([
        source,
        [],
      ])
  })

  it('counts in the family that the rule denies', async () => {
    const v4Only = [
      {
        ...RULES[0]!,
        conditions: [
          {
            kind: 'denyIngress' as const,
            ports: [Port.SSH],
            from: [Cidr.Internet],
          },
        ],
      },
    ]
    expect(await verdicts(group(ingress6('2000::/3')), v4Only)).toEqual([])
    expect(await verdicts(group(ingress('0.0.0.0/1')), v4Only)).toEqual([
      open('0.0.0.0/1', WIDE),
    ])
    const v6Only = [
      {
        ...RULES[0]!,
        conditions: [
          {
            kind: 'denyIngress' as const,
            ports: [Port.SSH],
            from: [Cidr.InternetV6],
          },
        ],
      },
    ]
    expect(await verdicts(group(ingress('0.0.0.0/1')), v6Only)).toEqual([])
    expect(await verdicts(group(ingress6('2000::/3')), v6Only)).toEqual([
      open('2000::/3', WIDE6),
    ])
  })
})

describe('a wide source in the other places a rule can be', () => {
  it('opens the port in a rule that is a resource', async () => {
    expect(
      await verdicts(
        `resource "aws_security_group_rule" "r" {\n type = "ingress"\n ${ssh(`cidr_blocks = ${list(HALVES)}`)}\n}`,
      ),
    ).toEqual([open('0.0.0.0/1', WIDE)])
    const one = (name: string, source: string) =>
      `resource "aws_vpc_security_group_ingress_rule" "${name}" {\n from_port = 22\n to_port = 22\n ip_protocol = "tcp"\n ${source}\n}`
    // One finding for each resource.
    expect(
      await verdicts(
        `${one('a', 'cidr_ipv4 = "0.0.0.0/1"')}\n${one('b', 'cidr_ipv4 = "128.0.0.0/1"')}`,
      ),
    ).toEqual([open('0.0.0.0/1', WIDE), open('128.0.0.0/1', WIDE)])
    expect(await verdicts(one('a', 'cidr_ipv6 = "2000::/3"'))).toEqual([
      open('2000::/3', WIDE6),
    ])
    expect(await verdicts(one('a', 'cidr_ipv4 = "17.0.0.0/8"'))).toEqual([])
  })

  it('opens the port for egress', async () => {
    expect(
      await verdicts(
        group(`egress {\n ${ssh(`cidr_blocks = ${list(HALVES)}`)}\n}`),
      ),
    ).toEqual([open('0.0.0.0/1', WIDE)])
    expect(
      await verdicts(
        `resource "aws_vpc_security_group_egress_rule" "a" {\n from_port = 22\n to_port = 22\n ip_protocol = "tcp"\n cidr_ipv4 = "128.0.0.0/1"\n}`,
      ),
    ).toEqual([open('128.0.0.0/1', WIDE)])
    expect(
      await verdicts(
        group(`egress {\n ${ssh('cidr_blocks = ["17.0.0.0/8"]')}\n}`),
      ),
    ).toEqual([])
  })
})

interface Entry {
  no: number | string
  action: 'allow' | 'deny'
  source: string
  /** In place of the source, with its argument. */
  given?: string
}
const allow = (no: Entry['no'], source: string): Entry => ({
  no,
  action: 'allow',
  source,
})
const deny = (no: Entry['no'], source: string): Entry => ({
  no,
  action: 'deny',
  source,
})
const sourceOf = (e: Entry) =>
  e.given ??
  `${e.source.includes(':') ? 'ipv6_cidr_block' : 'cidr_block'} = "${e.source}"`
const acl = (...entries: Entry[]) =>
  `resource "aws_network_acl" "a" {\n${entries
    .map(
      (e) =>
        `ingress {\n rule_no = ${e.no}\n action = "${e.action}"\n protocol = "tcp"\n from_port = 22\n to_port = 22\n ${sourceOf(e)}\n}`,
    )
    .join('\n')}\n}`
const aclRules = (...entries: Entry[]) =>
  entries
    .map(
      (e, i) =>
        `resource "aws_network_acl_rule" "r${i}" {\n network_acl_id = aws_network_acl.a.id\n rule_number = ${e.no}\n rule_action = "${e.action}"\n protocol = "tcp"\n from_port = 22\n to_port = 22\n ${sourceOf(e)}\n}`,
    )
    .join('\n')
const MAY_CLOSE = [
  'unknown: a `deny` entry of the network ACL may close the port first',
]
/** A `deny` entry whose number is not known: it may come after the `allow`. */
const unnumbered = (source: string): Entry => ({
  ...deny(0, source),
  no: 'var.unknown',
})
/** A `deny` entry whose source is not known: it may be any network. */
const anySource = (no: Entry['no']): Entry => ({
  ...deny(no, ''),
  given: 'cidr_block = var.unknown',
})

describe('a wide source in a network ACL', () => {
  it('opens the port', async () => {
    expect(
      await verdicts(acl(allow(100, HALVES[0]), allow(110, HALVES[1]))),
    ).toEqual([`${open('0.0.0.0/1', WIDE)}; ${open('128.0.0.0/1', WIDE)}`])
    expect(await verdicts(acl(allow(100, '2000::/3')))).toEqual([
      open('2000::/3', WIDE6),
    ])
    expect(await verdicts(acl(allow(100, '17.0.0.0/8')))).toEqual([])
  })

  it('is closed by earlier entries that leave nothing wide of it', async () => {
    const closed: Record<string, Entry[]> = {
      'the same range': [deny(90, HALVES[0]), allow(100, HALVES[0])],
      'a range that holds it': [deny(90, '0.0.0.0/0'), allow(100, HALVES[0])],
      'both halves of all': [
        deny(90, HALVES[0]),
        deny(91, HALVES[1]),
        allow(100, '0.0.0.0/0'),
      ],
      'the parts of it': [
        deny(90, '0.0.0.0/2'),
        deny(91, '64.0.0.0/2'),
        allow(100, '0.0.0.0/1'),
      ],
      'all but a /8': [deny(90, '16.0.0.0/8'), allow(100, '16.0.0.0/7')],
      'all but what is not public': [
        ...ALL_BUT_PRIVATE.map((source, i) => deny(10 + i, source)),
        allow(100, '0.0.0.0/0'),
      ],
      'every public IPv6 address': [deny(90, '2000::/3'), allow(100, '::/0')],
      'the same network, written in another way': [
        deny(90, '0:0:0:0:0:0:0:0/0'),
        allow(100, '::/0'),
      ],
      'a range, and then a wider one that begins at the same address': [
        deny(80, '0.0.0.0/1'),
        deny(90, '0.0.0.0/0'),
        allow(100, '0.0.0.0/0'),
      ],
      'ranges of which a later one is inside another': [
        deny(10, '0.0.0.0/3'),
        deny(20, '32.0.0.0/3'),
        deny(30, '64.0.0.0/2'),
        deny(40, '64.0.0.0/3'),
        deny(50, '128.0.0.0/1'),
        allow(100, '0.0.0.0/0'),
      ],
    }
    for (const [why, entries] of Object.entries(closed))
      expect([why, await verdicts(acl(...entries))]).toEqual([why, []])
  })

  it('stays open where the entries before it leave a wide part', async () => {
    const left: Record<string, [Entry[], string]> = {
      'one half of all': [
        [deny(90, HALVES[0]), allow(100, '0.0.0.0/0')],
        open('0.0.0.0/0'),
      ],
      'a private range': [
        [deny(90, '10.0.0.0/8'), allow(100, '0.0.0.0/0')],
        open('0.0.0.0/0'),
      ],
      'a quarter of a half': [
        [deny(90, '0.0.0.0/3'), allow(100, HALVES[0])],
        open('0.0.0.0/1', WIDE),
      ],
      'a later entry': [
        [allow(100, HALVES[0]), deny(110, '0.0.0.0/0')],
        open('0.0.0.0/1', WIDE),
      ],
      'the other family': [
        [deny(90, '::/0'), allow(100, HALVES[0])],
        open('0.0.0.0/1', WIDE),
      ],
      'a text that is no network': [
        [deny(90, '0.0.0.0'), allow(100, HALVES[0])],
        open('0.0.0.0/1', WIDE),
      ],
    }
    for (const [why, [entries, detail]] of Object.entries(left))
      expect([why, await verdicts(acl(...entries))]).toEqual([why, [detail]])
  })

  it('is not known to be open when entries that may not count, or may deny any source, would close it', async () => {
    const maybe: Record<string, Entry[]> = {
      'the half that the certain one leaves': [
        deny(90, HALVES[0]),
        unnumbered(HALVES[1]),
        allow(100, '0.0.0.0/0'),
      ],
      'both halves': [
        unnumbered(HALVES[0]),
        unnumbered(HALVES[1]),
        allow(100, '0.0.0.0/0'),
      ],
      'a source that is not known': [anySource(90), allow(100, HALVES[0])],
      'a source that is not known, beside one of the other family': [
        {
          ...deny(90, ''),
          given: 'cidr_block = var.unknown\n ipv6_cidr_block = "fc00::/7"',
        },
        allow(100, HALVES[0]),
      ],
    }
    for (const [why, entries] of Object.entries(maybe))
      expect([why, await verdicts(acl(...entries))]).toEqual([why, MAY_CLOSE])
    // An entry of another resource may not be there.
    expect(
      await verdicts(
        `resource "aws_network_acl" "a" {}\n${aclRules(deny(90, '0.0.0.0/0'), allow(100, HALVES[0]))}`,
      ),
    ).toEqual(MAY_CLOSE)
  })

  it('is open when the entries that may not count cannot close it', async () => {
    expect(
      await verdicts(acl(unnumbered('10.0.0.0/8'), allow(100, '0.0.0.0/0'))),
    ).toEqual([open('0.0.0.0/0')])
    expect(
      await verdicts(acl(unnumbered(HALVES[0]), allow(100, '0.0.0.0/0'))),
    ).toEqual([open('0.0.0.0/0')])
  })

  it('is closed by the certain entries, whatever the others are', async () => {
    expect(
      await verdicts(
        acl(
          deny(90, '0.0.0.0/0'),
          unnumbered('10.0.0.0/8'),
          anySource(91),
          allow(100, HALVES[1]),
        ),
      ),
    ).toEqual([])
  })

  it('is closed only when the part left is no more than a /8', async () => {
    // 17.0.0.0/9, 17.128.0.0/10 and so on: all of 17.0.0.0/8 but its last
    // address.
    const allButOne = Array.from({ length: 24 }, (_, i) => {
      const rest = 2 ** 24 - 2 ** (24 - i)
      const parts = [rest >> 16, (rest >> 8) & 255, rest & 255]
      return deny(10 + i, `17.${parts.join('.')}/${9 + i}`)
    })
    expect(allButOne.map((e) => e.source).slice(0, 3)).toEqual([
      '17.0.0.0/9',
      '17.128.0.0/10',
      '17.192.0.0/11',
    ])
    expect(allButOne.at(-1)?.source).toBe('17.255.255.254/32')
    // 16.0.0.0/8 and one address are left.
    expect(await verdicts(acl(...allButOne, allow(100, '16.0.0.0/7')))).toEqual(
      [open('16.0.0.0/7', WIDE)],
    )
    expect(
      await verdicts(
        acl(
          ...allButOne,
          deny(50, '17.255.255.255/32'),
          allow(100, '16.0.0.0/7'),
        ),
      ),
    ).toEqual([])
  })

  it('goes by the public addresses of IPv6 too', async () => {
    expect(
      await verdicts(acl(deny(90, '2000::/4'), allow(100, '2000::/3'))),
    ).toEqual([open('2000::/3', WIDE6)])
    expect(
      await verdicts(
        acl(deny(90, '2000::/4'), deny(91, '3000::/4'), allow(100, '::/0')),
      ),
    ).toEqual([])
    expect(
      await verdicts(acl(deny(90, '2000::/4'), allow(100, '::/0'))),
    ).toEqual([open('::/0')])
  })

  // As a source: versions up to 2.8.1 read such a text as `::/0`.
  it('is closed by a text with a colon that ends in /0, as before', async () => {
    for (const source of [' ::/0', '[::]/0', '0:0:0:0::0:0:0:0/0']) {
      expect([
        source,
        await verdicts(acl(deny(90, source), allow(100, '::/0'))),
      ]).toEqual([source, []])
      // New: it closes a wide source that is not every address too.
      expect([
        source,
        await verdicts(acl(deny(90, source), allow(100, '2000::/3'))),
      ]).toEqual([source, []])
    }
  })

  it('is open in a default network ACL', async () => {
    const entry =
      'ingress {\n rule_no = 100\n action = "allow"\n protocol = "tcp"\n from_port = 22\n to_port = 22\n cidr_block = "0.0.0.0/1"\n}'
    expect(
      await verdicts(`resource "aws_default_network_acl" "d" {\n${entry}\n}`),
    ).toEqual([open('0.0.0.0/1', WIDE)])
  })

  // Both are true of this entry. A tool can match the reason, so it stays one.
  it('says that a `deny` may close it, also when the protocol of the `allow` is not known', async () => {
    const entry = (rest: string) => `ingress {\n ${rest}\n}`
    const hcl = `resource "aws_network_acl" "a" {\n${entry(
      'rule_no = var.unknown\n action = "deny"\n protocol = "tcp"\n from_port = 22\n to_port = 22\n cidr_block = "0.0.0.0/0"',
    )}\n${entry(
      'rule_no = 100\n action = "allow"\n protocol = var.other\n from_port = 80\n to_port = 80\n cidr_block = "0.0.0.0/1"',
    )}\n}`
    expect(await verdicts(hcl)).toEqual(MAY_CLOSE)
    expect(await behind(hcl)).toEqual([
      'var.other has no value in the project; var.unknown has no value in the project',
    ])
  })

  it('names what is behind the entries that may close it, and no other', async () => {
    const NO_VALUE = 'var.unknown has no value in the project'
    // The first entry is of the other half: it takes nothing from the source.
    expect(
      await behind(
        acl(
          { ...deny(0, HALVES[1]), no: 'var.other' },
          anySource(91),
          allow(100, HALVES[0]),
        ),
      ),
    ).toEqual([NO_VALUE])
    // The first entry is certain: it is for all traffic, whatever its ports.
    const allTraffic = `ingress {\n rule_no = 90\n action = "deny"\n protocol = "-1"\n from_port = var.other\n to_port = 0\n cidr_block = "0.0.0.0/2"\n}`
    const rest = acl(unnumbered('64.0.0.0/2'), allow(100, HALVES[0]))
    const both = rest.replace('{\n', `{\n${allTraffic}\n`)
    expect(await verdicts(both)).toEqual(MAY_CLOSE)
    expect(await behind(both)).toEqual([NO_VALUE])
  })
})

const nsg = (source: string) => `resource "azurerm_network_security_group" "n" {
  security_rule {
    name                       = "ssh"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "22"
    ${source}
    destination_address_prefix = "*"
  }
}`
const prefix = (source: string) => nsg(`source_address_prefix = "${source}"`)

describe('a wide source in Azure', () => {
  it('opens the port', async () => {
    expect(
      await verdicts(nsg(`source_address_prefixes = ${list(HALVES)}`)),
    ).toEqual([open('0.0.0.0/1', WIDE)])
    expect(await verdicts(prefix('8.0.0.0/5'))).toEqual([
      open('8.0.0.0/5', WIDE),
    ])
    expect(await verdicts(prefix('2000::/3'))).toEqual([
      open('2000::/3', WIDE6),
    ])
    // Not one of the texts that Azure has for any source: it stays as written.
    for (const source of ['1.2.3.4/0', '0.0.0.0/00'])
      expect(await verdicts(prefix(source))).toEqual([open(source)])
  })

  it('is every address when it is `/0` or `0.0.0.0`, as `*` is', async () => {
    for (const source of ['*', 'Internet', 'any', '0.0.0.0/0', '/0', '0.0.0.0'])
      expect([source, await verdicts(prefix(source))]).toEqual([
        source,
        [open('0.0.0.0/0')],
      ])
    expect(
      await verdicts(
        `resource "azurerm_network_security_rule" "r" {
          priority                   = 100
          direction                  = "Inbound"
          access                     = "Allow"
          protocol                   = "Tcp"
          destination_port_range     = "22"
          source_address_prefix      = "/0"
        }`,
      ),
    ).toEqual([open('0.0.0.0/0')])
    expect(
      await verdicts(nsg('source_address_prefixes = ["10.0.0.0/8", "/0"]')),
    ).toEqual([open('0.0.0.0/0')])
  })

  it('does not open it otherwise', async () => {
    for (const source of [
      '10.0.0.0/8',
      '17.0.0.0/8',
      'VirtualNetwork',
      'AzureLoadBalancer',
      '0.0.0.1',
      '203.0.113.7',
      '/1',
      // Only the exact texts are any source, not one with a space beside it.
      '/0 ',
      ' *',
      '0.0.0.0 ',
    ])
      expect([source, await verdicts(prefix(source))]).toEqual([source, []])
  })
})

const firewall = (...sources: string[]) =>
  `resource "google_compute_firewall" "f" {
    network       = "default"
    source_ranges = ${list(sources)}
    allow {
      protocol = "tcp"
      ports    = ["22"]
    }
  }`

describe('a wide source in GCP', () => {
  it('opens the port', async () => {
    expect(await verdicts(firewall(...HALVES))).toEqual([
      open('0.0.0.0/1', WIDE),
    ])
    expect(await verdicts(firewall('35.191.0.0/16', '8.0.0.0/5'))).toEqual([
      open('8.0.0.0/5', WIDE),
    ])
    expect(await verdicts(firewall('2000::/3'))).toEqual([
      open('2000::/3', WIDE6),
    ])
    expect(await verdicts(firewall('1.2.3.4/0'))).toEqual([open('1.2.3.4/0')])
  })

  it('does not open it when it is a /8 of IPv4 or narrower, or not public', async () => {
    for (const source of ['10.128.0.0/9', '35.191.0.0/16', '34.64.0.0/10'])
      expect([source, await verdicts(firewall(source))]).toEqual([source, []])
    // Only Azure takes these for every address.
    for (const source of ['/0', '0.0.0.0'])
      expect([source, await verdicts(firewall(source))]).toEqual([source, []])
  })
})
