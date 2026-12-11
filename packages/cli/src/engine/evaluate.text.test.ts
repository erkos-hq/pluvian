import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { NormalizedValue, Scalar } from '../hcl/model'
import { AwsAttribute, AwsResource, Port } from '../vocabulary'

const lit = (value: Scalar): NormalizedValue => ({ kind: 'literal', value })

/** What a rule says of a database whose attribute is `value`. */
function says(b: ReturnType<typeof rule>, attr: string, value: Scalar) {
  const valid = b.resource(AwsResource.DbInstance).message('m').validate(0)
  const r = evaluate(
    [(valid as { value: Rule }).value],
    [
      {
        type: AwsResource.DbInstance,
        name: 'd',
        file: 'main.tf',
        line: 1,
        ingress: [],
        tags: { kind: 'resolved', keys: [] },
        attributes: { [attr]: lit(value) },
      },
    ],
  )
  expect(r.couldNotEvaluate).toEqual([])
  return r.violations.length > 0 ? 'violation' : 'passed'
}

// Terraform converts `"true"` to `true` where the provider wants a bool.
describe('a value that is written as a text', () => {
  const [open, on] = [
    AwsAttribute.PubliclyAccessible,
    AwsAttribute.StorageEncrypted,
  ]
  it.each([
    [true, 'true', '1'],
    [false, 'false', '0'],
  ])('is a bool: %s', (value, ...texts) => {
    const [yes, no] = value ? ['violation', 'passed'] : ['passed', 'violation']
    for (const v of [value, ...texts]) {
      expect(says(rule().denyWhenTrue(open), open, v)).toBe(yes)
      expect(says(rule().mustBeFalse(open), open, v)).toBe(yes)
      expect(says(rule().mustBeTrue(on), on, v)).toBe(no)
    }
  })

  it('is no bool where Terraform refuses it', () => {
    for (const v of ['yes', 'TRUE', '', 'on']) {
      expect(says(rule().denyWhenTrue(open), open, v)).toBe('passed')
      expect(says(rule().mustBeFalse(open), open, v)).toBe('violation')
      expect(says(rule().mustBeTrue(on), on, v)).toBe('violation')
    }
  })

  it('is a number', () => {
    const days = AwsAttribute.BackupRetentionPeriod
    for (const [value, least, most] of [
      [7, 'passed', 'passed'],
      ['7', 'passed', 'passed'],
      ['007', 'passed', 'passed'],
      ['6.5', 'violation', 'passed'],
      ['10', 'passed', 'violation'],
      ['-10', 'violation', 'passed'],
      // Terraform refuses these.
      ['', 'violation', 'violation'],
      ['7 days', 'violation', 'violation'],
      [true, 'violation', 'violation'],
    ] as const) {
      expect(says(rule().mustBeAtLeast(days, 7), days, value)).toBe(least)
      expect(says(rule().mustBeAtMost(days, 7), days, value)).toBe(most)
    }
    expect(says(rule().mustBeAtLeast(days, 0), days, '')).toBe('violation')
  })

  it('is a port', () => {
    const group = (from: Scalar, to: Scalar) => {
      const b = rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH)
        .message('m')
        .validate(0)
      const r = evaluate(
        [(b as { value: Rule }).value],
        [
          {
            type: AwsResource.SecurityGroup,
            name: 'g',
            file: 'main.tf',
            line: 1,
            ingress: [
              {
                fromPort: lit(from),
                toPort: lit(to),
                cidrBlocks: [lit('0.0.0.0/0')],
              },
            ],
            tags: { kind: 'resolved', keys: [] },
            attributes: {},
          },
        ],
      )
      return r.violations.length > 0
        ? 'open'
        : r.couldNotEvaluate.length > 0
          ? 'unknown'
          : 'closed'
    }
    expect(group('22', '22')).toBe('open')
    expect(group('0', 1024)).toBe('open')
    expect(group('443', '443')).toBe('closed')
    expect(group('ssh', '22')).toBe('unknown')
    expect(group('22', '')).toBe('unknown')
    expect(group('22', '22-80')).toBe('unknown')
  })
})
