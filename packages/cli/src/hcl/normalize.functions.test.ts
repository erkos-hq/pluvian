import { describe, it, expect } from 'vitest'
import {
  normalize,
  buildScope,
  resolveListExpr,
  resolveMergeMap,
} from './normalize'
import type { Scope } from './normalize'

const raw = `resource "aws_s3_bucket" "a" {
  bucket = "a"
}`

/** Build a scope from var/local entries (mirror buildScope's input shape). */
const scopeOf = (vars: Record<string, unknown>): Scope => {
  const variable: Record<string, unknown[]> = {}
  for (const [k, v] of Object.entries(vars)) variable[k] = [{ default: v }]
  return buildScope([{ variable }])
}

describe('normalize — resolveListExpr (direct)', () => {
  it('resolves a literal array passed through (hcl2json direct shape)', () => {
    expect(resolveListExpr(['dev', 'prd'], new Map())).toEqual(['dev', 'prd'])
  })

  it('returns undefined for a non-list raw value', () => {
    expect(resolveListExpr('not-a-list', new Map())).toBeUndefined()
    expect(resolveListExpr(42, new Map())).toBeUndefined()
    expect(resolveListExpr(undefined, new Map())).toBeUndefined()
  })

  it('resolves a sole var ref to its list default', () => {
    const scope = scopeOf({ envs: ['dev', 'prd'] })
    expect(resolveListExpr('${var.envs}', scope)).toEqual(['dev', 'prd'])
  })

  it('returns undefined for a sole var ref to a scalar (not a list)', () => {
    const scope = scopeOf({ name: 'x' })
    expect(resolveListExpr('${var.name}', scope)).toBeUndefined()
  })

  it('returns undefined for an unresolvable sole ref', () => {
    expect(resolveListExpr('${var.missing}', new Map())).toBeUndefined()
  })
})

describe('normalize — toset() / tolist() resolution', () => {
  it('resolves toset(["dev","prd"]) to the literal list', () => {
    expect(resolveListExpr('${toset(["dev", "prd"])}', new Map())).toEqual([
      'dev',
      'prd',
    ])
  })

  it('resolves toset([]) to an empty list', () => {
    expect(resolveListExpr('${toset([])}', new Map())).toEqual([])
  })

  it('resolves tolist(...) identically to toset (identity-on-list)', () => {
    expect(resolveListExpr('${tolist(["a", "b"])}', new Map())).toEqual([
      'a',
      'b',
    ])
  })

  // Text after the call's closing parenthesis (an index, more template)
  // changes the value: the call alone is not it.
  it.each([
    ['an index', '${tolist(["a", "b"])[0]}'],
    ['a further template part', '${concat(["a"], ["b"])} ${var.x}'],
  ])('does not resolve a call followed by %s', (_, expr) => {
    expect(resolveListExpr(expr, new Map())).toBeUndefined()
  })

  // A parenthesis in a string or a comment is text, not the call's end.
  it('reads a parenthesis inside a string as text', () => {
    expect(resolveListExpr('${tolist([")", "b"])}', new Map())).toEqual([
      ')',
      'b',
    ])
  })

  it('keeps an item with a ${…} in it, for its reader to resolve', () => {
    for (const item of ['${var.env}-logs', '${var.on ? "a" : "b"}'])
      expect(resolveListExpr(`\${toset(["${item}", "x"])}`, new Map())).toEqual(
        [item, 'x'],
      )
  })

  it('does not read two texts in an item as one', () => {
    const item = '"prod" == var.env ? "0.0.0.0/0" : "10.0.0.0/8"'
    expect(resolveListExpr(`\${toset([${item}])}`, new Map())).toBeUndefined()
  })

  it('resolves toset(var.envs) when the var default is a list', () => {
    const scope = scopeOf({ envs: ['dev', 'prd'] })
    expect(resolveListExpr('${toset(var.envs)}', scope)).toEqual(['dev', 'prd'])
  })

  it('returns undefined for toset(var.unset) — unresolvable ref (honest)', () => {
    // No default → cannot prove the set → degrade, never a guess.
    const scope = buildScope([{ variable: { unset: [{}] } }])
    expect(resolveListExpr('${toset(var.unset)}', scope)).toBeUndefined()
  })

  it('returns undefined for an unknown function (honest degrade)', () => {
    expect(resolveListExpr('${zipmap(["a"], [1])}', new Map())).toBeUndefined()
  })

  it('returns undefined for toset of a non-list arg (object literal)', () => {
    expect(resolveListExpr('${toset({a = 1})}', new Map())).toBeUndefined()
  })
})

describe('normalize — concat() resolution', () => {
  it('resolves concat(var.pub, var.priv) with both list defaults', () => {
    const scope = scopeOf({ pub: ['10.0.0.0/8'], priv: ['172.16.0.0/12'] })
    expect(resolveListExpr('${concat(var.pub, var.priv)}', scope)).toEqual([
      '10.0.0.0/8',
      '172.16.0.0/12',
    ])
  })

  it('resolves concat of a literal list and a var ref', () => {
    const scope = scopeOf({ pub: ['10.0.0.0/8'] })
    expect(resolveListExpr('${concat(["literal"], var.pub)}', scope)).toEqual([
      'literal',
      '10.0.0.0/8',
    ])
  })

  it('resolves concat of three lists', () => {
    const scope = scopeOf({ a: [1], b: [2], c: [3] })
    expect(resolveListExpr('${concat(var.a, var.b, var.c)}', scope)).toEqual([
      1, 2, 3,
    ])
  })

  it('resolves nested function calls (concat inside concat)', () => {
    const scope = scopeOf({ a: [1], b: [2], c: [3] })
    expect(
      resolveListExpr('${concat(var.a, concat(var.b, var.c))}', scope),
    ).toEqual([1, 2, 3])
  })

  it('returns undefined when any concat arg is unresolvable (honest)', () => {
    const scope = scopeOf({ pub: ['10.0.0.0/8'] }) // priv has no default
    expect(
      resolveListExpr('${concat(var.pub, var.priv)}', scope),
    ).toBeUndefined()
  })

  it('returns undefined when a concat arg is a non-list scalar', () => {
    const scope = scopeOf({ name: 'x' })
    expect(resolveListExpr('${concat(var.name, ["a"])}', scope)).toBeUndefined()
  })
})

describe('normalize — an expanded argument', () => {
  // `...` spreads a list into the call's arguments: the argument is not
  // one list, so the call is not read.
  it('does not read concat(local.a...) as one list', () => {
    const scope = scopeOf({})
    scope.set('local.a', ['x', 'y'])
    expect(resolveListExpr('${concat(local.a...)}', scope)).toBeUndefined()
  })
})

describe('normalize — a comment in a list function call', () => {
  // A comment must not hide the comma between two arguments, whatever
  // parenthesis it holds.
  it.each([
    ['/* ( */', 'concat(["a"] /* ( */, ["b"])'],
    ['# (', 'concat(\n  ["a"] # primary (old\n  , ["b"]\n)'],
    ['# )', 'concat(\n  ["a"], # note :)\n  ["b"]\n)'],
  ])('keeps every list after %s', (_, expr) => {
    expect(resolveListExpr(`\${${expr}}`, new Map())).toEqual(['a', 'b'])
  })
})

describe('normalize — flatten() resolution', () => {
  it('resolves flatten of a literal list-of-lists (single level)', () => {
    expect(resolveListExpr('${flatten([[1, 2], [3, 4]])}', new Map())).toEqual([
      1, 2, 3, 4,
    ])
  })

  it('spreads a list in a list in a list, as Terraform does', () => {
    const flat = (list: string) =>
      resolveListExpr(`\${flatten(${list})}`, new Map())
    expect(flat('[["a"], [["b"], [[]]], "c"]')).toEqual(['a', 'b', 'c'])
    expect(flat('[[[]], []]')).toEqual([])
    expect(flat('[["a"], [{ b = 1 }]]')).toBeUndefined()
  })

  it('does not resolve a list that is nested too deeply to read', () => {
    let nested: unknown = ['a']
    for (let i = 0; i < 20_000; i++) nested = [nested]
    const scope = scopeOf({ nested })
    expect(resolveListExpr('${flatten(var.nested)}', scope)).toBeUndefined()
  })

  it('resolves flatten([var.a, var.b]) with list defaults', () => {
    const scope = scopeOf({ a: [1, 2], b: [3] })
    expect(resolveListExpr('${flatten([var.a, var.b])}', scope)).toEqual([
      1, 2, 3,
    ])
  })

  it('keeps scalar elements (flatten of a flat list is a no-op)', () => {
    expect(resolveListExpr('${flatten([1, 2, 3])}', new Map())).toEqual([
      1, 2, 3,
    ])
  })

  it('returns undefined when an inner ref is unresolvable (honest)', () => {
    const scope = scopeOf({ a: [1] }) // b has no default
    expect(resolveListExpr('${flatten([var.a, var.b])}', scope)).toBeUndefined()
  })
})

describe('normalize — list-attribute routing (concat/flatten → r.lists)', () => {
  // hcl2json gives `list_attr = concat(...)` as the string '${concat(...)}'.
  // A list-yielding function result must land in r.lists (so listContains /
  // listMustInclude can read it), NEVER in r.attributes (where scalar-attr
  // evaluators would see an array where they expect a scalar). Uses a real
  // known type (aws_s3_bucket) — normalize() skips types outside KNOWN_TYPES.
  const raw = `resource "aws_s3_bucket" "y" {}`

  it('routes a concat() list attribute into r.lists as resolved items', () => {
    const parsed = {
      variable: {
        pub: [{ default: ['10.0.0.0/8'] }],
        priv: [{ default: ['172.16.0.0/12'] }],
      },
      resource: {
        aws_s3_bucket: {
          y: [{ list_attr: '${concat(var.pub, var.priv)}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res[0]?.lists?.list_attr).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: '10.0.0.0/8' },
        { kind: 'literal', value: '172.16.0.0/12' },
      ],
    })
    // And it does NOT leak into attributes.
    expect(res[0]?.attributes.list_attr).toBeUndefined()
  })

  it('routes a flatten() list attribute into r.lists', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: { y: [{ flat: '${flatten([[1, 2], [3, 4]])}' }] },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res[0]?.lists?.flat).toEqual({
      kind: 'resolved',
      items: [
        { kind: 'literal', value: 1 },
        { kind: 'literal', value: 2 },
        { kind: 'literal', value: 3 },
        { kind: 'literal', value: 4 },
      ],
    })
    expect(res[0]?.attributes.flat).toBeUndefined()
  })

  it('routes a toset() list attribute into r.lists', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: { y: [{ ports: '${toset([22, 3389])}' }] },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res[0]?.lists?.ports?.kind).toBe('resolved')
    expect(res[0]?.attributes.ports).toBeUndefined()
  })

  it('leaves an unresolvable concat in attributes as unresolved (no lists entry)', () => {
    const parsed = {
      variable: { pub: [{ default: ['10.0.0.0/8'] }] }, // priv missing
      resource: {
        aws_s3_bucket: { y: [{ list_attr: '${concat(var.pub, var.priv)}' }] },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    // Could not resolve → stays an unresolved NormalizedValue in attributes
    // (NOT routed to lists, which would imply a known empty/known list).
    expect(res[0]?.attributes.list_attr?.kind).toBe('unresolved')
    expect(res[0]?.lists?.list_attr).toBeUndefined()
  })
})

describe('normalize — ingress cidr_blocks spread from concat()', () => {
  // `cidr_blocks = concat(var.pub, var.priv)` must spread the combined list
  // into the ingress rule's cidrBlocks array (one NormalizedValue per cidr),
  // not nest a single array-valued literal.
  const raw = `resource "aws_security_group" "sg" {}`

  it('does not know a text with a directive in a concat()', () => {
    const parsed = {
      resource: {
        aws_security_group: {
          sg: [
            {
              ingress: [
                {
                  from_port: 22,
                  to_port: 22,
                  cidr_blocks:
                    '${concat(["%{ if true }${"0.0.0.0/0"}%{ endif }"], ["10.0.0.0/8"])}',
                },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw, buildScope([parsed]))
    expect(res[0]?.ingress[0]?.cidrBlocks[0]?.kind).toBe('unresolved')
  })

  it('spreads a concat() result across ingress cidrBlocks', () => {
    const parsed = {
      variable: {
        pub: [{ default: ['10.0.0.0/8'] }],
        priv: [{ default: ['172.16.0.0/12'] }],
      },
      resource: {
        aws_security_group: {
          sg: [
            {
              ingress: [
                {
                  from_port: 22,
                  to_port: 22,
                  cidr_blocks: '${concat(var.pub, var.priv)}',
                },
              ],
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    const cidrs = res[0]?.ingress[0]?.cidrBlocks ?? []
    expect(cidrs).toEqual([
      { kind: 'literal', value: '10.0.0.0/8' },
      { kind: 'literal', value: '172.16.0.0/12' },
    ])
  })

  it('resolves an item of such a list that has a ${…} in it', () => {
    const parsed = {
      variable: { ip: [{ default: '192.0.2.1' }] },
      resource: {
        aws_security_group: {
          sg: [
            {
              ingress: [
                { cidr_blocks: '${concat(["${var.ip}/32"], ["10.0.0.0/8"])}' },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw, buildScope([parsed]))
    expect(res[0]?.ingress[0]?.cidrBlocks).toEqual([
      { kind: 'literal', value: '192.0.2.1/32' },
      { kind: 'literal', value: '10.0.0.0/8' },
    ])
  })

  it('spreads a toset() result across ingress cidrBlocks', () => {
    const parsed = {
      resource: {
        aws_security_group: {
          sg: [
            {
              ingress: [
                {
                  from_port: 443,
                  to_port: 443,
                  cidr_blocks: '${toset(["10.0.0.0/8", "192.168.0.0/16"])}',
                },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    const cidrs = res[0]?.ingress[0]?.cidrBlocks ?? []
    expect(cidrs.map((c) => (c.kind === 'literal' ? c.value : null))).toEqual([
      '10.0.0.0/8',
      '192.168.0.0/16',
    ])
  })
})

describe('normalize — resolveMergeMap (generalized merge)', () => {
  // The tag-only merge() path (tagKeys) now delegates to resolveMergeMap, a
  // reusable value-producing merge evaluator. It returns the merged map AND a
  // `complete` flag (true iff every arg is fully knowable — merge only adds,
  // so an unresolvable arg means more keys could appear → partial). Object
  // literals with ref VALUES keep key-presence (the partial-key semantic tags
  // rely on) while marking complete=false: `{ Ou = var.ou }` proves Ou is
  // present even though its value is unknowable.

  describe('a parenthesis in a string or a comment', () => {
    const base = scopeOf({})
    base.set('local.base', { Owner: 'x' })

    it('is text in a string', () => {
      expect(
        resolveMergeMap('${merge({ Note = ":)" }, { Owner = "x" })}', base),
      ).toEqual({ map: { Note: ':)', Owner: 'x' }, complete: true })
      expect(
        resolveMergeMap('${merge(local.base, { Desc = "1) primary" })}', base)
          ?.map,
      ).toEqual({ Owner: 'x', Desc: '1) primary' })
    })

    it('is text after an escaped quote', () => {
      expect(
        Object.keys(
          resolveMergeMap('${merge(local.base, { Q = "a\\")b" })}', base)
            ?.map ?? {},
        ),
      ).toEqual(['Owner', 'Q'])
    })

    it('is text in a comment', () => {
      const r = resolveMergeMap(
        '${merge(local.base, {\n    # note :)\n    Team = "t"\n  })}',
        base,
      )
      expect(r).toEqual({ map: { Owner: 'x', Team: 't' }, complete: true })
    })

    // A comment must not hide the comma between two arguments, whatever
    // parenthesis it holds.
    it.each([
      ['#', '# owner (team\n'],
      ['//', '// owner (team\n'],
      ['/* */', '/* ( */'],
    ])('keeps the argument after a %s comment holding "("', (_, comment) => {
      expect(
        resolveMergeMap(
          `\${merge({\n  Owner = "x" ${comment}}, { Team = "t" })}`,
          base,
        ),
      ).toEqual({ map: { Owner: 'x', Team: 't' }, complete: true })
    })

    // A key written in a comment is not set.
    it.each([
      ['#', '# Owner = "team-a"'],
      ['//', '// Owner = "team-a"'],
      ['/* */', '/* Owner = "team-a" */'],
    ])('does not count a key in a %s comment', (_, comment) => {
      const r = resolveMergeMap(
        `\${merge({\n  Name = var.name\n  ${comment}\n})}`,
        new Map(),
      )
      expect(Object.keys(r?.map ?? {})).toEqual(['Name'])
    })

    it('reads a / that starts no comment as code', () => {
      expect(
        Object.keys(
          resolveMergeMap('${merge({ A = 4 / 2 }, { B = "x" })}', new Map())
            ?.map ?? {},
        ),
      ).toEqual(['A', 'B'])
    })

    // A quote in a template's string or in a heredoc must not hide the text
    // after the first call: the value is a conditional, not that call.
    it.each([
      [
        'a template',
        '${merge({ Owner = "${"\\""}" }) != {} ? {} : merge({\n  # "\n  Team = "t"\n})}',
      ],
      [
        'a heredoc',
        '${merge({ Owner = <<EOT\n"\nEOT\n}) != {} ? {} : merge({\n  # "\n  Team = "t"\n})}',
      ],
    ])('does not read a conditional as its first call (%s)', (_, value) => {
      expect(resolveMergeMap(value, new Map())).toBeNull()
    })

    it.each([
      ['string', '${merge({ A = "x }, { B = "y" })}'],
      ['block comment', '${merge({ A = 1 } /* x, { B = 2 })}'],
    ])('returns null for an unterminated %s', (_, value) => {
      expect(resolveMergeMap(value, new Map())).toBeNull()
    })
  })

  // An object argument's keys are read at its top level, on the code mask
  // (`code-mask.ts`): text in a string, a heredoc or a nested object is not
  // one of its keys, and a key pluvian cannot read leaves the key set
  // incomplete, not short.
  describe("an object argument's keys", () => {
    const keysOf = (value: string) => {
      const r = resolveMergeMap(value, new Map())
      return r && { keys: Object.keys(r.map), complete: r.complete }
    }

    it.each([
      ['a string', '${merge({ A = var.x, B = "x C = y" })}'],
      ['a template', '${merge({ A = var.x, B = "${var.y} C = y" })}'],
      ['a heredoc', '${merge({\n  A = var.x\n  B = <<EOT\nC = y\nEOT\n})}'],
      [
        'an indented heredoc',
        '${merge({\n  A = var.x\n  B = <<-EOT\n    C = y\n    EOT\n})}',
      ],
      ['a nested object', '${merge({ A = var.x, B = { C = "y" } })}'],
      [
        'a nested object across lines',
        '${merge({\n  A = var.x\n  B = {\n    C = "y"\n  }\n})}',
      ],
      [
        "a call's argument",
        '${merge({ A = var.x, B = lookup(var.m, "k", { C = 1 }) })}',
      ],
    ])('does not take a key from %s', (_, value) => {
      expect(keysOf(value)).toEqual({ keys: ['A', 'B'], complete: true })
    })

    // A newline in a block comment or a string is not a line end for HCL,
    // so the text after it does not start an entry.
    it.each([
      [
        'a block comment',
        '${merge({ A = var.x, B = var.c ? /*\n*/ "C" : "y" })}',
      ],
      ["a string's interpolation", '${merge({ A = var.x, B = "${\nvar.c}" })}'],
      [
        "a string's interpolation, then a string",
        '${merge({ A = var.x, B = "${\nvar.c}" == "" ? "C" : "y" })}',
      ],
    ])('does not start an entry after a newline in %s', (_, value) => {
      expect(keysOf(value)).toEqual({ keys: ['A', 'B'], complete: true })
    })

    it('reads a quoted key as HCL does: decoded, then NFC', () => {
      expect(
        keysOf('${merge({ "Cost Center" = var.cc, Owner = var.o })}'),
      ).toEqual({ keys: ['Cost Center', 'Owner'], complete: true })
      expect(
        keysOf(
          '${merge({ "Cafe\\u0301" = var.x, "a\\"b" = var.y, "$${c}" = var.z, "Ole\u0301" = var.w })}',
        ),
      ).toEqual({
        keys: ['Caf\u00e9', 'a"b', '${c}', 'Ol\u00e9'],
        complete: true,
      })
    })

    // Terraform makes an identifier key a string, which cty NFC-normalizes
    // (hcl2json, which does not evaluate, keeps it as written).
    it('reads an identifier key as Terraform does: NFC', () => {
      expect(
        keysOf('${merge({ Cafe\u0301 = var.x, cost-center = 1 })}'),
      ).toEqual({
        keys: ['Caf\u00e9', 'cost-center'],
        complete: true,
      })
    })

    // Each argument's keys and prefixes are added once, not copied with
    // what came before (an object spread per argument took 30–35 s for
    // 20,000 arguments). Timed in this process's CPU time (each test file
    // runs in its own process: `pool: 'forks'` in vitest.config.ts), which
    // does not count the time other workers hold the core. They can still
    // slow a run, so both sides are about the same size: four merges of
    // 2,500 arguments against one of 10,000, alternated, the fastest of
    // three each. Linear gives about 1; a copy per argument about 4.
    it(
      'does not copy the merged keys or prefixes per argument',
      () => {
        const value = (n: number): string =>
          '${merge(' +
          Array.from(
            { length: n },
            (_, i) => '{ k' + i + ' = var.x, "p' + i + '/${var.y}" = 1 }',
          ).join(', ') +
          ')}'
        const cpu = (text: string, times: number): number => {
          const started = process.cpuUsage()
          for (let k = 0; k < times; k++) resolveMergeMap(text, new Map())
          const used = process.cpuUsage(started)
          return used.user + used.system
        }
        const four = value(2500)
        const one = value(10000)
        cpu(four, 4) // warms the code up, at both sizes
        cpu(one, 1)
        let small = Infinity
        let large = Infinity
        for (let run = 0; run < 3; run++) {
          small = Math.min(small, cpu(four, 4))
          large = Math.min(large, cpu(one, 1))
        }
        expect(large / small).toBeLessThan(2.5)
        const r = resolveMergeMap(one, new Map())
        expect(Object.keys(r?.map ?? {})).toHaveLength(10000)
        expect(r?.unknownPrefixes).toHaveLength(10000)
      },
      60_000, // an object spread per argument takes about 35–40 s to fail it
    )

    it('keeps a key named __proto__ as a key', () => {
      expect(
        keysOf('${merge({ __proto__ = var.x, A = 1 }, { "__proto__" = 2 })}'),
      ).toEqual({ keys: ['__proto__', 'A'], complete: true })
    })

    it('reads a key before a colon', () => {
      expect(keysOf('${merge({ Owner: var.o, "Team": var.t })}')).toEqual({
        keys: ['Owner', 'Team'],
        complete: true,
      })
    })

    it('reads a key on each line, CRLF included', () => {
      expect(
        keysOf('${merge({\r\n  A = var.x\r\n\r\n  B = "y",\r\n})}'),
      ).toEqual({ keys: ['A', 'B'], complete: true })
    })

    it('keeps the values of an object every value of which is literal', () => {
      expect(
        resolveMergeMap(
          '${merge({ "Cost Center" = "c", Owner = "o" })}',
          new Map(),
        ),
      ).toEqual({ map: { 'Cost Center': 'c', Owner: 'o' }, complete: true })
    })

    it.each([
      ['in parentheses', '${merge({ A = var.x, (var.k) = "y" })}'],
      ['in a template', '${merge({ A = var.x, "${var.k}" = "y" })}'],
      [
        'in a template, every value literal',
        '${merge({ A = "x", "${var.k}" = "y" })}',
      ],
      ['that is a reference', '${merge({ A = var.x, var.k = "y" })}'],
      ['that is a number', '${merge({ A = var.x, 1 = "y" })}'],
      [
        'in a directive',
        '${merge({ A = var.x, "%{if true}k%{endif}" = "y" })}',
      ],
      // HCL refuses these files; read alone, the key is still not known.
      ['with an unknown escape', '${merge({ A = var.x, "a\\qb" = "y" })}'],
      ['with a surrogate', '${merge({ A = var.x, "\\uD83D" = "y" })}'],
      ['with a short escape', '${merge({ A = var.x, "\\u00e" = "y" })}'],
    ])('leaves the key set incomplete for a key %s', (_, value) => {
      expect(keysOf(value)).toEqual({ keys: ['A'], complete: false })
    })

    // A template key is not known, but its text before the first `${` is:
    // every key it can be starts with that text, less its last character
    // and cut at its first non-ASCII one (Terraform NFC-normalizes the
    // whole key, so a combining mark could join that character).
    it.each([
      [
        'a template',
        '${merge({ A = var.x, "kubernetes.io/cluster/${var.name}" = "owned" })}',
        ['kubernetes.io/cluster'],
      ],
      [
        'two objects',
        '${merge({ "k8s/${var.a}" = 1 }, { B = var.b, "x/y${var.b}" = 2 })}',
        ['k8s', 'x/'],
      ],
      [
        'a non-ASCII character',
        '${merge({ "ab\\u00e9c${var.x}" = 1 })}',
        ['a'],
      ],
      ['an escape', '${merge({ "a\\"bc${var.x}" = 1 })}', ['a"b']],
      ['an escaped template', '${merge({ "a$${b}c${var.x}" = 1 })}', ['a${b}']],
    ])('bounds a key in %s by its known text', (_, value, prefixes) => {
      expect(resolveMergeMap(value, new Map())).toMatchObject({
        complete: false,
        unknownPrefixes: prefixes,
      })
    })

    it.each([
      ['a template that starts with one', '${merge({ "${var.x}-team" = 1 })}'],
      ['one known character', '${merge({ "a${var.x}" = 1 })}'],
      ['a directive', '${merge({ "%{if var.c}a%{endif}" = 1 })}'],
      [
        'a key in parentheses beside a bounded one',
        '${merge({ "k8s/${var.a}" = 1, (var.k) = 2 })}',
      ],
      [
        'an unknown argument beside a bounded one',
        '${merge({ "k8s/${var.a}" = 1 }, var.tags)}',
      ],
    ])('does not bound the keys of %s', (_, value) => {
      const r = resolveMergeMap(value, new Map())
      expect(r?.complete).toBe(false)
      expect(r).not.toHaveProperty('unknownPrefixes')
    })

    it.each([
      ['a for expression', '${merge({ for k, v in var.m : k => v })}'],
      [
        'a for expression whose key looks like one',
        '${merge({ for Owner, v in var.m : Owner => v })}',
      ],
      [
        'an object with text after it',
        '${merge({ dev = { Owner = "a" } }[var.env])}',
      ],
      ['an object compared', '${merge({ Owner = "a" } == {} ? {} : {})}'],
    ])('reads no key from %s', (_, value) => {
      expect(keysOf(value)).toEqual({ keys: [], complete: false })
    })
  })

  it('merges two object literals (later wins on conflict)', () => {
    expect(
      resolveMergeMap('${merge({ A = "1" }, { A = "2", B = "3" })}', new Map()),
    ).toEqual({
      map: { A: '2', B: '3' },
      complete: true,
    })
  })

  it('merges an object literal with a ref to a concrete map (complete)', () => {
    const scope = scopeOf({ tags: { Env: 'prod', Team: 'x' } })
    expect(
      resolveMergeMap('${merge({ Ou = "cloud" }, var.tags)}', scope),
    ).toEqual({ map: { Ou: 'cloud', Env: 'prod', Team: 'x' }, complete: true })
  })

  it('marks incomplete when a ref has no default (key-presence preserved)', () => {
    // var.tags unresolvable → could add unknown keys → complete=false. The
    // literal arg's keys still count (merge only adds).
    const scope = buildScope([{ variable: { tags: [{}] } }])
    const r = resolveMergeMap('${merge({ Ou = "cloud" }, var.tags)}', scope)
    expect(r?.complete).toBe(false)
    expect(r?.map).toEqual({ Ou: 'cloud' })
  })

  it('keeps key-presence for an object literal whose VALUES are refs (partial)', () => {
    // `{ Ou = var.ou, Env = "prod" }` — both keys are present (the identifiers
    // are literal), even though Ou's value is unknowable. parseHclValue rejects
    // the WHOLE object when any value is a ref, so resolveMergeMap falls back
    // to key extraction (values undefined) — presence is what tags need.
    // Incompleteness here comes from var.tags (unresolvable), NOT the object:
    // an object-literal arg is always key-complete.
    const scope = scopeOf({ env: 'prod' })
    const r = resolveMergeMap(
      '${merge({ Ou = var.ou, Env = "prod" }, var.tags)}',
      scope,
    )
    expect(r?.complete).toBe(false) // var.tags unresolvable → could add keys
    expect(Object.keys(r?.map ?? {}).sort()).toEqual(['Env', 'Ou'])
    // Values undefined in the fallback path (mixed ref/literal object).
    expect(r?.map.Ou).toBeUndefined()
    expect(r?.map.Env).toBeUndefined()
  })

  it('produces literal VALUES when every object entry is a literal (value-producing)', () => {
    // The value-producing case: a fully-literal object resolves to real values,
    // not just key presence. Forward-looking for any future map-valued consumer.
    expect(
      resolveMergeMap('${merge({ A = "1", B = "2" })}', new Map()),
    ).toEqual({ map: { A: '1', B: '2' }, complete: true })
  })

  it('resolves a nested merge() argument (merge inside merge)', () => {
    const scope = scopeOf({ d: { D: '4' } })
    expect(
      resolveMergeMap(
        '${merge({ A = "1" }, merge({ B = "2" }, var.d))}',
        scope,
      ),
    ).toEqual({ map: { A: '1', B: '2', D: '4' }, complete: true })
  })

  it('resolves a sole ref to a merge expression in scope', () => {
    // local.common = "${merge({A=1},{B=2})}" — a ref whose value is itself a
    // merge expr. resolveMergeMap follows the ref and recurses.
    const scope = buildScope([
      { locals: [{ common: '${merge({ A = "1" }, { B = "2" })}' }] },
    ])
    expect(resolveMergeMap('${local.common}', scope)).toEqual({
      map: { A: '1', B: '2' },
      complete: true,
    })
  })

  it('returns null for a non-merge, non-ref string (opaque)', () => {
    expect(resolveMergeMap('${concat(var.a, var.b)}', new Map())).toBeNull()
    expect(resolveMergeMap('${unknown_fn()}', new Map())).toBeNull()
  })

  it('returns null for an unresolvable sole ref (no scope entry)', () => {
    expect(resolveMergeMap('${var.missing}', new Map())).toBeNull()
  })

  it('handles a direct object-literal value (not a merge call)', () => {
    expect(resolveMergeMap({ A: '1', B: '2' }, new Map())).toEqual({
      map: { A: '1', B: '2' },
      complete: true,
    })
  })
})

describe('normalize — tagKeys delegates to resolveMergeMap (no regression)', () => {
  const raw = `resource "aws_s3_bucket" "a" {}`

  it('merge of two literals → complete tag set', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ tags: '${merge({ Team = "x" }, { Env = "prod" })}' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res[0]?.tags).toEqual({
      kind: 'resolved',
      keys: ['Team', 'Env'],
    })
  })

  it('merge with an unresolvable ref → partial (key proves presence)', () => {
    const parsed = {
      variable: { tags: [{}] }, // no default
      resource: {
        aws_s3_bucket: {
          a: [{ tags: '${merge({ Team = "x" }, var.tags)}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res[0]?.tags).toEqual({
      kind: 'partial',
      keys: ['Team'],
      because: 'var.tags has no value in the project',
    })
  })
})

describe('normalize — resource for_each = toset(...) expansion', () => {
  it('expands for_each = toset(["dev","prd"]) into two instances', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [
            {
              for_each: '${toset(["dev", "prd"])}',
              bucket: '${each.value}',
            },
          ],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res).toHaveLength(2)
    expect(res.map((r) => r.instanceKey).sort()).toEqual(['dev', 'prd'])
    const dev = res.find((r) => r.instanceKey === 'dev')
    expect(dev?.attributes.bucket).toEqual({ kind: 'literal', value: 'dev' })
  })

  it('expands for_each = toset(var.envs) when var.envs is a literal list', () => {
    const parsed = {
      variable: { envs: [{ default: ['stg', 'prd'] }] },
      resource: {
        aws_s3_bucket: {
          a: [
            {
              for_each: '${toset(var.envs)}',
              bucket: '${each.value}-bucket',
            },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res).toHaveLength(2)
    expect(res.map((r) => r.instanceKey).sort()).toEqual(['prd', 'stg'])
  })

  it('silently skips a resource with for_each = toset([]) (empty set)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: '${toset([])}', bucket: 'a' }],
          b: [{ bucket: 'b' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.name)).toEqual(['b'])
  })

  it('follows once when for_each = toset(var.unset) (unresolvable, honest)', () => {
    const parsed = {
      variable: { unset: [{}] },
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: '${toset(var.unset)}', bucket: 'a' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    // One instance, no instanceKey (could not expand).
    expect(res).toHaveLength(1)
    expect(res[0]?.instanceKey).toBeUndefined()
  })
})
