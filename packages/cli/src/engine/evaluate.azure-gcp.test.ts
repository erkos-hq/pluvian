import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { buildScope, normalize, Hcl2JsonRoot } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { bindCallArguments } from '../hcl/call-args'
import { AzureResource, GcpResource, Port } from '../vocabulary'

/**
 * A network rule of Azure or Google says the same when a variable, a function or
 * a `dynamic` block gives a part of it as when it is written out. What pluvian
 * does not know may open a port: that is no pass.
 */

const VARIABLES = `
variable "unknown" {}
variable "inbound" {
  default = "Inbound"
}
variable "outbound" {
  default = "Outbound"
}
variable "port" {
  default = "22"
}
variable "ports" {
  default = ["22"]
}
variable "https" {
  default = ["443"]
}
variable "none" {
  default = []
}
variable "null" {
  default = null
}
variable "on" {
  default = true
}
variable "open" {
  default = ["0.0.0.0/0"]
}
variable "closed" {
  default = ["10.0.0.0/8"]
}
variable "egress" {
  default = "EGRESS"
}
locals {
  ssh = {
    direction              = "Inbound"
    access                 = "Allow"
    protocol               = "Tcp"
    destination_port_range = "22"
    source_address_prefix  = "*"
  }
}
`

/** What a rule on SSH says of the resources in `hcl`, in a module that is called
 *  with `given`. */
async function verdicts(
  hcl: string,
  given?: Record<string, unknown>,
): Promise<string[]> {
  const text = VARIABLES + hcl
  const root = (await hcl2json('main.tf', text)) as Hcl2JsonRoot
  const scope = buildScope([root])
  const unkeyed = { key: '', value: undefined, unkeyed: true as const }
  if (given) bindCallArguments(scope, Object.entries(given), unkeyed, new Map())
  else scope.set(ROOT_SCOPE, true)
  const ssh = rule()
    .resource(
      AzureResource.NetworkSecurityGroup,
      AzureResource.NetworkSecurityRule,
      GcpResource.ComputeFirewall,
    )
    .denyIngress(Port.SSH)
    .message('m')
    .validate(0) as { ok: true; value: Rule }
  const report = evaluate([ssh.value], normalize(root, 'main.tf', text, scope))
  return [
    ...report.violations.map((v) => v.detail ?? ''),
    ...report.couldNotEvaluate.map((c) => `unknown: ${c.reason}`),
  ]
}

const OPEN = ['port 22 open to 0.0.0.0/0']
const MAYBE = [
  'unknown: it is not known whether there is such a rule for ingress, or whether its action and protocol open a port',
]
const NOT_KNOWN = ['unknown: ingress port or cidr is an unresolved reference']

type Arguments = Record<string, string | undefined>

/** The arguments of an Azure rule that opens SSH, but for those in `changes`. */
const azure = (changes: Arguments = {}) =>
  Object.entries({
    direction: '"Inbound"',
    access: '"Allow"',
    protocol: '"Tcp"',
    destination_port_range: '"22"',
    source_address_prefix: '"*"',
    ...changes,
  })
    .flatMap(([name, value]) =>
      value === undefined ? [] : `${name} = ${value}`,
    )
    .join('\n')

const PING = azure({ protocol: '"Icmp"', destination_port_range: '"*"' })

const alone = (changes?: Arguments) =>
  `resource "azurerm_network_security_rule" "r" {\n${azure(changes)}\n}`

const group = (...body: string[]) =>
  `resource "azurerm_network_security_group" "g" {\n${body.join('\n')}\n}`

const block = (rule: string) => `security_rule {\n${rule}\n}`

const dynamic = (name: string, list: string, content: string) =>
  `dynamic "${name}" {
    for_each = ${list}
    content {
      ${content}
    }
  }`

/** In each place an Azure rule can be written, next to one for ping in a group. */
async function inAzure(changes: Arguments): Promise<string[][]> {
  const each = dynamic('security_rule', '[1]', azure(changes))
  const list = azure(changes).split('\n').join(',\n')
  return Promise.all(
    [
      alone(changes),
      group(block(PING), block(azure(changes))),
      group(block(PING), each),
      group(`security_rule = [{\n${list}\n}]`),
    ].map((hcl) => verdicts(hcl)),
  )
}
const four = (verdict: string[]) => Array<string[]>(4).fill(verdict)

describe('an Azure rule', () => {
  it('is read when a variable gives its direction or access', async () => {
    expect(await inAzure({ direction: 'var.inbound' })).toEqual(four(OPEN))
    expect(await inAzure({ direction: 'var.outbound' })).toEqual(four([]))
    expect(await inAzure({ access: '"Deny"' })).toEqual(four([]))
    for (const name of ['direction', 'access'])
      expect(await inAzure({ [name]: 'var.unknown' })).toEqual(four(MAYBE))
  })

  it('has its direction and access in any case', async () => {
    expect(
      await inAzure({ direction: '"inbound"', access: '"allow"' }),
    ).toEqual(four(OPEN))
  })

  it('is for everyone when its source says so, in any case', async () => {
    for (const all of ['"*"', '"Internet"', '"internet"', '"Any"'])
      expect(await inAzure({ source_address_prefix: all })).toEqual(four(OPEN))
    expect(
      await inAzure({ source_address_prefix: '"VirtualNetwork"' }),
    ).toEqual(four([]))
  })

  it('is read when a variable gives its port', async () => {
    const list = (value: string): Arguments => ({
      destination_port_range: undefined,
      destination_port_ranges: value,
    })
    expect(await inAzure({ destination_port_range: 'var.port' })).toEqual(
      four(OPEN),
    )
    expect(await inAzure(list('var.ports'))).toEqual(four(OPEN))
    expect(await inAzure(list('["443", var.port]'))).toEqual(four(OPEN))
    expect(await inAzure(list('var.https'))).toEqual(four([]))
    expect(await inAzure(list('concat(var.https, var.ports)'))).toEqual(
      four(OPEN),
    )
    expect(await inAzure(list('var.unknown'))).toEqual(four(NOT_KNOWN))
  })

  it('is read when a variable or a function gives its source', async () => {
    const list = (value: string): Arguments => ({
      source_address_prefix: undefined,
      source_address_prefixes: value,
    })
    for (const open of ['var.open', 'concat(["*"], [])', '["10.0.0.0/8", "*"]'])
      expect(await inAzure(list(open))).toEqual(four(OPEN))
    expect(await inAzure(list('var.closed'))).toEqual(four([]))
    expect(await inAzure(list('var.unknown'))).toEqual(four(NOT_KNOWN))
  })

  // `security_rule = [{ … }]` wants every argument, so these are there as empty.
  it('is read when its other way to name ports or sources is empty', async () => {
    for (const nothing of ['[]', 'null', 'var.none'])
      expect(
        await inAzure({
          destination_port_ranges: nothing,
          source_address_prefixes: nothing,
        }),
      ).toEqual(four(OPEN))
    expect(
      await inAzure({
        destination_port_range: '""',
        destination_port_ranges: '["22"]',
        source_address_prefix: '""',
        source_address_prefixes: '["*"]',
      }),
    ).toEqual(four(OPEN))
  })

  // It is a part of a rule then: in an override file, or a reference to one
  // that is not known. One that is known is read as the rule it holds.
  it('is not known where it does not say what Azure wants', async () => {
    expect(await verdicts(group('security_rule = [var.unknown]'))).toEqual(
      NOT_KNOWN,
    )
    expect(await verdicts(group('security_rule = [local.ssh]'))).toEqual(OPEN)
    const override = 'resource "azurerm_network_security_rule" "r" {'
    for (const part of ['protocol = "Tcp"', 'destination_port_range = "22"'])
      expect(await verdicts(`${override}\n${part}\n}`)).toEqual(NOT_KNOWN)
    expect(await verdicts(alone({ source_address_prefix: undefined }))).toEqual(
      NOT_KNOWN,
    )
  })

  it('has no open source when it is for application groups', async () => {
    expect(
      await inAzure({
        source_address_prefix: undefined,
        source_application_security_group_ids: '[var.unknown]',
      }),
    ).toEqual(four([]))
  })
})

describe('the `dynamic "security_rule"` blocks of an Azure group', () => {
  const each = (list: string) =>
    group(
      block(PING),
      dynamic(
        'security_rule',
        list,
        azure({ destination_port_range: 'security_rule.value' }),
      ),
    )

  it('are one rule for each element', async () => {
    expect(await verdicts(each('["443", "22"]'))).toEqual(OPEN)
    expect(await verdicts(each('var.ports'))).toEqual(OPEN)
    expect(await verdicts(each('var.https'))).toEqual([])
    expect(await verdicts(each('var.none'))).toEqual([])
    expect(await verdicts(each('var.unknown'))).toEqual(NOT_KNOWN)
  })

  it('open no port when what is written in them opens none', async () => {
    for (const closed of [
      { direction: '"Outbound"' },
      { access: '"Deny"' },
      { protocol: '"Icmp"' },
      { destination_port_range: '"443"' },
      { source_address_prefix: '"10.0.0.0/8"' },
    ])
      expect(
        await verdicts(
          group(dynamic('security_rule', 'var.unknown', azure(closed))),
        ),
      ).toEqual([])
  })

  it('may be there or not', async () => {
    const maybe = dynamic('security_rule', 'var.unknown', azure())
    expect(await verdicts(group(maybe))).toEqual(MAYBE)
  })
})

// --- Google ---

const firewall = (sources: string, ...body: string[]) =>
  `resource "google_compute_firewall" "f" {\n${sources}\n${body.join('\n')}\n}`
const ANY = 'source_ranges = ["0.0.0.0/0"]'
const allow = (ports: string) => `allow {\nprotocol = "tcp"\n${ports}\n}`
const SSH = allow('ports = ["22"]')
const ICMP = 'allow {\nprotocol = "icmp"\n}'

describe('a Google firewall', () => {
  it('is read when a variable or a function gives its sources', async () => {
    const from = (value: string) => firewall(`source_ranges = ${value}`, SSH)
    for (const open of ['var.open', 'concat(var.closed, var.open)'])
      expect(await verdicts(from(open))).toEqual(OPEN)
    expect(await verdicts(from('var.closed'))).toEqual([])
    expect(await verdicts(from('var.none'))).toEqual([])
    expect(await verdicts(from('var.unknown'))).toEqual(NOT_KNOWN)
  })

  it('is read when a variable gives its ports', async () => {
    const ports = (value: string) =>
      verdicts(firewall(ANY, ICMP, allow(`ports = ${value}`)))
    expect(await ports('var.ports')).toEqual(OPEN)
    expect(await ports('[var.port]')).toEqual(OPEN)
    expect(await ports('var.https')).toEqual([])
    expect(await ports('var.unknown')).toEqual(NOT_KNOWN)
  })

  it('opens every port when it names none', async () => {
    for (const none of ['[]', 'null', 'var.none'])
      expect(await verdicts(firewall(ANY, allow(`ports = ${none}`)))).toEqual(
        OPEN,
      )
    expect(await verdicts(firewall(ANY, allow('')))).toEqual(OPEN)
  })

  // A caller can give the variable another value, or its default can count.
  it('is not known when a variable without a value gives a part', async () => {
    expect(await verdicts(firewall(ANY, allow('ports = var.null')))).toEqual(
      NOT_KNOWN,
    )
    expect(
      await verdicts(
        firewall('source_ranges = var.null\nsource_tags = ["web"]', SSH),
      ),
    ).toEqual(NOT_KNOWN)
  })

  it('is for what comes in when its direction is `null`', async () => {
    for (const none of ['null', 'var.null'])
      expect(
        await verdicts(firewall(`direction = ${none}\n${ANY}`, SSH)),
      ).toEqual(OPEN)
  })

  it('opens no port when it is for what goes out', async () => {
    for (const direction of ['"EGRESS"', 'var.egress'])
      expect(
        await verdicts(
          firewall(
            `direction = ${direction}\ndestination_ranges = ["0.0.0.0/0"]`,
            SSH,
          ),
        ),
      ).toEqual([])
  })

  // Google wants one of three: without any, this is a part, in an override file.
  it('is not known when it has no source at all', async () => {
    expect(await verdicts(firewall('', SSH))).toEqual(NOT_KNOWN)
    for (const name of ['source_tags', 'source_service_accounts'])
      expect(await verdicts(firewall(`${name} = ["web"]`, SSH))).toEqual([])
  })
})

describe('the `dynamic "allow"` blocks of a Google firewall', () => {
  const each = (list: string, ports = '[allow.value]') =>
    firewall(
      ANY,
      ICMP,
      dynamic('allow', list, `protocol = "tcp"\nports = ${ports}`),
    )

  it('are one rule for each element', async () => {
    expect(await verdicts(each('["443", "22"]'))).toEqual(OPEN)
    expect(await verdicts(each('var.ports'))).toEqual(OPEN)
    expect(
      await verdicts(each('[{ ports = ["22"] }]', 'allow.value.ports')),
    ).toEqual(OPEN)
    expect(
      await verdicts(each('[{ ports = ["443"] }]', 'allow.value.ports')),
    ).toEqual([])
    expect(await verdicts(each('var.https'))).toEqual([])
    expect(await verdicts(each('var.none'))).toEqual([])
    expect(await verdicts(each('var.unknown'))).toEqual(NOT_KNOWN)
  })

  it('may be there or not', async () => {
    expect(await verdicts(each('var.unknown', '["22"]'))).toEqual(MAYBE)
    expect(await verdicts(each('var.unknown', '["443"]'))).toEqual([])
  })

  it('open nothing when they are for something else', async () => {
    const logs = dynamic('log_config', '[1]', 'metadata = "x"')
    expect(await verdicts(firewall(ANY, ICMP, logs))).toEqual([])
  })

  it('are not known when an element leaves out the protocol', async () => {
    const some = dynamic('allow', '[{}]', 'protocol = allow.value.protocol')
    expect(await verdicts(firewall(ANY, some))).toEqual(MAYBE)
  })
})

// `on` is true in the module, and the caller has another one. What it gives is not
// for the module to decide: it may be what opens the port.
describe('a condition that the caller of a module wrote', () => {
  const on = (yes: string, no: string) => `\${var.on ? ${yes} : ${no}}`
  /** With `body` where a variable has the argument, and where an element has. */
  const within = async (
    given: string,
    body: (value: string) => string,
    name: string,
    wrap: (...body: string[]) => string,
  ) => [
    await verdicts(wrap(dynamic(name, '[1]', body('var.given'))), { given }),
    await verdicts(
      wrap(dynamic(name, 'var.list', body(`${name}.value.given`))),
      { list: [{ given }] },
    ),
  ]

  it('is not decided in an Azure rule', async () => {
    for (const [name, yes, no, verdict] of [
      ['direction', '"Outbound"', '"Inbound"', MAYBE],
      ['access', '"Deny"', '"Allow"', MAYBE],
      ['destination_port_range', '"443"', '"22"', NOT_KNOWN],
      ['source_address_prefix', '"10.0.0.0/8"', '"*"', NOT_KNOWN],
    ] as const) {
      const rule = (value: string) => azure({ [name]: value })
      const got = await within(on(yes, no), rule, 'security_rule', group)
      expect([name, ...got]).toEqual([name, verdict, verdict])
    }
    const every = (protocol: string) =>
      azure({ protocol, destination_port_range: '"*"' })
    const icmp = on('"Icmp"', '"Tcp"')
    expect(await within(icmp, every, 'security_rule', group)).toEqual([
      MAYBE,
      MAYBE,
    ])
  })

  it('is not decided in a Google firewall', async () => {
    const open = (...body: string[]) => firewall(ANY, ...body)
    const port = (value: string) => `protocol = "tcp"\nports = [${value}]`
    expect(await within(on('"443"', '"22"'), port, 'allow', open)).toEqual([
      NOT_KNOWN,
      NOT_KNOWN,
    ])
    const protocol = (value: string) => `protocol = ${value}`
    expect(
      await within(on('"icmp"', '"tcp"'), protocol, 'allow', open),
    ).toEqual([MAYBE, MAYBE])
    for (const sources of ['[var.given]', 'var.list'])
      expect(
        await verdicts(firewall(`source_ranges = ${sources}`, SSH), {
          given: on('"10.0.0.0/8"', '"0.0.0.0/0"'),
          list: on('["10.0.0.0/8"]', '["0.0.0.0/0"]'),
        }),
      ).toEqual(NOT_KNOWN)
  })

  // The list is written by the caller, and so is the condition in it.
  it('is not decided when it is an item of a list', async () => {
    const ports = [on('"443"', '"22"')]
    const sources = [on('"10.0.0.0/8"', '"0.0.0.0/0"')]
    for (const use of ['var.list', 'concat(var.list, [])'])
      for (const [hcl, list] of [
        [firewall(ANY, allow(`ports = ${use}`)), ports],
        [firewall(`source_ranges = ${use}`, SSH), sources],
        [
          alone({
            destination_port_range: undefined,
            destination_port_ranges: use,
          }),
          ports,
        ],
        [
          alone({
            source_address_prefix: undefined,
            source_address_prefixes: use,
          }),
          sources,
        ],
      ] as const)
        expect([hcl, ...(await verdicts(hcl, { list }))]).toEqual([
          hcl,
          ...NOT_KNOWN,
        ])
  })
})

describe('a comparison of two types in a list', () => {
  it.each([
    // Terraform compares 3 with 3 here: the port is 22.
    ['3', ['port 22 open to 0.0.0.0/0']],
    ['"3"', NOT_KNOWN],
  ])('goes by the `type` of the variable: %s', async (right, expected) => {
    const hcl = `
      variable "n" {
        type    = number
        default = "3"
      }
      locals {
        ports = [var.n == ${right} ? "22" : "443"]
      }
    `
    expect(
      await verdicts(hcl + firewall(ANY, allow('ports = local.ports'))),
    ).toEqual(expected)
  })
})
