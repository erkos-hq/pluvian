import { describe, expect, it } from 'vitest'
import { buildGraph, scopeKey } from './graph'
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
    expect(why('c')).toMatch(/^network_interface_id of aws_instance\.[ab]: /)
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
    expect(ask(`\${${type}.start.id}`)).toBe('reaches')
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
