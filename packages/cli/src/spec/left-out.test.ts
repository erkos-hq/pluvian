import { describe, it, expect } from 'vitest'
import { rule, RuleBuilder } from './rule'
import {
  AwsAttribute,
  AwsResource,
  AzureAttribute,
  AzureResource,
  SqlTlsVersion,
} from '../vocabulary'

const WHY = 'azurerm 3.0+ defaults to 1.2; 2.x allows TLS 1.0'

const problems = (b: RuleBuilder): string[] => {
  const r = b.validate(0)
  return r.ok ? [] : r.error.map((e) => e.problem)
}

describe('couldNotEvaluateWhenLeftOut — the builder', () => {
  it('gives the condition before it the reason', () => {
    const r = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
      .couldNotEvaluateWhenLeftOut(WHY)
      .message('m')
      .validate(0)
    expect(r.ok && r.value.conditions).toEqual([
      {
        kind: 'mustBeOneOf',
        attr: AzureAttribute.MinimumTlsVersion,
        values: [SqlTlsVersion.V12],
        leftOutReason: WHY,
      },
    ])
  })

  // The single-attribute conditions a left-out attribute violates.
  it.each([
    [
      'mustEqual',
      () => rule().mustEqual(AzureAttribute.MinimumTlsVersion, '1.2'),
    ],
    [
      'mustBeOneOf',
      () => rule().mustBeOneOf(AzureAttribute.MinimumTlsVersion, '1.2'),
    ],
    [
      'mustBeAtLeast',
      () => rule().mustBeAtLeast(AwsAttribute.BackupRetentionPeriod, 7),
    ],
    [
      'mustBeAtMost',
      () => rule().mustBeAtMost(AwsAttribute.MaxPasswordAge, 90),
    ],
  ])('follows %s', (_, start) => {
    const b = start()
      .resource(AwsResource.DbInstance)
      .couldNotEvaluateWhenLeftOut(WHY)
      .message('m')
    expect(problems(b)).toEqual([])
  })

  it('leaves the other conditions of the rule as they are', () => {
    const r = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
      .couldNotEvaluateWhenLeftOut(WHY)
      .mustBeFalse(AzureAttribute.PublicNetworkAccessEnabled)
      .message('m')
      .validate(0)
    expect(r.ok && r.value.conditions[1]).toEqual({
      kind: 'mustBeFalse',
      attrs: [AzureAttribute.PublicNetworkAccessEnabled],
    })
  })

  const MISPLACED =
    '.couldNotEvaluateWhenLeftOut() applies to the last condition before ' +
    'it, which must be .mustEqual(), .mustBeOneOf(), .mustBeAtLeast() or ' +
    '.mustBeAtMost()'

  it('is refused with no condition before it', () => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .couldNotEvaluateWhenLeftOut(WHY)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
      .message('m')
    expect(problems(b)).toEqual([MISPLACED])
  })

  it('is refused after a condition a left-out attribute does not violate', () => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .denyValue(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V10)
      .couldNotEvaluateWhenLeftOut(WHY)
      .message('m')
    expect(problems(b)).toEqual([MISPLACED])
  })

  it('is refused after a condition on several attributes', () => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeFalse(AzureAttribute.PublicNetworkAccessEnabled)
      .couldNotEvaluateWhenLeftOut(WHY)
      .message('m')
    expect(problems(b)).toEqual([MISPLACED])
  })

  it('is refused without a reason', () => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
      .couldNotEvaluateWhenLeftOut('  ')
      .message('m')
    expect(problems(b)).toEqual([
      '.couldNotEvaluateWhenLeftOut() needs a reason',
    ])
  })

  // A spec without types (jiti strips them) may pass anything, or nothing.
  it.each([
    ['nothing', []],
    ['null', [null]],
    ['a number', [42]],
  ])('is refused with %s for a reason in an untyped spec', (_, args) => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
    const untyped = b as unknown as {
      couldNotEvaluateWhenLeftOut(...a: unknown[]): void
    }
    untyped.couldNotEvaluateWhenLeftOut(...args)
    expect(problems(b.message('m'))).toEqual([
      '.couldNotEvaluateWhenLeftOut() needs a reason',
    ])
  })

  it('is refused twice on one condition', () => {
    const b = rule()
      .resource(AzureResource.MssqlServer)
      .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
      .couldNotEvaluateWhenLeftOut(WHY)
      .couldNotEvaluateWhenLeftOut('another')
      .message('m')
    expect(problems(b)).toEqual([
      '.couldNotEvaluateWhenLeftOut() is given twice for one condition',
    ])
  })
})
