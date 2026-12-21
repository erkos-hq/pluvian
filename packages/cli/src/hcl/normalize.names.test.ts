import { describe, expect, it } from 'vitest'
import { buildScope, normalize } from './normalize'
import { ROOT_SCOPE } from './unwritten'

/**
 * A value of a resource that holds a reference: where the reference was written,
 * and so whose names it has (`given`).
 */
const SUBNET = '${aws_subnet.a.id}'

/** The resource of a folder, whose variables hold what `held` says. In a module,
 *  that is what the call gives them. */
function read(
  attributes: Record<string, unknown>,
  held: Record<string, unknown> = {},
  { root = false, locals = {} as Record<string, unknown> } = {},
) {
  const variable = Object.fromEntries(
    Object.entries(held).map(([k, v]) => [k, [{ default: v }]]),
  )
  const file = {
    variable,
    locals: [locals],
    resource: { aws_instance: { x: [attributes] } },
  }
  const scope = buildScope([file])
  if (root) scope.set(ROOT_SCOPE, true)
  return normalize(file, 'main.tf', 'resource "aws_instance" "x" {}', scope)
}
const attribute = (...args: Parameters<typeof read>) =>
  read({ subnet_id: args[0].value, ...args[0] }, args[1], args[2])[0]
    ?.attributes.subnet_id
const items = (...args: Parameters<typeof read>) => {
  const list = read({ ids: args[0].value, ...args[0] }, args[1], args[2])[0]
    ?.lists?.ids
  return list?.kind === 'resolved' ? list.items : undefined
}

describe('normalize — a value whose text the call of a module gave', () => {
  it('is marked, also through a local or in a list that is one value', () => {
    const held = { a: SUBNET, all: [SUBNET, 'subnet-1'] }
    const locals = { b: '${var.a}' }
    for (const value of ['${var.a}', '${local.b}', '${var.all}'])
      expect(attribute({ value }, held, { locals }), value).toMatchObject({
        kind: 'unresolved',
        given: true,
      })
  })

  it('is marked where the element of a `for_each` is one', () => {
    const one = { for_each: '${var.all}', value: '${each.value}' }
    expect(attribute(one, { all: { k: SUBNET } })).toMatchObject({
      expr: SUBNET,
      given: true,
    })
  })

  it('is marked for each part on its own', () => {
    const own = '${aws_subnet.own.id}'
    const parts = { given: '${var.a}', own }
    const marked = (attributes: Record<string, unknown>) =>
      items(
        attributes,
        { a: SUBNET, all: [SUBNET] },
        { locals: { map: { k: parts }, both: [own, '${var.a}'] } },
      )?.map((v) => v.kind === 'unresolved' && v.given === true)
    const value = ['${each.value.given}', '${each.value.own}']
    expect(marked({ for_each: { k: parts }, value })).toEqual([true, false])
    expect(marked({ for_each: '${local.map}', value })).toEqual([true, false])
    // Which item of a function's list it is, is not worked out.
    const joined = '${concat(local.both, var.all)}'
    expect(marked({ value: joined })).toEqual([true, true, true])
  })

  it('is not marked where the module wrote it, or where there is no call', () => {
    const locals = { b: SUBNET }
    for (const value of [
      SUBNET,
      '${local.b}',
      '${element([var.x], 0)}',
      '${element([aws_subnet.b.id, var.x], 0)}',
    ])
      expect(
        attribute({ value }, { x: SUBNET }, { locals }),
        value,
      ).not.toHaveProperty('given')
    expect(
      attribute({ value: '${var.a}' }, { a: 'subnet-1' }),
    ).not.toHaveProperty('given')
    expect(
      attribute({ value: '${local.b}' }, {}, { locals, root: true }),
    ).not.toHaveProperty('given')
  })
})

describe('normalize — an item of a list that a function gave', () => {
  it('is worked out as one of a written list', () => {
    const all = ['${aws_security_group.a.id}', '${local.id}', 'sg-2', 3]
    const locals = { all, id: 'sg-1' }
    const value = '${concat(local.all, [])}'
    expect(items({ value }, {}, { locals })).toMatchObject([
      {
        kind: 'unresolved',
        expr: '${aws_security_group.a.id}',
        resolvedRef: { type: 'aws_security_group', name: 'a' },
      },
      { kind: 'literal', value: 'sg-1' },
      { kind: 'literal', value: 'sg-2' },
      { kind: 'literal', value: 3 },
    ])
  })

  it('is not worked out with the names of this module where the call gave it', () => {
    const held = { all: ['${var.id}', 'sg-1'], id: 'sg-of-this-module' }
    expect(items({ value: '${toset(var.all)}' }, held)).toMatchObject([
      { kind: 'unresolved', expr: '${var.id}', given: true },
      { kind: 'literal', value: 'sg-1' },
    ])
  })

  it('is not known where it is a list again', () => {
    const more = '${concat(["sg-1"], [])}'
    const locals = { all: [more, 'sg-2'] }
    expect(items({ value: '${toset(local.all)}' }, {}, { locals })).toEqual([
      expect.objectContaining({ kind: 'unresolved', expr: more }),
      { kind: 'literal', value: 'sg-2' },
    ])
  })
})

describe('normalize — a field of an element of a `dynamic` block', () => {
  /** What `gateway_id = route.value.id` is, with this `for_each`. */
  const route = (
    forEach: unknown,
    value = '${route.value.id}',
    ...more: [Record<string, unknown>?, { root?: boolean }?]
  ) => {
    const block = {
      dynamic: {
        route: [{ for_each: forEach, content: [{ gateway_id: value }] }],
      },
    }
    const file = {
      variable: Object.fromEntries(
        Object.entries(more[0] ?? {}).map(([k, v]) => [k, [{ default: v }]]),
      ),
      resource: { aws_instance: { x: [block] } },
    }
    const scope = buildScope([file])
    if (more[1]?.root) scope.set(ROOT_SCOPE, true)
    return normalize(file, 'main.tf', '', scope)[0]?.attributes[
      'route.gateway_id'
    ]
  }

  it('is that of the resource that the element is', () => {
    expect(route(['${aws_internet_gateway.igw}'])).toMatchObject({
      expr: '${aws_internet_gateway.igw.id}',
      resolvedRef: { type: 'aws_internet_gateway', name: 'igw' },
    })
    expect(route({ a: '${aws_internet_gateway.igw}' })).toMatchObject({
      expr: '${aws_internet_gateway.igw.id}',
    })
    expect(route(['${aws_internet_gateway.igw["a"]}'])).toMatchObject({
      expr: '${aws_internet_gateway.igw["a"].id}',
    })
  })

  it('is not known where the element is another expression', () => {
    expect(route(['${var.x ? aws_a.b : aws_a.c}'])).toMatchObject({
      expr: '${route.value.id}',
    })
  })

  it('is left out where the element is a map without it', () => {
    expect(route([{ other: 'x' }])).toMatchObject({ expr: '' })
  })

  it('is marked where the call of the module gave the elements', () => {
    const all = [{ id: '${aws_internet_gateway.igw.id}' }]
    expect(route('${var.all}', undefined, { all })).toMatchObject({
      expr: '${aws_internet_gateway.igw.id}',
      given: true,
    })
    expect(
      route('${var.all}', undefined, { all }, { root: true }),
    ).not.toHaveProperty('given')
  })

  it('is marked where the element is the value, or a resource', () => {
    const own = '${aws_internet_gateway.igw.id}'
    expect(route('${var.all}', '${route.value}', { all: [own] })).toMatchObject(
      {
        expr: own,
        given: true,
      },
    )
    const all = ['${aws_internet_gateway.igw}']
    expect(route('${var.all}', undefined, { all })).toMatchObject({
      expr: own,
      given: true,
    })
  })

  // The text is that of the module, and so are the names in it.
  it('is not marked where the module wrote the value beside them', () => {
    const own = '${aws_internet_gateway.igw.id}'
    for (const all of [['${var.c}'], [{ cidr: '${var.c}' }]])
      expect(route('${var.all}', own, { all })).not.toHaveProperty('given')
  })

  it('can be `null`, and so can the `for_each`', () => {
    const all = [{ id: null, more: { ids: [null] } }]
    for (const value of ['${route.value}', '${route.value.id}', undefined])
      expect(route('${var.all}', value, { all })).toBeUndefined()
    expect(route(null)).toMatchObject({ expr: '${route.value.id}' })
  })

  it('is marked for each item of a list on its own', () => {
    const file = {
      variable: {
        all: [
          {
            default: [
              {
                ids: ['${aws_subnet.listed.id}'],
                one: SUBNET,
                made: '${tolist(["${aws_subnet.other.id}"])}',
              },
            ],
          },
        ],
      },
      resource: {
        aws_instance: {
          x: [
            {
              dynamic: {
                nic: [
                  {
                    for_each: '${var.all}',
                    content: [
                      {
                        a: ['${nic.value.one}', '${aws_subnet.own.id}'],
                        b: '${nic.value.ids}',
                        c: '${nic.value.made}',
                        d: '${tolist(["${aws_subnet.own.id}"])}',
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    }
    const lists = normalize(file, 'main.tf', '', buildScope([file]))[0]?.lists
    const givenOf = (name: string) => {
      const list = lists?.[name]
      return list?.kind === 'resolved'
        ? list.items.map((v) => v.kind === 'unresolved' && v.given === true)
        : undefined
    }
    expect(givenOf('nic.a')).toEqual([true, false])
    expect(givenOf('nic.b')).toEqual([true])
    expect(givenOf('nic.c')).toEqual([true])
    expect(givenOf('nic.d')).toEqual([false])
  })
})

describe('normalize — a resource that may have no instance', () => {
  const made = (meta: Record<string, unknown>) =>
    read(meta).map((r) => r.maybeNone)

  it('is marked where its `count` or `for_each` is not known', () => {
    expect(made({ count: '${var.on ? 1 : 0}' })).toEqual([true])
    expect(made({ for_each: '${var.all}' })).toEqual([true])
  })

  it('is not marked otherwise', () => {
    expect(made({})).toEqual([undefined])
    expect(made({ count: 2 })).toEqual([undefined, undefined])
    expect(made({ for_each: { a: 1 } })).toEqual([undefined])
  })
})
