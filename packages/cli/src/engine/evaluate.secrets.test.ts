import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Rule } from '../spec/rule'
import { NormalizedResource, NormalizedValue } from '../hcl/model'
import { AwsResource, AwsAttribute, Effect } from '../vocabulary'

const secret = (v?: NormalizedValue): NormalizedResource => ({
  type: AwsResource.SecretsmanagerSecretVersion,
  name: 's',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: v ? { secret_string: v } : {},
})

const rule: Rule = {
  id: 'no-hardcoded-secret',
  target: {
    kind: 'resource',
    types: [AwsResource.SecretsmanagerSecretVersion],
  },
  conditions: [{ kind: 'denyLiteral', attrs: [AwsAttribute.SecretString] }],
  effect: Effect.Block,
  message: 'secret_string must be a reference, not a literal',
}

describe('evaluate (denyLiteral — hardcoded secrets)', () => {
  it('flags a hardcoded literal secret', () => {
    const r = secret({ kind: 'literal', value: 'hunter2' })
    expect(evaluate([rule], [r]).violations).toHaveLength(1)
  })

  it('passes a value shown not to be written in the .tf files', () => {
    const r = secret({
      kind: 'unresolved',
      expr: '${var.db_password}',
      notWritten: true,
    })
    expect(evaluate([rule], [r]).violations).toHaveLength(0)
    expect(evaluate([rule], [r]).passed).toBe(1)
  })

  // A value pluvian cannot read may be a constant: no longer a silent pass.
  it('cannot evaluate a value it could not show is unwritten', () => {
    const r = secret({ kind: 'unresolved', expr: '${module.m.pw}' })
    const report = evaluate([rule], [r])
    expect(report.violations).toHaveLength(0)
    expect(report.passed).toBe(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
    expect(report.couldNotEvaluate[0]?.reason).toMatch(/secret_string/)
  })

  // Repeated blocks (two `user {}` of an MQ broker) put an attribute in `lists`.
  describe('an attribute held as a list', () => {
    const listed = (
      items: NormalizedValue[] | 'unresolved',
    ): NormalizedResource => ({
      ...secret(),
      lists: {
        secret_string:
          items === 'unresolved'
            ? { kind: 'unresolved' }
            : { kind: 'resolved', items },
      },
    })
    const ref: NormalizedValue = {
      kind: 'unresolved',
      expr: '${random_password.p.result}',
      notWritten: true,
    }

    it('flags a literal item', () => {
      const r = listed([ref, { kind: 'literal', value: 'hunter2' }])
      expect(evaluate([rule], [r]).violations).toHaveLength(1)
    })

    it('cannot evaluate an item it could not read', () => {
      const r = listed([ref, { kind: 'unresolved', expr: '${module.m.pw}' }])
      expect(evaluate([rule], [r]).couldNotEvaluate).toHaveLength(1)
      expect(
        evaluate([rule], [listed('unresolved')]).couldNotEvaluate,
      ).toHaveLength(1)
    })

    it('passes items that are all unwritten', () => {
      expect(evaluate([rule], [listed([ref, ref])]).passed).toBe(1)
    })
  })

  it('passes when the attribute is absent', () => {
    expect(evaluate([rule], [secret(undefined)]).violations).toHaveLength(0)
  })

  it('flags a hardcoded cluster master_password', () => {
    const clusterRule: Rule = {
      id: 'no-hardcoded-master-password',
      target: {
        kind: 'resource',
        types: [AwsResource.RdsCluster, AwsResource.RedshiftCluster],
      },
      conditions: [
        { kind: 'denyLiteral', attrs: [AwsAttribute.MasterPassword] },
      ],
      effect: Effect.Block,
      message: 'master_password must be a reference',
    }
    const cluster: NormalizedResource = {
      type: AwsResource.RdsCluster,
      name: 'main',
      file: 'main.tf',
      line: 1,
      ingress: [],
      tags: { kind: 'resolved', keys: [] },
      attributes: { master_password: { kind: 'literal', value: 'p' } },
    }
    expect(evaluate([clusterRule], [cluster]).violations).toHaveLength(1)
  })
})
