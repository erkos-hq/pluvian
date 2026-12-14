import { describe, expect, it } from 'vitest'
import { sentinel } from '../../scripts/oracle/classify'
import {
  UNKNOWN_ANY,
  UNKNOWN_NUMBER,
  UNKNOWN_STRING,
  branchesOnValue,
  conditionVars,
  holdsForAnyValue,
  kindAttempts,
  literalDomains,
  overrideHcl,
  valueDomains,
  worldsOf,
  wrapper,
} from '../../scripts/oracle/world'

const v = (name: string, type?: string, free = true) => ({ name, type, free })

describe('valueDomains — the unknown run', () => {
  it('tries both bools, and leaves a typed value unknown of its type', () => {
    expect(
      valueDomains([
        v('c', 'bool'),
        v('s', 'string'),
        v('m', 'map(string)'),
        v('d', 'string', false),
      ]),
    ).toEqual([
      { name: 'c', values: ['true', 'false'] },
      { name: 's', values: [UNKNOWN_ANY] },
      { name: 'm', values: [UNKNOWN_ANY] },
    ])
  })

  it('tries each type a value given on the command line or in a file may have', () => {
    // A root variable is never unknown in Terraform: its type is the user's.
    expect(valueDomains([v('x'), v('y', 'any')])).toEqual([
      { name: 'x', values: [UNKNOWN_STRING, UNKNOWN_NUMBER, 'true', 'false'] },
      { name: 'y', values: [UNKNOWN_STRING, UNKNOWN_NUMBER, 'true', 'false'] },
    ])
  })
})

describe('literalDomains — the sentinel runs', () => {
  const numbers = new Map([
    ['pw', 1],
    ['x', 2],
  ])
  it('gives text its sentinel, tries both bools, leaves other types unknown', () => {
    expect(
      literalDomains(
        [v('c', 'bool'), v('pw', 'string'), v('n', 'number')],
        new Map(),
        2,
        numbers,
      ),
    ).toEqual([
      { name: 'c', values: ['true', 'false'] },
      { name: 'pw', values: [`"${sentinel(2, 1)}"`] },
      { name: 'n', values: [UNKNOWN_ANY] },
    ])
  })

  it('takes an untyped variable as the kind it is given: text by default', () => {
    expect(
      literalDomains(
        [v('pw'), v('x'), v('y')],
        new Map([
          ['x', 'bool' as const],
          ['y', 'any' as const],
        ]),
        1,
        numbers,
      ),
    ).toEqual([
      { name: 'pw', values: [`"${sentinel(1, 1)}"`] },
      { name: 'x', values: ['true', 'false'] },
      { name: 'y', values: [UNKNOWN_ANY] },
    ])
  })
})

describe('kindAttempts', () => {
  it('starts from the conditions found, then changes one untyped variable at a time', () => {
    expect(
      kindAttempts([v('a'), v('b'), v('s', 'string')], new Set(['a'])).map(
        (k) => Object.fromEntries(k),
      ),
    ).toEqual([
      { a: 'bool', b: 'text' },
      { a: 'bool', b: 'bool' },
      { a: 'text', b: 'text' },
      { a: 'any', b: 'text' },
      { a: 'bool', b: 'any' },
      { a: 'any', b: 'any' },
    ])
  })

  it('has one attempt when no variable is untyped', () => {
    expect(kindAttempts([v('s', 'string')], new Set())).toEqual([new Map()])
  })
})

describe('conditionVars', () => {
  it('finds the variables a condition reads directly', () => {
    expect(
      conditionVars([
        'password = var.c ? "a" : var.pw',
        'x = !var.flag',
        'y = var.a && var.b2 || var.d',
        'z = var.e == "x" ? 1 : 2',
        'w = "${var.t}" ? 1 : 2',
        '%{if var.u}a%{else}b%{endif}',
        '%{~ if !var.v ~}a%{endif}',
      ]),
    ).toEqual(new Set(['c', 'flag', 'a', 'b2', 'd', 't', 'u', 'v']))
  })
})

describe('worldsOf', () => {
  it('is every combination, the first variable varying slowest', () => {
    expect(
      worldsOf([
        { name: 'a', values: ['true', 'false'] },
        { name: 'b', values: ['1', '2'] },
      ]),
    ).toEqual([
      { a: 'true', b: '1' },
      { a: 'true', b: '2' },
      { a: 'false', b: '1' },
      { a: 'false', b: '2' },
    ])
  })

  it('is one empty world with nothing free, and none past the limit', () => {
    expect(worldsOf([])).toEqual([{}])
    const many = Array.from({ length: 7 }, (_, i) => ({
      name: `b${i}`,
      values: ['true', 'false'],
    }))
    expect(worldsOf(many)).toBeUndefined()
  })
})

describe('wrapper', () => {
  it('calls the root once per world, each a module block of its own', () => {
    expect(
      wrapper('tf', [
        { c: 'true', pw: UNKNOWN_STRING },
        { c: 'false', pw: UNKNOWN_STRING },
      ]),
    ).toBe(
      `resource "terraform_data" "pluvian_string" {
  input = "x"
}

resource "terraform_data" "pluvian_number" {
  input = 0
}

module "w0" {
  source = "./case/tf"
  c = true
  pw = terraform_data.pluvian_string.output
}

module "w1" {
  source = "./case/tf"
  c = false
  pw = terraform_data.pluvian_string.output
}
`,
    )
  })

  it('refuses a name that is no identifier', () => {
    expect(() => wrapper('tf', [{ 'a b': 'true' }])).toThrow(/refusing/)
    expect(() => wrapper('../x', [{}])).toThrow(/refusing/)
  })
})

describe('overrideHcl', () => {
  it('sets each computed text attribute to its sentinel, one block per resource', () => {
    expect(
      overrideHcl(
        [
          { type: 'random_password', name: 'p', attr: 'result', n: 3 },
          { type: 'random_password', name: 'p', attr: 'id', n: 4 },
          { type: 'aws_kms_key', name: 'k', attr: 'arn', n: 5 },
        ],
        2,
      ),
    ).toBe(
      `resource "random_password" "p" {
  result = "${sentinel(2, 3)}"
  id = "${sentinel(2, 4)}"
}

resource "aws_kms_key" "k" {
  arn = "${sentinel(2, 5)}"
}
`,
    )
  })
})

describe('overrideHcl — one value per instance', () => {
  it('adds the count index or the each key to a repeated resource', () => {
    expect(
      overrideHcl(
        [
          { type: 'aws_s3_bucket', name: 'c', attr: 'id', n: 4, each: 'count' },
          {
            type: 'aws_s3_bucket',
            name: 'e',
            attr: 'id',
            n: 5,
            each: 'for_each',
          },
          { type: 'aws_iam_user', name: 'u', attr: 'arn', n: 6 },
        ],
        1,
        true,
      ),
    ).toBe(
      `resource "aws_s3_bucket" "c" {
  id = "${sentinel(1, 4)}/\${count.index}"
}

resource "aws_s3_bucket" "e" {
  id = "${sentinel(1, 5)}/\${each.key}"
}

resource "aws_iam_user" "u" {
  arn = "${sentinel(1, 6)}"
}
`,
    )
  })

  it('gives every instance the same value otherwise, as the sentinel runs need', () => {
    expect(
      overrideHcl(
        [{ type: 'aws_s3_bucket', name: 'c', attr: 'id', n: 4, each: 'count' }],
        1,
      ),
    ).toBe(`resource "aws_s3_bucket" "c" {\n  id = "${sentinel(1, 4)}"\n}\n`)
  })
})

// A sentinel is one text of many: a P it gives holds for every text only if
// the case passes the value along without looking at it.
describe('branchesOnValue', () => {
  it.each([
    '${coalesce(var.pw, "S3cret")}',
    '${var.env == "prod" ? "S3cret" : var.pw}',
    '%{if var.a != ""}x%{endif}',
    '${length(var.pw) > 0 ? var.pw : "x"}',
    '${var.n < 3}',
    '${var.n >= 3}',
    '${try(local.m[var.e], var.pw)}',
    '${lookup(local.m, var.e, var.pw)}',
    '${contains(["a"], var.e) ? "x" : var.pw}',
    '${replace(var.pw, "a", "S3cret")}',
    '${can(regex("^a", var.pw))}',
    '${startswith(var.pw, "a")}',
  ])('finds a branch in %s', (text) => {
    expect(branchesOnValue([text])).toBe(true)
  })

  it.each([
    '${var.pw}',
    '${var.c ? "S3cret" : var.pw}',
    '${upper(var.pw)}',
    'x-${random_password.p.result}',
    '${{for k, v in var.m : k => v}}',
    '${jsonencode({ a = var.pw })}',
  ])('finds none in %s', (text) => {
    expect(branchesOnValue([text])).toBe(false)
  })
})

// A world OpenTofu refused may be left out of a P only if Terraform would
// refuse it whatever a user gave: not because of a value or a kind the oracle chose.
describe('holdsForAnyValue', () => {
  it.each([
    'Missing required argument: The argument "x" is required (case/tf/main.tf:2)',
    'Reference to undeclared resource: There is no managed resource (case/tf/main.tf:2)',
    'Reference to undeclared input variable: An input variable "x" has not been declared.',
    'each.value cannot be used in this context: A reference to "each.value" has been used',
    'Missing required argument: x | Reference to undeclared local value: y',
  ])('leaves out a world refused with %s', (error) => {
    expect(holdsForAnyValue(error)).toBe(true)
  })

  it.each([
    'Invalid index: The given key does not identify an element in this collection value.',
    'Error in function call: Call to function "element" failed',
    'Invalid function argument: Invalid value for "str" parameter',
    'Invalid for_each argument: The "for_each" value includes keys derived from resource attributes',
    'Invalid value for variable: Password too short. This was checked by the validation rule',
    'Incorrect condition type: The condition expression must be of type bool.',
    'Invalid operand: Unsuitable value for right operand: a number is required.',
    'Missing required argument: x | Invalid index: y',
    // An object given from outside has attributes; the oracle gives none.
    'Unsupported attribute: This value does not have any attributes.',
    // The kind the oracle gave an untyped variable may be what does not fit.
    'Inconsistent conditional result types: The true and false result expressions must have consistent types.',
    // The oracle's own schema, which may guess a block for an attribute.
    'Unsupported argument: An argument named "x" is not expected here.',
    'Unsupported block type: Blocks of type "x" are not expected here.',
  ])('does not leave out a world refused with %s', (error) => {
    expect(holdsForAnyValue(error)).toBe(false)
  })
})
