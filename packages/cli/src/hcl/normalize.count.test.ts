import { describe, it, expect } from 'vitest'
import { normalize, buildScope, MAX_COUNT_INSTANCES } from './normalize'

describe('normalize — resource count = 0 disables the resource', () => {
  const raw = `resource "aws_s3_bucket" "a" {
  bucket = "a"
  count  = 0
}

resource "aws_s3_bucket" "b" {
  bucket = "b"
}`

  it('skips a resource with count = 0 (literal) silently', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', count: 0 }],
          b: [{ bucket: 'b' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.name)).toEqual(['b'])
  })

  it('skips a resource with count = var.disabled when the var resolves to 0', () => {
    const parsed = {
      variable: { disabled: [{ default: 0 }] },
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', count: '${var.disabled}' }],
          b: [{ bucket: 'b' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res.map((r) => r.name)).toEqual(['b'])
  })

  it('follows a resource once when count = var.unknown (unresolvable) — honest', () => {
    // No default → count unresolvable → cannot prove 0 → keep the resource.
    const parsed = {
      variable: { flag: [{}] },
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', count: '${var.flag}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res.map((r) => r.name)).toEqual(['a'])
  })

  it('keeps a resource with count = 1 (active)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: { a: [{ bucket: 'a', count: 1 }] },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.name)).toEqual(['a'])
  })

  it('does not leak count/for_each/depends_on/provider as pseudo-attributes', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', count: 1, depends_on: ['x'], provider: 'aws' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    const a = res.find((r) => r.name === 'a')
    expect(a?.attributes.count).toBeUndefined()
    expect(a?.attributes.depends_on).toBeUndefined()
    expect(a?.attributes.provider).toBeUndefined()
    expect(a?.attributes.bucket).toEqual({ kind: 'literal', value: 'a' })
  })
})

describe('normalize — resource for_each resolving to empty disables the resource', () => {
  const raw = `resource "aws_s3_bucket" "a" {
  bucket = "a"
  for_each = toset([])
}`

  it('skips a resource with for_each = [] (literal empty list)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', for_each: [] }],
          b: [{ bucket: 'b' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.name)).toEqual(['b'])
  })

  it('skips a resource with for_each = {} (literal empty map)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', for_each: {} }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.name)).toEqual([])
  })

  it('skips a resource with for_each = var.envs when the var resolves to an empty list', () => {
    const parsed = {
      variable: { envs: [{ default: [] }] },
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', for_each: '${var.envs}' }],
          b: [{ bucket: 'b' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res.map((r) => r.name)).toEqual(['b'])
  })

  it('follows a resource once when for_each = var.unset (unresolvable) — honest', () => {
    // No default → for_each unresolvable → cannot prove empty → keep the resource.
    const parsed = {
      variable: { envs: [{}] },
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', for_each: '${var.envs}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res.map((r) => r.name)).toEqual(['a'])
  })

  it('keeps a resource with a non-empty for_each (expanded per element)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: 'a', for_each: ['dev', 'prd'] }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    // One instance per element, each carrying its instanceKey.
    expect(res.map((r) => r.name)).toEqual(['a', 'a'])
    expect(res.map((r) => r.instanceKey)).toEqual(['dev', 'prd'])
  })
})

describe('normalize — resource for_each per-element expansion', () => {
  const raw = `resource "aws_s3_bucket" "a" {
  for_each = toset(["dev", "prd"])
  bucket   = each.value
}`

  it('expands a literal list for_each into one instance per element', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: ['dev', 'prd'], bucket: '${each.value}' }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res).toHaveLength(2)
    expect(res.map((r) => r.instanceKey).sort()).toEqual(['dev', 'prd'])
    // each.value resolves to the element per instance.
    const dev = res.find((r) => r.instanceKey === 'dev')
    expect(dev?.attributes.bucket).toEqual({ kind: 'literal', value: 'dev' })
    const prd = res.find((r) => r.instanceKey === 'prd')
    expect(prd?.attributes.bucket).toEqual({ kind: 'literal', value: 'prd' })
  })

  it('expands a literal map for_each (key becomes instanceKey, each.value the value)', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [
            {
              for_each: { dev: { enc: true }, prd: { enc: true } },
              bucket: '${each.key}',
            },
          ],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    expect(res.map((r) => r.instanceKey).sort()).toEqual(['dev', 'prd'])
    // each.key resolves to the map key per instance.
    const dev = res.find((r) => r.instanceKey === 'dev')
    expect(dev?.attributes.bucket).toEqual({ kind: 'literal', value: 'dev' })
  })

  it('resolves a var-typed for_each to its default collection and expands', () => {
    const parsed = {
      variable: { envs: [{ default: ['dev', 'prd'] }] },
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: '${var.envs}', bucket: '${each.value}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res).toHaveLength(2)
    expect(res.map((r) => r.instanceKey).sort()).toEqual(['dev', 'prd'])
  })

  it('follows an UNRESOLVABLE for_each once with no each.* bindings (honest)', () => {
    // No default → for_each unresolvable → one instance, no instanceKey,
    // each.value stays unresolved (could-not-evaluate, not a false verdict).
    const parsed = {
      variable: { envs: [{}] },
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: '${var.envs}', bucket: '${each.value}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    const res = normalize(parsed, 'main.tf', raw, scope)
    expect(res).toHaveLength(1)
    expect(res[0]?.instanceKey).toBeUndefined()
    expect(res[0]?.attributes.bucket).toEqual({
      kind: 'unresolved',
      expr: '${each.value}',
    })
  })

  describe('count = N → per-index expansion (ROADMAP #8)', () => {
    it('expands count = 2 into two instances with count.index threaded', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [{ count: 2, bucket: 'b-${count.index}' }],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res).toHaveLength(2)
      expect(res.map((r) => r.instanceKey)).toEqual(['0', '1'])
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 'b-0',
      })
      expect(res[1]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 'b-1',
      })
    })

    it('resolves a sole count.index reference', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [{ count: 3, bucket: '${count.index}' }],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res).toHaveLength(3)
      expect(res[1]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 1,
      })
    })

    it('resolves count.index via a var-typed count resolving to a literal', () => {
      const parsed = {
        variable: { n: [{ default: 2 }] },
        resource: {
          aws_s3_bucket: {
            a: [{ count: '${var.n}', bucket: 'b-${count.index}' }],
          },
        },
      }
      const scope = buildScope([parsed])
      const res = normalize(parsed, 'main.tf', raw, scope)
      expect(res).toHaveLength(2)
      expect(res[0]?.instanceKey).toBe('0')
      expect(res[1]?.instanceKey).toBe('1')
    })

    it('follows an UNRESOLVABLE count once honestly (no count.index)', () => {
      // count = var.unknown (no default) → cannot expand → one instance,
      // count.index stays unresolved (could-not-evaluate, not a false verdict).
      const parsed = {
        variable: { n: [{}] },
        resource: {
          aws_s3_bucket: {
            a: [{ count: '${var.n}', bucket: '${count.index}' }],
          },
        },
      }
      const scope = buildScope([parsed])
      const res = normalize(parsed, 'main.tf', raw, scope)
      expect(res).toHaveLength(1)
      expect(res[0]?.instanceKey).toBeUndefined()
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'unresolved',
        expr: '${count.index}',
      })
    })

    it('count = 1 expands to a single instance with count.index = 0', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [{ count: 1, bucket: 'b-${count.index}' }],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res).toHaveLength(1)
      expect(res[0]?.instanceKey).toBe('0')
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 'b-0',
      })
    })
  })

  describe('each.value.<field> — object element field access (ROADMAP #9)', () => {
    it('resolves each.value.<field> to the object element field value', () => {
      // for_each over a map of objects: each.value is the object; a field
      // access `each.value.port` resolves to the object's `port` field.
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [
              {
                for_each: { dev: { suffix: '-dev', enc: true } },
                bucket: '${each.value.suffix}',
              },
            ],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      const dev = res.find((r) => r.instanceKey === 'dev')
      expect(dev?.attributes.bucket).toEqual({
        kind: 'literal',
        value: '-dev',
      })
    })

    it('resolves a numeric each.value.<field>', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [
              {
                for_each: { x: { port: 22 } },
                bucket: '${each.value.port}',
              },
            ],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 22,
      })
    })

    it('resolves each.value.<field> inside a compound interpolation (via tryEvalConcat)', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [
              {
                for_each: { x: { env: 'prd' } },
                bucket: 'name-${each.value.env}',
              },
            ],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'literal',
        value: 'name-prd',
      })
    })

    it('leaves each.value.<field> unresolved when the field is absent on the object', () => {
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [
              {
                for_each: { x: { env: 'prd' } },
                bucket: '${each.value.missing}',
              },
            ],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'unresolved',
        expr: '${each.value.missing}',
      })
    })

    it('leaves each.value.<field> unresolved when for_each elements are scalars', () => {
      // A for_each over a LIST of scalars: each.value is a string. Field
      // access on a scalar makes no sense → unresolved (honest).
      const parsed = {
        resource: {
          aws_s3_bucket: {
            a: [
              {
                for_each: ['dev', 'prd'],
                bucket: '${each.value.port}',
              },
            ],
          },
        },
      }
      const res = normalize(parsed, 'main.tf', raw)
      expect(res[0]?.attributes.bucket).toEqual({
        kind: 'unresolved',
        expr: '${each.value.port}',
      })
    })
  })

  it('does not leak for_each/count as attributes on expanded instances', () => {
    const parsed = {
      resource: {
        aws_s3_bucket: {
          a: [{ for_each: ['dev'], bucket: 'b', count: 1 }],
        },
      },
    }
    const res = normalize(parsed, 'main.tf', raw)
    const a = res[0]!
    expect(a.attributes.for_each).toBeUndefined()
    expect(a.attributes.count).toBeUndefined()
    expect(a.attributes.bucket).toEqual({ kind: 'literal', value: 'b' })
  })
})

// 7c gates round 12: a `string` variable holds `0` as the text "0" (round
// 11), and Terraform converts text to the number `count` takes — so a
// resource whose count was the text "0" was evaluated (a false violation),
// and "2" was one unexpanded instance, which a reference to `[0]` covered.
describe('normalize — a count written as text is the number', () => {
  const D = '$' + '{'
  const instances = (
    count: unknown,
    variables: Record<string, unknown> = {},
  ) => {
    const parsed = {
      variable: Object.fromEntries(
        Object.entries(variables).map(([k, v]) => [k, [v]]),
      ),
      resource: { aws_s3_bucket: { a: [{ count, bucket: 'b' }] } },
    }
    return normalize(parsed, 'main.tf', '', buildScope([parsed])).map(
      (r) => r.instanceKey ?? '-',
    )
  }
  const str = (value: unknown) => ({ type: D + 'string}', default: value })

  it.each([
    ['the literal text "0"', '0', {}],
    ['a string variable holding 0', D + 'var.n}', { n: str(0) }],
  ])('%s disables the resource', (_, count, variables) => {
    expect(instances(count, variables)).toEqual([])
  })

  it.each([
    ['the literal text "2"', '2', {}],
    ['a string variable holding 2', D + 'var.n}', { n: str(2) }],
    [
      'a number variable holding "2"',
      D + 'var.n}',
      { n: { type: D + 'number}', default: '2' } },
    ],
  ])('%s expands into that many instances', (_, count, variables) => {
    expect(instances(count, variables)).toEqual(['0', '1'])
  })

  // 7c test gate round 13: the readings no test held. Terraform reads
  // "0.0", "00" and "0e5" as 0 too; "-1" it refuses, and "1e1" is 10.
  it.each(['0.0', '00', '0e5', '0E5'])(
    'the text "%s" is 0: no instance',
    (count) => {
      expect(instances(count)).toEqual([])
    },
  )

  it('the text "1e1" is ten instances', () => {
    expect(instances('1e1')).toHaveLength(10)
  })

  it.each(['-1', '-0'])('the text "%s" is followed once', (count) => {
    expect(instances(count)).toEqual(['-'])
  })

  it.each(['+2', '0x2', '2.00000000000000000001'])(
    'number text pluvian cannot read exactly ("%s") is followed once, honestly',
    (count) => {
      expect(instances(count)).toEqual(['-'])
    },
  )
})

// 7c gates round 13: nothing bounded the expansion, so `count = 1e9` (or,
// since round 12, the text "1e9") hung or ran out of memory, and 1e6 threw
// a RangeError out of the check. A count past the bound is followed once.
// Round 14: unlike a count that does not resolve (`c ? 1 : 0`: at most
// one), it is known to be many, so it stands for unknown many instances.
describe('normalize — a count past the bound is followed once', () => {
  const instances = (count: unknown) => {
    const parsed = {
      variable: { n: [{}] },
      resource: { aws_s3_bucket: { a: [{ count, bucket: 'b' }] } },
    }
    return normalize(parsed, 'main.tf', '', buildScope([parsed]))
  }

  it('expands up to the bound', () => {
    const rs = instances(MAX_COUNT_INSTANCES)
    expect(rs).toHaveLength(MAX_COUNT_INSTANCES)
    expect(rs.every((r) => r.instancesUnknown === undefined)).toBe(true)
  })

  it.each([MAX_COUNT_INSTANCES + 1, 1e9, '1e9'])(
    'is followed once past it, as unknown many instances (%s)',
    (count) => {
      const rs = instances(count)
      expect(rs).toHaveLength(1)
      expect(rs[0]?.instanceKey).toBeUndefined()
      expect(rs[0]?.instancesUnknown).toBe(true)
    },
  )

  // 7c test gate round 15: number text pluvian cannot read exactly, but
  // past the bound even so, read as a count that does not resolve.
  it.each(['1e21', '10000000000000001', '1e400'])(
    'number text past it that pluvian cannot read exactly ("%s") is many',
    (count) => {
      const rs = instances(count)
      expect(rs).toHaveLength(1)
      expect(rs[0]?.instancesUnknown).toBe(true)
    },
  )

  it.each([
    '+2',
    '0x2',
    '2.00000000000000000001',
    '+10000',
    'Infinity',
    ' 20000',
  ])(
    'number text below it, or not a number, that pluvian cannot read ("%s") is not marked many',
    (count) => {
      expect(instances(count)[0]?.instancesUnknown).toBeUndefined()
    },
  )

  it('a count that does not resolve is not marked many', () => {
    const rs = instances('${var.n}')
    expect(rs).toHaveLength(1)
    expect(rs[0]?.instancesUnknown).toBeUndefined()
  })
})
