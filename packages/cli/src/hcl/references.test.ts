import { describe, expect, it } from 'vitest'
import { plainReferences, withPlainReferences } from './references'
import type { Hcl2JsonRoot } from './normalize'

/**
 * A reference, however it is written. Which forms are the same reference was
 * tried with OpenTofu 1.13.11, whose plan lists the references of an expression.
 */
describe('plainReferences', () => {
  it.each([
    ['spaces round the dots', '${aws_x . y . id}', '${aws_x.y.id}'],
    ['a space before a dot', '${aws_x .y.id}', '${aws_x.y.id}'],
    ['a space after a dot', '${aws_x. y.id}', '${aws_x.y.id}'],
    ['tabs', '${var\t.\tname}', '${var.name}'],
    ['a comment', '${aws_x /* c.d */ . y.id}', '${aws_x.y.id}'],
    ['a comment after the dot', '${aws_x./* c.d */y.id}', '${aws_x.y.id}'],
    ['a comment with no spaces', '${aws_x/**/./**/y.id}', '${aws_x.y.id}'],
    ['a comment to the line end', '${aws_x.# c.d\ny.id}', '${aws_x.y.id}'],
    ['one with two slashes', '${aws_x.// c.d\ny.id}', '${aws_x.y.id}'],
    ['a name with dashes', '${local . a-b}', '${local.a-b}'],
    ['a name that ends with a dash', '${local.a- . b}', '${local.a-.b}'],
    ['a name that starts with _', '${aws_x . _y}', '${aws_x._y}'],
    ['letters of any alphabet', '${local . évora}', '${local.évora}'],
    [
      'more than one reference',
      '${[data . a . b, module . c . d, each . key]}',
      '${[data.a.b, module.c.d, each.key]}',
    ],
    ['a splat after a dot', '${aws_x . y . * . id}', '${aws_x.y.*.id}'],
    ['a number after a dot', '${aws_x . y . 0 . id}', '${aws_x.y.0.id}'],
    ['a step after a bracket', '${(a ? b : c) . id}', '${(a ? b : c).id}'],
  ])('takes out %s', (_, written, plain) => {
    expect(plainReferences(written)).toBe(plain)
  })

  it.each([
    ['spaces before it', '${aws_x.y [0].id}', '${aws_x.y[0].id}'],
    ['spaces in it', '${aws_x.y[ "a" ].id}', '${aws_x.y["a"].id}'],
    ['a comment in it', '${aws_x.y[/* c */ 0 /* d */].id}', '${aws_x.y[0].id}'],
    ['a comment to the line end', '${aws_x.y[# c\n0].id}', '${aws_x.y[0].id}'],
    ['a splat', '${aws_x . y [ * ] . id}', '${aws_x.y[*].id}'],
    ['a space after it starts', '${aws_x.y[ 0].id}', '${aws_x.y[0].id}'],
    ['a space before it ends', '${aws_x.y[0 ].id}', '${aws_x.y[0].id}'],
    ['after a name with _', '${aws_x.y_1 [0]}', '${aws_x.y_1[0]}'],
    ['after a name with a dash', '${aws_x.a-b [0]}', '${aws_x.a-b[0]}'],
    ['after a splat', '${var.a.* [0]}', '${var.a.*[0]}'],
    ['one after another', '${var.a [0] [ 1 ]}', '${var.a[0][1]}'],
    ['one in another', '${var.a[ var . b [ 0 ] ]}', '${var.a[var.b[0]]}'],
    ['a space in its text', '${var.a[ " b " ]}', '${var.a[" b "]}'],
  ])('takes the spaces out of an index: %s', (_, written, plain) => {
    expect(plainReferences(written)).toBe(plain)
  })

  it.each([
    ['a resource', '${resource.aws_x.y.id}', '${aws_x.y.id}'],
    ['with spaces', '${resource . aws_x . y . id}', '${aws_x.y.id}'],
    ['in an expression', '${[resource.aws_x.y.id, 1]}', '${[aws_x.y.id, 1]}'],
    ['a whole resource', '${resource.aws_x.y}', '${aws_x.y}'],
    ['a type with a dash', '${resource.my-cloud_x.y}', '${my-cloud_x.y}'],
    ['a dash after the _', '${resource.aws_x-z.y}', '${aws_x-z.y}'],
    ['a provider with a digit', '${resource.a1_x.y}', '${a1_x.y}'],
    ['a name that starts with _', '${resource.aws_x._y.id}', '${aws_x._y.id}'],
    ['a name in capitals', '${resource.aws_x.Y.id}', '${aws_x.Y.id}'],
  ])('takes out the prefix of %s', (_, written, plain) => {
    expect(plainReferences(written)).toBe(plain)
  })

  // `dynamic "resource"` has an iterator of that name.
  it.each([
    ['the value of an iterator', '${resource.value.name}'],
    ['a value with a name like a type', '${resource.value.kms_key.id}'],
    ['the key of an iterator', '${resource.key}'],
    ['an attribute of that name', '${var.resource.aws_x.y}'],
    [
      'an attribute after a space',
      '${var. resource.aws_x.y}',
      '${var.resource.aws_x.y}',
    ],
    ['a name that ends like it', '${local.my-resource.aws_x.y}'],
    ['one with _', '${my_resource.aws_x.y}'],
    ['no resource type', '${resource.name.id}'],
    ['a type alone', '${resource.aws_x}'],
  ])(
    'leaves the word where it is no prefix: %s',
    (_, written, plain = written) => {
      expect(plainReferences(written)).toBe(plain)
    },
  )

  // There `resource` can be the variable of a `for`, with any name after it.
  it.each([
    ['a list', '${[for resource in var.a : resource.aws_x.y]}'],
    ['a map', '${{for k, resource in var.a : k => resource.aws_x.y}}'],
    ['its key', '${[for resource, v in var.a : resource.aws_x.y]}'],
    ['a line end', '${[for\nresource in var.a : resource.aws_x.y]}'],
    ['a long key', '${[for  K1-a , resource in var.a : resource.aws_x.y]}'],
    ['a directive', '%{for resource in var.a}${resource.aws_x.y}%{endfor}'],
  ])('leaves the word in a text with a for of that name: %s', (_, written) => {
    expect(plainReferences(written)).toBe(written)
  })

  it.each([
    [
      'another variable',
      '${[for my-resource in var.a : resource.aws_x.y]}',
      '${[for my-resource in var.a : aws_x.y]}',
    ],
    [
      'a variable that starts with the word',
      '${[for resource_id in resource.aws_x.y : resource_id]}',
      '${[for resource_id in aws_x.y : resource_id]}',
    ],
    [
      'one with a dash after it',
      '${[for resource-a in resource.aws_x.y : resource-a]}',
      '${[for resource-a in aws_x.y : resource-a]}',
    ],
    [
      'a name that ends with for',
      '${f({ a = var.wait_for\n resource = resource.aws_x.y })}',
      '${f({ a = var.wait_for\n resource = aws_x.y })}',
    ],
    [
      'one with a dash before it',
      '${f({ a = var.wait-for\n resource = resource.aws_x.y })}',
      '${f({ a = var.wait-for\n resource = aws_x.y })}',
    ],
    [
      'the two words as one',
      '${[var.forresource, resource.aws_x.y]}',
      '${[var.forresource, aws_x.y]}',
    ],
    [
      'a list of resources',
      '${[for r in resource.aws_x.y : r.id]}',
      '${[for r in aws_x.y : r.id]}',
    ],
    [
      'a name that ends with the word',
      '${[var.for, resource.aws_x.y, "for resource in"]}',
      '${[var.for, aws_x.y, "for resource in"]}',
    ],
  ])('takes out the prefix beside %s', (_, written, plain) => {
    expect(plainReferences(written)).toBe(plain)
  })

  it.each([
    ['one pair', '${(aws_x.y.id)}', '${aws_x.y.id}'],
    ['more pairs', '${( ((var.a)) )}', '${var.a}'],
    [
      'lines and comments in them',
      '${(aws_x # a.b\n    . y // )\n    .id # end\n  )}',
      '${aws_x.y.id}',
    ],
    ['an index', '${(aws_x.y[ var.a[0] ].id)}', '${aws_x.y[var.a[0]].id}'],
    ['an index in quotes', '${(aws_x.y["a) b"])}', '${aws_x.y["a) b"]}'],
    ['a splat', '${(aws_x.y . * .id)}', '${aws_x.y.*.id}'],
    ['a number', '${(var.a.0)}', '${var.a.0}'],
    ['a prefix', '${(resource.aws_x.y.id)}', '${aws_x.y.id}'],
  ])(
    'takes out the parentheses round a value that is a reference: %s',
    (_, written, plain) => {
      expect(plainReferences(written)).toBe(plain)
    },
  )

  it.each([
    ['spaces', '${ var.a }'],
    ['a space before it', '${ var.a}'],
    ['a comment before it', '${/* c.d */var.a}'],
    ['a comment to the line end before it', '${# c.d\nvar.a}'],
    ['a comment after it', '${var.a /* c.d */}'],
    ['a line end and a comment', '${\n  # c.d\n  var.a // e\n}'],
  ])(
    'takes out what is round a value that is a reference: %s',
    (_, written) => {
      expect(plainReferences(written)).toBe('${var.a}')
    },
  )

  it.each([
    ['of a part', '${(var.a) == (var.b)}'],
    ['of a part that a step follows', '${(aws_x.y).id}'],
    ['in a text', 'a-${(var.a)}'],
    ['of a call', '${toset(var.a)}'],
    ['in a text of their own', '(${var.a})'],
    // What these give is worked out elsewhere, or not known.
    ['of a conditional', '${(var.a ? 1 : var.b)}'],
    ['of a calculation', '${(var.a * var.b)}'],
    ['of a difference', '${(var.a - var.b)}'],
    ['of a call in them', '${(merge(var.a, {}))}'],
    ['of a list', '${([var.a])}'],
    ['of a text in them', '${("${var.a}-b")}'],
    ['of a literal', '${(true)}'],
    ['of a number in them', '${(1.5)}'],
    ['that do not end at the end', '${(var.a) }-${(var.b)}'],
  ])('leaves parentheses %s', (_, written) => {
    expect(plainReferences(written)).toBe(written)
  })

  it.each([
    '_it.value.a',
    'It.value.a',
    'my-it.value.a',
    'aws_x.a-b.id',
    'aws_x.y1.id',
    'aws_x._c.id',
    'var.VpcId',
    'var.évora',
    'var.a.10',
  ])('reads each name that Terraform takes in (%s)', (reference) => {
    expect(plainReferences(`\${(${reference})}`)).toBe(`\${${reference}}`)
  })

  it('reads a text that has a directive and no other code', () => {
    expect(plainReferences('%{if var . a}b%{endif}')).toBe(
      '%{if var.a}b%{endif}',
    )
  })

  it('reads the code in a text, at any depth, and no other part of it', () => {
    expect(
      plainReferences(
        'a . b [ 0 ] resource.aws_x.y ${var . a} $${c . d} %{if var . e}f . g%{endif}',
      ),
    ).toBe(
      'a . b [ 0 ] resource.aws_x.y ${var.a} $${c . d} %{if var.e}f . g%{endif}',
    )
    expect(
      plainReferences(
        '${var . a ? "b . c ${"d . e ${var . f}"}" : "g \\" . h"}',
      ),
    ).toBe('${var.a ? "b . c ${"d . e ${var.f}"}" : "g \\" . h"}')
    expect(
      plainReferences('${jsonencode(<<EOT\na . b ${var . c}\nEOT\n)}'),
    ).toBe('${jsonencode(<<EOT\na . b ${var.c}\nEOT\n)}')
  })

  it('leaves the spaces at the ends of a value that is no reference', () => {
    expect(plainReferences('${ var . a ? 1 : 2 }')).toBe('${ var.a ? 1 : 2 }')
  })

  it.each([
    ['a plain reference', '${aws_x.y[0].id}'],
    ['a text with no code', 'a . b [ 0 ]'],
    ['a number', '${var.a * 1.5}'],
    ['all the elements of a list', '${max(var.a ...)}'],
    ['a list', '${[ var.a, [ 0 ] ]}'],
    ['the list of a for', '${[for a in [ 1 ] : a]}'],
    ['a comment beside a reference', '${max(var.a, # b . c\n 1)}'],
    ['what cannot be read', '${var . a /* }'],
  ])('leaves %s as it is', (_, written) => {
    expect(plainReferences(written)).toBe(written)
  })

  it.each([
    ['spaces', (n: number) => '${var' + ' '.repeat(n) + '. a}'],
    ['no dot', (n: number) => '${var.a' + ' '.repeat(n) + '+ b . c}'],
    ['in an index', (n: number) => '${var.a[' + ' '.repeat(n) + '0 ]}'],
    ['parentheses', (n: number) => `\${${'('.repeat(n)}a . b${')'.repeat(n)}}`],
    ['brackets', (n: number) => `\${${'a.b[ '.repeat(n)}0${' ]'.repeat(n)}}`],
    ['dots', (n: number) => `\${a${' . a'.repeat(n)}}`],
    ['prefixes', (n: number) => `\${[${'resource . a_b . c,'.repeat(n)}]}`],
    [
      'spaces before a prefix',
      (n: number) => `\${[${' '.repeat(n)}resource . a_b . c]}`,
    ],
    ['spaces in many places', (n: number) => `\${[${'a  ,  '.repeat(n / 4)}]}`],
    ['a long for', (n: number) => `\${[for ${'a'.repeat(n)} in b : c . d]}`],
    ['many words of a for', (n: number) => `\${[${'for a , '.repeat(n)}]}`],
    ['the word', (n: number) => `\${a . b${'resource'.repeat(n)}}`],
    ['a long name', (n: number) => `\${resource . ${'a_'.repeat(n)}}`],
  ])('is not slow for a long text: %s', (_, text) => {
    const long = text(100_000)
    const start = performance.now()
    plainReferences(long)
    expect(performance.now() - start).toBeLessThan(1_500)
  })
})

describe('withPlainReferences', () => {
  it('writes the references of a file in their plain form, wherever they are', () => {
    const root = {
      locals: [{ a: '${var . b}', n: 1, t: true, z: null }],
      resource: {
        aws_x: {
          y: [
            {
              list: ['${resource.aws_x.z.id}', 'a . b', ['${(var.c)}']],
              block: [{ inner: [{ id: '${aws_x . z [ 0 ] . id}' }] }],
            },
          ],
        },
      },
    } as unknown as Hcl2JsonRoot
    expect(withPlainReferences(root)).toEqual({
      locals: [{ a: '${var.b}', n: 1, t: true, z: null }],
      resource: {
        aws_x: {
          y: [
            {
              list: ['${aws_x.z.id}', 'a . b', ['${var.c}']],
              block: [{ inner: [{ id: '${aws_x.z[0].id}' }] }],
            },
          ],
        },
      },
    })
  })

  // `{ (var.k) = 1 }`: the parentheses make an expression of the key.
  it('keeps the parentheses of a key, and the order of the keys', () => {
    const tags = { b: 1, '${(var . k)}': 2, '${local . a}-x': 3, a: 4 }
    const root = { locals: [{ tags }] } as unknown as Hcl2JsonRoot
    const read = withPlainReferences(root) as unknown as {
      locals: [{ tags: object }]
    }
    expect(Object.entries(read.locals[0].tags)).toEqual([
      ['b', 1],
      ['${(var.k)}', 2],
      ['${local.a}-x', 3],
      ['a', 4],
    ])
  })

  // hcl2json sorts the keys, and Terraform takes the last one as written, so
  // which of two equal keys counts is not known here.
  it('keeps two keys as they are written that would be one', () => {
    const tags = {
      '${(var . k)}': 1,
      '${(var.k)}': 2,
      '${(var /* c */ .k)}': 3,
      '${(var . j)}': 4,
    }
    const root = { locals: [{ tags }] } as unknown as Hcl2JsonRoot
    expect(withPlainReferences(root)).toEqual({
      locals: [
        {
          tags: {
            '${(var . k)}': 1,
            '${(var.k)}': 2,
            '${(var /* c */ .k)}': 3,
            '${(var.j)}': 4,
          },
        },
      ],
    })
  })

  it('keeps a key that objects have in JavaScript', () => {
    const tags: unknown = JSON.parse(
      '{"__proto__": "${var . a}", "${var . k}": 1}',
    )
    const root = { locals: [{ tags }] } as unknown as Hcl2JsonRoot
    expect(JSON.stringify(withPlainReferences(root))).toBe(
      '{"locals":[{"tags":{"__proto__":"${var.a}","${var.k}":1}}]}',
    )
  })
})
