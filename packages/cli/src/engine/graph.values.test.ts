import { describe, expect, it } from 'vitest'
import { buildGraph, formatPath, scopeKey } from './graph'
import type { NormalizedResource, NormalizedValue } from '../hcl/model'

/**
 * What the graph makes of a value that is more than one plain reference: a link
 * for certain, one that there may be, or a value that is not known.
 */
type Values = Record<string, string | NormalizedValue | (string | object)[]>

const valueOf = (v: string | object): NormalizedValue =>
  typeof v !== 'string'
    ? (v as NormalizedValue)
    : v.includes('{')
      ? { kind: 'unresolved', expr: v }
      : { kind: 'literal', value: v }

/** A resource by its address, with its values as they are written. */
const unknown = (expr: string, because?: string): NormalizedValue => ({
  kind: 'unresolved',
  expr,
  ...(because ? { because } : {}),
})

function res(
  address: string,
  values: Values = {},
  file = 'main.tf',
): NormalizedResource {
  const [type, name] = address.split('.') as [string, string]
  const all = Object.entries(values)
  return {
    type: type as never,
    name,
    file,
    line: 1,
    ingress: [],
    tags: { kind: 'resolved', keys: [] },
    attributes: Object.fromEntries(
      all.flatMap(([k, v]) => (Array.isArray(v) ? [] : [[k, valueOf(v)]])),
    ),
    lists: Object.fromEntries(
      all.flatMap(([k, v]) =>
        Array.isArray(v)
          ? [[k, { kind: 'resolved', items: v.map(valueOf) }]]
          : [],
      ),
    ),
  }
}

/** What a text of a call is, in the module that has it. */
const given = (expr: string): NormalizedValue => ({
  kind: 'unresolved',
  expr,
  given: true,
})

const IGW = 'aws_internet_gateway'
const at = (address: string, file = 'main.tf') => scopeKey(file, address)

/** `public` has a route to the internet, `private` has a table without one. */
const NETWORK = [
  res('aws_subnet.public'),
  res('aws_subnet.private'),
  res('aws_subnet.bare'),
  res('aws_route_table.public', {
    'route.gateway_id': '${aws_internet_gateway.igw.id}',
  }),
  res('aws_route_table.private'),
  res('aws_internet_gateway.igw'),
  res('aws_nat_gateway.n'),
  res('aws_route_table_association.public', {
    subnet_id: '${aws_subnet.public.id}',
    route_table_id: '${aws_route_table.public.id}',
  }),
  res('aws_route_table_association.private', {
    subnet_id: '${aws_subnet.private.id}',
    route_table_id: '${aws_route_table.private.id}',
  }),
]

type Verdict = 'reaches' | 'may reach' | 'does not reach'
const verdictOf = (r: { reachable: boolean; conditional: boolean }): Verdict =>
  r.reachable ? 'reaches' : r.conditional ? 'may reach' : 'does not reach'

/** Whether `aws_instance.web` with this `subnet_id` reaches the internet. */
const reach = (
  subnet: string | NormalizedValue,
  more: NormalizedResource[] = [],
  network = NETWORK,
) =>
  buildGraph([
    res('aws_instance.web', { subnet_id: subnet }),
    ...network,
    ...more,
  ]).canReach(at('aws_instance.web'), IGW, 'both', ['routing'])

describe('the graph: a value that is more than a reference', () => {
  it.each<[string, Verdict]>([
    ['${aws_subnet.public.id}', 'reaches'],
    ['${aws_subnet.public[0].id}', 'reaches'],
    ['${element(aws_subnet.public[*].id, count.index)}', 'reaches'],
    ['${one([aws_subnet.public.id])}', 'reaches'],
    ['${try(aws_subnet.public.id, null)}', 'reaches'],
    ['${[for s in aws_subnet.public : s.id][0]}', 'reaches'],
    ['${element(aws_subnet.private[*].id, count.index)}', 'does not reach'],
    ['${var.x ? aws_subnet.public.id : null}', 'may reach'],
    ['${var.x ? aws_subnet.private.id : aws_subnet.public.id}', 'may reach'],
    [
      '${element([aws_subnet.private.id, aws_subnet.public.id], 0)}',
      'may reach',
    ],
    // None of those that it can be has a way there.
    ['${var.x ? aws_subnet.private.id : null}', 'does not reach'],
    ['${var.x ? aws_subnet.private.id : var.id}', 'may reach'],
    ['${var.ids[0]}', 'may reach'],
    ['${local.ids["a"]}', 'may reach'],
    ['${data.aws_subnet.x.id}', 'may reach'],
    ['${module.vpc.subnet_id}', 'may reach'],
    ['${each.value.subnet_id}', 'may reach'],
    ['${lookup(var.ids, "a")}', 'may reach'],
    // Another attribute than what the subnet is.
    ['${aws_subnet.private.tags["o"]}', 'may reach'],
    ['${aws_nat_gateway.n.subnet_id}', 'may reach'],
    // What pluvian has no resource for.
    ['${aws_subnet.elsewhere.id}', 'may reach'],
    ['${var.x ? aws_subnet.elsewhere.id : null}', 'may reach'],
    ['${var.x ? (var.y ? aws_subnet.public.id : null) : null}', 'may reach'],
    ['subnet-1', 'does not reach'],
    ['${null}', 'does not reach'],
  ])('%s %s', (subnet, verdict) => {
    expect(verdictOf(reach(subnet))).toBe(verdict)
  })

  it('takes one with no text as left out', () => {
    expect(verdictOf(reach({ kind: 'unresolved', expr: '' }))).toBe(
      'does not reach',
    )
  })

  it('shows the way that is certain', () => {
    const graph = buildGraph([
      res('aws_instance.web', {
        subnet_id: '${one(aws_subnet.public[*].id)}',
      }),
      ...NETWORK,
    ])
    const path = graph.pathTo(at('aws_instance.web'), IGW, 'both', ['routing'])
    expect(path?.map((edge) => edge.via)).toEqual([
      'subnet_id',
      'subnet_id',
      'route_table_id',
      'route.gateway_id',
    ])
  })

  it('has no way to show where there only may be one', () => {
    const graph = buildGraph([
      res('aws_instance.web', {
        subnet_id: '${var.x ? aws_subnet.public.id : null}',
      }),
      ...NETWORK,
    ])
    expect(
      graph.pathTo(at('aws_instance.web'), IGW, 'both', ['routing']),
    ).toBeNull()
  })

  it('reads one in a list, and each part of a list that is one value', () => {
    const web = (ids: Values[string]) =>
      verdictOf(
        buildGraph([
          res('azurerm_linux_virtual_machine.vm', {
            network_interface_ids: ids,
          }),
          res('azurerm_network_interface.open', {
            'ip_configuration.public_ip_address_id':
              '${azurerm_public_ip.pub.id}',
          }),
          res('azurerm_network_interface.closed'),
          res('azurerm_public_ip.pub'),
        ]).canReach(
          at('azurerm_linux_virtual_machine.vm'),
          'azurerm_public_ip',
          'both',
          ['routing'],
        ),
      )
    const open = '${azurerm_network_interface.open.id}'
    const closed = '${azurerm_network_interface.closed.id}'
    expect(web([closed, open])).toBe('reaches')
    expect(web([closed])).toBe('does not reach')
    expect(web(JSON.stringify([closed, open]))).toBe('reaches')
    expect(web(JSON.stringify([closed, '${var.nic}']))).toBe('may reach')
    expect(web('${azurerm_network_interface.open[*].id}')).toBe('reaches')
  })
})

describe('the graph: a value of another resource', () => {
  /** An association with a table that leads to the internet, or to none. */
  const association = (subnet: string, table = 'public') =>
    res('aws_route_table_association.more', {
      subnet_id: subnet,
      route_table_id: `\${aws_route_table.${table}.id}`,
    })
  const web = '${aws_subnet.bare.id}'

  it.each<[string, Verdict]>([
    ['${element(aws_subnet.bare[*].id, count.index)}', 'reaches'],
    ['${var.x ? aws_subnet.bare.id : null}', 'may reach'],
    ['${element(concat(aws_subnet.bare[*].id, var.more), 0)}', 'may reach'],
    // It names others only.
    ['${var.x ? aws_subnet.private.id : null}', 'does not reach'],
    // It does not say which, so it can be that one.
    ['${var.ids[count.index]}', 'may reach'],
    ['${module.vpc.subnet_id}', 'may reach'],
  ])('%s of a table that leads there: %s', (subnet, verdict) => {
    expect(verdictOf(reach(web, [association(subnet)]))).toBe(verdict)
  })

  it('matters only where it leads there', () => {
    const open = association('${var.id}', 'private')
    expect(verdictOf(reach(web, [open]))).toBe('does not reach')
  })

  it('leads there also by a route that is a resource of its own', () => {
    const network = [
      ...NETWORK,
      res('aws_route_table.split'),
      res('aws_route.out', {
        route_table_id: '${aws_route_table.split.id}',
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
    ]
    const open = association('${var.id}', 'split')
    expect(verdictOf(reach(web, [open], network))).toBe('may reach')
  })

  it('leads there also where its own way there is not certain', () => {
    const open = res('aws_route_table_association.more', {
      subnet_id: '${var.id}',
      route_table_id: '${var.x ? aws_route_table.public.id : null}',
    })
    expect(verdictOf(reach(web, [open]))).toBe('may reach')
  })

  it('is each of its values, and each resource with one', () => {
    const edge = (values: Values, name: string) =>
      res(`aws_route_table_association.${name}`, {
        route_table_id: '${aws_route_table.public.id}',
        ...values,
      })
    const [gateway, subnet] = [
      edge({ gateway_id: '${var.g}' }, 'g'),
      edge({ subnet_id: '${var.s}' }, 's'),
    ]
    expect(verdictOf(reach(web, [gateway!, subnet!]))).toBe('may reach')
    expect(verdictOf(reach(web, [subnet!, gateway!]))).toBe('may reach')
    // An instance is in a subnet beside those that have it.
    const other = [
      res('aws_instance.o', {
        subnet_id: '${var.id}',
        network_interface_id: '${aws_network_interface.n.id}',
      }),
      res('aws_network_interface.n', { subnet_id: '${aws_subnet.public.id}' }),
    ]
    const inPrivate = '${aws_subnet.private.id}'
    expect(verdictOf(reach(inPrivate, other))).toBe('may reach')
    expect(verdictOf(reach(inPrivate, [subnet!, ...other]))).toBe('may reach')
  })

  // A subnet has one table: one that says which it has takes no other.
  it('does not matter for a subnet that has a table for certain', () => {
    const open = association('${var.id}')
    expect(verdictOf(reach('${aws_subnet.private.id}', [open]))).toBe(
      'does not reach',
    )
    const named = association('${var.x ? aws_subnet.private.id : null}')
    expect(verdictOf(reach('${aws_subnet.private.id}', [named]))).toBe(
      'may reach',
    )
  })

  it('matters where the table that it has may not be there', () => {
    const open = association('${var.id}')
    const unsure = { ...association('${aws_subnet.bare.id}', 'private') }
    const network = [...NETWORK, { ...unsure, name: 'unsure' }]
    expect(verdictOf(reach(web, [open], network))).toBe('does not reach')
    const mayNotBe = [
      ...NETWORK,
      { ...unsure, name: 'unsure', maybeNone: true as const },
    ]
    expect(verdictOf(reach(web, [open], mayNotBe))).toBe('may reach')
    const maybeBare = [
      ...NETWORK,
      {
        ...association('${var.x ? aws_subnet.bare.id : null}', 'private'),
        name: 'unsure',
      },
    ]
    expect(verdictOf(reach(web, [open], maybeBare))).toBe('may reach')
  })

  it('does not matter where it is of another kind, or in another module', () => {
    const gateway = res('aws_route_table_association.edge', {
      gateway_id: '${var.id}',
      route_table_id: '${aws_route_table.public.id}',
    })
    expect(verdictOf(reach(web, [gateway]))).toBe('does not reach')
    const elsewhere = [
      ...NETWORK,
      association('${var.id}'),
      res('aws_instance.web', { subnet_id: web }),
    ].map((r) => ({ ...r, file: `m/${r.file} (m)` }))
    expect(verdictOf(reach(web, elsewhere))).toBe('does not reach')
  })

  it('matters for no question that goes forward only', () => {
    const graph = buildGraph([
      res('aws_instance.web', { subnet_id: web }),
      ...NETWORK,
      association('${var.id}'),
      association('${var.x ? aws_subnet.bare.id : null}'),
    ])
    expect(
      graph.canReach(at('aws_instance.web'), IGW, 'forward', ['routing']),
    ).toEqual({ reachable: false, conditional: false })
  })
})

// `x ? private : public` is one of the two. So it is no way from one to the other.
describe('the graph: what one value may be is not all of it at once', () => {
  const EITHER = '${var.x ? aws_subnet.private.id : aws_subnet.public.id}'
  const either = (values: Values = {}, address = 'aws_instance.either') =>
    res(address, { subnet_id: EITHER, ...values })

  it('says nothing of the others in the same subnet', () => {
    const inPrivate = '${aws_subnet.private.id}'
    expect(verdictOf(reach(inPrivate, [either()]))).toBe('does not reach')
    // The instances of one resource have the same value.
    expect(verdictOf(reach(inPrivate, [either(), either()]))).toBe(
      'does not reach',
    )
    const open = res('aws_instance.either', {
      subnet_id: '${var.x ? aws_subnet.private.id : var.id}',
    })
    expect(verdictOf(reach(inPrivate, [open]))).toBe('does not reach')
    expect(verdictOf(reach(EITHER, [either()]))).toBe('may reach')
  })

  it('says nothing either where it has another value that leads nowhere', () => {
    const more = [
      either({ network_interface_id: '${aws_network_interface.n.id}' }),
      res('aws_network_interface.n'),
    ]
    expect(verdictOf(reach('${aws_subnet.private.id}', more))).toBe(
      'does not reach',
    )
  })

  it('goes on by another value of the same resource', () => {
    const association = res('aws_route_table_association.either', {
      subnet_id: EITHER,
      route_table_id: '${aws_route_table.public.id}',
    })
    expect(verdictOf(reach('${aws_subnet.private.id}', [association]))).toBe(
      'may reach',
    )
  })

  it('goes on by each of them where it comes there in another way', () => {
    // web → n ← either, which may be in the public subnet; and web is itself in
    // the private one, from where either is come to first.
    const more = [
      either({ network_interface_id: '${aws_network_interface.n.id}' }),
      res('aws_network_interface.n', {
        network_interface_id: '${aws_network_interface.o.id}',
      }),
      res('aws_network_interface.o'),
    ]
    const graph = buildGraph([
      res('aws_instance.web', {
        subnet_id: '${aws_subnet.private.id}',
        network_interface_id: '${aws_network_interface.o.id}',
      }),
      ...NETWORK,
      ...more,
    ])
    expect(
      verdictOf(
        graph.canReach(at('aws_instance.web'), IGW, 'both', ['routing']),
      ),
    ).toBe('may reach')
  })

  // A virtual machine has all the interfaces of its list.
  it('is all of a list', () => {
    const graph = buildGraph([
      res('azurerm_linux_virtual_machine.vm', {
        network_interface_ids:
          '${var.x ? [azurerm_network_interface.a.id, azurerm_network_interface.b.id] : []}',
      }),
      res('azurerm_network_interface.a'),
      res('azurerm_network_interface.b', {
        'ip_configuration.public_ip_address_id': '${azurerm_public_ip.p.id}',
      }),
      res('azurerm_public_ip.p'),
    ])
    expect(
      verdictOf(
        graph.canReach(
          at('azurerm_network_interface.a'),
          'azurerm_public_ip',
          'both',
          ['routing'],
        ),
      ),
    ).toBe('may reach')
  })

  it('gives each resource its own answer, in any order', () => {
    const graph = buildGraph([
      res('aws_instance.web', { subnet_id: '${aws_subnet.private.id}' }),
      either(),
      ...NETWORK,
    ])
    const ask = (address: string) =>
      verdictOf(graph.canReach(at(address), IGW, 'both', ['routing']))
    expect(ask('aws_instance.web')).toBe('does not reach')
    expect(ask('aws_instance.either')).toBe('may reach')
    expect(ask('aws_instance.web')).toBe('does not reach')
  })

  it('leads nowhere for a value of another resource', () => {
    // The table of `more` leads to the private subnet, and by `either` no further.
    const more = res('aws_route_table_association.more', {
      subnet_id: '${var.id}',
      route_table_id: '${aws_route_table.private.id}',
    })
    expect(verdictOf(reach('${aws_subnet.bare.id}', [either(), more]))).toBe(
      'does not reach',
    )
  })
})

describe('the graph: what a call gives a module', () => {
  const FILE = 'm/main.tf (m)'
  const inModule = (subnet: NormalizedValue) =>
    verdictOf(
      buildGraph([
        ...NETWORK,
        res('aws_instance.web', { subnet_id: subnet }, FILE),
      ]).canReach(at('aws_instance.web', FILE), IGW, 'both', ['routing']),
    )

  it('may be the resource of that name of a caller', () => {
    expect(inModule(given('${aws_subnet.public.id}'))).toBe('may reach')
    expect(inModule(given('${aws_subnet.private.id}'))).toBe('does not reach')
    expect(inModule(given('${aws_subnet.elsewhere.id}'))).toBe('may reach')
    expect(inModule(given('${var.id}'))).toBe('may reach')
  })

  it('is no name of a caller where the module has written it', () => {
    expect(inModule(valueOf('${aws_subnet.public.id}'))).toBe('may reach')
    expect(inModule(valueOf('${aws_subnet.private.id}'))).toBe('may reach')
  })

  it('may be the resource of that name in the module itself', () => {
    const graph = buildGraph([
      res('aws_subnet.public'),
      ...NETWORK.map((r) => ({ ...r, file: FILE })),
      res(
        'aws_instance.web',
        { subnet_id: given('${var.x ? null : aws_subnet.public.id}') },
        FILE,
      ),
    ])
    expect(
      verdictOf(
        graph.canReach(at('aws_instance.web', FILE), IGW, 'both', ['routing']),
      ),
    ).toBe('may reach')
  })

  // The resource in the module is what makes the one of the caller public.
  it('counts for the resource of the caller too', () => {
    const graph = buildGraph([
      ...NETWORK,
      res('aws_instance.web', { subnet_id: '${aws_subnet.bare.id}' }),
      res('aws_instance.other', { subnet_id: '${aws_subnet.private.id}' }),
      res(
        'aws_route_table_association.a',
        {
          subnet_id: given('${aws_subnet.bare.id}'),
          route_table_id: given('${aws_route_table.public.id}'),
        },
        FILE,
      ),
    ])
    const ask = (address: string) =>
      verdictOf(graph.canReach(at(address), IGW, 'both', ['routing']))
    expect(ask('aws_instance.web')).toBe('may reach')
    expect(ask('aws_instance.other')).toBe('does not reach')
  })
})

describe('the graph: two resources that share a third', () => {
  const share = (...resources: NormalizedResource[]) =>
    buildGraph([
      res('aws_security_group.a'),
      res('aws_security_group.b'),
      res('aws_vpc.v'),
      ...resources,
    ]).sharedWith(at('aws_db_instance.db'), 'aws_security_group', 'aws_lb')
  const db = (...groups: string[]) =>
    res('aws_db_instance.db', { vpc_security_group_ids: groups })
  const lb = (...groups: string[]) =>
    res('aws_lb.lb', { security_groups: groups })
  const A = '${aws_security_group.a.id}'
  const B = '${aws_security_group.b.id}'

  it.each<[string, NormalizedResource, NormalizedResource, Verdict]>([
    ['both name it', db(A), lb(A, B), 'reaches'],
    ['they name two', db(A), lb(B), 'does not reach'],
    [
      'one may name it',
      db(A),
      lb('${var.x ? aws_security_group.a.id : null}'),
      'may reach',
    ],
    [
      'one may name another',
      db(A),
      lb('${var.x ? aws_security_group.b.id : null}'),
      'does not reach',
    ],
    ['the other does not say which', db(A), lb(B, '${var.group}'), 'may reach'],
    [
      'this one does not say which',
      db('${module.db.group}'),
      lb(A),
      'may reach',
    ],
    ['this one has none', db(), lb('${var.group}'), 'does not reach'],
    [
      'neither says which',
      db('${var.x ? aws_security_group.a.id : null}'),
      lb('${var.group}'),
      'may reach',
    ],
    [
      'both have the one of a network',
      db('${aws_vpc.v.default_security_group_id}'),
      lb('${aws_vpc.v.default_security_group_id}'),
      'may reach',
    ],
    [
      'one has those of the other',
      db('${aws_lb.lb.security_groups}'),
      lb(A),
      'may reach',
    ],
  ])('%s', (_, one, other, verdict) => {
    expect(verdictOf(share(one, other))).toBe(verdict)
  })

  it('is no other link, and not the resource itself', () => {
    const graph = buildGraph([
      res('aws_security_group.a'),
      res('aws_db_instance.db', { vpc_security_group_ids: [A] }),
      res('aws_db_instance.other', { note: A }),
      res('aws_lb.lb', { note: A }),
    ])
    const ask = (db: string, other: string) =>
      verdictOf(graph.sharedWith(at(db), 'aws_security_group', other))
    expect(ask('aws_db_instance.db', 'aws_db_instance')).toBe('reaches')
    expect(ask('aws_db_instance.other', 'aws_db_instance')).toBe(
      'does not reach',
    )
    const alone = buildGraph([
      res('aws_security_group.a'),
      res('aws_db_instance.db', { vpc_security_group_ids: [A] }),
    ])
    expect(
      verdictOf(
        alone.sharedWith(
          at('aws_db_instance.db'),
          'aws_security_group',
          'aws_db_instance',
        ),
      ),
    ).toBe('does not reach')
  })

  // Whom a group lets in is not who has it.
  it('does not go by the groups that the shared one lets in', () => {
    const graph = buildGraph([
      res('aws_security_group.a', {
        'ingress.security_groups': ['${var.app}'],
      }),
      db(A),
      lb(B),
      res('aws_security_group.b'),
    ])
    expect(
      graph.sharedWith(
        at('aws_db_instance.db'),
        'aws_security_group',
        'aws_lb',
      ),
    ).toEqual({ reachable: false, conditional: false })
  })
})

describe('the graph: resources with two values of the network', () => {
  const NIC = 'aws_network_interface.n'
  const nic = (subnet_id: string) => res(NIC, { subnet_id })
  const both = (network_interface_id: string, subnet_id: string) =>
    res('aws_instance.both', { network_interface_id, subnet_id })
  const privateOr = (other: string) =>
    `\${var.x ? aws_subnet.private.id : ${other}}`

  // `aws_instance.web` is in the private subnet, and so may the other one be.
  it.each<[string, NormalizedResource[], Verdict]>([
    [
      'one that is known and one that may be this subnet',
      [
        both(`\${${NIC}.id}`, privateOr('aws_subnet.bare.id')),
        nic('${aws_subnet.public.id}'),
      ],
      'may reach',
    ],
    [
      'one that is known and one that is this subnet or the public one',
      [
        both(`\${${NIC}.id}`, privateOr('aws_subnet.public.id')),
        nic('${aws_subnet.public.id}'),
      ],
      'may reach',
    ],
    [
      'only the one that is this subnet or the public one',
      [both('nic-1', privateOr('aws_subnet.public.id'))],
      'does not reach',
    ],
    [
      'the same, where none leads there',
      [
        both(`\${${NIC}.id}`, privateOr('aws_subnet.bare.id')),
        nic('${aws_subnet.bare.id}'),
      ],
      'does not reach',
    ],
    [
      'one that is not known beside one that is this subnet or not known',
      [both('${var.nic}', privateOr('var.id'))],
      'may reach',
    ],
    [
      'only the one that is this subnet or not known',
      [both('nic-1', privateOr('var.id'))],
      'does not reach',
    ],
    [
      'one that is not known, for one that is this subnet or not known',
      [both('${var.nic}', '${aws_subnet.public.id}'), nic(privateOr('var.id'))],
      'may reach',
    ],
  ])('%s', (_, more, verdict) => {
    expect(verdictOf(reach('${aws_subnet.private.id}', more))).toBe(verdict)
    // The order of the resources does not count, nor that of their attributes.
    const turned = more.map((r) => ({
      ...r,
      attributes: Object.fromEntries(Object.entries(r.attributes).reverse()),
    }))
    const last = buildGraph([
      ...turned.reverse(),
      ...[...NETWORK].reverse(),
      res('aws_instance.web', { subnet_id: '${aws_subnet.private.id}' }),
    ])
    expect(
      verdictOf(
        last.canReach(at('aws_instance.web'), IGW, 'both', ['routing']),
      ),
    ).toBe(verdict)
  })
})

describe('the graph: a route table association that is not known', () => {
  const table = (more: Values) => res('aws_route_table_association.t', more)

  it('can be that of a table that has another one', () => {
    const gateway_id = '${aws_internet_gateway.igw.id}'
    expect(
      verdictOf(
        reach('${aws_subnet.private.id}', [
          table({ route_table_id: '${var.t}', gateway_id }),
        ]),
      ),
    ).toBe('may reach')
  })

  it('is of one subnet only', () => {
    const subnet_id = '${var.x ? aws_subnet.public.id : var.id}'
    expect(
      verdictOf(reach('${aws_subnet.bare.id}', [table({ subnet_id })])),
    ).toBe('does not reach')
  })
})

describe('the graph: a resource that is looked for, with a value of its own', () => {
  const NIC = 'aws_network_interface'
  const graph = buildGraph([
    ...NETWORK,
    res('aws_instance.web', { subnet_id: '${aws_subnet.private.id}' }),
    res('aws_instance.unknown', { subnet_id: '${var.id}' }),
    res(`${NIC}.n`, {
      subnet_id: '${var.x ? aws_subnet.private.id : var.id}',
    }),
  ])
  const ask = (name: string, way: 'both' | 'forward') =>
    verdictOf(graph.canReach(at(`aws_instance.${name}`), NIC, way, ['routing']))

  it('may be reached by what the value can be', () => {
    expect(ask('web', 'both')).toBe('may reach')
  })

  it('may be reached by a value that is not known, also in one way', () => {
    expect(ask('unknown', 'forward')).toBe('may reach')
    expect(ask('web', 'forward')).toBe('does not reach')
  })
})

describe('the graph: a name that the call of a module gave', () => {
  const inModule = (
    resources: readonly NormalizedResource[],
    file: string,
  ): NormalizedResource[] => resources.map((r) => ({ ...r, file }))
  const verdictAt = (file: string, resources: NormalizedResource[]) =>
    verdictOf(
      buildGraph([
        res(
          'aws_instance.web',
          { subnet_id: given('${aws_subnet.public.id}') },
          file,
        ),
        ...resources,
      ]).canReach(at('aws_instance.web', file), IGW, 'both', ['routing']),
    )

  it('can be of each module on the way to the root', () => {
    // The nearer ones have a subnet of that name with no way out.
    const [a, ab, abc] = [
      'a/main.tf (a)',
      'a/main.tf (a) › b/main.tf (b)',
      'a/main.tf (a) › b/main.tf (b) › c/main.tf (c)',
    ]
    const subnet = [res('aws_subnet.public')]
    const own = inModule(subnet, abc)
    expect(verdictAt(abc, own)).toBe('does not reach')
    for (const caller of ['main.tf', a, ab])
      expect(
        verdictAt(abc, [
          ...own,
          ...(caller === ab ? [] : inModule(subnet, ab)),
          ...inModule(NETWORK, caller),
        ]),
      ).toBe('may reach')
  })

  it('is another one than the same name in the module', () => {
    const file = 'm/main.tf (m)'
    const group = '${aws_security_group.a.id}'
    const graph = buildGraph([
      res('aws_security_group.a'),
      res('aws_lb.lb', { security_groups: [group] }),
      res('aws_security_group.a', {}, file),
      res(
        'aws_db_instance.db',
        { vpc_security_group_ids: [group, given(group)] },
        file,
      ),
    ])
    expect(
      verdictOf(
        graph.sharedWith(
          at('aws_db_instance.db', file),
          'aws_security_group',
          'aws_lb',
        ),
      ),
    ).toBe('may reach')
  })
})

describe('the graph: a group that is shared, asked for two types', () => {
  const group = '${aws_security_group.a.id}'
  const verdicts = (db: string, lb: string) => {
    const graph = buildGraph([
      res('aws_security_group.a'),
      res('aws_db_instance.db', { vpc_security_group_ids: [db] }),
      res('aws_lb.lb', { security_groups: [lb] }),
    ])
    const ask = (type: string) =>
      verdictOf(
        graph.sharedWith(at('aws_db_instance.db'), 'aws_security_group', type),
      )
    return [ask('aws_elb'), ask('aws_lb'), ask('aws_elb')]
  }

  it('does not ask for the subnets of the two', () => {
    const graph = buildGraph([
      res('aws_security_group.a'),
      res('aws_security_group.b'),
      res('aws_db_instance.db', {
        subnet_id: '${var.id}',
        vpc_security_group_ids: [group],
      }),
      res('aws_lb.lb', {
        subnet_id: '${var.id}',
        security_groups: ['${aws_security_group.b.id}'],
      }),
    ])
    expect(
      verdictOf(
        graph.sharedWith(
          at('aws_db_instance.db'),
          'aws_security_group',
          'aws_lb',
        ),
      ),
    ).toBe('does not reach')
  })

  it.each<[string, string, Verdict]>([
    [group, group, 'reaches'],
    [group, '${var.id}', 'may reach'],
    ['${var.x ? aws_security_group.a.id : null}', group, 'may reach'],
  ])('%s and %s', (db, lb, verdict) => {
    expect(verdicts(db, lb)).toEqual([
      'does not reach',
      verdict,
      'does not reach',
    ])
  })
})

describe('the graph: an attribute of what is reached', () => {
  const ask = (...keys: NormalizedResource[]) =>
    verdictOf(
      buildGraph([
        res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.k.arn}' }),
        ...keys,
      ]).reachableAttr(
        at('aws_s3_bucket.b'),
        'aws_kms_key',
        'key_usage',
        ['SIGN_VERIFY'],
        'both',
      ),
    )
  const key = (usage?: string) =>
    res('aws_kms_key.k', usage === undefined ? {} : { key_usage: usage })

  it('may be the value where it is not known', () => {
    expect(ask(key('SIGN_VERIFY'))).toBe('reaches')
    expect(ask(key('ENCRYPT_DECRYPT'))).toBe('does not reach')
    expect(ask(key())).toBe('does not reach')
    expect(ask(key('${var.usage}'))).toBe('may reach')
  })

  it('is asked for each attribute and each value on its own', () => {
    const graph = buildGraph([
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.k.arn}' }),
      res('aws_kms_key.k', { key_usage: 'A', key_spec: 'B' }),
    ])
    const has = (attr: string, value: string) =>
      verdictOf(
        graph.reachableAttr(
          at('aws_s3_bucket.b'),
          'aws_kms_key',
          attr,
          [value],
          'both',
        ),
      )
    expect(has('key_usage', 'X')).toBe('does not reach')
    expect(has('key_spec', 'B')).toBe('reaches')
    expect(has('key_usage', 'A')).toBe('reaches')
    expect(has('key_spec', 'A')).toBe('does not reach')
  })

  it('is that of the type that is asked for', () => {
    const graph = buildGraph([
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.k.arn}', tier: 'A' }),
      res('aws_kms_key.k', { tier: 'B' }),
    ])
    const has = (type: string, value: string) =>
      verdictOf(
        graph.reachableAttr(
          at('aws_s3_bucket.b'),
          type,
          'tier',
          [value],
          'both',
        ),
      )
    expect(has('aws_ebs_volume', 'B')).toBe('does not reach')
    expect(has('aws_kms_key', 'B')).toBe('reaches')
    expect(has('aws_kms_key', 'A')).toBe('does not reach')
  })

  it.each<[unknown, string | number, Verdict]>([
    ['A', 'A', 'reaches'],
    [true, 'true', 'reaches'],
    [7, '7', 'reaches'],
    [7, 7, 'reaches'],
    ['7', 7, 'reaches'],
    [7, 8, 'does not reach'],
    [['A'], 'A', 'does not reach'],
  ])('is compared as text: %j is %j', (value, wanted, verdict) => {
    const [key] = [res('aws_kms_key.k')]
    const graph = buildGraph([
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.k.arn}' }),
      {
        ...key!,
        attributes: {
          tier: { kind: 'literal', value } as NormalizedValue,
        },
      },
    ])
    expect(
      verdictOf(
        graph.reachableAttr(
          at('aws_s3_bucket.b'),
          'aws_kms_key',
          'tier',
          [wanted],
          'both',
        ),
      ),
    ).toBe(verdict)
  })

  // `.denyIfReachableAttr()` follows the attributes that have no type too.
  it.each([
    ['${aws_s3_bucket.other.id}', 'reaches'],
    // Two settings of one bucket, which a module makes.
    ['${module.bucket.id}', 'reaches'],
    ['${var.name}', 'does not reach'],
    ['${local.name}', 'does not reach'],
    ['${data.aws_s3_bucket.b.id}', 'does not reach'],
    // Such a text can say anything: that a key may not be used, for one.
    ['${var.env}: not ${aws_s3_bucket.other.id}', 'does not reach'],
  ])('is over an attribute without a type: %s %s', (bucket, verdict) => {
    const graph = buildGraph([
      res('aws_s3_bucket_policy.p', { bucket }),
      res('aws_s3_bucket_versioning.v', { bucket, status: 'Disabled' }),
    ])
    expect(
      verdictOf(
        graph.reachableAttr(
          at('aws_s3_bucket_policy.p'),
          'aws_s3_bucket_versioning',
          'status',
          ['Disabled'],
          'both',
        ),
      ),
    ).toBe(verdict)
  })

  /** Whether a bucket comes to the key of a setting that has it as `bucket`. */
  const keyOf = (
    address: string,
    bucket: string | NormalizedValue | string[],
    file = 'main.tf',
    ...more: NormalizedResource[]
  ) =>
    verdictOf(
      buildGraph([
        res('aws_s3_bucket.b'),
        res('aws_s3_bucket.other'),
        res('aws_s3_bucket.réseau'),
        res('aws_s3_bucket_logging.s', { bucket, kms_key_id: K }, file),
        res('aws_kms_key.k', { tier: 'A' }, file),
        ...more,
      ]).reachableAttr(at(address), 'aws_kms_key', 'tier', ['A'], 'both'),
    )
  const K = '${aws_kms_key.k.arn}'
  const NO = 'does not reach'
  const MAY = 'may reach'

  it.each<[string | string[], Verdict]>([
    ['${aws_s3_bucket.b.id}', 'reaches'],
    ['${one(aws_s3_bucket.b[*].id)}', 'reaches'],
    ['${try(aws_s3_bucket.b.id, null)}', 'reaches'],
    ['${element(aws_s3_bucket.b[*].id, count.index)}', 'reaches'],
    [['${aws_s3_bucket.other.id}', '${one([aws_s3_bucket.b.id])}'], 'reaches'],
    ['${var.x ? aws_s3_bucket.b.id : null}', 'may reach'],
    ['${var.x ? aws_s3_bucket.other.id : aws_s3_bucket.b.id}', 'may reach'],
    ['${var.x ? aws_s3_bucket.b[0].id : var.id}', 'may reach'],
    ['${try(aws_s3_bucket.b[0].id, var.id)}', 'may reach'],
    ['${coalesce(var.id, aws_s3_bucket.b.id)}', 'may reach'],
    // One side can be it, and the other one is a text with its name.
    ['${var.x ? aws_s3_bucket.b.id : "${aws_s3_bucket.b.id}-a"}', 'may reach'],
    ['${[format("%s-a", aws_s3_bucket.b.id), aws_s3_bucket.b.id][var.n]}', MAY],
    // The first name counts, also in a text of what is not read.
    ['${jsonencode({ of = "${aws_s3_bucket.b.arn}/*" })}', 'reaches'],
    // What is not read only says something of it: a policy, for one.
    ['${jsonencode({ of = aws_s3_bucket.b.arn })}', 'does not reach'],
    ['${format("%s-logs", aws_s3_bucket.b.id)}', 'does not reach'],
    // The bucket is in the text for certain, whatever the text is.
    ['${aws_s3_bucket.b.id}-logs', 'reaches'],
    ['logs-${aws_s3_bucket.b.id}', 'reaches'],
    [
      '${var.x ? format("%s-logs", aws_s3_bucket.b.id) : null}',
      'does not reach',
    ],
    ['${var.x ? aws_s3_bucket.other.id : null}', 'does not reach'],
    ['${one(aws_s3_bucket.other[*].id)}', 'does not reach'],
    // Most resources have such a value, and it names none.
    ['${var.name}', 'does not reach'],
    ['${module.other.name}', 'does not reach'],
  ])('reads one without a type as an expression: %s: %s', (bucket, verdict) => {
    expect(keyOf('aws_s3_bucket.b', bucket)).toBe(verdict)
  })

  it('reads each letter of a name', () => {
    const bucket = '${aws_s3_bucket.réseau.id}'
    expect(keyOf('aws_s3_bucket.réseau', bucket)).toBe('reaches')
  })

  it('may be reached by what a call gives a module', () => {
    const inModule = 'm/main.tf (m)'
    const b = given('${aws_s3_bucket.b.id}')
    expect(keyOf('aws_s3_bucket.b', b, inModule)).toBe('may reach')
    expect(keyOf('aws_s3_bucket.other', b, inModule)).toBe('does not reach')
    // The module has a bucket of that name: it can be that one, or not.
    const graph = buildGraph([
      res('aws_s3_bucket.b', {}, inModule),
      res('aws_s3_bucket_policy.p', { bucket: b }, inModule),
      res('aws_s3_bucket_logging.s', { bucket: b, kms_key_id: K }, inModule),
      res('aws_kms_key.k', { tier: 'A' }, inModule),
    ])
    const inIt = (address: string) =>
      verdictOf(
        graph.reachableAttr(
          at(address, inModule),
          'aws_kms_key',
          'tier',
          ['A'],
          'both',
        ),
      )
    expect(inIt('aws_s3_bucket.b')).toBe('may reach')
    // Both are of one bucket, whichever it is.
    expect(inIt('aws_s3_bucket_policy.p')).toBe('reaches')
  })

  it('says why it may be reached by one without a type', () => {
    const bucket = unknown('${var.x ? aws_s3_bucket.b.id : null}', 'no value')
    const graph = buildGraph([
      res('aws_s3_bucket.b'),
      res('aws_s3_bucket_logging.s', { bucket, kms_key_id: K }),
      res('aws_kms_key.k', { tier: 'A' }),
    ])
    const start = at('aws_s3_bucket.b')
    expect(
      graph.reachableAttr(start, 'aws_kms_key', 'tier', ['A'], 'both').because,
    ).toBe('bucket of aws_s3_bucket_logging.s: no value')
  })

  it.each(['google_service_account.a', 'local_file.a'])(
    'is linked by the name of a %s, that only looks like a value',
    (address) => {
      const graph = buildGraph([
        res(address),
        res('aws_s3_bucket_logging.s', {
          bucket: `\${${address}.id}-logs`,
          kms_key_id: K,
        }),
        res('aws_kms_key.k', { tier: 'A' }),
      ])
      expect(
        verdictOf(
          graph.reachableAttr(
            at(address),
            'aws_kms_key',
            'tier',
            ['A'],
            'both',
          ),
        ),
      ).toBe('reaches')
    },
  )

  // One value is only one of the two, and a list can have both.
  it.each<[string, string, Verdict]>([
    ['bucket', '${var.x ? aws_s3_bucket.b.id : aws_s3_bucket.other.id}', NO],
    [
      'buckets',
      '${var.x ? [aws_s3_bucket.b.id, aws_s3_bucket.other.id] : []}',
      'may reach',
    ],
  ])('goes from one to another by a %s: %s', (attr, value, verdict) => {
    const graph = buildGraph([
      res('aws_s3_bucket.b', { kms_key_id: K }),
      res('aws_s3_bucket.other'),
      res('aws_s3_bucket_logging.s', { [attr]: value }),
      res('aws_kms_key.k', { tier: 'A' }),
    ])
    const start = at('aws_s3_bucket.other')
    expect(
      verdictOf(
        graph.reachableAttr(start, 'aws_kms_key', 'tier', ['A'], 'both'),
      ),
    ).toBe(verdict)
  })

  // A way to a neighbour and back is no second way to a resource.
  it.each<[string, Values, Verdict]>([
    ['nothing else', {}, NO],
    ['a reference', { vpc_id: '${aws_vpc.main.id}' }, NO],
    [
      'two to one resource',
      { vpc_id: '${aws_vpc.main.id}', cidr: '${aws_vpc.main.cidr_block}' },
      NO,
    ],
    [
      'a group of subnets',
      { db_subnet_group_name: '${aws_db_subnet_group.g.name}' },
      NO,
    ],
    [
      'one that there may be',
      { replica: '${var.y ? aws_vpc.main.id : null}' },
      NO,
    ],
    [
      'one that there may be in two ways',
      {
        vpc: '${var.y ? aws_vpc.main.id : null}',
        vpcs: '${var.y ? [aws_vpc.main.id] : []}',
      },
      NO,
    ],
    ['the other key as well', { tier_key: '${aws_kms_key.good.arn}' }, MAY],
    // The key by another value: the first one can be the other key.
    [
      'the key in a list',
      { tier_keys: '${var.y ? [aws_kms_key.bad.arn] : []}' },
      MAY,
    ],
  ])('goes to no other side beside %s', (_, more, verdict) => {
    const graph = buildGraph([
      res('aws_kms_key.good'),
      res('aws_kms_key.bad', { tier: 'A' }),
      res('aws_vpc.main'),
      res('aws_db_subnet_group.g'),
      res('aws_db_instance.d', {
        kms_key_id: '${var.x ? aws_kms_key.good.arn : aws_kms_key.bad.arn}',
        ...more,
      }),
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.good.arn}' }),
    ])
    const ask = (address: string) =>
      verdictOf(
        graph.reachableAttr(at(address), 'aws_kms_key', 'tier', ['A'], 'both'),
      )
    expect(ask('aws_s3_bucket.b')).toBe(verdict)
    expect(ask('aws_db_instance.d')).toBe(MAY)
  })

  // The database is in a network with one that has the key for certain, by a way
  // that is longer than its own.
  it('goes to the other side where a second way comes round', () => {
    const vpc_id = '${aws_vpc.main.id}'
    const graph = buildGraph([
      res('aws_kms_key.good'),
      res('aws_kms_key.bad', { tier: 'A' }),
      res('aws_vpc.main'),
      res('aws_db_instance.d', {
        kms_key_id: '${var.x ? aws_kms_key.good.arn : aws_kms_key.bad.arn}',
        vpc_id,
      }),
      res('aws_lambda_function.f', {
        queue: '${aws_sqs_queue.q.arn}',
        vpc_id,
      }),
      res('aws_sqs_queue.q', { kms_key_id: '${aws_kms_key.bad.arn}' }),
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.good.arn}' }),
    ])
    const b = at('aws_s3_bucket.b')
    expect(
      verdictOf(graph.reachableAttr(b, 'aws_kms_key', 'tier', ['A'], 'both')),
    ).toBe(MAY)
  })

  /** Whether a resource leads to a key with the tier. */
  const leads = (address: string, ...resources: NormalizedResource[]) =>
    verdictOf(
      buildGraph(resources).reachableAttr(
        at(address),
        'aws_kms_key',
        'tier',
        ['A'],
        'both',
      ),
    )

  it('goes to no other side beside a resource that names it', () => {
    expect(
      leads(
        'aws_s3_bucket.b',
        res('aws_kms_key.good'),
        res('aws_kms_key.bad', { tier: 'A' }),
        res('aws_db_instance.d', {
          kms_key_id: '${var.x ? aws_kms_key.good.arn : aws_kms_key.bad.arn}',
        }),
        res('aws_cloudwatch_metric_alarm.a', { db: '${aws_db_instance.d.id}' }),
        res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.good.arn}' }),
      ),
    ).toBe(NO)
  })

  // Two of the three lead to the tier, and the value is still only one of them.
  it('goes to no third side where the first two are linked', () => {
    expect(
      leads(
        'aws_sqs_queue.q',
        res('aws_kms_key.good'),
        res('aws_kms_key.bad', { tier: 'A' }),
        res('aws_kms_key.third'),
        res('aws_lambda_function.f', {
          a: '${aws_kms_key.good.arn}',
          b: '${aws_kms_key.bad.arn}',
        }),
        res('aws_db_instance.d', {
          kms_key_id:
            '${var.x ? aws_kms_key.good.arn : var.y ? aws_kms_key.bad.arn : aws_kms_key.third.arn}',
        }),
        res('aws_sqs_queue.q', { kms_key_id: '${aws_kms_key.third.arn}' }),
      ),
    ).toBe(NO)
  })

  // q ← f → v → bad, where v is found first by b. The order is that of the search.
  it('goes on again where two ways have only the last step in common', () => {
    expect(
      leads(
        'aws_sqs_queue.q',
        res('aws_kms_key.bad', { tier: 'A' }),
        res('aws_sqs_queue.q'),
        res('aws_vpc.v', {
          one: '${var.x ? aws_lambda_function.f.arn : aws_kms_key.bad.arn}',
        }),
        res('aws_s3_bucket.b', {
          peers: '${var.x ? aws_kms_key.bad.arn : aws_vpc.v.arn}',
        }),
        res('aws_lambda_function.f', {
          one: '${var.x ? aws_vpc.v.arn : aws_sqs_queue.q.arn}',
        }),
      ),
    ).toBe(MAY)
  })

  it('links two that name what is not in the project', () => {
    const more = res('aws_s3_bucket_policy.p', {
      bucket: '${random_pet.a.id}',
    })
    const same = '${one(random_pet.a[*].id)}'
    const other = '${one(random_pet.b[*].id)}'
    const of = (bucket: string) =>
      keyOf('aws_s3_bucket_policy.p', bucket, 'main.tf', more)
    expect(of(same)).toBe('reaches')
    expect(of(other)).toBe('does not reach')
  })

  // Not the workspace, or the number of an instance: that is no thing that two
  // resources are of.
  it.each([
    'terraform.workspace',
    'path.module',
    'count.index',
    'each.value',
    'self.name',
  ])('is no link between two that have it: %s', (name) => {
    const text = `\${${name}} logs`
    const more = res('aws_s3_bucket_policy.p', { description: text })
    expect(keyOf('aws_s3_bucket_policy.p', text, 'main.tf', more)).toBe(
      'does not reach',
    )
  })

  it('is asked for in each direction on its own', () => {
    const graph = buildGraph([
      res('aws_s3_bucket.b'),
      res('aws_s3_bucket_policy.p', {
        bucket: '${aws_s3_bucket.b.id}',
        kms_key_id: '${aws_kms_key.k.arn}',
      }),
      {
        ...res('aws_kms_key.k'),
        attributes: { tier: { kind: 'literal', value: 'A' } },
      },
    ])
    const verdicts = (['forward', 'both'] as const).map((direction) =>
      verdictOf(
        graph.reachableAttr(
          at('aws_s3_bucket.b'),
          'aws_kms_key',
          'tier',
          ['A'],
          direction,
        ),
      ),
    )
    expect(verdicts).toEqual(['does not reach', 'reaches'])
  })

  it('may be reached by a value of another resource', () => {
    const graph = buildGraph([
      res('aws_kms_key.k', { key_usage: '${var.u}' }),
      res('aws_ebs_volume.v', { subnet_id: '${aws_subnet.s.id}' }),
      res('aws_subnet.s'),
      res('aws_instance.i', {
        subnet_id: '${var.s}',
        kms_key_id: '${aws_kms_key.k.arn}',
      }),
    ])
    expect(
      verdictOf(
        graph.reachableAttr(
          at('aws_ebs_volume.v'),
          'aws_kms_key',
          'key_usage',
          ['X'],
          'both',
        ),
      ),
    ).toBe('may reach')
  })

  // Which of its instances the reference means is not said.
  it('is that of each instance', () => {
    const [yes, no] = [key('SIGN_VERIFY'), key('ENCRYPT_DECRYPT')]
    expect(ask(yes, yes)).toBe('reaches')
    expect(ask(yes, no)).toBe('may reach')
    expect(ask(no, yes)).toBe('may reach')
    expect(ask(no, no)).toBe('does not reach')
  })
})

describe('the graph: why it is not known', () => {
  it('names the value of the resource itself', () => {
    expect(reach(unknown('${var.id}', 'var.id has no value')).because).toBe(
      'subnet_id of aws_instance.web: var.id has no value',
    )
    expect(reach('${var.id}').because).toBe(
      'subnet_id of aws_instance.web is not known',
    )
  })

  it('names the value of another one, on the way or beside it', () => {
    const table = (subnet: NormalizedValue) => [
      res('aws_route_table_association.x', {
        subnet_id: subnet,
        route_table_id: '${aws_route_table.public.id}',
      }),
    ]
    for (const expr of ['${var.id}', '${var.x ? aws_subnet.bare.id : null}'])
      expect(
        reach('${aws_subnet.bare.id}', table(unknown(expr, 'because of it')))
          .because,
      ).toBe('subnet_id of aws_route_table_association.x: because of it')
  })

  it('names those of a shared group, on either side', () => {
    const groups = unknown('${var.g}', 'var.g has no value')
    const graph = buildGraph([
      res('aws_security_group.a'),
      res('aws_db_instance.db', { vpc_security_group_ids: [groups] }),
      res('aws_db_instance.other', {
        vpc_security_group_ids: ['${aws_security_group.a.id}'],
      }),
      res('aws_lb.lb', { security_groups: [groups] }),
    ])
    const because = (db: string) =>
      graph.sharedWith(at(db), 'aws_security_group', 'aws_lb').because
    expect(because('aws_db_instance.db')).toBe(
      'vpc_security_group_ids of aws_db_instance.db: var.g has no value',
    )
    expect(because('aws_db_instance.other')).toBe(
      'security_groups of aws_lb.lb: var.g has no value',
    )
  })

  it('names the attribute of what is reached', () => {
    const graph = buildGraph([
      res('aws_s3_bucket.b', { kms_key_id: '${aws_kms_key.k.arn}' }),
      res('aws_kms_key.k', { key_usage: unknown('${var.u}', 'no value') }),
    ])
    expect(
      graph.reachableAttr(
        at('aws_s3_bucket.b'),
        'aws_kms_key',
        'key_usage',
        ['x'],
        'both',
      ).because,
    ).toBe('key_usage of aws_kms_key.k: no value')
  })

  it('names the values of the resource itself, or else the nearest', () => {
    const graph = buildGraph([
      ...NETWORK,
      ...['a', 'b'].map((name) =>
        res(`aws_instance.${name}`, {
          subnet_id: '${aws_subnet.bare.id}',
          network_interface_id: unknown('${var.n}', 'no value'),
        }),
      ),
      res('aws_instance.c', { subnet_id: '${aws_subnet.bare.id}' }),
    ])
    const why = (name: string) =>
      graph.canReach(at(`aws_instance.${name}`), IGW, 'both', ['routing'])
        .because
    expect(why('a')).toBe('network_interface_id of aws_instance.a: no value')
    expect(why('b')).toBe('network_interface_id of aws_instance.b: no value')
    expect(why('c')).toMatch(
      /^aws_instance\.([ab]) is in aws_subnet\.bare too, [^;]*; network_interface_id of aws_instance\.\1: no value$/,
    )
  })

  it('names a few, and says that there are more', () => {
    const values = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `a${i}.subnet_id`,
        unknown('${var.s}', 'no value'),
      ]),
    )
    const graph = buildGraph([res('aws_instance.web', values), ...NETWORK])
    const { because } = graph.canReach(at('aws_instance.web'), IGW, 'both', [
      'routing',
    ])
    expect(because?.split('; ')).toHaveLength(6)
    expect(because).toMatch(/; and more$/)
  })

  it('does not name an attribute whose name is a text of a file', () => {
    const graph = buildGraph([
      res('aws_instance.web', { 'a secret!.subnet_id': '${var.s}' }),
      ...NETWORK,
    ])
    expect(
      graph.canReach(at('aws_instance.web'), IGW, 'both', ['routing']).because,
    ).toBe('subnet_id of aws_instance.web is not known')
  })
})

/** Each typed attribute, and a type of what it names. */
const TYPED: [string, 'routing' | 'security', string][] = [
  ['subnet_id', 'routing', 'aws_subnet'],
  ['subnet_id', 'routing', 'google_compute_subnetwork'],
  ['route_table_id', 'routing', 'aws_route_table'],
  ['gateway_id', 'routing', 'aws_vpn_gateway'],
  ['nat_gateway_id', 'routing', 'aws_nat_gateway'],
  ['transit_gateway_id', 'routing', 'aws_ec2_transit_gateway'],
  ['vpc_peering_connection_id', 'routing', 'aws_vpc_peering_connection'],
  ['egress_only_gateway_id', 'routing', 'aws_egress_only_internet_gateway'],
  ['network_interface_id', 'routing', 'aws_network_interface'],
  ['network_interface_ids', 'routing', 'azurerm_network_interface'],
  ['vpc_endpoint_id', 'routing', 'aws_vpc_endpoint'],
  ['carrier_gateway_id', 'routing', 'aws_ec2_carrier_gateway'],
  ['local_gateway_id', 'routing', 'aws_ec2_local_gateway'],
  ['core_network_id', 'routing', 'aws_networkmanager_core_network'],
  ['public_ip_address_id', 'routing', 'azurerm_public_ip'],
  ['security_groups', 'security', 'aws_security_group'],
  ['vpc_security_group_ids', 'security', 'aws_security_group'],
  ['security_group_ids', 'security', 'aws_security_group'],
  ['network_security_group_id', 'security', 'azurerm_network_security_group'],
]

describe('the graph: each attribute that links', () => {
  it.each(TYPED)('%s (%s) can name a %s', (attr, edgeType, type) => {
    const ask = (value: string) =>
      verdictOf(
        buildGraph([
          res(`${type}.start`),
          res('aws_x.link', { [attr]: value, other_id: '${aws_x.y.id}' }),
          res('aws_x.link', {
            [edgeType === 'routing' ? 'gateway_id' : 'security_groups']:
              '${aws_end.e.id}',
          }),
          res('aws_end.e'),
        ]).canReach(at(`${type}.start`), 'aws_end', 'both', [edgeType]),
      )
    // What is in a subnet may be a way on from there.
    expect(ask(`\${${type}.start.id}`)).toBe(
      attr === 'subnet_id' ? 'may reach' : 'reaches',
    )
    expect(ask('${var.unknown}')).toBe('may reach')
    expect(ask(`\${${type}.other.id}`)).toBe('may reach')
    expect(ask('x')).toBe('does not reach')
  })
})

describe('the graph: a question that goes one way', () => {
  const graph = buildGraph([
    ...NETWORK,
    res('aws_network_interface.n', { subnet_id: '${var.s}' }),
    res('aws_instance.i', {
      network_interface_id: '${aws_network_interface.n.id}',
    }),
    res('aws_route_table_association.open', {
      subnet_id: '${var.s}',
      route_table_id: '${aws_route_table.public.id}',
    }),
  ])
  const ask = (address: string, type: string, way: 'reverse' | 'both') =>
    verdictOf(graph.canReach(at(address), type, way, ['routing']))

  it('has its own answer', () => {
    expect(ask('aws_subnet.bare', 'aws_instance', 'reverse')).toBe('may reach')
    expect(ask('aws_subnet.bare', IGW, 'reverse')).toBe('does not reach')
    expect(ask('aws_subnet.bare', IGW, 'both')).toBe('may reach')
    expect(ask(IGW + '.igw', 'aws_route_table', 'reverse')).toBe('reaches')
    expect(ask('aws_route_table.public', IGW, 'reverse')).toBe('does not reach')
  })
})

describe('the graph: many resources in one network', () => {
  const many = (subnet: string) => [
    ...NETWORK,
    ...Array.from({ length: 2_000 }, (_, i) => [
      res(`aws_instance.a${i}`, { subnet_id: subnet }),
      res(`aws_route_table_association.b${i}`, {
        subnet_id: '${var.id}',
        route_table_id: '${aws_route_table.public.id}',
      }),
    ]).flat(),
  ]

  it.each<[string, Verdict]>([
    ['${var.x ? aws_subnet.private.id : null}', 'does not reach'],
    ['${var.x ? aws_subnet.bare.id : null}', 'may reach'],
  ])('answers for each of them: %s %s', (subnet, verdict) => {
    const start = performance.now()
    const graph = buildGraph(many(subnet))
    const verdicts = new Set<string>()
    for (let i = 0; i < 2_000; i++)
      verdicts.add(
        verdictOf(
          graph.canReach(at(`aws_instance.a${i}`), IGW, 'both', ['routing']),
        ),
      )
    expect([...verdicts]).toEqual([verdict])
    expect(performance.now() - start).toBeLessThan(5_000)
  })

  it('is quick for resources that each may be in one of two networks', () => {
    const chain = Array.from({ length: 4_000 }, (_, i) => {
      const subnet_id = `\${var.x ? aws_subnet.s${i}.id : aws_subnet.s${i + 1}.id}`
      return [
        res(`aws_subnet.s${i}`),
        res(`aws_instance.a${i}`, { subnet_id }),
        res(`aws_route_table_association.b${i}`, {
          subnet_id,
          route_table_id: '${aws_route_table.private.id}',
        }),
      ]
    }).flat()
    const start = performance.now()
    const graph = buildGraph([...NETWORK, ...chain, res('aws_subnet.s4000')])
    for (let i = 0; i < 4_000; i++)
      expect(
        graph.canReach(at(`aws_instance.a${i}`), IGW, 'both', ['routing'])
          .conditional,
      ).toBe(false)
    expect(performance.now() - start).toBeLessThan(3_000)
  })

  it('is quick for a list of many values that say the same', () => {
    const count = 8_000
    const security_groups = Array.from({ length: count * 8 }, (_, i) =>
      unknown(`\${var.a["${i}"]}`, 'var.a has no value'),
    )
    const graph = buildGraph([
      res('aws_security_group.g'),
      res('aws_lb.lb', { security_groups }),
      ...Array.from({ length: count }, (_, i) =>
        res(`aws_db_instance.d${i}`, {
          vpc_security_group_ids: ['${aws_security_group.g.id}'],
        }),
      ),
    ])
    const start = performance.now()
    for (let i = 0; i < count; i++)
      expect(
        graph.sharedWith(
          at(`aws_db_instance.d${i}`),
          'aws_security_group',
          'aws_lb',
        ).because,
      ).toBe('security_groups of aws_lb.lb: var.a has no value')
    expect(performance.now() - start).toBeLessThan(3_000)
  })

  // One table has all the values, and each resource asks why it is not known.
  it('is quick for resources that each have many values that say why', () => {
    const count = 25_000
    const graph = buildGraph([
      ...NETWORK,
      ...Array.from({ length: count }, (_, i) => [
        res(`aws_subnet.s${i}`),
        res(`aws_route_table_association.b${i}`, {
          subnet_id: '${var.id}',
          route_table_id: '${aws_route_table.public.id}',
        }),
      ]).flat(),
    ])
    const start = performance.now()
    for (let i = 0; i < count; i++)
      expect(
        graph.canReach(at(`aws_subnet.s${i}`), IGW, 'both', ['routing'])
          .conditional,
      ).toBe(true)
    expect(performance.now() - start).toBeLessThan(3_000)
  })

  it('asks each question on its own', () => {
    const graph = buildGraph([
      res('aws_instance.web', {
        subnet_id: '${aws_subnet.private.id}',
        vpc_security_group_ids: '${aws_security_group.a.id}',
      }),
      res('aws_security_group.a'),
      ...NETWORK,
    ])
    const ask = (type: string, ...edges: ('routing' | 'security')[]) =>
      verdictOf(graph.canReach(at('aws_instance.web'), type, 'both', edges))
    expect(ask(IGW, 'routing')).toBe('does not reach')
    expect(ask('aws_security_group', 'routing')).toBe('does not reach')
    expect(ask('aws_security_group', 'security')).toBe('reaches')
    expect(ask('aws_subnet', 'security')).toBe('does not reach')
    expect(ask('aws_subnet', 'routing')).toBe('reaches')
  })
})

describe('the graph: a database and its subnet group', () => {
  type Subnets = string | string[]
  const PUBLIC = '${aws_subnet.public.id}'
  const PRIVATE = '${aws_subnet.private.id}'
  const G = '${aws_db_subnet_group.g.name}'

  const group = (subnets: Subnets, more: Values = {}, name = 'g') =>
    res(`aws_db_subnet_group.${name}`, { subnet_ids: subnets, ...more })
  const database = (named: string | NormalizedValue, name = 'db') =>
    res(`aws_db_instance.${name}`, { db_subnet_group_name: named })
  const reaches = (address: string, ...more: NormalizedResource[]) =>
    verdictOf(
      buildGraph([...NETWORK, ...more]).canReach(at(address), IGW, 'both', [
        'routing',
      ]),
    )

  it.each<[string, Subnets, Verdict]>([
    [G, [PRIVATE, PUBLIC], 'reaches'],
    [G, '${aws_subnet.public[*].id}', 'reaches'],
    [G, [PRIVATE], 'does not reach'],
    [G, [PRIVATE, '${var.id}'], 'may reach'],
    [G, '${var.ids}', 'may reach'],
    [G, '${var.x ? [aws_subnet.public.id] : []}', 'may reach'],
    ['${aws_db_subnet_group.g.id}', [PUBLIC], 'reaches'],
    ['${one(aws_db_subnet_group.g[*].name)}', [PUBLIC], 'reaches'],
    ['${var.x ? aws_db_subnet_group.g.name : null}', [PUBLIC], 'may reach'],
    [
      '${var.x ? aws_db_subnet_group.g.name : null}',
      [PRIVATE],
      'does not reach',
    ],
    ['${var.group}', [PRIVATE], 'may reach'],
    ['${module.net.group}', [PRIVATE], 'may reach'],
    ['${data.aws_db_subnet_group.g.name}', [PRIVATE], 'may reach'],
  ])('is in each subnet of it: %s, %s: %s', (named, subnets, verdict) => {
    expect(reaches('aws_db_instance.db', database(named), group(subnets))).toBe(
      verdict,
    )
  })

  it.each([
    ['aws_rds_cluster', 'aws_db_subnet_group'],
    ['aws_rds_cluster_instance', 'aws_db_subnet_group'],
    ['aws_docdb_cluster', 'aws_docdb_subnet_group'],
  ])('is a %s with an %s too', (type, groupType) => {
    const of = (subnets: Subnets) =>
      reaches(
        `${type}.db`,
        res(`${type}.db`, { db_subnet_group_name: `\${${groupType}.g.name}` }),
        res(`${groupType}.g`, { subnet_ids: subnets }),
      )
    expect(of([PUBLIC])).toBe('reaches')
    expect(of([PRIVATE])).toBe('does not reach')
    expect(of('${var.ids}')).toBe('may reach')
  })

  it('is that of another database, where it takes the one of that', () => {
    expect(
      reaches(
        'aws_db_instance.copy',
        database('${aws_db_instance.db.db_subnet_group_name}', 'copy'),
        database(G),
        group([PUBLIC]),
      ),
    ).toBe('reaches')
  })

  // A group is no way from one of its subnets to another one.
  it('says nothing of what else is in one of its subnets', () => {
    const verdicts = (subnets: Subnets) =>
      ['aws_instance.i', 'aws_subnet.private', 'aws_db_instance.other'].map(
        (address) =>
          reaches(
            address,
            database(G),
            group(subnets),
            res('aws_instance.i', { subnet_id: PRIVATE }),
            database('${aws_db_subnet_group.other.name}', 'other'),
            group([PRIVATE], {}, 'other'),
          ),
      )
    const nothing = ['does not reach', 'does not reach', 'does not reach']
    expect(verdicts([PRIVATE, PUBLIC])).toEqual(nothing)
    expect(verdicts([PRIVATE, '${var.id}'])).toEqual(nothing)
    expect(verdicts([PUBLIC, '${var.id}'])).toEqual(nothing)
    expect(verdicts('${var.ids}')).toEqual(nothing)
  })

  it('says nothing of another database in it', () => {
    const more = res('aws_db_instance.other', {
      db_subnet_group_name: G,
      subnet_id: PUBLIC,
    })
    const of = (address: string) =>
      reaches(address, database(G), group([PRIVATE]), more)
    expect(of('aws_db_instance.db')).toBe('does not reach')
    expect(of('aws_db_instance.other')).toBe('reaches')
  })

  it('shows the way', () => {
    const graph = buildGraph([...NETWORK, database(G), group([PUBLIC])])
    const start = at('aws_db_instance.db')
    expect(
      formatPath(start, graph.pathTo(start, IGW, 'both', ['routing'])!),
    ).toBe(
      'aws_db_instance.db (db_subnet_group_name) → aws_db_subnet_group.g ' +
        '(subnet_ids) → aws_subnet.public ←(subnet_id) ' +
        'aws_route_table_association.public (route_table_id) → ' +
        'aws_route_table.public (route.gateway_id) → aws_internet_gateway.igw',
    )
  })

  it('names the value of the group that is not known', () => {
    const of = (named: string, subnets: Subnets) =>
      buildGraph([...NETWORK, database(named), group(subnets)]).canReach(
        at('aws_db_instance.db'),
        IGW,
        'both',
        ['routing'],
      ).because
    expect(of(G, '${var.ids}')).toBe(
      'subnet_ids of aws_db_subnet_group.g is not known',
    )
    expect(of('${var.group}', '${var.ids}')).toBe(
      'db_subnet_group_name of aws_db_instance.db is not known',
    )
  })

  it('is one that is named by a text', () => {
    const main = group([PUBLIC], { name: 'main' })
    const of = (named: string, ...groups: NormalizedResource[]) =>
      reaches('aws_db_instance.db', database(named), ...groups)
    expect(of('main', main)).toBe('reaches')
    expect(of('other', main)).toBe('does not reach')
    expect(of('main', group([PRIVATE], { name: 'main' }))).toBe(
      'does not reach',
    )
    expect(of('${var.x ? "main" : null}', main)).toBe('may reach')
    expect(of('${var.x ? "other" : null}', main)).toBe('does not reach')
    const docdb = res('aws_docdb_subnet_group.g', {
      name: 'main',
      subnet_ids: [PUBLIC],
    })
    expect(of('main', docdb)).toBe('reaches')
    // It is no name for another attribute.
    for (const subnet_id of ['main', '${var.x ? "main" : null}'])
      expect(
        reaches('aws_instance.i', res('aws_instance.i', { subnet_id }), main),
      ).toBe('does not reach')
    // The name of a group of another module says nothing.
    expect(of('main', { ...main, file: 'm/main.tf (m)' })).toBe(
      'does not reach',
    )
    // Nor does that of something else, or another attribute.
    expect(of('main', res('aws_subnet.public', { name: 'main' }))).toBe(
      'does not reach',
    )
    expect(of('main', group([PUBLIC], { description: 'main' }))).toBe(
      'does not reach',
    )
  })

  it('is not known where more than one group has that name', () => {
    const named = (name: string, subnet: string) =>
      group([subnet], { name: 'main' }, name)
    const ask = (text: string, ...groups: NormalizedResource[]) =>
      buildGraph([...NETWORK, database(text), ...groups]).canReach(
        at('aws_db_instance.db'),
        IGW,
        'both',
        ['routing'],
      )
    const two = [named('a', PRIVATE), named('b', PUBLIC)]
    const because =
      'db_subnet_group_name of aws_db_instance.db: more than one group has ' +
      'the name "main"'
    expect(ask('main', ...two)).toEqual({ ...ask('${var.x}'), because })
    expect(ask('${var.x ? "main" : null}', ...two).because).toBe(because)
    const three = [named('a', PUBLIC), named('b', PUBLIC), named('c', PRIVATE)]
    expect(verdictOf(ask('main', ...three))).toBe('may reach')
    // The instances of one group are one group.
    const one = [named('b', PUBLIC), named('b', PUBLIC)]
    expect(verdictOf(ask('main', ...one))).toBe('reaches')
    expect(ask('${var.x ? "main" : null}', ...one)).toEqual({
      reachable: false,
      conditional: true,
      because: 'db_subnet_group_name of aws_db_instance.db is not known',
    })
  })

  it('is the one that each instance names, of each instance of a group', () => {
    const named = (name: string, subnet: string, text: string) =>
      group([subnet], { name: text }, name)
    const DB = 'aws_db_instance.db'
    expect(
      reaches(
        DB,
        database('g-1'),
        named('g', PUBLIC, 'g-0'),
        named('g', PUBLIC, 'g-1'),
      ),
    ).toBe('reaches')
    // Also where the name of the instance before it is not known.
    expect(
      reaches(
        DB,
        database('g-1'),
        named('g', PUBLIC, '${var.n}'),
        named('g', PUBLIC, 'g-1'),
      ),
    ).toBe('reaches')
    const two = [named('a', PRIVATE, 'a'), named('b', PUBLIC, 'b')]
    expect(reaches(DB, database('a'), database('b'), ...two)).toBe('reaches')
  })

  it('is one of two texts, of which two groups have the one', () => {
    const graph = buildGraph([
      ...NETWORK,
      group([PRIVATE], { name: 'a' }, 'a'),
      group([PRIVATE], { name: 'main' }, 'm'),
      group([PRIVATE], { name: 'main' }, 'n'),
      database('${var.x ? "a" : "main"}'),
    ])
    const start = at('aws_db_subnet_group.a')
    expect(
      verdictOf(
        graph.reachableAttr(start, 'aws_kms_key', 'tier', ['A'], 'both'),
      ),
    ).toBe('does not reach')
  })

  it('is one of two texts, and no way from the one to the other', () => {
    const graph = buildGraph([
      ...NETWORK,
      group([PRIVATE], { name: 'a' }, 'a'),
      group([PUBLIC], { name: 'b', tier: 'A' }, 'b'),
      database('${var.x ? "a" : "b"}'),
    ])
    const ask = (address: string) =>
      verdictOf(
        graph.reachableAttr(
          at(address),
          'aws_db_subnet_group',
          'tier',
          ['A'],
          'both',
        ),
      )
    expect(ask('aws_db_subnet_group.a')).toBe('does not reach')
    expect(ask('aws_db_instance.db')).toBe('may reach')
  })

  it.each([
    ['one group with many instances', () => 'g'],
    ['many groups', (i: number) => `g${i}`],
  ])('is quick to find by its name: %s', (_, name) => {
    const count = 3_000
    const all = Array.from({ length: count }, (_, i) => [
      group([PRIVATE], { name: 'main' }, name(i)),
      database('main', `d${i}`),
    ]).flat()
    const start = performance.now()
    buildGraph([...NETWORK, ...all])
    expect(performance.now() - start).toBeLessThan(500)
  })

  // `.denyIfReachableAttr()` follows every reference, in both directions.
  it('is a dependency for a question about an attribute', () => {
    const graph = buildGraph([
      ...NETWORK,
      group([PRIVATE]),
      res('aws_db_instance.db', { db_subnet_group_name: G, tier: 'A' }),
    ])
    expect(
      verdictOf(
        graph.reachableAttr(
          at('aws_subnet.private'),
          'aws_db_instance',
          'tier',
          ['A'],
          'both',
        ),
      ),
    ).toBe('reaches')
  })

  it('may be a dependency where the database does not say which', () => {
    const ask = (named: string, address: string) =>
      verdictOf(
        buildGraph([
          ...NETWORK,
          group([PRIVATE]),
          res('aws_db_instance.db', { db_subnet_group_name: named, tier: 'A' }),
        ]).reachableAttr(at(address), 'aws_db_instance', 'tier', ['A'], 'both'),
      )
    expect(ask(G, 'aws_db_subnet_group.g')).toBe('reaches')
    expect(ask('${var.group}', 'aws_db_subnet_group.g')).toBe('may reach')
    expect(ask('${var.group}', 'aws_internet_gateway.igw')).toBe(
      'does not reach',
    )
  })

  it('is no list of subnets of another resource', () => {
    expect(
      reaches(
        'aws_eks_cluster.c',
        res('aws_eks_cluster.c', { 'vpc_config.subnet_ids': [PUBLIC] }),
      ),
    ).toBe('does not reach')
  })
})

describe('the graph: a way that goes on by a neighbour in the subnet', () => {
  const PRIVATE = '${aws_subnet.private.id}'
  const PUBLIC = '${aws_subnet.public.id}'
  const APP = 'aws_efs_mount_target.app'
  const DB = 'aws_db_instance.db'
  const answer = (all: NormalizedResource[], start: string, target = IGW) =>
    buildGraph(all).canReach(at(start), target, 'both', ['routing'])
  const ask = (...what: Parameters<typeof answer>) => verdictOf(answer(...what))
  const inPrivate = [
    ...NETWORK,
    res(APP, { subnet_id: PRIVATE }),
    res('aws_db_subnet_group.g', { subnet_ids: [PRIVATE] }),
    res(DB, { db_subnet_group_name: '${aws_db_subnet_group.g.name}' }),
  ]

  it('may come in by a machine that is in two subnets', () => {
    const all = [
      ...inPrivate,
      res('aws_network_interface.in', { subnet_id: PRIVATE }),
      res('aws_network_interface.out', { subnet_id: PUBLIC }),
      res('aws_instance.m', {
        network_interface_id: [
          '${aws_network_interface.in.id}',
          '${aws_network_interface.out.id}',
        ],
      }),
    ]
    const because =
      'aws_network_interface.in is in aws_subnet.private too, and what comes in by that is not known'
    for (const start of [APP, DB, 'aws_subnet.private'])
      expect(answer(all, start)).toEqual({
        reachable: false,
        conditional: true,
        because,
      })
    // Of the machine and its interfaces, each has the way.
    expect(ask(all, 'aws_instance.m')).toBe('reaches')
    expect(ask(all, 'aws_network_interface.in')).toBe('reaches')
    expect(ask(all, APP, 'aws_network_interface')).toBe('reaches')
    expect(ask(all, APP, 'aws_instance')).toBe('may reach')
  })

  it('may come in by an endpoint that is in two subnets', () => {
    const place = (name: string, subnet_id: string) =>
      res(`aws_vpc_endpoint_subnet_association.${name}`, {
        subnet_id,
        vpc_endpoint_id: '${aws_vpc_endpoint.e.id}',
      })
    const all = [
      ...inPrivate,
      res('aws_vpc_endpoint.e'),
      place('in', PRIVATE),
      place('out', PUBLIC),
    ]
    expect(ask(all, DB)).toBe('may reach')
    expect(ask(all, APP)).toBe('may reach')
    expect(ask(all, 'aws_vpc_endpoint.e')).toBe('reaches')
  })

  it.each([
    [
      'one with a list',
      [res('aws_lb.l', { 'subnet_mapping.subnet_id': [PRIVATE, PUBLIC] })],
    ],
    [
      'two instances',
      [PRIVATE, PUBLIC].map((subnet_id) =>
        res('aws_efs_mount_target.m', { subnet_id }),
      ),
    ],
  ])('may come in by one resource that is in two subnets: %s', (_, one) => {
    expect(ask([...inPrivate, ...one], APP)).toBe('may reach')
    expect(ask([...inPrivate, ...one], DB)).toBe('may reach')
  })

  it('names the value of a neighbour that may be there', () => {
    const neighbour = res('aws_lb.l', {
      'one.subnet_id': '${var.x ? aws_subnet.private.id : null}',
      'two.subnet_id': PUBLIC,
    })
    expect(answer([...inPrivate, neighbour], APP).because).toBe(
      'one.subnet_id of aws_lb.l is not known',
    )
  })

  it('is no way for the security group of a machine', () => {
    const all = [
      ...inPrivate,
      res('aws_security_group.s'),
      res('aws_instance.i', {
        subnet_id: PUBLIC,
        vpc_security_group_ids: '${var.groups}',
      }),
    ]
    expect(ask(all, 'aws_security_group.s')).toBe('does not reach')
  })

  it('ends at what is in the subnet', () => {
    const all = [...inPrivate, res('aws_instance.i', { subnet_id: PRIVATE })]
    expect(ask(all, DB, 'aws_instance')).toBe('reaches')
    expect(ask(all, 'aws_subnet.private', 'aws_instance')).toBe('reaches')
    expect(ask(all, 'aws_route_table.private', 'aws_instance')).toBe('reaches')
    expect(ask(all, 'aws_instance.i', 'aws_subnet')).toBe('reaches')
    expect(ask(all, DB)).toBe('does not reach')
  })

  it('may be the public IP of another machine, on Azure', () => {
    const machine = (name: string, more: Values = {}) => [
      res(`azurerm_linux_virtual_machine.${name}`, {
        network_interface_ids: [`\${azurerm_network_interface.${name}.id}`],
      }),
      res(`azurerm_network_interface.${name}`, {
        'ip_configuration.subnet_id': '${azurerm_subnet.s.id}',
        ...more,
      }),
    ]
    const IP = 'azurerm_public_ip'
    const all = [
      res('azurerm_subnet.s'),
      res(`${IP}.p`),
      ...machine('a'),
      ...machine('b', {
        'ip_configuration.public_ip_address_id': `\${${IP}.p.id}`,
      }),
    ]
    expect(ask(all, 'azurerm_linux_virtual_machine.b', IP)).toBe('reaches')
    expect(ask(all, 'azurerm_linux_virtual_machine.a', IP)).toBe('may reach')
  })

  // `.denyIfReachableAttr()` follows every reference, in both directions.
  it('is a dependency for a question about an attribute', () => {
    const graph = buildGraph([
      ...inPrivate,
      res('aws_instance.i', {
        subnet_id: PRIVATE,
        kms_key_id: '${aws_kms_key.k.arn}',
      }),
      res('aws_kms_key.k', { tier: 'A' }),
    ])
    expect(
      verdictOf(
        graph.reachableAttr(at(APP), 'aws_kms_key', 'tier', ['A'], 'both'),
      ),
    ).toBe('reaches')
  })
})

// Traffic goes to what a route leads to, and what that does with it is not said.
describe('the graph: a way that goes on from what a route leads to', () => {
  const PCX = 'aws_vpc_peering_connection'
  const TGW = 'aws_ec2_transit_gateway'
  const APP = 'aws_efs_mount_target.app'
  const PRIVATE = '${aws_subnet.private.id}'
  const PUBLIC = '${aws_subnet.public.id}'
  const NI = '${aws_instance.nat.primary_network_interface_id}'
  /** The table of the private subnet, with this route. */
  const table = (route: Values) => res('aws_route_table.private', route)
  /** The table of the public subnet, with this one too. */
  const publicTable = (route: Values) =>
    res('aws_route_table.public', {
      'route.gateway_id': '${aws_internet_gateway.igw.id}',
      ...route,
    })
  const app = res(APP, { subnet_id: PRIVATE })
  const nat = res('aws_instance.nat', { subnet_id: PUBLIC })
  /** The network with the mount target, and these in place of its own. */
  const network = (...more: NormalizedResource[]) => {
    const given = new Set(more.map((r) => `${r.type}.${r.name}`))
    return [
      ...NETWORK.filter((r) => !given.has(`${r.type}.${r.name}`)),
      app,
      ...more,
    ]
  }
  const answer = (
    resources: NormalizedResource[],
    start: string,
    target = IGW,
    direction: 'both' | 'forward' | 'reverse' = 'both',
  ) => buildGraph(resources).canReach(at(start), target, direction, ['routing'])
  const ask = (...what: Parameters<typeof answer>) => verdictOf(answer(...what))

  it.each<[string, NormalizedResource[]]>([
    ['a table', [table({ 'route.network_interface_id': NI })]],
    [
      'a route of its own',
      [
        res('aws_route.r', {
          route_table_id: '${aws_route_table.private.id}',
          network_interface_id: NI,
        }),
      ],
    ],
    [
      'the default table',
      [
        res('aws_default_route_table.private', {
          'route.network_interface_id': NI,
        }),
        res('aws_route_table_association.private', {
          subnet_id: PRIVATE,
          route_table_id: '${aws_default_route_table.private.id}',
        }),
      ],
    ],
  ])('may come in by a machine that hands traffic on, for %s', (_, routes) => {
    const all = network(nat, ...routes)
    expect(answer(all, APP)).toEqual({
      reachable: false,
      conditional: true,
      because:
        'a route leads to aws_instance.nat, and what comes in by that is not known',
    })
    expect(ask(all, 'aws_instance.nat')).toBe('reaches')
    expect(ask(all, APP, 'aws_instance')).toBe('reaches')
    // It is the same from the other end.
    expect(ask(all, `${IGW}.igw`, 'aws_instance')).toBe('reaches')
    expect(ask(all, `${IGW}.igw`, 'aws_efs_mount_target')).toBe('may reach')
  })

  it.each([
    ['vpc_peering_connection_id', PCX],
    ['transit_gateway_id', TGW],
    ['gateway_id', 'aws_vpn_gateway'],
    ['vpc_endpoint_id', 'aws_vpc_endpoint'],
  ])('may come in by another table that leads there: %s', (attr, type) => {
    const there = `\${${type}.p.id}`
    const all = network(
      res(`${type}.p`),
      table({ [`route.${attr}`]: there }),
      res('aws_route.p', {
        route_table_id: '${aws_route_table.public.id}',
        [attr]: there,
      }),
    )
    expect(answer(all, APP).because).toBe(
      `a route leads to ${type}.p, and what comes in by that is not known`,
    )
    expect(ask(all, APP, type)).toBe('reaches')
    // It is where a way can start, too.
    expect(ask(all, `${type}.p`)).toBe('reaches')
    expect(ask(all, `${type}.p`, 'aws_efs_mount_target')).toBe('reaches')
    expect(ask(all, `${type}.p`, 'aws_route_table', 'reverse')).toBe('reaches')
    expect(ask(all, `${type}.p`, 'aws_route_table', 'forward')).toBe(
      'does not reach',
    )
    expect(ask(all, APP, 'aws_kms_key')).toBe('does not reach')
  })

  // The gateway has a table of its own, that leads to the firewall as well.
  it.each([
    ['network_interface_id', '${aws_network_interface.fw.id}'],
    ['vpc_endpoint_id', '${aws_vpc_endpoint.fw.id}'],
    ['vpc_endpoint_id', '${aws_networkfirewall_firewall.fw.status[0].id}'],
    ['vpc_endpoint_id', '${var.id}'],
  ])('may come in by a firewall: %s = %s', (attr, there) => {
    const all = network(
      res('aws_network_interface.fw', { subnet_id: '${aws_subnet.bare.id}' }),
      res('aws_vpc_endpoint.fw'),
      res('aws_networkfirewall_firewall.fw'),
      table({ [`route.${attr}`]: there }),
      res('aws_route_table.edge', { [`route.${attr}`]: there }),
      res('aws_route_table_association.edge', {
        gateway_id: '${aws_internet_gateway.igw.id}',
        route_table_id: '${aws_route_table.edge.id}',
      }),
    )
    expect(ask(all, APP)).toBe('may reach')
    expect(ask(all, `${IGW}.igw`, 'aws_efs_mount_target')).toBe('may reach')
  })

  it('may go to what is attached to it', () => {
    const there = `\${${TGW}.g.id}`
    const all = network(
      res(`${TGW}.g`),
      res('aws_vpn_connection.v', { transit_gateway_id: there }),
      table({ 'route.transit_gateway_id': there }),
    )
    expect(ask(all, APP, 'aws_vpn_connection')).toBe('may reach')
    expect(ask(all, 'aws_vpn_connection.v', 'aws_efs_mount_target')).toBe(
      'may reach',
    )
  })

  it('may go on from one that is not known', () => {
    const all = network(
      nat,
      table({ 'route.vpc_peering_connection_id': '${var.id}' }),
    )
    expect(answer(all, APP).because).toBe(
      'route.vpc_peering_connection_id of aws_route_table.private is not known',
    )
    expect(ask(all, APP, PCX)).toBe('may reach')
  })

  it('shows the way from what a route leads to', () => {
    const all = network(
      res(`${PCX}.p`),
      res('aws_route.p', {
        route_table_id: '${aws_route_table.public.id}',
        vpc_peering_connection_id: `\${${PCX}.p.id}`,
      }),
    )
    const start = at(`${PCX}.p`)
    const path = buildGraph(all).pathTo(start, IGW, 'both', ['routing'])
    expect(formatPath(start, path ?? [])).toBe(
      'aws_vpc_peering_connection.p ←(vpc_peering_connection_id) ' +
        'aws_route.p (route_table_id) → aws_route_table.public ' +
        '(route.gateway_id) → aws_internet_gateway.igw',
    )
  })

  it('says why from what a route may lead to', () => {
    const because = (route: Values, start: string) =>
      answer(
        network(res(`${PCX}.p`), table(route)),
        start,
        'aws_efs_mount_target',
      ).because
    expect(because({ 'route.gateway_id': '${var.id}' }, `${IGW}.igw`)).toBe(
      'route.gateway_id of aws_route_table.private is not known',
    )
    expect(
      because(
        { 'route.vpc_peering_connection_id': `\${var.x ? ${PCX}.p.id : null}` },
        `${PCX}.p`,
      ),
    ).toBe(
      'route.vpc_peering_connection_id of aws_route_table.private is not known',
    )
  })

  it('names the value of a route that may lead there, and what it leads to', () => {
    const route = (name: string, vpc_peering_connection_id: string) =>
      res(`aws_route.${name}`, {
        route_table_id: `\${aws_route_table.${name}.id}`,
        vpc_peering_connection_id,
      })
    const { because } = answer(
      network(
        res(`${PCX}.p`),
        route('private', `\${var.x ? ${PCX}.p.id : null}`),
        route('public', `\${${PCX}.p.id}`),
      ),
      APP,
    )
    expect(because).toContain(`a route leads to ${PCX}.p, and`)
    expect(because).toContain(
      'vpc_peering_connection_id of aws_route.private is not known',
    )
  })

  it('is no way from the one that a route leads to, to the other', () => {
    const all = network(
      res('aws_vpn_gateway.v'),
      table({
        'route.gateway_id':
          '${var.x ? aws_internet_gateway.igw.id : aws_vpn_gateway.v.id}',
      }),
    )
    expect(ask(all, 'aws_vpn_gateway.v')).toBe('does not reach')
    expect(ask(all, 'aws_route_table.private')).toBe('may reach')
  })

  it('is certain for the table that the gateway itself has', () => {
    const all = network(
      res('aws_route_table.edge'),
      res('aws_route_table_association.edge', {
        gateway_id: '${aws_internet_gateway.igw.id}',
        route_table_id: '${aws_route_table.edge.id}',
      }),
    )
    expect(ask(all, 'aws_route_table.edge')).toBe('reaches')
  })

  it('starts at nothing else than what a route may lead to', () => {
    const dhcp = 'aws_vpc_dhcp_options.x'
    const all = network(res(dhcp), table({ 'route.gateway_id': '${var.id}' }))
    expect(ask(all, dhcp, 'aws_efs_mount_target')).toBe('does not reach')
  })

  // The gateway needs a public address: that says nothing of what goes out by it.
  it('is not where a NAT gateway is placed', () => {
    const all = network(
      res('aws_nat_gateway.n', { subnet_id: PUBLIC }),
      res('aws_instance.web', { subnet_id: PUBLIC }),
      table({ 'route.nat_gateway_id': '${aws_nat_gateway.n.id}' }),
    )
    expect(ask(all, 'aws_nat_gateway.n')).toBe('does not reach')
    expect(ask(all, 'aws_instance.web', 'aws_nat_gateway')).toBe(
      'does not reach',
    )
    expect(ask(all, APP)).toBe('does not reach')
    expect(ask(all, APP, 'aws_nat_gateway')).toBe('reaches')
  })

  // One endpoint for S3 is in every table: it leads out, and lets nothing in.
  it('is not an endpoint that two tables have, though each leads there', () => {
    const all = (endpoint: string) => {
      const table = (name: string) =>
        res(`aws_vpc_endpoint_route_table_association.${name}`, {
          route_table_id: `\${aws_route_table.${name}.id}`,
          vpc_endpoint_id: endpoint,
        })
      return network(
        res('aws_vpc_endpoint.s3'),
        table('public'),
        table('private'),
        res('aws_db_subnet_group.g', { subnet_ids: [PRIVATE] }),
        res('aws_db_instance.db', {
          db_subnet_group_name: '${aws_db_subnet_group.g.name}',
        }),
      )
    }
    const S3 = 'aws_vpc_endpoint.s3'
    const known = all(`\${${S3}.id}`)
    expect(ask(known, 'aws_db_instance.db')).toBe('does not reach')
    expect(ask(known, APP)).toBe('does not reach')
    expect(ask(known, APP, 'aws_vpc_endpoint')).toBe('reaches')
    expect(ask(known, S3, 'aws_efs_mount_target')).toBe('reaches')
    expect(ask(known, 'aws_vpc_endpoint_route_table_association.public')).toBe(
      'reaches',
    )
    const unknown = all('${var.id}')
    expect(ask(unknown, APP, 'aws_vpc_endpoint')).toBe('may reach')
    expect(ask(unknown, S3, 'aws_efs_mount_target')).toBe('may reach')
    expect(ask(unknown, 'aws_db_instance.db')).toBe('does not reach')
    expect(ask(unknown, APP)).toBe('does not reach')
  })

  // `.denyIfReachableAttr()` follows every reference, in both directions.
  it('is a dependency for a question about an attribute', () => {
    const there = { 'route.vpc_peering_connection_id': `\${${PCX}.p.id}` }
    const attr = (all: NormalizedResource[], type: string) =>
      verdictOf(
        buildGraph(all).reachableAttr(at(APP), type, 'tier', ['A'], 'both'),
      )
    const all = network(
      table(there),
      publicTable(there),
      res(`${PCX}.p`),
      res(`${IGW}.igw`, { tier: 'A' }),
    )
    expect(attr(all, IGW)).toBe('reaches')
    const unknownNat = table({ 'route.nat_gateway_id': '${var.id}' })
    expect(attr(network(unknownNat), 'aws_kms_key')).toBe('may reach')
  })
})

describe('the graph: a value that is another one for each instance', () => {
  const each = (r: NormalizedResource) => ({ ...r, instanceKey: '0' })
  const EITHER = '${[aws_subnet.private.id, aws_subnet.public.id][count.index]}'
  const interfaces = res('aws_network_interface.n', { subnet_id: EITHER })
  const firewall = res('aws_instance.fw', {
    network_interface_id: [
      '${aws_network_interface.n[0].id}',
      '${aws_network_interface.n[1].id}',
    ],
  })
  const TGW = 'aws_ec2_transit_gateway'
  const route = res('aws_route.r', {
    route_table_id:
      '${[aws_route_table.private.id, aws_route_table.public.id][count.index]}',
    transit_gateway_id: `\${${TGW}.g.id}`,
  })

  it.each<[string, NormalizedResource[], Verdict]>([
    ['a firewall in both', [each(interfaces), firewall], 'may reach'],
    ['one interface in one', [interfaces, firewall], 'does not reach'],
    [
      'a machine in each',
      [each(res('aws_instance.i', { subnet_id: EITHER }))],
      'does not reach',
    ],
    ['a gateway of both', [each(route), res(`${TGW}.g`)], 'may reach'],
    ['a gateway of one', [route, res(`${TGW}.g`)], 'does not reach'],
    [
      'an interface of a module for each',
      [
        {
          ...res('aws_network_interface.n', {
            subnet_id: { kind: 'unresolved', expr: EITHER, given: true },
          }),
          file: 'net/main.tf (net)',
        },
      ],
      'may reach',
    ],
  ])('leads from the one to the other by %s', (_, more, verdict) => {
    expect(verdictOf(reach('${aws_subnet.private.id}', more))).toBe(verdict)
  })

  // Each interface has one key, also where these are of one machine.
  it('is one side of a conditional for what is no way', () => {
    const x = `\${var.x ? aws_kms_key.a.id : aws_kms_key.b.id}`
    const graph = buildGraph([
      res('aws_kms_key.a'),
      res('aws_kms_key.b', { enable_key_rotation: 'false' }),
      each(res('aws_network_interface.n', { kms_key_id: x })),
    ])
    expect(
      verdictOf(
        graph.reachableAttr(
          at('aws_kms_key.a'),
          'aws_kms_key',
          'enable_key_rotation',
          ['false'],
          'both',
        ),
      ),
    ).toBe('does not reach')
  })
})

describe('the graph: a value for each element of a dynamic block', () => {
  it('can be both sides of a conditional', () => {
    const inBoth = (via: string, of: string) =>
      reach('${aws_subnet.private.id}', [
        res('aws_lb.l', {
          [via]: `\${${of} ? aws_subnet.private.id : aws_subnet.public.id}`,
        }),
      ])
    const via = 'subnet_mapping.subnet_id'
    expect(verdictOf(inBoth(via, 'subnet_mapping.value'))).toBe('may reach')
    expect(verdictOf(inBoth(via, 'var.x'))).toBe('does not reach')
  })

  it.each<[of: string, verdict: Verdict]>([
    ['network_interface.value', 'may reach'],
    ['var.x', 'does not reach'],
  ])('can be both interfaces of a machine: %s', (of, verdict) => {
    const OWN = '${aws_subnet.private.id}'
    const more = [
      res('aws_network_interface.a', { subnet_id: OWN }),
      res('aws_network_interface.b', {
        subnet_id: '${aws_subnet.public.id}',
      }),
      res('aws_instance.fw', {
        'network_interface.network_interface_id': `\${${of} ? aws_network_interface.a.id : aws_network_interface.b.id}`,
      }),
    ]
    expect(verdictOf(reach(OWN, more))).toBe(verdict)
  })
})

describe('the graph: a resource that a walk comes to in two ways', () => {
  it('says why of the first one, its own value', () => {
    const { because } = buildGraph([
      res('aws_subnet.a'),
      res('aws_network_interface.n', { subnet_id: '${var.id}' }),
      res('aws_route_table.t', {
        'route.network_interface_id': [
          '${aws_network_interface.n.id}',
          '${var.other}',
        ],
      }),
    ]).canReach(at('aws_network_interface.n'), 'aws_subnet', 'both', [
      'routing',
    ])
    expect(because).toBe('subnet_id of aws_network_interface.n is not known')
  })
})

describe('the graph: two instances of one block', () => {
  const subnet = (key: string) => `\${aws_subnet.all[${key}].id}`
  const association = (name: string, subnet_id: string, table = name) => ({
    ...res(`aws_route_table_association.${name}`, {
      subnet_id,
      route_table_id: `\${aws_route_table.${table}.id}`,
    }),
    ...(subnet_id.includes('count.index') && { instanceKey: '0' }),
  })
  /** One block for all subnets: those of each tier have a table of their own. */
  const all = (...more: NormalizedResource[]) => [
    ...NETWORK.filter((r) => !/subnet|association/.test(r.type)),
    { ...res('aws_subnet.all'), instanceKey: '0' },
    ...more,
  ]
  const byKey = all(
    association('public', subnet('"public"')),
    association('private', subnet('"private"')),
  )
  const database = (subnet_ids: string | string[]) => [
    res('aws_db_subnet_group.g', { subnet_ids }),
    res('aws_db_instance.db', {
      db_subnet_group_name: '${aws_db_subnet_group.g.name}',
    }),
  ]
  const graphOf = (network: NormalizedResource[], subnets: string | string[]) =>
    buildGraph([
      ...network,
      ...database(subnets),
      res('aws_efs_mount_target.m', {
        subnet_id: Array.isArray(subnets) ? subnets : [subnets],
      }),
    ])
  const verdicts = (...of: Parameters<typeof graphOf>) =>
    ['aws_db_instance.db', 'aws_efs_mount_target.m'].map((start) =>
      verdictOf(graphOf(...of).canReach(at(start), IGW, 'both', ['routing'])),
    )
  const both = (verdict: Verdict) => [verdict, verdict]

  it.each<[string, string | string[], Verdict]>([
    ['the private one', [subnet('"private"')], 'does not reach'],
    ['the public one', [subnet('"public"')], 'reaches'],
    ['both', [subnet('"private"'), subnet('"public"')], 'reaches'],
    ['one without a table', [subnet('"bare"')], 'does not reach'],
    [
      'the private one, perhaps',
      ['${var.x ? aws_subnet.all["private"].id : null}'],
      'does not reach',
    ],
    [
      'the public one, perhaps',
      ['${var.x ? aws_subnet.all["public"].id : null}'],
      'may reach',
    ],
    ['all', '${values(aws_subnet.all)[*].id}', 'reaches'],
    ['one that a variable says', [subnet('var.tier')], 'reaches'],
    ['one by a text with parts', [subnet('"${var.tier}"')], 'reaches'],
    ['one with an escape', [subnet('"p\\u0072ivate"')], 'reaches'],
    [
      'one or the other',
      ['${var.x ? aws_subnet.all["private"].id : aws_subnet.all["bare"].id}'],
      'reaches',
    ],
    // An attribute, and not the key of an instance.
    ['the subnet itself', ['${aws_subnet.all["id"]}'], 'reaches'],
  ])('are two subnets: %s', (_, subnets, verdict) => {
    expect(verdicts(byKey, subnets)).toEqual(both(verdict))
  })

  it.each([
    ['0', '1'],
    [' 0 ', '1'],
    ['"0"', '1'],
  ])('are two by their number: [%s] and [%s]', (first, second) => {
    const network = all(
      association('public', '${aws_subnet.all.0.id}'),
      association('private', subnet('1')),
    )
    expect(verdicts(network, [subnet(first)])).toEqual(both('reaches'))
    expect(verdicts(network, [subnet(second)])).toEqual(both('does not reach'))
  })

  it('have in common what is said of the block', () => {
    const network = all(association('public', subnet('count.index')))
    expect(verdicts(network, [subnet('0')])).toEqual(both('reaches'))
    expect(verdicts(network, [subnet('"a"')])).toEqual(both('reaches'))
  })

  it('are two route tables too', () => {
    const table = (key: string) => `\${aws_route_table.t["${key}"].id}`
    const network = [
      ...NETWORK.filter((r) => !/association/.test(r.type)),
      res('aws_route_table.t'),
      res('aws_route.out', {
        route_table_id: table('public'),
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
      ...['public', 'private'].map((name) =>
        res(`aws_route_table_association.${name}`, {
          subnet_id: `\${aws_subnet.${name}.id}`,
          route_table_id: table(name),
        }),
      ),
    ]
    const of = (name: string) => verdicts(network, `\${aws_subnet.${name}.id}`)
    expect(of('private')).toEqual(both('does not reach'))
    expect(of('public')).toEqual(both('reaches'))
  })

  // Written as one association for the block, or as one for each of its subnets.
  describe.each<[string, NormalizedResource[], Verdict]>([
    [
      'one association',
      [association('all', subnet('count.index'), 'private')],
      'may reach',
    ],
    ['none, as both have the main one', [], 'may reach'],
    [
      'one of a variable',
      [association('all', '${var.id}', 'private')],
      'may reach',
    ],
    [
      'one for each',
      [
        association('zero', subnet('0'), 'private'),
        association('one', subnet('1'), 'private'),
      ],
      'reaches',
    ],
  ])('that have the same table, by %s', (_, associations, verdict) => {
    const machine = (name: string, values: Values) =>
      res(`aws_instance.${name}`, values)
    const ask = (more: NormalizedResource[], target: string) =>
      ['aws_db_instance.db', 'aws_efs_mount_target.m'].map((start) =>
        verdictOf(
          graphOf(
            [...NETWORK, ...all(...associations), ...more],
            [subnet('0')],
          ).canReach(at(start), target, 'both', ['routing']),
        ),
      )

    it('lead to what is in the other one', () => {
      const other = machine('i', { subnet_id: subnet('1') })
      expect(ask([other], 'aws_instance')).toEqual(both(verdict))
    })

    it('may lead on by a firewall in the other one', () => {
      const interfaces = [subnet('1'), '${aws_subnet.public.id}'].map(
        (subnet_id, i) => res(`aws_network_interface.n${i}`, { subnet_id }),
      )
      const firewall = machine('fw', {
        network_interface_id: [
          '${aws_network_interface.n0.id}',
          '${aws_network_interface.n1.id}',
        ],
      })
      expect(ask([...interfaces, firewall], IGW)).toEqual(both('may reach'))
    })
  })

  // A route is one place already, and a rule can ask about the block that it names.
  it('are one for what a route leads to', () => {
    const PCX = 'aws_vpc_peering_connection'
    const graph = buildGraph([
      ...NETWORK,
      res(`${PCX}.p`),
      res('aws_route.p', {
        route_table_id: '${aws_route_table.public.id}',
        vpc_peering_connection_id: `\${${PCX}.p[0].id}`,
      }),
    ])
    expect(
      verdictOf(graph.canReach(at(`${PCX}.p`), IGW, 'both', ['routing'])),
    ).toBe('reaches')
  })

  it('are one for a security group that two resources share', () => {
    const graph = buildGraph([
      res('aws_security_group.s'),
      res('aws_db_instance.db', {
        vpc_security_group_ids: ['${aws_security_group.s[0].id}'],
      }),
      res('aws_lb.l', {
        security_groups: ['${aws_security_group.s[count.index].id}'],
      }),
    ])
    expect(
      verdictOf(
        graph.sharedWith(
          at('aws_db_instance.db'),
          'aws_security_group',
          'aws_lb',
        ),
      ),
    ).toBe('reaches')
  })

  it('are named on the way', () => {
    const way = (subnets: string, from = 'aws_db_instance.db') => {
      const path = graphOf(byKey, subnets).pathTo(at(from), IGW, 'both', [
        'routing',
      ])
      return formatPath(at(from), path ?? [])
    }
    const on =
      '←(subnet_id) aws_route_table_association.public (route_table_id) → ' +
      'aws_route_table.public (route.gateway_id) → aws_internet_gateway.igw'
    const db =
      'aws_db_instance.db (db_subnet_group_name) → aws_db_subnet_group.g ' +
      '(subnet_ids) → '
    expect(way(subnet('"public"'))).toBe(`${db}aws_subnet.all["public"] ${on}`)
    expect(way('${values(aws_subnet.all)[*].id}')).toBe(
      `${db}aws_subnet.all ${on}`,
    )
    expect(way(subnet('"public"'), 'aws_subnet.all')).toBe(
      `aws_subnet.all ${on}`,
    )
  })

  it('go on by what the block names', () => {
    const graph = buildGraph([
      ...NETWORK,
      association('bare', '${aws_subnet.bare.id}', 'public[0]'),
    ])
    const start = at('aws_subnet.bare')
    const path = graph.pathTo(start, IGW, 'both', ['routing'])
    expect(formatPath(start, path ?? [])).toBe(
      'aws_subnet.bare ←(subnet_id) aws_route_table_association.bare ' +
        '(route_table_id) → aws_route_table.public[0] (route.gateway_id) → ' +
        'aws_internet_gateway.igw',
    )
  })

  it('are what each question that goes one way finds', () => {
    const graph = graphOf(byKey, [subnet('"private"')])
    const ask = (start: string, target: string, way: 'forward' | 'reverse') =>
      verdictOf(graph.canReach(at(start), target, way, ['routing']))
    const TABLE_OF = 'aws_route_table_association'
    expect(ask('aws_db_instance.db', 'aws_subnet', 'forward')).toBe('reaches')
    expect(ask('aws_subnet.all', TABLE_OF, 'reverse')).toBe('reaches')
    expect(ask('aws_subnet.all', TABLE_OF, 'forward')).toBe('does not reach')
    expect(ask(`${TABLE_OF}.public`, 'aws_subnet', 'forward')).toBe('reaches')
  })

  // A subnet has one table: so an association that is not known is of another one.
  it('have a table each', () => {
    const open = association('other', '${var.id}', 'public')
    const of = (key: string) => verdicts([...byKey, open], [subnet(key)])
    expect(of('"private"')).toEqual(both('does not reach'))
    expect(of('"bare"')).toEqual(both('may reach'))
    const network = all(association('private', subnet('count.index')), open)
    expect(verdicts(network, [subnet('0')])).toEqual(both('does not reach'))
    const one = association('one', subnet('"private"'), 'private')
    expect(verdicts([...network, one], [subnet('"bare"')])).toEqual(
      both('does not reach'),
    )
  })

  it('have none in common by an association that takes a table for each', () => {
    const table = (key: string) => `\${aws_route_table.t[${key}].id}`
    const network = [
      ...byKey.filter((r) => !/association/.test(r.type)),
      res('aws_route_table.t'),
      res('aws_route.out', {
        route_table_id: table('"public"'),
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
      res('aws_route_table_association.public', {
        subnet_id: subnet('"public"'),
        route_table_id: table('"public"'),
      }),
      res('aws_route_table_association.private', {
        subnet_id: subnet('"private"'),
        route_table_id: table('"private"'),
      }),
      res('aws_subnet.more'),
      res('aws_route_table_association.more', {
        subnet_id: '${aws_subnet.more[count.index].id}',
        route_table_id: table('count.index'),
      }),
    ]
    expect(verdicts(network, [subnet('"private"')])).toEqual(
      both('does not reach'),
    )
    expect(verdicts(network, [subnet('"public"')])).toEqual(both('reaches'))
  })

  it('may have the same by one association that there may be', () => {
    const ask = (subnet_id: string) =>
      graphOf(
        [
          ...NETWORK,
          ...all(
            association('all', subnet_id, 'private'),
            res('aws_lb.l', {
              'subnet_mapping.subnet_id': [
                subnet('1'),
                '${aws_subnet.public.id}',
              ],
            }),
          ),
        ],
        [subnet('0')],
      ).canReach(at('aws_db_instance.db'), IGW, 'both', ['routing']).because
    const because =
      'whether each aws_subnet.all has the same route table is not known; ' +
      'aws_lb.l is in aws_subnet.all[1] too, and what comes in by that is not known'
    expect(ask(subnet('count.index'))).toBe(because)
    expect(ask('${var.x ? aws_subnet.all[count.index].id : null}')).toBe(
      because,
    )
  })

  // Both subnets have a table of their own here: what leads from the one to the other
  // is one thing that may be in both.
  describe('that something can be in both of', () => {
    const several = (r: NormalizedResource) => ({ ...r, instanceKey: '0' })
    const firewall = res('aws_instance.fw', {
      network_interface_id: [
        '${aws_network_interface.n[0].id}',
        '${aws_network_interface.n[1].id}',
      ],
    })
    const interfaces = (subnet_id: string) =>
      res('aws_network_interface.n', { subnet_id })
    const balancer = (...subnets: string[]) =>
      res('aws_lb.l', { 'subnet_mapping.subnet_id': subnets })
    const endpoints = res('aws_vpc_endpoint_subnet_association.e', {
      subnet_id: subnet('count.index'),
      vpc_endpoint_id: '${aws_vpc_endpoint.e.id}',
    })
    const PRIVATE = [subnet('"private"')]

    it.each<[string, NormalizedResource[], Verdict]>([
      [
        'an interface for each',
        [several(interfaces(subnet('count.index'))), firewall],
        'may reach',
      ],
      [
        'an interface for each of what is not known',
        [{ ...interfaces(subnet('each.key')), maybeNone: true }, firewall],
        'may reach',
      ],
      [
        'interfaces that do not say in which they are',
        [several(interfaces('${var.ids[count.index]}')), firewall],
        'may reach',
      ],
      // A machine that pluvian does not see can have them all.
      [
        'an interface for each, for a dynamic block',
        [
          several(interfaces(subnet('count.index'))),
          res('aws_instance.fw', {
            'network_interface.network_interface_id':
              '${network_interface.value.id}',
          }),
        ],
        'may reach',
      ],
      [
        'an interface for each, for what is not known',
        [several(interfaces(subnet('count.index')))],
        'may reach',
      ],
      [
        'a machine for each, of which each says in which it is',
        [
          several(res('aws_instance.i', { subnet_id: subnet('var.i') })),
          several(res('aws_instance.i', { subnet_id: subnet('var.j') })),
        ],
        'does not reach',
      ],
      [
        'one interface',
        [interfaces(subnet('var.k')), firewall],
        'does not reach',
      ],
      [
        'one interface that does not say in which it is',
        [interfaces('${var.id}'), firewall],
        'does not reach',
      ],
      [
        'an endpoint',
        [several(endpoints), res('aws_vpc_endpoint.e')],
        'may reach',
      ],
      [
        'an endpoint, beside a machine for each',
        [
          several(res('aws_instance.i', { subnet_id: subnet('count.index') })),
          several(endpoints),
          res('aws_vpc_endpoint.e'),
        ],
        'may reach',
      ],
      [
        'an endpoint that is not known',
        [
          several(
            res('aws_vpc_endpoint_subnet_association.e', {
              subnet_id: '${each.value}',
              vpc_endpoint_id: '${var.endpoint}',
            }),
          ),
        ],
        'may reach',
      ],
      [
        'a machine for each, of which nothing is known',
        [
          several(
            res('aws_instance.i', {
              subnet_id: '${each.value}',
              security_groups: '${var.groups}',
              db_subnet_group_name: '${var.group}',
            }),
          ),
        ],
        'does not reach',
      ],
      [
        'a load balancer, by a dynamic block',
        [balancer('${subnet_mapping.value.id}')],
        'may reach',
      ],
      [
        'a load balancer, by a dynamic block with a key',
        [balancer(subnet('subnet_mapping.value'))],
        'may reach',
      ],
      [
        'a load balancer, by a dynamic block with an iterator',
        [balancer('${each_one . key}')],
        'may reach',
      ],
      [
        'a load balancer, by two values',
        [balancer(subnet('var.i'), subnet('var.j'))],
        'may reach',
      ],
      [
        'a load balancer, by two values that name nothing',
        [balancer('${var.i}', '${var.j}')],
        'may reach',
      ],
      [
        'a load balancer for each',
        [{ ...balancer('${each.value.id}'), maybeNone: true }],
        'does not reach',
      ],
      [
        'a load balancer for each, with spaces',
        [{ ...balancer('${each . value.id}'), maybeNone: true as const }],
        'does not reach',
      ],
      [
        'a load balancer, by an iterator that ends in each',
        [balancer('${peach.value}')],
        'may reach',
      ],
      ['a load balancer in one', [balancer(subnet('var.i'))], 'does not reach'],
      [
        'a load balancer in one of a list',
        [balancer('${var.s.values[0]}')],
        'does not reach',
      ],
      [
        'a load balancer in one, with the groups of a dynamic block',
        [
          res('aws_lb.l', {
            'subnet_mapping.subnet_id': subnet('var.i'),
            'x.security_groups': '${x.value.id}',
          }),
        ],
        'does not reach',
      ],
      [
        'a load balancer in one, named twice',
        [balancer(subnet('var.i'), subnet('var.i'))],
        'does not reach',
      ],
      [
        'a load balancer in one, by two attributes',
        [
          res('aws_lb.l', {
            'subnet_mapping.subnet_id': subnet('var.i'),
            subnet_id: subnet('var.i'),
          }),
        ],
        'does not reach',
      ],
      [
        'a load balancer in one, with two groups',
        [
          res('aws_lb.l', {
            'subnet_mapping.subnet_id': subnet('var.i'),
            security_groups: ['${var.g}', '${var.h}'],
          }),
        ],
        'does not reach',
      ],
      [
        'one interface with a value that is no element',
        [interfaces('${var.s.value}'), firewall],
        'does not reach',
      ],
      [
        'the group of a database',
        [
          res('aws_db_subnet_group.o', {
            subnet_ids: ['${var.i}', '${var.j}'],
          }),
        ],
        'does not reach',
      ],
      [
        'the group of a database that names them without a key',
        [
          res('aws_db_subnet_group.o', {
            subnet_ids: [subnet('var.i'), subnet('var.j')],
          }),
        ],
        'does not reach',
      ],
      [
        'a route that does not say of which table it is',
        [
          several(
            res('aws_route.g', {
              route_table_id: '${var.ids[count.index]}',
              transit_gateway_id: '${aws_ec2_transit_gateway.g.id}',
            }),
          ),
          res('aws_ec2_transit_gateway.g'),
        ],
        'does not reach',
      ],
    ])('may lead to one another by %s', (_, more, verdict) => {
      expect(verdicts([...byKey, ...more], PRIVATE)).toEqual(both(verdict))
    })

    // The one is in one subnet, by the same text twice, and the other in two.
    it.each([
      ['first', ['i', 'j', 'i', 'i']],
      ['last', ['i', 'i', 'i', 'j']],
    ])('by one instance of a load balancer, the %s', (_, of) => {
      const instance = (key: string, ...values: string[]) => ({
        ...balancer(...values.map((v) => subnet(`var.${v}`))),
        instanceKey: key,
      })
      const more = [
        instance('0', ...of.slice(0, 2)),
        instance('1', ...of.slice(2)),
      ]
      expect(verdicts([...byKey, ...more], PRIVATE)).toEqual(both('may reach'))
    })

    // The firewall leads to a subnet that no value names by its key, and from there to
    // the table of that one.
    it('also where no value names the other one', () => {
      const network = [
        ...NETWORK,
        res('aws_subnet.all'),
        res('aws_route_table.t'),
        several(association('all', subnet('count.index'), 't[count.index]')),
        association('bare', '${aws_subnet.bare.id}', 't[0]'),
        res('aws_route.out', {
          route_table_id: '${aws_route_table.t[1].id}',
          gateway_id: '${aws_internet_gateway.igw.id}',
        }),
        several(interfaces(subnet('count.index'))),
        firewall,
      ]
      const graph = graphOf(network, [subnet('0')])
      expect(
        verdictOf(
          graph.canReach(at('aws_subnet.bare'), IGW, 'both', ['routing']),
        ),
      ).toBe('may reach')
    })

    it('say by what', () => {
      const network = [
        ...byKey,
        several(interfaces(subnet('count.index'))),
        firewall,
      ]
      expect(
        graphOf(network, PRIVATE).canReach(
          at('aws_db_instance.db'),
          IGW,
          'both',
          ['routing'],
        ).because,
      ).toBe(
        'aws_network_interface.n may be in more than one aws_subnet.all, ' +
          'and what comes in by that is not known',
      )
    })

    it.each<[string, NormalizedResource[], Verdict]>([
      [
        'an endpoint',
        [
          res('aws_vpc_endpoint_subnet_association.e', {
            subnet_id: '${var.unknown}',
            vpc_endpoint_id: '${aws_vpc_endpoint.e.id}',
          }),
          res('aws_vpc_endpoint.e'),
        ],
        'may reach',
      ],
      [
        'an interface that the call names',
        [
          res('aws_network_interface.n', {
            subnet_id: {
              kind: 'unresolved',
              expr: subnet('count.index'),
              given: true,
            },
          }),
        ],
        'may reach',
      ],
      [
        'a machine',
        [res('aws_instance.i', { subnet_id: '${var.unknown}' })],
        'does not reach',
      ],
      [
        'an interface after a machine',
        [
          res('aws_instance.i', { subnet_id: '${var.unknown}' }),
          interfaces('${var.unknown}'),
        ],
        'may reach',
      ],
      [
        'one of its interfaces',
        [several(interfaces('${var.unknown}'))],
        'may reach',
      ],
      [
        'one of its endpoints',
        [
          several(
            res('aws_vpc_endpoint_subnet_association.e', {
              subnet_id: '${var.unknown}',
              vpc_endpoint_id: '${var.endpoint}',
            }),
          ),
        ],
        'may reach',
      ],
    ])('can be there by a module for each: %s', (_, more, verdict) => {
      const called = more.map((r) => ({ ...r, file: 'net/main.tf (net)' }))
      expect(verdicts([...byKey, ...called], PRIVATE)).toEqual(both(verdict))
    })

    it.each(['main.tf', 'a/main.tf (a)', 'a/main.tf (a) › b/main.tf (b)'])(
      'can be there by a module in a module: %s',
      (file) => {
        const mount = 'aws_efs_mount_target.m'
        const graph = buildGraph([
          ...[...byKey, res(mount, { subnet_id: PRIVATE })].map((r) => ({
            ...r,
            file,
          })),
          {
            ...interfaces('${var.unknown}'),
            file: 'a/main.tf (a) › b/main.tf (b) › c/main.tf (c)',
          },
        ])
        expect(
          verdictOf(graph.canReach(at(mount, file), IGW, 'both', ['routing'])),
        ).toBe('may reach')
      },
    )

    // Not by the one of the module itself, which is one there. But that one has been to
    // the callers already.
    it('can be there by a module in a module that has one too', () => {
      const [file, mount] = ['a/main.tf (a)', 'aws_efs_mount_target.m']
      const inModule = [...byKey, res(mount, { subnet_id: PRIVATE })]
      const one = { ...interfaces('${var.unknown}'), file }
      const network = [...inModule.map((r) => ({ ...r, file })), one]
      const inner = { ...one, file: `${file} › b/main.tf (b)` }
      const verdict = (all: NormalizedResource[]) =>
        verdictOf(
          buildGraph(all).canReach(at(mount, file), IGW, 'both', ['routing']),
        )
      expect(verdict(network)).toBe('does not reach')
      expect(verdict([...network, inner])).toBe('may reach')
    })

    it('is found in a chain of 1,000 modules without delay', () => {
      const file = (depth: number) =>
        Array.from({ length: depth }, () => 'm/main.tf (m)').join(' › ')
      const network = [...byKey, ...database(PRIVATE)]
      for (let depth = 1; depth <= 1000; depth++)
        network.push(
          several({ ...interfaces('${var.unknown}'), file: file(depth) }),
        )
      const start = performance.now()
      const { conditional } = buildGraph(network).canReach(
        at('aws_db_instance.db'),
        IGW,
        'both',
        ['routing'],
      )
      expect(conditional).toBe(true)
      expect(performance.now() - start).toBeLessThan(3000)
    })

    // The machine leads on from its subnet of the other cloud only.
    it('is asked for each type of block', () => {
      const network = [
        res('azurerm_subnet.all'),
        res('azurerm_network_interface.n', {
          subnet_id: '${azurerm_subnet.all["a"].id}',
        }),
        res('aws_subnet.one'),
        ...byKey,
        several(
          res('aws_instance.i', {
            subnet_id: '${var.x ? aws_subnet.one.id : var.y}',
          }),
        ),
      ]
      expect(verdicts(network, PRIVATE)).toEqual(both('does not reach'))
    })

    it('can be there by a value that there may be', () => {
      const network = [
        ...byKey,
        several(
          res('aws_vpc_endpoint_subnet_association.e', {
            subnet_id: subnet('each.key'),
            vpc_endpoint_id: '${var.x ? aws_vpc_endpoint.e.id : null}',
          }),
        ),
        res('aws_vpc_endpoint.e'),
      ]
      expect(verdicts(network, PRIVATE)).toEqual(both('may reach'))
    })

    it('is not in those of another module', () => {
      const elsewhere = {
        ...several(interfaces('${var.ids[count.index]}')),
        file: 'other/main.tf',
      }
      const network = [
        ...byKey,
        elsewhere,
        { ...firewall, file: 'other/main.tf' },
      ]
      expect(verdicts(network, PRIVATE)).toEqual(both('does not reach'))
    })
  })

  // The way there comes to the block of tables twice: from one table, and from the
  // subnets. Only by the second one does it go on to another table.
  it('say why of the way that goes on, and not of the first one there', () => {
    const network = [
      ...NETWORK,
      res('aws_subnet.all'),
      res('aws_route_table.t'),
      association('all', subnet('count.index'), 't[count.index]'),
      association('bare', '${aws_subnet.bare.id}', 't[1]'),
      res('aws_instance.i', { subnet_id: subnet('1') }),
      res('aws_route.out', {
        route_table_id: '${aws_route_table.t[0].id}',
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
    ]
    expect(
      graphOf(network, [subnet('0')]).canReach(
        at('aws_subnet.bare'),
        IGW,
        'both',
        ['routing'],
      ),
    ).toEqual({
      reachable: false,
      conditional: true,
      because:
        'whether each aws_subnet.all has the same route table is not known',
    })
  })

  // The association that is not known can be of the block, where the walk starts
  // then, but not of the first subnet: that one has its own. So a way to it is by
  // the machines.
  it('say why of a way on from the block, and not only of the block', () => {
    const network = [
      res('aws_internet_gateway.igw'),
      res('aws_subnet.all'),
      res('aws_route_table.t'),
      res('aws_route_table.other'),
      res('aws_route.out', {
        route_table_id: '${aws_route_table.t[1].id}',
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
      association('unknown', '${var.id}', 't[1]'),
      association('own', subnet('0'), 'other'),
      {
        ...res('aws_instance.i', { subnet_id: '${var.id}' }),
        instanceKey: '0',
      },
      {
        ...res('aws_instance.i', { subnet_id: subnet('count.index') }),
        instanceKey: '1',
      },
    ]
    const { because } = buildGraph(network).canReach(
      at('aws_route_table.other'),
      IGW,
      'both',
      ['routing'],
    )
    expect(because).toBe(
      'aws_instance.i is in aws_subnet.all too, and what comes in by that is not known; ' +
        'subnet_id of aws_instance.i is not known',
    )
  })

  // An association in Azure has a subnet and a route table: one of each.
  it('are not both of what has one value for each of two types', () => {
    const table = (key: string) => `\${azurerm_route_table.t[${key}].id}`
    const inSubnet = (name: string, route_table_id: string) => [
      res(`azurerm_subnet.${name}`),
      res(`azurerm_subnet_route_table_association.${name}`, {
        subnet_id: `\${azurerm_subnet.${name}.id}`,
        route_table_id,
      }),
    ]
    const graph = buildGraph([
      res('azurerm_route_table.t'),
      ...inSubnet('private', table('"private"')),
      ...inSubnet('public', table('"public"')),
      ...inSubnet('other', table('var.k')),
      res('azurerm_public_ip.p'),
      res('azurerm_network_interface.n', {
        subnet_id: '${azurerm_subnet.public.id}',
        public_ip_address_id: '${azurerm_public_ip.p.id}',
      }),
    ])
    expect(
      verdictOf(
        graph.canReach(
          at('azurerm_subnet.private'),
          'azurerm_public_ip',
          'both',
          ['routing'],
        ),
      ),
    ).toBe('does not reach')
  })

  // The tables of a hub and its spokes: each has a route to the transit gateway.
  describe('that are route tables', () => {
    const TGW = 'aws_ec2_transit_gateway'
    const table = (key: string) => `\${aws_route_table.t[${key}].id}`
    const there = `\${${TGW}.g.id}`
    const network = (...more: NormalizedResource[]) => [
      ...NETWORK,
      res(`${TGW}.g`),
      res('aws_route.out', {
        route_table_id: table('"hub"'),
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
      association('bare', '${aws_subnet.bare.id}', 't["spoke"]'),
      ...more,
    ]
    const BARE = '${aws_subnet.bare.id}'
    const target = { 'route.transit_gateway_id': there }
    const route = (route_table_id: string) => ({
      ...res('aws_route.g', { route_table_id, transit_gateway_id: there }),
      instanceKey: '0',
    })

    it.each<[string, NormalizedResource[]]>([
      ['of its own', [res('aws_route_table.t', target)]],
      ['of the block', [res('aws_route_table.t'), route(table('each.key'))]],
      [
        'that there may be',
        [
          res('aws_route_table.t'),
          route('${var.x ? aws_route_table.t[each.key].id : null}'),
        ],
      ],
      [
        'that does not say of which it is',
        [res('aws_route_table.t'), route('${var.ids[each.key]}')],
      ],
      [
        'that does not say of which it is, to what may be there',
        [
          res('aws_route_table.t'),
          {
            ...res('aws_route.g', {
              route_table_id: '${var.ids[count.index]}',
              transit_gateway_id: `\${var.x ? ${TGW}.g.id : var.y}`,
            }),
            instanceKey: '0',
          },
        ],
      ],
      [
        'of a module for each',
        [
          res('aws_route_table.t'),
          {
            ...res('aws_route.g', {
              route_table_id: '${var.unknown}',
              transit_gateway_id: {
                kind: 'unresolved',
                expr: there,
                given: true,
              },
            }),
            file: 'net/main.tf (net)',
          },
        ],
      ],
      [
        'for each of what is not known',
        [
          res('aws_route_table.t'),
          {
            ...route('${each.value.id}'),
            instanceKey: undefined,
            maybeNone: true,
          },
        ],
      ],
    ])('may lead to one another by a route %s', (_, routes) => {
      expect(verdicts(network(...routes), BARE)).toEqual(both('may reach'))
      expect(
        graphOf(network(...routes), BARE).canReach(
          at('aws_db_instance.db'),
          IGW,
          'both',
          ['routing'],
        ).because,
      ).toBe(
        'a route leads to aws_ec2_transit_gateway.g, and what comes in by that is not known',
      )
    })

    const ofEach = (type: string, attrs: Record<string, string>) => ({
      ...res(`${type}.x`, { route_table_id: table('each.key'), ...attrs }),
      instanceKey: '0',
    })
    it.each<[string, NormalizedResource[]]>([
      [
        'an endpoint for S3',
        [
          res('aws_vpc_endpoint.s3'),
          ofEach('aws_vpc_endpoint_route_table_association', {
            vpc_endpoint_id: '${aws_vpc_endpoint.s3.id}',
          }),
        ],
      ],
      [
        'a NAT gateway',
        [ofEach('aws_route', { nat_gateway_id: '${aws_nat_gateway.n.id}' })],
      ],
      [
        'a NAT gateway that a route of each leads to',
        ['"hub"', '"spoke"'].map((key, i) =>
          res(`aws_route.n${i}`, {
            route_table_id: table(key),
            nat_gateway_id: '${aws_nat_gateway.n.id}',
          }),
        ),
      ],
      [
        'an egress-only gateway',
        [
          res('aws_egress_only_internet_gateway.e'),
          ofEach('aws_route', {
            egress_only_gateway_id: '${aws_egress_only_internet_gateway.e.id}',
          }),
        ],
      ],
      [
        'a route that is of one',
        [
          res('aws_route.g', {
            route_table_id: '${var.id}',
            transit_gateway_id: there,
          }),
        ],
      ],
      [
        'a NAT gateway that is not known',
        [
          ofEach('aws_route', {
            route_table_id: '${var.ids[each.key]}',
            nat_gateway_id: '${var.nat}',
          }),
        ],
      ],
      [
        'an endpoint for S3 that is not known',
        [
          ofEach('aws_vpc_endpoint_route_table_association', {
            route_table_id: '${var.ids[each.key]}',
            vpc_endpoint_id: '${var.s3}',
          }),
        ],
      ],
    ])('have nothing in common by %s', (_, more) => {
      const tables = network(res('aws_route_table.t'), ...more)
      expect(verdicts(tables, BARE)).toEqual(both('does not reach'))
    })

    // The gateway of another account is a variable.
    it.each(['${each.value}', '${var.ids[each.key]}', table('each.key')])(
      'may lead to one another by a gateway that is not known: %s',
      (route_table_id) => {
        const tables = network(
          res('aws_route_table.t'),
          ofEach('aws_route', {
            route_table_id,
            transit_gateway_id: '${var.tgw}',
          }),
        )
        expect(verdicts(tables, BARE)).toEqual(both('may reach'))
      },
    )

    it('may lead to one another beside a block of subnets', () => {
      const tables = [
        ...NETWORK,
        res(`${TGW}.g`),
        res('aws_subnet.all'),
        res('aws_route_table.t'),
        association('spoke', subnet('"spoke"'), 't["spoke"]'),
        res('aws_route.out', {
          route_table_id: table('"hub"'),
          gateway_id: '${aws_internet_gateway.igw.id}',
        }),
        route('${var.ids[each.key]}'),
      ]
      expect(verdicts(tables, subnet('"spoke"'))).toEqual(both('may reach'))
    })

    // Of the same module, one names a subnet and the other a table.
    it.each(['net/main.tf (net)', 'mid/main.tf (mid) › net/main.tf (net)'])(
      'may lead to one another by a module for each of both: %s',
      (file) => {
        const tables = [
          ...network(res('aws_route_table.t')),
          res('aws_subnet.all'),
          res('aws_instance.i', { subnet_id: subnet('1') }),
          res('aws_network_interface.n', { subnet_id: '${var.subnet}' }, file),
          res(
            'aws_route.g',
            {
              route_table_id: '${var.table}',
              transit_gateway_id: '${var.tgw}',
            },
            file,
          ),
        ]
        expect(verdicts(tables, BARE)).toEqual(both('may reach'))
      },
    )

    it('are seen beside subnets of one block', () => {
      const all = network(
        res('aws_route_table.t'),
        res('aws_subnet.all'),
        res('aws_instance.i', { subnet_id: subnet('1') }),
      )
      expect(
        verdictOf(
          graphOf(all, subnet('0')).canReach(
            at('aws_db_instance.db'),
            'aws_instance',
            'both',
            ['routing'],
          ),
        ),
      ).toBe('may reach')
    })
  })

  it('have nothing in common by the machines that are in one of them each', () => {
    const machines = res('aws_instance.i', { subnet_id: subnet('count.index') })
    expect(verdicts([...byKey, machines], [subnet('"private"')])).toEqual(
      both('does not reach'),
    )
  })

  it('may each have what is not known of the block', () => {
    const network = [
      ...NETWORK,
      res('aws_route_table.t', { 'route.gateway_id': '${var.id}' }),
      res('aws_route.r', {
        route_table_id: '${var.id}',
        gateway_id: '${aws_internet_gateway.igw.id}',
      }),
      association('bare', '${aws_subnet.bare.id}', 't["a"]'),
    ]
    expect(verdicts(network, '${aws_subnet.bare.id}')).toEqual(
      both('may reach'),
    )
  })

  // `.denyIfReachableAttr()` follows every reference, in both directions.
  it('are one for a question about an attribute', () => {
    const graph = buildGraph([
      res('aws_subnet.all'),
      res('aws_instance.a', { subnet_id: subnet('"a"') }),
      res('aws_instance.b', {
        subnet_id: subnet('"b"'),
        kms_key_id: '${aws_kms_key.k.arn}',
      }),
      res('aws_kms_key.k', { tier: 'A' }),
    ])
    const start = at('aws_instance.a')
    expect(
      verdictOf(
        graph.reachableAttr(start, 'aws_kms_key', 'tier', ['A'], 'both'),
      ),
    ).toBe('reaches')
  })

  it('have none for certain where only one of them has', () => {
    const open = association('other', '${var.id}', 'public')
    const network = all(association('private', subnet('"private"')), open)
    for (const subnets of [
      '${values(aws_subnet.all)[*].id}',
      [subnet('var.tier')],
      [subnet('"private"'), subnet('"public"')],
    ])
      expect(verdicts(network, subnets)).toEqual(both('may reach'))
    expect(verdicts(network, [subnet('"private"')])).toEqual(
      both('does not reach'),
    )
  })

  it('are two in what the call of a module gives, too', () => {
    const ofChild = (key: string) => {
      const file = 'm/main.tf (m)'
      const mount = 'aws_efs_mount_target.m'
      return verdictOf(
        buildGraph([
          ...byKey.map((r) => ({ ...r, file: 'main.tf' })),
          res(mount, { subnet_id: given(subnet(key)) }, file),
        ]).canReach(at(mount, file), IGW, 'both', ['routing']),
      )
    }
    expect(ofChild('"private"')).toBe('does not reach')
    expect(ofChild('"public"')).toBe('may reach')
  })

  it('have none for certain by one association with a key that is not known', () => {
    const network = all(
      association('one', subnet('var.k'), 'private'),
      association('other', '${var.id}', 'public'),
    )
    expect(verdicts(network, [subnet('"x"')])).toEqual(both('may reach'))
  })

  it('have no more in common with those of another block', () => {
    const network = [
      ...NETWORK,
      res('aws_subnet.all'),
      res('aws_subnet.others'),
      res('aws_instance.i', { subnet_id: '${aws_subnet.others[0].id}' }),
    ]
    const { reachable, conditional } = graphOf(network, [subnet('0')]).canReach(
      at('aws_efs_mount_target.m'),
      'aws_instance',
      'both',
      ['routing'],
    )
    expect(reachable || conditional).toBe(false)
  })

  it('have no more in common with those of another call of the module', () => {
    const inCall = (name: string, ...of: NormalizedResource[]) =>
      of.map((r) => ({ ...r, file: `net/main.tf (${name})` }))
    const graph = buildGraph([
      ...inCall(
        'x',
        res('aws_subnet.all'),
        res('aws_efs_mount_target.m', { subnet_id: subnet('0') }),
      ),
      ...inCall(
        'y',
        res('aws_subnet.all'),
        res('aws_instance.i', { subnet_id: subnet('1') }),
      ),
    ])
    const start = scopeKey('net/main.tf (x)', 'aws_efs_mount_target.m')
    const answer = graph.canReach(start, 'aws_instance', 'both', ['routing'])
    expect(verdictOf(answer)).toBe('does not reach')
  })

  it('take no other table, also after an association that there may not be', () => {
    const network = [
      ...NETWORK,
      res('aws_subnet.p'),
      res('aws_subnet.q'),
      {
        ...association('maybe', '${aws_subnet.q.id}', 'other'),
        maybeNone: true as const,
      },
      res('aws_route_table.other'),
      association('p', '${aws_subnet.p.id}', 'private'),
      association('any', '${var.id}', 'public'),
    ]
    expect(verdicts(network, ['${aws_subnet.p.id}'])).toEqual(
      both('does not reach'),
    )
  })

  it('have none by a subnet that names them for something else', () => {
    const network = [
      ...NETWORK.filter((r) => r.name !== 'private' || r.type !== 'aws_subnet'),
      res('aws_subnet.private', { vpc_id: '${aws_subnet.bare.vpc_id}' }),
      association('other', '${var.id}', 'public'),
    ]
    const of = (name: string) => verdicts(network, `\${aws_subnet.${name}.id}`)
    expect(of('private')).toEqual(both('does not reach'))
    expect(of('bare')).toEqual(both('may reach'))
  })
})
