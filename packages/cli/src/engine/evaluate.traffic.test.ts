import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { bindCallArguments } from '../hcl/call-args'
import { buildScope, normalize, Hcl2JsonRoot } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { AwsResource, Port } from '../vocabulary'

const VARIABLES = `
variable "all" {
  default = -1
}
variable "tcp" {
  default = "tcp"
}
variable "unknown" {}
variable "three" {
  type    = number
  default = "3"
}
variable "on" {
  default = true
}
variable "off" {
  default = false
}
variable "open" {
  default = ["0.0.0.0/0"]
}
variable "closed" {
  default = ["10.0.0.0/8"]
}
variable "none" {
  default = []
}
variable "unset" {
  default = null
}
locals {
  rules = [{ protocol = "-1" }]
  lists = [var.unknown]
  empty = [var.none]
  name  = "t%{if var.on}cp%{else}x%{endif}"
}
`

/** What the rules on SSH and RDP say of the resources in `files`, in a module
 *  that is called with `given`. */
async function verdictsOf(
  files: [string, string][],
  given?: Record<string, unknown>,
): Promise<string[]> {
  const parsed = await Promise.all(
    files.map(async ([file, hcl]) => {
      const text = VARIABLES + hcl
      return { file, text, root: (await hcl2json(file, text)) as Hcl2JsonRoot }
    }),
  )
  const scope = buildScope(parsed.map((f) => f.root))
  const unkeyed = { key: '', value: undefined, unkeyed: true as const }
  if (given) bindCallArguments(scope, Object.entries(given), unkeyed, new Map())
  else scope.set(ROOT_SCOPE, true)
  const resources = parsed.flatMap((f) =>
    normalize(f.root, f.file, f.text, scope),
  )
  const on = () =>
    rule().resource(
      AwsResource.SecurityGroup,
      AwsResource.NetworkAcl,
      AwsResource.NetworkAclRule,
      AwsResource.DefaultNetworkAcl,
    )
  const rules = [
    on().denyIngress(Port.SSH, Port.RDP),
    on().denyEgress(Port.SSH, Port.RDP),
  ].map((r) => (r.message('m').validate(0) as { ok: true; value: Rule }).value)
  const report = evaluate(rules, resources)
  return [
    ...report.violations.map((v) => v.detail ?? ''),
    ...report.couldNotEvaluate.map((c) => `unknown: ${c.reason}`),
  ]
}
const verdictsIn = (...files: [string, string][]) => verdictsOf(files)
const verdicts = (hcl: string) => verdictsIn(['main.tf', hcl])

const OPEN = 'cidr_blocks = ["0.0.0.0/0"]'
const ALL = ['port 22/3389 open to 0.0.0.0/0 (all traffic)']
const UNKNOWN_PROTOCOL = [
  'unknown: ingress protocol is an unresolved reference: it may be all traffic',
]
const UNKNOWN = ['unknown: ingress port or cidr is an unresolved reference']

const block = (protocol: string, rest = OPEN, ports = [0, 0]) =>
  `from_port = ${ports[0]}\n to_port = ${ports[1]}\n protocol = ${protocol}\n ${rest}`
const group = (body: string) =>
  `resource "aws_security_group" "g" {\n${body}\n}`
const ingress = (...args: Parameters<typeof block>) =>
  group(`ingress {\n ${block(...args)}\n}`)
const ruleOf = (type: string, body: string) =>
  `resource "aws_security_group_rule" "r" {\n type = ${type}\n ${body}\n}`
const legacy = (...args: Parameters<typeof block>) =>
  ruleOf('"ingress"', block(...args))

describe('a rule for all traffic', () => {
  it('opens every port, however the protocol is written', async () => {
    for (const protocol of [
      '"-1"',
      '-1',
      '"all"',
      '"ALL"',
      'var.all',
      'local.rules[0].protocol',
    ]) {
      const got = await verdicts(ingress(protocol))
      // An index is not followed: not known, and so not a pass.
      expect([protocol, got]).toEqual([
        protocol,
        protocol.includes('[') ? UNKNOWN_PROTOCOL : ALL,
      ])
    }
  })

  it('opens every port in each place a rule can be', async () => {
    for (const hcl of [
      group(`egress {\n ${block('"-1"')}\n}`),
      group(`dynamic "ingress" {
        for_each = local.rules
        content {
          ${block('ingress.value.protocol')}
        }
      }`),
      group(
        'ingress = [{ from_port = 0, to_port = 0, protocol = "-1", cidr_blocks = ["0.0.0.0/0"] }]',
      ),
      legacy('"-1"'),
      // AWS keeps no ports for such a rule, whatever is written here.
      legacy('"all"', OPEN, [443, 443]),
      legacy('"-1"', OPEN).replaceAll('_port = 0', '_port = var.unknown'),
      `resource "aws_vpc_security_group_ingress_rule" "r" {
        ip_protocol = "-1"
        cidr_ipv4   = "0.0.0.0/0"
      }`,
      `resource "aws_vpc_security_group_egress_rule" "r" {
        ip_protocol = "-1"
        cidr_ipv4   = "0.0.0.0/0"
      }`,
    ])
      expect([hcl, await verdicts(hcl)]).toEqual([hcl, ALL])
  })

  it('is named once when it has two open sources', async () => {
    const both = `${OPEN}\n ipv6_cidr_blocks = ["::/0"]`
    expect(await verdicts(ingress('"-1"', both))).toEqual(ALL)
  })

  it('is open when only the second source is', async () => {
    const both = 'cidr_blocks = ["10.0.0.0/8", "0.0.0.0/0"]'
    expect(await verdicts(ingress('"-1"', both))).toEqual(ALL)
  })

  it('is no violation from a closed source, or from a security group', async () => {
    for (const hcl of [
      ingress('"-1"', 'cidr_blocks = ["10.0.0.0/8"]'),
      ingress('"-1"', 'self = true'),
      legacy('"-1"', 'prefix_list_ids = ["pl-1"]'),
      `resource "aws_vpc_security_group_ingress_rule" "r" {
        ip_protocol    = "-1"
        prefix_list_id = "pl-1"
      }`,
      `resource "aws_vpc_security_group_ingress_rule" "r" {
        ip_protocol                  = "-1"
        referenced_security_group_id = aws_security_group.g.id
      }`,
    ])
      expect([hcl, await verdicts(hcl)]).toEqual([hcl, []])
  })

  it('is not known to be open from a source that is not known', async () => {
    expect(
      await verdicts(ingress('"-1"', 'cidr_blocks = var.unknown')),
    ).toEqual(UNKNOWN)
  })

  it('is not a protocol that has no ports', async () => {
    for (const protocol of ['"tcp"', '6', '"icmp"', '"50"'])
      expect([protocol, await verdicts(ingress(protocol))]).toEqual([
        protocol,
        [],
      ])
  })
})

describe('what an element of a `dynamic` block does not say', () => {
  const each = (elements: string, body: string, kind = 'ingress') =>
    group(
      `dynamic "${kind}" {\n for_each = ${elements}\n content {\n ${body}\n}\n}`,
    )

  it('is not known: its type can have a default', async () => {
    const value = block('ingress.value.protocol')
    for (const elements of ['[{}]', '[{ protocol = null }]', '[local.rules]'])
      expect([elements, await verdicts(each(elements, value))]).toEqual([
        elements,
        UNKNOWN_PROTOCOL,
      ])
    // The sources, and the other direction.
    const source = block('"-1"', 'cidr_blocks = egress.value.c')
    for (const elements of ['[{}]', '[{ c = null }]'])
      expect(await verdicts(each(elements, source, 'egress'))).toEqual([
        'unknown: egress port or cidr is an unresolved reference',
      ])
  })

  it('is not known in a network ACL either', async () => {
    const dynamic = (e: Entry) =>
      `dynamic "ingress" {
        for_each = [{}]
        content {${entry(e, 'rule_no', 'action')}\n}
      }`
    const within = (e: Entry) =>
      verdicts(`resource "aws_network_acl" "a" {
        ${dynamic(e)}
        ingress {${entry({ ...allowAll, no: 300 }, 'rule_no', 'action')}\n}
      }`)
    expect(await within({ no: 10, action: 'ingress.value.a' })).toEqual(
      UNKNOWN_ORDER,
    )
    expect(
      await within({ no: 10, source: 'cidr_block = ingress.value.c' }),
    ).toEqual(UNKNOWN_ORDER)
    expect(
      await verdicts(
        `resource "aws_network_acl" "a" {\n${dynamic({ ...allowAll, source: 'cidr_block = ingress.value.c' })}\n}`,
      ),
    ).toEqual(UNKNOWN)
    // An entry that is a reference is not read, and may be a `deny`.
    const list = `resource "aws_network_acl" "a" {
      ingress = [local.deny, { rule_no = 100, action = "allow", protocol = "-1", from_port = 0, to_port = 0, cidr_block = "0.0.0.0/0" }]
    }`
    expect(await verdicts(list)).toEqual(UNKNOWN)
  })

  it('may be that there is none', async () => {
    const off = 'var.unknown ? [1] : []'
    for (const body of [block('"-1"'), block('"tcp"', OPEN, [22, 22])])
      expect(await verdicts(each(off, body))).toEqual(UNKNOWN_ENTRY)
    expect(await verdicts(each(off, block('"-1"'), 'egress'))).toEqual([
      UNKNOWN_ENTRY[0]!.replace('ingress', 'egress'),
    ])
    expect(await verdicts(each('[1]', block('"-1"')))).toEqual(ALL)
    expect(await verdicts(each('[]', block('"-1"')))).toEqual([])
  })

  it('is not what the block itself gives as `null`', async () => {
    const closed = 'cidr_blocks = ["10.0.0.0/8"]\n ipv6_cidr_blocks = null'
    expect(await verdicts(each('[1]', block('"-1"', closed)))).toEqual([])
  })

  it('is there when its condition is known to hold', async () => {
    const seen = async (forEach: string) => [
      forEach,
      await verdicts(each(forEach, block('"-1"'))),
    ]
    for (const there of [
      'var.on ? [1] : []',
      'var.off ? [] : [1]',
      'var.tcp == "tcp" ? ["a", "b"] : []',
      'var.on ? { a = 1 } : {}',
      'var.on ? { "a" = var.unknown, b = 2 } : {}',
      'var.on ? toset(["a"]) : toset([])',
      'var.on ? [\n var.unknown,\n ] : []',
      'var.on ? [{}] : []',
      'var.on ? [{ name = "ssh", port = 22 }, {}] : []',
      'var.on ? { ssh = { port = 22 } } : {}',
      'var.on ? tolist(["a:b", "]"]) : []',
      'var.on ? ["a" # ]\n] : []',
      'var.on ? [1] : var.off ? [1] : []',
      'var.tcp != null ? [1] : []',
      'var.tcp == null ? [] : [1]',
      'length(var.open) > 0 ? [1] : []',
      'length(local.rules) != 0 ? [1] : []',
      'length(var.none) == 0 ? [1] : []',
      'length(var.none) > 0 ? [] : [1]',
      '(var.on ? [1] : [])',
      'var.off ? [] : var.on ? [1] : []',
      'var.on ? (var.on ? [1] : []) : []',
      'var.on ? var.open : []',
      'var.on ? concat(var.none, var.open) : []',
      'var.on ? tomap({ a = 1 }) : {}',
      'var.on ? [var.unknown[0]] : []',
      'toset([var.unknown])',
      // A list that is known is no condition.
      'toset(["a"])',
      'concat(var.none, ["a"])',
      'toset(["${var.unknown}-a"])',
    ])
      expect(await seen(there)).toEqual([there, ALL])
    // One that is known to be off is no block, as Terraform makes none.
    for (const off of [
      'var.off ? [1] : []',
      'var.on ? [] : [1]',
      '(var.off ? [1] : [])',
      'var.on ? var.none : [1]',
      'var.off ? [1] : var.off ? [1] : []',
      'var.tcp == null ? [1] : []',
      'length(var.none) > 0 ? [1] : []',
      'length(var.open) == 0 ? [1] : []',
      'var.off ? var.unknown : {}',
      'var.on ? [\n # "a"\n ] : []',
      'var.on ? [\n # a, b\n ] : []',
    ])
      expect(await seen(off)).toEqual([off, []])
    for (const maybe of [
      'var.unknown == "x" ? [1] : []',
      'var.unknown ? [] : [1]',
      'var.unknown != null ? [] : [1]',
      'var.on ? var.unknown : []',
      'var.unknown != null ? [1] : []',
      'length(var.unknown) > 0 ? [1] : []',
      // With `nullable = false` a variable has its default, not the `null`.
      'var.unset != null ? [1] : []',
      'var.unset == null ? [1] : []',
      'length(var.tcp) > 0 ? [1] : []',
      // What is in the brackets may give nothing.
      'var.on ? [for x in var.none : x] : []',
      'var.on ? { for x in var.none : x => x } : {}',
      'var.on ? toset([for x in var.none : x]) : []',
      'var.on ? { a = [1], b = [] }["b"] : []',
      'var.on ? [[] /* [ */][0 /* ] */] : []',
      'var.on ? compact([""]) : []',
      'var.on ? toset(["a"]) == toset([]) : []',
    ])
      expect(await seen(maybe)).toEqual([maybe, UNKNOWN_ENTRY])
  })

  it('has the ports that its condition chooses', async () => {
    const ports = block('"tcp"').replaceAll('= 0', '= ingress.value')
    const seen = async (forEach: string) => [
      forEach,
      await verdicts(each(forEach, ports)),
    ]
    for (const list of [
      'var.on ? [443, 22] : [80]',
      'var.on ? { a = 22 } : {}',
      'var.on ? concat(var.none, [22]) : []',
      'var.off ? [] : (var.on ? toset([22]) : [])',
    ])
      expect(await seen(list)).toEqual([list, ['port 22 open to 0.0.0.0/0']])
    for (const list of ['var.on ? [443] : [22]', 'var.off ? [22] : [443]'])
      expect(await seen(list)).toEqual([list, []])
    const list = 'var.on ? [var.unknown] : []'
    expect(await seen(list)).toEqual([list, UNKNOWN])
  })

  it('is not known when `flatten` may have more to take away', async () => {
    const seen = async (list: string) => [
      list,
      await verdicts(each(`flatten(${list})`, block('"-1"'))),
    ]
    for (const list of ['[["a"], []]', '[var.open, var.none]'])
      expect(await seen(list)).toEqual([list, ALL])
    for (const none of ['[[], var.none]', '[[[]], []]'])
      expect(await seen(none)).toEqual([none, []])
    // A `deny` that is not there closes nothing.
    const deny = aclDynamic('flatten([[[]], []])', { no: 10 }, allowAll)
    expect(await verdicts(deny)).toEqual(ALL)
    // A reference in a list can be an empty list, or a list with one.
    for (const list of ['local.lists', '[local.lists]', 'local.empty'])
      expect(await seen(list)).toEqual([list, UNKNOWN_ENTRY])
  })

  it('is not read when a `%{if …}` makes its text', async () => {
    const source = block('"-1"', 'cidr_blocks = [ingress.value]')
    const list = 'toset(["%{if var.unknown}0.0.0.0/0%{endif}"])'
    expect(await verdicts(each(list, source))).toEqual(UNKNOWN)
  })

  it('is there when the parts of its condition say so together', async () => {
    for (const condition of [
      'var.on && var.tcp == "tcp"',
      'var.off || (var.tcp != "udp" && !var.off)',
      'var.on || var.tcp == "x${"?"}"',
    ])
      expect([
        condition,
        await verdicts(each(`${condition} ? [1] : []`, block('"-1"'))),
      ]).toEqual([condition, ALL])
    // A `deny` that is there closes the port before the `allow` opens it.
    for (const on of ['var.on ? var.open : []', '(var.on ? [1] : [])'])
      expect([
        on,
        await verdicts(aclDynamic(on, { no: 10 }, allowAll)),
      ]).toEqual([on, []])
    // A bracket in a text is no end of the list.
    const bracket = 'var.on ? ["x${"]"}"] : []'
    expect(await verdicts(each(bracket, block('"-1"')))).toEqual(ALL)
    // Each of these is false, or not known, though its first part is true.
    for (const [condition, isKnown] of [
      ['var.tcp == "tcp" && var.tcp != "tcp"', true],
      ['var.tcp != "udp" && var.tcp != "tcp"', true],
      ['var.tcp == "${var.unknown}"', false],
      ['var.tcp == "%{if var.unknown}tcp%{endif}"', false],
      ['var.on && var.off', true],
      ['var.three != 3', true],
      ['local.name != "tcp"', false],
    ] as const) {
      const forEach = `${condition} ? [1] : []`
      expect([
        forEach,
        await verdicts(each(forEach, block('"-1"'))),
        await verdicts(aclDynamic(forEach, { no: 10 }, allowAll)),
      ]).toEqual([
        forEach,
        isKnown ? [] : UNKNOWN_ENTRY,
        isKnown ? ALL : UNKNOWN_ORDER,
      ])
    }
  })
})

describe('a rule that names no source', () => {
  it('is a part of one, in an override file', async () => {
    for (const type of ['aws_security_group_rule', 'aws_network_acl_rule'])
      expect([
        type,
        (
          await verdicts(
            `resource "${type}" "r" {\n protocol = "-1"\n rule_action = "allow"\n type = "ingress"\n}`,
          )
        ).length,
      ]).toEqual([type, 1])
    expect(
      await verdicts(
        'resource "aws_vpc_security_group_ingress_rule" "r" {\n ip_protocol = "-1"\n}',
      ),
    ).toEqual(UNKNOWN)
    // One that takes an argument away is a part too.
    for (const gone of ['self = null', 'cidr_blocks = null'])
      expect([gone, await verdicts(legacy('"-1"', gone))]).toEqual([
        gone,
        UNKNOWN,
      ])
  })

  it('has only the other one when one is `null`', async () => {
    const modern = (four: string, six: string) =>
      verdicts(`resource "aws_vpc_security_group_ingress_rule" "r" {
        ip_protocol = "-1"
        cidr_ipv4   = ${four}
        cidr_ipv6   = ${six}
      }`)
    expect(await modern('"10.0.0.0/8"', 'null')).toEqual([])
    expect(await modern('null', '"::/0"')).toEqual([
      'port 22/3389 open to ::/0 (all traffic)',
    ])
    const source = 'cidr_block = "10.0.0.0/8"\n ipv6_cidr_block = null'
    expect(await verdicts(acl({ ...allowAll, source }))).toEqual([])
  })

  it('has none when it says so, or names something else', async () => {
    for (const source of [
      'cidr_blocks = []',
      'cidr_blocks = null\n self = true',
      'self = true',
      'source_security_group_id = aws_security_group.g.id',
    ])
      expect([source, await verdicts(legacy('"-1"', source))]).toEqual([
        source,
        [],
      ])
  })
})

describe('a protocol that is not known', () => {
  it('may be all traffic, when the source is open', async () => {
    expect(await verdicts(legacy('var.unknown', OPEN, [443, 443]))).toEqual(
      UNKNOWN_PROTOCOL,
    )
    expect(
      await verdicts(
        legacy('var.unknown', 'cidr_blocks = var.unknown', [443, 443]),
      ),
    ).toEqual(UNKNOWN_PROTOCOL)
  })

  it('is named for egress too, and hides no rule that is open', async () => {
    const maybe = `egress {\n ${block('var.unknown')}\n}`
    expect(await verdicts(group(maybe))).toEqual([
      'unknown: egress protocol is an unresolved reference: it may be all traffic',
    ])
    const open = `egress {\n ${block('"tcp"', OPEN, [22, 22])}\n}`
    const noPorts = `egress {\n protocol = "tcp"\n ${OPEN}\n}`
    expect(await verdicts(group([maybe, noPorts, open].join('\n')))).toEqual([
      'port 22 open to 0.0.0.0/0',
    ])
  })

  it('changes nothing when the source is closed', async () => {
    expect(
      await verdicts(
        legacy('var.unknown', 'cidr_blocks = ["10.0.0.0/8"]', [443, 443]),
      ),
    ).toEqual([])
  })

  it('changes nothing for a port that is in the range', async () => {
    expect(await verdicts(legacy('var.unknown', OPEN, [22, 22]))).toEqual([
      'port 22 open to 0.0.0.0/0',
    ])
  })
})

describe('the sources of an `aws_security_group_rule`', () => {
  it('are read when they are not a list written there', async () => {
    const ssh = (sources: string) =>
      legacy('"tcp"', `cidr_blocks = ${sources}`, [22, 22])
    expect(await verdicts(ssh('var.open'))).toEqual([
      'port 22 open to 0.0.0.0/0',
    ])
    expect(await verdicts(ssh('concat(var.closed, var.open)'))).toEqual([
      'port 22 open to 0.0.0.0/0',
    ])
    expect(await verdicts(ssh('var.closed'))).toEqual([])
    expect(await verdicts(ssh('var.unknown'))).toEqual(UNKNOWN)
    expect(await verdicts(legacy('"-1"', 'cidr_blocks = var.open'))).toEqual(
      ALL,
    )
  })
})

interface Entry {
  no: number | string
  action?: string
  protocol?: string
  ports?: [number | string, number | string]
  source?: string
  /** More arguments. */
  extra?: string
}
const entry = (e: Entry, no: string, action: string) => `
  ${no}      = ${e.no}
  ${action}  = ${e.action ?? '"deny"'}
  protocol   = ${e.protocol ?? '"-1"'}
  from_port  = ${(e.ports ?? [0, 0])[0]}
  to_port    = ${(e.ports ?? [0, 0])[1]}
  ${e.source ?? 'cidr_block = "0.0.0.0/0"'}
  ${e.extra ?? ''}`
const acl = (...entries: Entry[]) => aclOfType('aws_network_acl', ...entries)
const aclOfType = (type: string, ...entries: Entry[]) =>
  aclWith('', type, ...entries)
/** `more` is what else is in it. */
const aclWith = (more: string, type: string, ...entries: Entry[]) =>
  `resource "${type}" "a" {
    ${more}
    ${entries.map((e) => `ingress {${entry(e, 'rule_no', 'action')}\n}`).join('\n')}
  }`
const aclRules = (...entries: (Entry & { acl?: string })[]) =>
  entries
    .map(
      (e, i) => `resource "aws_network_acl_rule" "r${i}" {
        network_acl_id = ${e.acl ?? 'aws_network_acl.a.id'}
        ${entry(e, 'rule_number', 'rule_action')}
      }`,
    )
    .join('\n')

/** A network ACL with one entry in a `dynamic` block, and others. */
const aclDynamic = (forEach: string, first: Entry, ...others: Entry[]) =>
  aclWith(
    `dynamic "ingress" {
      for_each = ${forEach}
      content {${entry(first, 'rule_no', 'action')}\n}
    }`,
    'aws_network_acl',
    ...others,
  )

const allowAll: Entry = { no: 100, action: '"allow"' }
const denySsh: Entry = { no: 10, protocol: '"tcp"', ports: [22, 22] }
const denyRdp: Entry = { no: 20, protocol: '6', ports: [3389, 3389] }
const UNKNOWN_ENTRY = [
  'unknown: it is not known whether there is such a rule for ingress, or whether its action and protocol open a port',
]
const UNKNOWN_ORDER = [
  'unknown: a `deny` entry of the network ACL may close the port first',
]

describe('an entry for all traffic in a network ACL', () => {
  it('opens every port', async () => {
    expect(await verdicts(acl(allowAll))).toEqual(ALL)
    expect(
      await verdicts(aclOfType('aws_default_network_acl', allowAll)),
    ).toEqual(ALL)
    expect(await verdicts(aclRules(allowAll))).toEqual(ALL)
  })

  it('opens nothing to the internet when it is one for egress', async () => {
    const withEgress = (egress: string) =>
      verdicts(aclRules({ ...allowAll, extra: `egress = ${egress}` }))
    expect(await withEgress('true')).toEqual([])
    expect(await withEgress('"true"')).toEqual([])
    expect(await withEgress('null')).toEqual(ALL)
  })

  it('opens no port that an earlier entry denies', async () => {
    expect(await verdicts(acl(denySsh, denyRdp, allowAll))).toEqual([])
    // The numbers decide, not the order in the file.
    expect(await verdicts(acl(allowAll, denyRdp, denySsh))).toEqual([])
    expect(await verdicts(acl({ no: 10 }, allowAll))).toEqual([])
    expect(
      await verdicts(
        aclOfType('aws_default_network_acl', { no: 10 }, allowAll),
      ),
    ).toEqual([])
    // A number in quotes is one. As text, "9" would come after "100".
    expect(
      await verdicts(acl({ no: '"9"' }, { ...allowAll, no: '"100"' })),
    ).toEqual([])
    expect(
      await verdicts(acl({ no: '"200"' }, { ...allowAll, no: '"100"' })),
    ).toEqual(ALL)
    // One address has several spellings.
    const v6 = (address: string) => ({
      source: `ipv6_cidr_block = "${address}"`,
    })
    for (const [deny, allow] of [
      ['::0/0', '::/0'],
      ['::/0', '::0/0'],
    ] as const)
      expect(
        await verdicts(
          acl({ no: 10, ...v6(deny) }, { ...allowAll, ...v6(allow) }),
        ),
      ).toEqual([])
    // One that may not count does not hide one that does.
    expect(
      await verdicts(acl({ no: 'var.unknown' }, { no: 10 }, allowAll)),
    ).toEqual([])
    expect(await verdicts(acl({ no: 10, action: '"DENY"' }, allowAll))).toEqual(
      [],
    )
    expect(await verdicts(acl(denySsh, allowAll))).toEqual([
      'port 3389 open to 0.0.0.0/0 (all traffic)',
    ])
  })

  it('opens a port that a `deny` entry does not close', async () => {
    const left: Record<string, Entry> = {
      'a later one': { no: 200 },
      'other ports': { no: 10, protocol: '"tcp"', ports: [80, 443] },
      'another protocol': { no: 10, protocol: '"udp"', ports: [0, 65535] },
      'another family': { no: 10, source: 'ipv6_cidr_block = "::/0"' },
      'a part of it': { no: 10, source: 'cidr_block = "10.0.0.0/8"' },
    }
    for (const [why, deny] of Object.entries(left))
      expect([why, await verdicts(acl(deny, allowAll))]).toEqual([why, ALL])
  })

  it('is not known to be open when an earlier entry may deny it', async () => {
    const maybe: Record<string, Entry> = {
      number: { no: 'var.unknown' },
      'no number': { no: '""' },
      'a number that is none': { no: 'true' },
      protocol: { no: 10, protocol: 'var.unknown', ports: [0, 65535] },
      'all traffic': { no: 10, protocol: 'var.unknown' },
      ports: { no: 10, protocol: '"tcp"', ports: ['var.unknown', 65535] },
      source: { no: 10, source: 'cidr_block = var.unknown' },
    }
    for (const [why, deny] of Object.entries(maybe))
      expect([why, await verdicts(acl(deny, allowAll))]).toEqual([
        why,
        UNKNOWN_ORDER,
      ])
    // One port is closed, the other may be.
    expect(
      await verdicts(
        acl(denySsh, { ...denyRdp, protocol: 'var.unknown' }, allowAll),
      ),
    ).toEqual(UNKNOWN_ORDER)
    // Nor is it known whether the two are about the same protocol.
    const some: Entry = {
      ...allowAll,
      protocol: 'var.unknown',
      ports: [0, 65535],
    }
    expect(await verdicts(acl(denySsh, denyRdp, some))).toEqual(UNKNOWN_ORDER)
    expect(await verdicts(acl({ no: 10 }, some))).toEqual([])
  })

  it('is not known to be open when it may be no such entry', async () => {
    const unknown = { ...allowAll, action: 'var.unknown' }
    const rule = aclRules({ ...allowAll, extra: 'egress = var.unknown' })
    const deny = acl({ no: 10, action: 'var.unknown' }, allowAll)
    for (const hcl of [acl(unknown), rule, deny])
      expect([hcl, await verdicts(hcl)]).toEqual([hcl, UNKNOWN_ENTRY])
    // The same for a rule that may be one for egress.
    expect(await verdicts(ruleOf('var.unknown', block('"-1"')))).toEqual(
      UNKNOWN_ENTRY,
    )
  })

  it('may be closed by another resource, which may not exist', async () => {
    expect(await verdicts(aclRules(denySsh, denyRdp, allowAll))).toEqual(
      UNKNOWN_ORDER,
    )
    expect(await verdicts(aclRules(denySsh, allowAll))).toEqual([
      'port 3389 open to 0.0.0.0/0 (all traffic)',
    ])
    expect(
      await verdicts(aclRules(allowAll, { ...allowAll, no: 200 })),
    ).toEqual([...ALL, ...ALL])
    expect(
      await verdictsIn(
        ['a.tf', aclRules({ no: 10 })],
        ['b.tf', aclRules(allowAll)],
      ),
    ).toEqual(UNKNOWN_ORDER)
    // The blocks of the ACL and a rule of its own, though AWS wants one or the other.
    expect(await verdicts(acl({ no: 10 }) + '\n' + aclRules(allowAll))).toEqual(
      UNKNOWN_ORDER,
    )
    expect(await verdicts(aclRules({ no: 10 }) + '\n' + acl(allowAll))).toEqual(
      UNKNOWN_ORDER,
    )
    const usual = 'aws_default_network_acl'
    const own = { ...allowAll, acl: `${usual}.a.id` }
    expect(
      await verdicts(aclOfType(usual, { no: 10 }) + '\n' + aclRules(own)),
    ).toEqual(UNKNOWN_ORDER)
  })

  it('may be closed by a rule that names the same ACL in another way', async () => {
    const [deny, allow] = [{ no: 10 }, allowAll]
    for (const [a, b] of [
      ['aws_network_acl.n["x"].id', 'aws_network_acl.n[each.key].id'],
      ['aws_network_acl.n.id', '"${aws_network_acl.n.id}"'],
      // A condition chooses one of two.
      [
        'aws_network_acl.x.id',
        'var.unknown ? aws_network_acl.x.id : aws_network_acl.y.id',
      ],
      [
        'aws_network_acl.y.id',
        'var.unknown ? aws_network_acl.x.id : aws_network_acl.y.id',
      ],
      [
        'var.unknown ? aws_network_acl.x.id : aws_network_acl.y.id',
        'aws_network_acl.y.id',
      ],
      ['module.y.id', 'var.unknown ? module.x.id : module.y.id'],
      ['var.on ? module.x["a"].id : var.y', 'module.x["a"].id'],
      [
        'aws_vpc.y.default_network_acl_id',
        'coalesce(var.x, aws_vpc.y.default_network_acl_id)',
      ],
      ['each.value.acl', 'each.value.acl'],
    ] as const)
      expect(
        await verdicts(aclRules({ ...deny, acl: a }, { ...allow, acl: b })),
      ).toEqual(UNKNOWN_ORDER)
    for (const [a, b] of [
      ['aws_network_acl.x.id', 'aws_network_acl.y.id'],
      ['aws_network_acl.x.id', 'aws_default_network_acl.x.id'],
      ['"acl-1"', '"acl-2"'],
      ['aws_network_acl.n-x.id', 'aws_network_acl.n-y.id'],
      ['aws_network_acl.n["x"].id', 'aws_network_acl.n["y"].id'],
      ['aws_network_acl.n[0].id', 'aws_network_acl.n[1].id'],
      ['module.x.id', 'module.y.id'],
      ['module.x.id', 'module.x.other'],
      ['module.x["a"].id', 'module.x["b"].id'],
      // The same condition, or the same key, is not the same ACL.
      [
        'var.unknown ? module.a.id : module.b.id',
        'var.unknown ? module.c.id : module.d.id',
      ],
      ['aws_network_acl.x[each.key].id', 'aws_network_acl.y[each.key].id'],
      ['aws_network_acl.x[local.k].id', 'aws_network_acl.y[local.k].id'],
      ['lookup(local.x, each.key)', 'lookup(local.y, each.key)'],
    ] as const)
      expect(
        await verdicts(aclRules({ ...deny, acl: a }, { ...allow, acl: b })),
      ).toEqual(ALL)
  })

  it('is not closed by the entries of another ACL of the same name', async () => {
    // The blocks and the rules of one element are not those of the other.
    const two = (list: string, ...entries: Entry[]) =>
      aclWith(`for_each = toset(${list})`, 'aws_network_acl', ...entries)
    const rules = (a: string) =>
      aclRules({ ...allowAll, acl: `aws_network_acl.a["${a}"].id` })
    const each = { ...allowAll, action: 'each.key' }
    expect(await verdicts(two('["allow", "deny"]', each))).toEqual(ALL)
    const closed = two('["x"]', { no: 10 }) + '\n'
    expect(await verdicts(closed + rules('x'))).toEqual(UNKNOWN_ORDER)
    expect(await verdicts(closed + rules('y'))).toEqual(ALL)
    // The element of the rule itself is the one its key names.
    const own = (key: string, action: string, no: number, id: string) =>
      `resource "aws_network_acl_rule" "${action}" {
        for_each       = toset(["${key}"])
        network_acl_id = aws_network_acl.a[${id}].id
        ${entry({ no, action: `"${action}"` }, 'rule_number', 'rule_action')}
      }`
    const pair = (a: string, b: string) =>
      verdicts(
        own(a, 'deny', 10, 'each.key') + '\n' + own(b, 'allow', 20, 'each.key'),
      )
    expect(await pair('x', 'y')).toEqual(ALL)
    expect(await pair('x', 'x')).toEqual(UNKNOWN_ORDER)
    const count = (no: number, action: string, n: number) =>
      aclRules({
        no,
        action: `"${action}"`,
        acl: 'aws_network_acl.a[count.index].id',
        extra: `count = ${n}`,
      }).replace('"r0"', `"${action}"`)
    expect(
      await verdicts(count(10, 'deny', 1) + '\n' + count(20, 'allow', 2)),
    ).toEqual([...ALL, ...UNKNOWN_ORDER])
    // A key that is not known may be any.
    for (const key of ['var.unknown', '"${var.unknown}"']) {
      const some = two(`[${key}]`, { no: 10 }) + '\n'
      expect([key, await verdicts(some + rules('y'))]).toEqual([
        key,
        UNKNOWN_ORDER,
      ])
    }
    // An override file takes the place of the blocks: they close nothing in it.
    expect(
      await verdictsIn(
        ['main.tf', acl({ no: 10 })],
        ['main_override.tf', acl(allowAll)],
      ),
    ).toEqual(ALL)
    const usual = (...entries: Entry[]) =>
      aclOfType('aws_default_network_acl', ...entries)
    expect(
      await verdicts(
        `${usual({ no: 10 }, allowAll)}\n${usual(allowAll).replace('"a"', '"b"')}`,
      ),
    ).toEqual(ALL)
  })

  it('is not closed by a rule of another root', async () => {
    for (const id of ['var.unknown', 'aws_network_acl.a.id']) {
      const deny = aclRules({ no: 10, acl: id })
      const allow = aclRules({ ...allowAll, acl: id })
      const inFiles = (a: string, b: string) =>
        verdictsIn([a, deny], [b, allow])
      for (const [a, b] of [
        ['dev/main.tf', 'prod/main.tf'],
        ['dev › m/main.tf (x)', 'prod › m/main.tf (x)'],
        ['main.tf', 'prod/main.tf'],
      ] as const)
        expect([id, a, await inFiles(a, b)]).toEqual([id, a, ALL])
      for (const [a, b] of [
        ['dev/a.tf', 'dev/b.tf'],
        ['dev/a.tf', 'dev › m/main.tf (x)'],
        ['main.tf', 'm/main.tf (x)'],
      ] as const)
        expect([id, a, await inFiles(a, b)]).toEqual([id, a, UNKNOWN_ORDER])
    }
  })

  it('may be closed from another module, unless each has its own ACL', async () => {
    const id = 'aws_network_acl.a.id'
    const own = acl() + '\n'
    const deny = aclRules({ no: 10, acl: id })
    const allow = aclRules({ ...allowAll, acl: id })
    // The caller gave both the same ACL.
    expect(
      await verdictsIn(['m/main.tf (x)', deny], ['m/main.tf (y)', allow]),
    ).toEqual(UNKNOWN_ORDER)
    expect(
      await verdictsIn(['main.tf', own + deny], ['m/main.tf (y)', allow]),
    ).toEqual(UNKNOWN_ORDER)
    expect(
      await verdictsIn(
        ['m/main.tf (x)', own + deny],
        ['m/main.tf (y)', own + allow],
      ),
    ).toEqual(ALL)
    // Only its own `deny` counts when each has both.
    const both = own + deny + '\n' + allow.replace('"r0"', '"r1"')
    expect(
      await verdictsIn(['m/main.tf (x)', both], ['m/main.tf (y)', both]),
    ).toEqual([...UNKNOWN_ORDER, ...UNKNOWN_ORDER])
    // The caller gives its ACL to the module, which denies.
    expect(
      await verdictsIn(['main.tf', own + allow], ['m/main.tf (x)', deny]),
    ).toEqual(UNKNOWN_ORDER)
  })

  it('is read in a `dynamic` block, allowing or denying', async () => {
    const dynamic = (forEach: string, e: Entry) =>
      `dynamic "ingress" {
        for_each = ${forEach}
        content {${entry(e, 'rule_no', 'action')}\n}
      }`
    const within = (...blocks: string[]) =>
      `resource "aws_network_acl" "a" {\n${blocks.join('\n')}\n}`
    const open = `ingress {${entry(allowAll, 'rule_no', 'action')}\n}`
    const deny: Entry = { no: 10 }
    const each = { ...allowAll, protocol: 'ingress.value.protocol' }
    expect(await verdicts(within(dynamic('local.rules', each)))).toEqual(ALL)
    expect(await verdicts(within(dynamic('var.unknown', each)))).toEqual(
      UNKNOWN_PROTOCOL,
    )
    expect(await verdicts(within(open, dynamic('[1]', deny)))).toEqual([])
    // How many there are is not known: there may be none.
    expect(await verdicts(within(dynamic('var.unknown', allowAll)))).toEqual(
      UNKNOWN_ENTRY,
    )
    expect(await verdicts(within(open, dynamic('var.unknown', deny)))).toEqual(
      UNKNOWN_ORDER,
    )
  })

  it('is not decided by a condition that the caller of a module wrote', async () => {
    // `on` is true in the module. The caller has another one.
    const on = (yes: string, no: string) => `\${var.on ? ${yes} : ${no}}`
    for (const [given, deny, first = UNKNOWN_ORDER] of [
      [on('"deny"', '"allow"'), { no: 10, action: 'given' }, UNKNOWN_ENTRY],
      [on('10', '200'), { no: 'given' }],
      [on('"-1"', '"udp"'), { no: 10, protocol: 'given' }],
      [on('22', '80'), { no: 10, protocol: '6', ports: ['given', 3389] }],
      [on('3389', '22'), { no: 10, protocol: '6', ports: [22, 'given'] }],
      [
        on('"0.0.0.0/0"', '"10.0.0.0/8"'),
        { no: 10, source: 'cidr_block = given' },
      ],
      [
        on('"0.0.0.0"', '"10.0.0.0"'),
        { no: 10, source: `cidr_block = "\${given}/0"` },
      ],
    ] as [string, Entry, string[]?][]) {
      const within = (hcl: string, by: string) =>
        verdictsOf([['m/main.tf (x)', hcl.replace('given', by)]], {
          given,
          list: [{ given }],
        })
      const got = [
        await within(acl(deny, allowAll), 'var.given'),
        await within(
          aclDynamic('var.list', deny, allowAll),
          'ingress.value.given',
        ),
      ]
      expect([given, ...got]).toEqual([given, first, UNKNOWN_ORDER])
    }
    const rule = aclRules({ ...allowAll, extra: 'egress = var.given' })
    expect(
      await verdictsOf([['m/main.tf (x)', rule]], {
        given: on('true', 'false'),
      }),
    ).toEqual(UNKNOWN_ENTRY)
  })

  it('is not decided by such a condition in `each.value` either', async () => {
    const read = async (root: boolean, action: string, element: unknown) => {
      const body = entry({ no: 100, action }, 'rule_number', 'rule_action')
      const hcl = `${VARIABLES}resource "aws_network_acl_rule" "r" {${body}\n}`
      const parsed = (await hcl2json('m.tf', hcl)) as Hcl2JsonRoot
      const scope = buildScope([parsed])
      // As it is for one instance.
      scope.set('each.value', element)
      if (root) scope.set(ROOT_SCOPE, true)
      const [resource] = normalize(parsed, 'm.tf', '', scope)
      return resource?.ingress?.map((r) => (r.maybe ? 'maybe' : 'allows'))
    }
    const denies = '${var.on ? "deny" : "allow"}'
    // `three` is a number by its `type`, which is not compared with a text.
    const typed = '${var.three == 3 ? "deny" : "allow"}'
    const text = '${var.three == "3" ? "deny" : "allow"}'
    for (const [action, element, inModule, inRoot] of [
      ['each.value', denies, ['maybe'], []],
      ['each.value.action', { action: denies }, ['maybe'], []],
      ['each.value.action', { action: typed }, ['maybe'], []],
      ['each.value.action', { action: text }, ['maybe'], ['maybe']],
      ['each.value.action', { action: 'allow' }, ['allows'], ['allows']],
    ] as const)
      expect([
        element,
        await read(false, action, element),
        await read(true, action, element),
      ]).toEqual([element, inModule, inRoot])
  })

  it('looks for such a condition once in a long text', async () => {
    const long = '${var.tcp}'.repeat(100_000)
    const hcl = aclDynamic('var.list', { no: 10, action: 'ingress.value.a' })
    const started = performance.now()
    await verdictsOf([['m/main.tf (x)', hcl]], { list: [{ a: long }] })
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('reads the conditions of a root, and those of one comparison as before', async () => {
    const list = `[
      { no = 10, action = var.on ? "deny" : "allow" },
      { no = 100, action = var.on ? "allow" : "deny" },
    ]`
    const each: Entry = {
      no: 'ingress.value.no',
      action: 'ingress.value.action',
    }
    expect(
      await verdicts(
        `locals {\n list = ${list}\n}\n` + aclDynamic('local.list', each),
      ),
    ).toEqual([])
    // The sources of a security group, from the caller (ROADMAP).
    const source = '${var.on ? "0.0.0.0/0" : "10.0.0.0/8"}'
    const sources = (forEach: string, list: unknown[]) => {
      const open = `dynamic "ingress" {
        for_each = ${forEach}
        content {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = [ingress.value.source]
        }
      }`
      return verdictsOf([['m/main.tf (x)', group(open)]], { list })
    }
    expect(await sources('var.list', [{ source }])).toEqual([
      'port 22 open to 0.0.0.0/0',
    ])
    // Not so in a list that a function gives, which was not read before.
    expect(await sources('concat(var.list, [])', [{ source }])).toEqual([
      'unknown: ingress port or cidr is an unresolved reference',
    ])
    expect(
      await sources('concat(var.list, [])', [{ source: '0.0.0.0/0' }]),
    ).toEqual(['port 22 open to 0.0.0.0/0'])
  })

  it('is no entry for all traffic because the caller wrote a condition', async () => {
    const protocol = '${var.on ? "-1" : "tcp"}'
    const group = (body: string) =>
      verdictsOf(
        [['m/main.tf (x)', `resource "aws_security_group" "g" {\n${body}\n}`]],
        { protocol, list: [{ protocol }] },
      )
    const rest = `from_port = 0\n to_port = 0\n ${OPEN}`
    expect(
      await group(`ingress {\n protocol = var.protocol\n ${rest}\n}`),
    ).toEqual(UNKNOWN_PROTOCOL)
    expect(
      await group(
        `dynamic "ingress" {\n for_each = var.list\n content {\n protocol = ingress.value.protocol\n ${rest}\n}\n}`,
      ),
    ).toEqual(UNKNOWN_PROTOCOL)
  })

  it('keeps the order for a range of ports too', async () => {
    const range: Entry = {
      no: 100,
      action: '"allow"',
      protocol: '"tcp"',
      ports: [0, 65535],
    }
    expect(await verdicts(acl(denySsh, denyRdp, range))).toEqual([])
    // All traffic is denied, or the same protocol by its number.
    const udp = { ...range, protocol: '"udp"' }
    expect(await verdicts(acl({ no: 10 }, range))).toEqual([])
    expect(
      await verdicts(
        acl({ ...udp, no: 10, action: '"deny"', protocol: '17' }, udp),
      ),
    ).toEqual([])
    expect(await verdicts(acl(range, { ...denySsh, no: 200 }))).toEqual([
      'port 22/3389 open to 0.0.0.0/0',
    ])
  })
})
