import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import type { NormalizedResource } from '../hcl/model'
import type { Rule } from '../spec/rule'
import {
  Effect,
  GcpAttribute,
  GcpResource,
  type AnyAttribute,
  type AnyResource,
} from '../vocabulary'

const clone = (over: Partial<NormalizedResource> = {}): NormalizedResource => ({
  type: GcpResource.SqlDatabaseInstance,
  name: 'db',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: {},
  blocks: ['clone'],
  ...over,
})

const ruleOf = (types: AnyResource[], ...attrs: AnyAttribute[]): Rule => ({
  id: 'r',
  target: { kind: 'resource', types },
  conditions: [{ kind: 'mustBeFalse', attrs }],
  effect: Effect.Block,
  message: 'm',
})

const SQL = [GcpResource.SqlDatabaseInstance]

describe('mustBeFalse on an attribute a copy can take from its source', () => {
  it('flags another attribute of the same condition, and names only that one', () => {
    const r = evaluate(
      [ruleOf(SQL, GcpAttribute.Ipv4Enabled, GcpAttribute.CanIpForward)],
      [clone()],
    )
    expect(r.violations.map((v) => v.detail)).toEqual([
      `must be false: ${GcpAttribute.CanIpForward}`,
    ])
    expect(r.couldNotEvaluate).toEqual([])
  })

  it('judges a value that is set', () => {
    const r = evaluate(
      [ruleOf(SQL, GcpAttribute.Ipv4Enabled)],
      [
        clone({
          attributes: {
            [GcpAttribute.Ipv4Enabled]: { kind: 'literal', value: true },
          },
        }),
      ],
    )
    expect(r.violations).toHaveLength(1)
  })

  it('leaves the same attribute of another type as it was', () => {
    const r = evaluate(
      [ruleOf([GcpResource.ComputeInstance], GcpAttribute.Ipv4Enabled)],
      [clone({ type: GcpResource.ComputeInstance })],
    )
    expect(r.violations).toHaveLength(1)
    expect(r.couldNotEvaluate).toEqual([])
  })

  it.each([
    ['one that may be a clone', [], ['clone']],
    ['a clone with another block unknown', ['clone'], ['settings.backup']],
    ['a clone with a second settings block unknown', ['clone'], ['settings']],
  ])(
    'flags %s, with an ip_configuration that leaves it out',
    (_, blocks, conditionalBlocks) => {
      const r = evaluate(
        [ruleOf(SQL, GcpAttribute.Ipv4Enabled)],
        [
          clone({
            blocks: [...blocks, 'settings', 'settings.ip_configuration'],
            conditionalBlocks,
          }),
        ],
      )
      expect(r.violations).toHaveLength(1)
      expect(r.couldNotEvaluate).toEqual([])
    },
  )
})
