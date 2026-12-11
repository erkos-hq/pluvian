import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { scanIgnores } from './parse'
import { readTfJson } from './tf-json'

const read = (config: unknown) =>
  readTfJson('main.tf.json', JSON.stringify(config, null, 2))

/** Text as it stands in the file: for what `JSON.stringify` cannot write. */
const readText = (text: string) => readTfJson('main.tf.json', text)

/** The JSON and the native text are one configuration: they read the same. */
const same = async (config: unknown, native: string): Promise<void> =>
  expect((await read(config)).parsed).toEqual(await hcl2json('main.tf', native))

describe('readTfJson — the same as the native syntax', () => {
  it('reads every kind of top-level block', () =>
    same(
      {
        terraform: {
          required_version: '1.9.8',
          required_providers: {
            aws: { source: 'hashicorp/aws', version: '5.1.0' },
          },
          backend: { s3: { bucket: 'b', encrypt: true } },
          state_store: { x_y: { provider: { aws: {} } } },
          provider_meta: { aws: { name: 'n' } },
          cloud: { workspaces: { name: 'w' } },
        },
        provider: {
          aws: [
            { region: 'us-east-1', default_tags: { tags: { team: 'x' } } },
            { alias: 'dr', region: 'eu-west-1' },
          ],
          x: { default_labels: { labels: { team: 'x' } } },
        },
        variable: {
          size: {
            type: 'list(string)',
            default: ['a'],
            sensitive: true,
            validation: { condition: '${var.size != []}', error_message: 'e' },
          },
        },
        locals: { port: 22, tags: { team: 'x' } },
        output: {
          id: {
            value: '${aws_s3_bucket.b.id}',
            sensitive: false,
            precondition: { condition: true, error_message: 'e' },
          },
        },
        module: {
          net: {
            source: './net',
            providers: { aws: 'aws.dr' },
            cidrs: ['10.0.0.0/8'],
            rules: [{ port: 22, where: { cidr: '0.0.0.0/0' } }],
            depends_on: ['aws_s3_bucket.b'],
          },
        },
        resource: {
          aws_s3_bucket: {
            b: { bucket: 'b', provider: 'aws.dr', depends_on: ['module.net'] },
          },
        },
        data: { aws_ami: { a: { owners: ['self'] } } },
        ephemeral: { aws_secret: { s: { filter: { id: 'i' } } } },
        action: { aws_invoke: { i: { config: { name: 'f' } } } },
        check: {
          up: {
            data: { http: { site: { url: 'https://x' } } },
            assert: { condition: '${data.http.site.status_code == 200}' },
          },
        },
        import: [{ to: 'aws_s3_bucket.b', id: 'b' }],
        moved: { from: 'aws_s3_bucket.a', to: 'aws_s3_bucket.b' },
        removed: {
          from: 'aws_s3_bucket.old',
          lifecycle: { destroy: false },
        },
      },
      `
terraform {
  required_version = "1.9.8"
  required_providers {
    aws = { source = "hashicorp/aws", version = "5.1.0" }
  }
  backend "s3" {
    bucket  = "b"
    encrypt = true
  }
  state_store "x_y" {
    provider {
      aws {}
    }
  }
  provider_meta "aws" {
    name = "n"
  }
  cloud {
    workspaces {
      name = "w"
    }
  }
}
provider "aws" {
  region = "us-east-1"
  default_tags {
    tags = { team = "x" }
  }
}
provider "x" {
  default_labels {
    labels = { team = "x" }
  }
}
provider "aws" {
  alias  = "dr"
  region = "eu-west-1"
}
variable "size" {
  type      = list(string)
  default   = ["a"]
  sensitive = true
  validation {
    condition     = var.size != []
    error_message = "e"
  }
}
locals {
  port = 22
  tags = { team = "x" }
}
output "id" {
  value     = aws_s3_bucket.b.id
  sensitive = false
  precondition {
    condition     = true
    error_message = "e"
  }
}
module "net" {
  source     = "./net"
  providers  = { aws = aws.dr }
  cidrs      = ["10.0.0.0/8"]
  rules      = [{ port = 22, where = { cidr = "0.0.0.0/0" } }]
  depends_on = [aws_s3_bucket.b]
}
resource "aws_s3_bucket" "b" {
  bucket     = "b"
  provider   = aws.dr
  depends_on = [module.net]
}
data "aws_ami" "a" {
  owners = ["self"]
}
ephemeral "aws_secret" "s" {
  filter {
    id = "i"
  }
}
action "aws_invoke" "i" {
  config {
    name = "f"
  }
}
check "up" {
  data "http" "site" {
    url = "https://x"
  }
  assert {
    condition = data.http.site.status_code == 200
  }
}
import {
  to = aws_s3_bucket.b
  id = "b"
}
moved {
  from = aws_s3_bucket.a
  to   = aws_s3_bucket.b
}
removed {
  from = aws_s3_bucket.old
  lifecycle {
    destroy = false
  }
}
`,
    ))

  it('reads the nested blocks of a resource, one as an object or more as an array', () =>
    same(
      {
        resource: {
          aws_x: {
            y: {
              tags: { Owner: 'me' },
              labels: { owner: 'me' },
              for_each: { a: { acl: 'public-read' } },
              one: { a: 1, deep: { b: [1, 2], none: {} } },
              many: [{ a: 1 }, { a: 2 }],
              list: ['a', 'b'],
              empty: [],
              count: 2,
              lifecycle: {
                ignore_changes: ['tags', 'rule[0].x'],
                replace_triggered_by: ['aws_x.z.id'],
                prevent_destroy: true,
              },
              provisioner: {
                'local-exec': [{ command: 'a' }, { command: 'b' }],
                'remote-exec': { connection: { host: 'h' }, inline: ['c'] },
              },
              dynamic: {
                ingress: {
                  for_each: { a: { p: 22 } },
                  content: {
                    from_port: '${ingress.value.p}',
                    dynamic: {
                      inner: { for_each: ['x'], content: { v: 1 } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      `
resource "aws_x" "y" {
  tags     = { Owner = "me" }
  labels   = { owner = "me" }
  for_each = { a = { acl = "public-read" } }
  one {
    a = 1
    deep {
      b = [1, 2]
      none {}
    }
  }
  many {
    a = 1
  }
  many {
    a = 2
  }
  list  = ["a", "b"]
  empty = []
  count = 2
  lifecycle {
    ignore_changes       = [tags, rule[0].x]
    replace_triggered_by = [aws_x.z.id]
    prevent_destroy      = true
  }
  provisioner "local-exec" {
    command = "a"
  }
  provisioner "local-exec" {
    command = "b"
  }
  provisioner "remote-exec" {
    connection {
      host = "h"
    }
    inline = ["c"]
  }
  dynamic "ingress" {
    for_each = { a = { p = 22 } }
    content {
      from_port = ingress.value.p
      dynamic "inner" {
        for_each = ["x"]
        content {
          v = 1
        }
      }
    }
  }
}
`,
    ))

  it('reads text with ${…} and %{…} as Terraform does', () =>
    same(
      {
        locals: {
          spaced: '${ var.x }',
          trimmed: '${~ var.x ~}',
          trimmedList: '${~["a"]~}',
          joined: '${var.a}-${ var.b }',
          inText: 'arn:${ var.a }:"q" \\ \n end',
          escaped: '$${a} %%{b} ${var.c}',
          directive: '%{ if var.x }a%{ endif }',
          call: '${lookup(var.m, "a}")}',
          number: '${5}',
          flag: '${true}',
          list: '${["0.0.0.0/0", var.cidr]}',
          map: '${{ a = "b" }}',
          nothing: '${null}',
          word: '${"}"}',
          nested: '${"a${ var.z }b"}',
          lines: '${merge({\n  a = 1 # a note }\n}, var.m)}',
          keys: { '${ var.k }': 1, 'a${var.k}': 2, plain: '${ var.v }' },
          plain: 'no template: $ { } %',
        },
      },
      `
locals {
  spaced    = "\${ var.x }"
  trimmed   = "\${~ var.x ~}"
  trimmedList = "\${~["a"]~}"
  joined    = "\${var.a}-\${ var.b }"
  inText    = "arn:\${ var.a }:\\"q\\" \\\\ \\n end"
  escaped   = "$\${a} %%{b} \${var.c}"
  directive = "%{ if var.x }a%{ endif }"
  call      = "\${lookup(var.m, "a}")}"
  number    = "\${5}"
  flag      = "\${true}"
  list      = "\${["0.0.0.0/0", var.cidr]}"
  map       = "\${{ a = "b" }}"
  nothing   = "\${null}"
  word      = "\${"}"}"
  nested    = "\${"a\${ var.z }b"}"
  lines     = merge({
    a = 1 # a note }
  }, var.m)
  keys      = { "\${ var.k }" = 1, "a\${var.k}" = 2, plain = "\${ var.v }" }
  plain     = "no template: $ { } %"
}
`.replace('    a = 1 # a note }\n  }, var.m)', '  a = 1 # a note }\n}, var.m)'),
    ))
})

describe('readTfJson — what only JSON has', () => {
  it('reads the default of a variable word for word, as Terraform does', () =>
    same(
      {
        variable: {
          v: {
            default: {
              bad: '${null}',
              '${"bad"}': ['%{ if a }', '$${ x }', 'plain', 5, null],
            },
          },
        },
      },
      `
variable "v" {
  default = {
    bad             = "$\${null}"
    "$\${\\"bad\\"}" = ["%%{ if a }", "$$\${ x }", "plain", 5, null]
  }
}
`,
    ))

  it('lets no text change how another one is read', async () => {
    // The first does not end. The second ends it, and gives the name it is read
    // by itself another value.
    const password = (end: string) =>
      '${<<E\n' + end + '\nt1 = [var.p]\nt9 = [<<E\njunk\nE\n}'
    for (const [open, end] of [
      ['${ x /*}', '*/ ]'],
      ['${<<Q\n}', 'Q\n]'],
      ['${ "x }', '"]'],
    ] as const) {
      const text = password(end)
      const { parsed } = await read({ '//': open, locals: { p: text } })
      const alone = await read({ locals: { p: text } })
      expect(parsed).toEqual(alone.parsed)
      expect(JSON.stringify(parsed)).toContain('junk')
    }
  })

  it('takes no name from a text for that of another one', async () => {
    const { parsed } = await read({
      '//': '${ x /*}',
      locals: {
        acl: '${"public-read"}',
        z: '${ */ ]\nt1 = ["private"]\nt2 = ["a" }',
      },
    })
    expect(parsed.locals).toMatchObject([{ acl: 'public-read' }])
  })

  it('reads many texts that do not end, each by itself', async () => {
    const started = Date.now()
    for (const open of ['costs ${5 a month', '${ <<E\n}', 'a ${ x /* }']) {
      const texts = Array.from({ length: 3000 }, (_, i) => `${i} ${open}`)
      const { parsed } = await read({ locals: { texts } })
      expect(parsed.locals).toEqual([{ texts }])
    }
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 30_000)

  it('takes no more from a text than the one value it can be', async () => {
    const text = '${ "a" ]\nt1 = [ "b" }'
    const { parsed } = await read({ locals: { p: text } })
    expect(parsed.locals).toEqual([{ p: text }])
  })

  it('takes an array of objects for an object, wherever Terraform does', async () => {
    const { parsed } = await read([
      {
        resource: [
          { aws_x: [{ a: [{ v: 1 }] }, { b: { v: 2 } }] },
          { aws_y: { c: { rule: [[{ p: 1 }, { q: 2 }]] } } },
        ],
      },
      { locals: [{ l: 1 }, { m: 2 }] },
    ])
    expect(parsed).toEqual({
      resource: {
        aws_x: { a: [{ v: 1 }], b: [{ v: 2 }] },
        aws_y: { c: [{ rule: [{ p: 1, q: 2 }] }] },
      },
      locals: [{ l: 1 }, { m: 2 }],
    })
  })

  it('keeps every block where a name stands twice, as Terraform does', async () => {
    const { parsed } = await readText(`{
      "resource": {"aws_x": {"a": {"rule": {"p": 1}, "rule": [{"p": 2}]}}},
      "resource": {"aws_x": {"b": {}}, "aws_x": {"c": {}}}
    }`)
    expect(parsed).toEqual({
      resource: {
        aws_x: { a: [{ rule: [{ p: 1 }, { p: 2 }] }], b: [{}], c: [{}] },
      },
    })
  })

  it('gives no block for null', async () => {
    const { parsed } = await read({
      resource: { aws_x: { a: null, b: {} }, aws_y: null },
      terraform: { backend: { s3: null } },
      locals: null,
    })
    expect(parsed).toEqual({
      resource: { aws_x: { b: [{}] } },
      terraform: [{}],
    })
  })

  /** A resource with these arguments and blocks, read. */
  const resource = async (body: unknown) =>
    (await read({ resource: { aws_x: { a: body } } })).parsed.resource?.aws_x?.a

  it('reads null or [] among blocks as a block without arguments', async () => {
    expect(
      await resource({
        a: [null, { p: 1 }],
        b: [{ p: 1 }, []],
        c: [null],
        d: [[]],
        e: [],
        f: [['x'], []],
      }),
    ).toEqual([
      {
        a: [{}, { p: 1 }],
        b: [{ p: 1 }, {}],
        c: [{}],
        d: [{}],
        e: [],
        f: [['x'], []],
      },
    ])
  })

  it('counts an empty list beside a block of its name for no block', async () => {
    const { parsed } = await readText(
      '{"resource": {"aws_x": {"a": {"rule": [], "rule": {"p": 1}}}}}',
    )
    expect(parsed.resource?.aws_x?.a).toEqual([{ rule: [{ p: 1 }] }])
  })

  it('keeps the name of an iterator as it is written: Terraform takes it for no text', async () => {
    const dynamic = {
      rule: {
        for_each: ['0.0.0.0/0'],
        iterator: 'each',
        content: { cidr: '${each.value}' },
      },
    }
    expect(await resource({ dynamic })).toEqual([
      {
        dynamic: {
          rule: [
            {
              for_each: ['0.0.0.0/0'],
              iterator: 'each',
              content: [{ cidr: '${each.value}' }],
            },
          ],
        },
      },
    ])
  })

  it('keeps `dynamic` blocks beside one that is null', async () => {
    const { parsed } = await readText(
      '{"resource": {"aws_x": {"a": {"n": {"dynamic": null, "dynamic": {"b": {"for_each": [1], "content": {}}}}}}}}',
    )
    expect(parsed.resource?.aws_x?.a).toEqual([
      { n: [{ dynamic: { b: [{ for_each: [1], content: [{}] }] } }] },
    ])
  })

  it('reads nested `dynamic` blocks in every form they can have', async () => {
    const content = [{ for_each: [1], content: [{}] }]
    const one = { for_each: [1], content: {} }
    expect(
      await resource({
        a: { dynamic: [{ x: one }, { y: [one] }] },
        b: { dynamic: { x: one, y: null, z: [] } },
        c: { dynamic: { '//': 'a comment', x: one } },
        d: [[{ in: null }, { in: {} }]],
      }),
    ).toEqual([
      {
        a: [{ dynamic: { x: content, y: content } }],
        b: [{ dynamic: { x: content } }],
        c: [{ dynamic: { x: content } }],
        d: [{ in: [{}] }],
      },
    ])
  })

  it('keeps the blocks beside `dynamic` ones that Terraform would refuse', async () => {
    const twice = [[{ for_each: [1] }, { for_each: [2] }]]
    expect(await resource({ n: { in: {}, dynamic: { b: twice } } })).toEqual([
      { n: [{ in: [{}], dynamic: { b: twice } }] },
    ])
  })

  it('reads a map with a key `dynamic`: it can be no block', async () => {
    expect(
      await resource({
        a: { dynamic: 'on', b: 1 },
        c: { dynamic: { x: 'on' } },
        d: { dynamic: { x: { content: 'on', for_each: {} } } },
      }),
    ).toEqual([
      {
        a: [{ dynamic: 'on', b: 1 }],
        c: [{ dynamic: [{ x: 'on' }] }],
        d: [{ dynamic: { x: [{ content: 'on', for_each: {} }] } }],
      },
    ])
  })

  it('reads lists of objects in a list, which can be no blocks', async () => {
    expect(
      await resource({
        grid: [[{ a: 1 }, { a: 2 }], [{ a: 3 }]],
        rules: [[{ in: {} }, { in: { p: 1 } }]],
        nodes: [[{ tags: { a: 1 } }, { tags: { a: 2 } }]],
        metric: [[{ labels: { a: 1 } }, { labels: { a: 2 } }]],
        deep: [[{ m: [['x']] }, { m: [['y']] }]],
      }),
    ).toEqual([
      {
        grid: [[{ a: 1 }, { a: 2 }], [{ a: 3 }]],
        rules: [{ in: [{}, { p: 1 }] }],
        nodes: [{ tags: [{ a: 1 }, { a: 2 }] }],
        metric: [{ labels: [{ a: 1 }, { a: 2 }] }],
        deep: [[{ m: [['x']] }, { m: [['y']] }]],
      },
    ])
  })

  it('leaves out comments, but not a map key that looks like one', async () => {
    const { parsed } = await read({
      '//': 'made by a tool',
      resource: {
        '//': 'x',
        aws_x: {
          a: {
            '//': { metadata: { path: 'p' } },
            rule: { '//': 'x', p: 1 },
            tags: { '//': 'kept' },
          },
        },
      },
      locals: { '//': 'x', l: 1 },
    })
    expect(parsed).toEqual({
      resource: {
        aws_x: { a: [{ rule: [{ p: 1 }], tags: { '//': 'kept' } }] },
      },
      locals: [{ l: 1 }],
    })
  })

  it('reads every form of a number', async () => {
    const { parsed } = await readText(
      '{"locals": {"n": [0, -1, 2.5, 2.2e1, 22E+0, 2200e-2]}}',
    )
    expect(parsed.locals).toEqual([{ n: [0, -1, 2.5, 22, 22, 22] }])
  })

  it('keeps a name that JavaScript gives a meaning', async () => {
    const { parsed } = await readText(
      '{"resource": {"aws_x": {"__proto__": {"__proto__": {"p": 1}}}}}',
    )
    expect(JSON.stringify(parsed)).toBe(
      '{"resource":{"aws_x":{"__proto__":[{"__proto__":[{"p":1}]}]}}}',
    )
  })

  it('keeps text that is no template, such as a description with a lone ${', async () => {
    const { parsed } = await read({
      variable: {
        a: { description: 'costs ${5 a month', nullable: '${ var.ok }' },
        b: { description: 'a ${ x /*' },
        c: { description: '*/ } ${ var.c }' },
        d: { description: '${a, b}' },
        g: { description: '${1e999999999}' },
        e: { nullable: '${ var.e }' },
        f: { nullable: '${[<<É\nx\nÉ\n, "}"]}' },
      },
    })
    expect(parsed.variable).toEqual({
      a: [{ description: 'costs ${5 a month', nullable: '${var.ok}' }],
      b: [{ description: 'a ${ x /*' }],
      c: [{ description: '*/ } ${var.c}' }],
      d: [{ description: '${a, b}' }],
      // Read, but not as a number: hcl2json has no way to give this one.
      g: [{ description: '+Inf' }],
      e: [{ nullable: '${var.e}' }],
      f: [{ nullable: ['x\n', '}'] }],
    })
  })

  it('reads a text that has the mark it is read with', () =>
    same(
      { locals: { a: 'TEXT0\nTEXT1 ${ var.x }', b: '\nTEXT2\n${ var.y }' } },
      'locals {\n  a = "TEXT0\\nTEXT1 ${ var.x }"\n  b = "\\nTEXT2\\n${ var.y }"\n}\n',
    ))

  it('reads no block Terraform does not have, and null for an argument', async () => {
    const { parsed, headers } = await read({
      resources: { aws_x: { a: {} } },
      resource: { aws_x: { a: { provider: null, p: null } } },
    })
    expect(parsed).toEqual({
      resource: { aws_x: { a: [{ provider: null, p: null }] } },
    })
    expect(headers).toHaveLength(1)
  })

  it('reads a byte order mark and other line ends', async () => {
    const { parsed, headers } = await readText(
      '\uFEFF{\r\n "locals": {\r\n  "a": "\\u00e9\\n"}}\r\n',
    )
    expect(parsed).toEqual({ locals: [{ a: 'é\n' }] })
    expect(headers).toMatchObject([{ keyword: 'locals', line: 2 }])
  })
})

describe('readTfJson — lines', () => {
  it('gives each block the line of its name, or of its `{` in an array', async () => {
    const { headers } = await readText(`{
  "resource": {
    "aws_x": {
      "a": {},
      "b": [
        {}
      ]
    }
  },
  "terraform": {},
  "locals": [
    { "l": 1 },

    { "m": 1 }
  ],
  "variable": { "v": {} },
  "provider": {
    "aws": [
      { "alias": "a" },
      { "alias": "b" }
    ]
  }
}`)
    expect(
      headers.map(({ keyword, labels, line }) => [keyword, ...labels, line]),
    ).toEqual([
      ['resource', 'aws_x', 'a', 4],
      ['resource', 'aws_x', 'b', 5],
      ['terraform', 10],
      ['locals', 12],
      ['locals', 14],
      ['variable', 'v', 16],
      ['provider', 'aws', 18],
      ['provider', 'aws', 18],
    ])
  })
})

describe('readTfJson — ignore directives', () => {
  const directives = async (comment: unknown) =>
    (await read({ resource: { aws_x: { a: { '//': comment, rule: {} } } } }))
      .directives

  it('reads them in the "//" of a block', async () => {
    expect(await directives('pluvian:ignore rule-5: accepted')).toEqual([
      { line: 4, ruleId: 'rule-5', reason: 'accepted' },
    ])
    expect(await directives(' Pluvian:ignore')).toEqual([
      { line: 4, ruleId: undefined, reason: undefined },
    ])
  })

  it.each([
    'pluvian:ignore',
    'pluvian:ignore ',
    'pluvian:ignore:',
    'pluvian:ignore: why',
    '  pluvian:ignore rule-5',
    'pluvian:ignore rule-5 ',
    'pluvian:ignore rule-5 : why',
    'pluvian:ignore rule-5:  why, then: this ',
    'pluvian:ignore pluvian.module-following: why',
    'pluvian:ignore rule-5 why',
    'pluvian:ignore Rule-5: why',
    'pluvian:ignore 5: why',
    'pluvian:ignore a..b: why',
    'pluvian:ignore rule-5: a\u2028b',
    '# pluvian:ignore',
  ])('reads %j as a comment in a `.tf` file is read', async (text) => {
    const native = scanIgnores(`// ${text}\nresource "aws_x" "a" {}\n`, '')
    expect(await directives(text)).toEqual(
      native.map(({ ruleId, reason }) => ({ line: 4, ruleId, reason })),
    )
  })

  it('reads several, as an array or as lines', async () => {
    const both = [
      { line: 4, ruleId: 'rule-5', reason: 'one' },
      { line: 4, ruleId: 'rule-6', reason: 'two' },
    ]
    const texts = ['pluvian:ignore rule-5: one', 'pluvian:ignore rule-6: two']
    expect(await directives(texts)).toEqual(both)
    expect(await directives(texts.join('\n'))).toEqual(both)
  })

  it('reads them in an object, which is what CDKTF writes there', async () => {
    const metadata = { path: 'pluvian:ignore', uniqueId: 'a' }
    const both = [
      { line: 4, ruleId: 'rule-5', reason: 'one' },
      { line: 4, ruleId: 'rule-6', reason: undefined },
    ]
    expect(
      await directives({
        metadata,
        a: 'pluvian:ignore rule-5: one',
        b: ['pluvian:ignore rule-6'],
      }),
    ).toEqual(both)
  })

  it('takes no other comment for one', async () => {
    expect(await directives('see pluvian:ignore rule-5')).toEqual([])
    expect(await directives('pluvian:ignored')).toEqual([])
    expect(await directives([5, null, {}])).toEqual([])
  })

  it('reads none outside the block it is for', async () => {
    const { directives } = await read({
      '//': 'pluvian:ignore',
      resource: {
        '//': 'pluvian:ignore',
        aws_x: { a: { rule: { '//': 'pluvian:ignore' } } },
      },
    })
    expect(directives).toEqual([])
  })

  it('honors none on a line where another block starts: it would waive that too', async () => {
    const { directives } = await readText(`{"resource": {"aws_x": {
      "a": {"//": "pluvian:ignore", "p": 1}, "b": {"p": 1},
      "c": {"//": "pluvian:ignore", "p": 1}
    }}}`)
    expect(directives).toMatchObject([{ line: 3 }])
  })
})

describe('readTfJson — what Terraform refuses', () => {
  const refused: [string, string, string][] = [
    ['nothing', '', '1,1-1: Invalid JSON; the file ends too early.'],
    [
      'no end',
      '{"locals": {',
      '1,13-13: Invalid JSON; the file ends too early.',
    ],
    [
      'a comma too many',
      '{\n  "locals": {},\n}',
      '3,1-2: Invalid JSON; a name in double quotes is missing here.',
    ],
    [
      'a comma too few',
      '{"a": 1 "b": 2}',
      '1,9-10: Invalid JSON; a "," or "}" is missing here.',
    ],
    ['no colon', '{"a" 1}', '1,6-7: Invalid JSON; a ":" is missing here.'],
    ['a comment', '// x\n{}', '1,1-2: Invalid JSON; a value is missing here.'],
    ['a word', '{"a": yes}', '1,7-8: Invalid JSON; a value is missing here.'],
    [
      'a number with a zero before it',
      '{"a": 01}',
      '1,8-9: Invalid JSON; a "," or "}" is missing here.',
    ],
    ['an open array', '[{}', '1,4-4: Invalid JSON; the file ends too early.'],
    [
      'an array with a brace',
      '[{}}',
      '1,4-5: Invalid JSON; a "," or "]" is missing here.',
    ],
    [
      'an open string',
      '{"a": "x',
      '1,7-9: Invalid JSON; this text has no end.',
    ],
    [
      'a line break in a string',
      '{"a": "x\n"}',
      '1,7-9: Invalid JSON; this text has a character or an escape that JSON does not allow.',
    ],
    [
      'an unknown escape',
      '{"a": "\\x"}',
      '1,7-11: Invalid JSON; this text has a character or an escape that JSON does not allow.',
    ],
    [
      'more after the end',
      '{} {}',
      '1,4-5: Invalid JSON; the file should end here.',
    ],
    ['no object', '"x"', '1,1-4: A JSON object is expected here.'],
    [
      'text for a block',
      '{"resource": {"aws_x": {"a": "x"}}}',
      '1,30-33: A JSON object is expected here.',
    ],
    [
      'text for the names',
      '{"resource": {"aws_x": 5}}',
      '1,24-25: A JSON object is expected here.',
    ],
    [
      'text among the names',
      '{"resource": [{}, "x"]}',
      '1,19-22: A JSON object is expected here.',
    ],
    [
      'text among blocks',
      '{"locals": [{}, "x"]}',
      '1,17-20: A JSON object is expected here.',
    ],
    [
      'an argument twice',
      '{"resource": {"aws_x": {"a": {"p": 1,\n "p": 2}}}}',
      '2,2-5: "p" is set twice.',
    ],
    [
      'a key of a map twice',
      '{"locals": {"m": {"k": 1, "k": 2}}}',
      '1,27-30: "k" is set twice.',
    ],
    [
      'a key that a template gives a second time',
      '{"locals": {"m": {"k": 1, "${\\"k\\"}": 2}}}',
      '1,27-37: "${\\"k\\"}" is set twice.',
    ],
    [
      'a block whose name a template gives a second time',
      '{"resource": {"aws_x": {"a": {"n": {}, "${\\"n\\"}": 1}}}}',
      '1,40-50: "${\\"n\\"}" is set twice.',
    ],
    [
      'a name with a line break twice, which would start a line of the output',
      '{"locals": {"x\\n::error::y": 1, "x\\n::error::y": 2}}',
      '1,33-48: "x\\n::error::y" is set twice.',
    ],
    [
      'text for a `dynamic` block of a resource',
      '{"resource": {"aws_x": {"a": {"dynamic": "on"}}}}',
      '1,42-46: A JSON object is expected here.',
    ],
  ]
  it.each(refused)('%s', async (_, text, message) => {
    await expect(readText(text)).rejects.toThrow(`main.tf.json:${message}`)
  })

  it('a file nested without end, and not with a crash', async () => {
    await expect(readText('['.repeat(1_000_000))).rejects.toThrow(
      'main.tf.json:1,501-502: Nested too deeply.',
    )
  })
})

describe('readTfJson — size', () => {
  it('reads a large file in a time that grows with its size', async () => {
    const text = JSON.stringify({
      resource: {
        aws_x: Object.fromEntries(
          Array.from({ length: 20_000 }, (_, i) => [
            `r${i}`,
            { name: `n\${var.p}-${i}`, long: 'a\\"'.repeat(20) },
          ]),
        ),
      },
    })
    const { headers } = await readText(text)
    expect(headers).toHaveLength(20_000)
  }, 20_000)

  it('reads arrays in arrays once', async () => {
    const text = `{"resource": {"aws_x": {"a": {"p": ${'['.repeat(400)}{}${']'.repeat(400)}}}}}`
    const { headers } = await readText(text)
    expect(headers).toHaveLength(1)
  }, 5000)
})
