import { describe, expect, it } from 'vitest'
import { withPlainReferences } from './references'
import type { Hcl2JsonRoot } from './normalize'

/** What is made of one block of a file that has it alone. */
const read = (block: object, kind: 'resource' | 'data' = 'resource') => {
  const file = { [kind]: { aws_x: { y: [block] } } } as unknown as Hcl2JsonRoot
  const plain = withPlainReferences(file) as unknown as Record<
    string,
    { aws_x: { y: [unknown] } }
  >
  return plain[kind]!.aws_x.y[0]
}

// With `for_each = aws_subnet.public`, the keys are those of the instances of
// that resource, and the values are the instances (Terraform: "Chaining
// for_each Between Resources").
describe('withPlainReferences: `each.value` of a resource', () => {
  it('is the instance of that resource with the key of the element', () => {
    expect(
      read({
        for_each: '${aws_subnet.public}',
        subnet_id: '${each.value.id}',
        name: 'x-${each.value.tags["a"]}-${each.key}',
        ids: ['${each.value.id}', '${one([each . value.id])}'],
        nested: [{ whole: '${each.value}', at: '${each.value["id"]}' }],
        tags: { '${(each.value.id)}': 1 },
      }),
    ).toEqual({
      for_each: '${aws_subnet.public}',
      subnet_id: '${aws_subnet.public[each.key].id}',
      name: 'x-${aws_subnet.public[each.key].tags["a"]}-${each.key}',
      ids: [
        '${aws_subnet.public[each.key].id}',
        '${one([aws_subnet.public[each.key].id])}',
      ],
      nested: [
        {
          whole: '${aws_subnet.public[each.key]}',
          at: '${aws_subnet.public[each.key]["id"]}',
        },
      ],
      tags: { '${(aws_subnet.public[each.key].id)}': 1 },
    })
  })

  it('also where the `for_each` is in another form, and in a data source', () => {
    const block = {
      for_each: '${( resource.aws_subnet.public )}',
      id: '${each.value.id}',
    }
    for (const kind of ['resource', 'data'] as const)
      expect(read(block, kind)).toMatchObject({
        id: '${aws_subnet.public[each.key].id}',
      })
  })

  it.each([
    ['a variable', '${var.subnets}'],
    ['a data source', '${data.aws_subnet.public}'],
    ['a module', '${module.vpc}'],
    ['an attribute of a resource', '${aws_vpc.main.subnets}'],
    ['an instance', '${aws_subnet.public["a"]}'],
    ['a function', '${toset(aws_subnet.public[*].id)}'],
    ['two of them', '${aws_a.b}${aws_a.c}'],
    ['a text', 'aws_subnet.public'],
    ['a map', { a: '${aws_subnet.public.id}' }],
  ])('stays what it is over %s', (_, forEach) => {
    const block = { for_each: forEach, id: '${each.value.id}' }
    expect(read(block)).toEqual(block)
  })

  it('stays where it is no code, or another name', () => {
    const block = {
      for_each: '${aws_subnet.public}',
      a: 'each.value.id',
      b: '$${each.value.id}',
      c: '${"each.value.id"}',
      d: '${local.each.value}',
      e: '${each.values}',
      f: 1,
      g: null,
    }
    expect(read(block)).toEqual(block)
  })

  it('is not changed by a word with `each` in it', () => {
    const more = [
      '${var.each}',
      '${var.a.each[0]}',
      '${local.for-each}',
      '${local.each-one}',
      '${var.foreach}',
      '${"each"} and each',
    ]
    expect(
      read({ for_each: '${aws_subnet.public}', id: '${each.value.id}', more }),
    ).toMatchObject({ id: '${aws_subnet.public[each.key].id}', more })
  })

  // There, `each` is a name that the block gives to something of its own.
  it.each([
    ['a dynamic block', { dynamic: { each: [{ content: [{}] }] } }],
    ['its iterator', { dynamic: { a: [{ iterator: '${each}' }] } }],
    ['its iterator in JSON', { dynamic: { a: [{ iterator: 'each' }] } }],
    ['a `for`', { ids: '${[for each in var.a : each.value]}' }],
    [
      'a `for` with a key',
      { ids: '${{for k, each in var.a : k => each.value}}' },
    ],
  ])('stays where `each` is the name of %s', (_, own) => {
    const block = {
      for_each: '${aws_subnet.public}',
      id: '${each.value.id}',
      ...own,
    }
    expect(read(block)).toEqual(block)
  })

  it('is read where the word is in a text', () => {
    const block = {
      for_each: '${aws_subnet.public}',
      user_data: 'for each user in ${each.value.id}: "each"',
      note: '${format("for each in %s", each.value.id)}',
    }
    expect(read(block)).toEqual({
      for_each: '${aws_subnet.public}',
      user_data: 'for each user in ${aws_subnet.public[each.key].id}: "each"',
      note: '${format("for each in %s", aws_subnet.public[each.key].id)}',
    })
  })

  it('is quick for a text with the word many times', () => {
    for (const word of ['for each ', 'each ', 'for ', '${each.value.id} '])
      for (const live of ['', '${var.x}']) {
        const start = performance.now()
        read({
          for_each: '${aws_subnet.public}',
          user_data: live + word.repeat(10_000),
        })
        expect(performance.now() - start, word).toBeLessThan(500)
      }
  })

  it('keeps two keys as they are written that would be one', () => {
    const tags = {
      '${(each.value.id)}': 1,
      '${(aws_subnet.public[each.key].id)}': 2,
    }
    const block = { for_each: '${aws_subnet.public}', tags }
    expect(read(block)).toEqual(block)
  })

  it('stays in the block of another resource, and in a module call', () => {
    const file = {
      module: { m: [{ for_each: '${aws_a.b}', id: '${each.value.id}' }] },
      resource: {
        aws_x: {
          y: [{ for_each: '${aws_a.b}', id: '${each.value.id}' }],
          z: [{ for_each: '${var.b}', id: '${each.value.id}' }],
        },
      },
    } as unknown as Hcl2JsonRoot
    expect(withPlainReferences(file)).toEqual({
      ...file,
      resource: {
        aws_x: {
          y: [{ for_each: '${aws_a.b}', id: '${aws_a.b[each.key].id}' }],
          z: [{ for_each: '${var.b}', id: '${each.value.id}' }],
        },
      },
    })
  })
})
