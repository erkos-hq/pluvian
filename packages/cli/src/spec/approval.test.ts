import { describe, it, expect } from 'vitest'
import { rule } from './rule'
import { AwsResource, AwsAttribute, Effect, Approver } from '../vocabulary'

describe('RuleBuilder — effect + approvers', () => {
  it('carries onViolation(RequireApproval) and approvers into the rule', () => {
    const r = rule()
      .resource(AwsResource.DbInstance)
      .denyWhenTrue(AwsAttribute.PubliclyAccessible)
      .onViolation(Effect.RequireApproval)
      .approvers(Approver.PlatformTeam, Approver.FinOps)
      .message('needs sign-off')
      .validate(0)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.effect).toBe(Effect.RequireApproval)
      expect(r.value.approvers).toEqual([
        Approver.PlatformTeam,
        Approver.FinOps,
      ])
    }
  })

  it('carries onCouldNotEvaluate() into the rule, and has none without it', () => {
    const base = () =>
      rule()
        .resource(AwsResource.DbInstance)
        .denyWhenTrue(AwsAttribute.PubliclyAccessible)
        .message('m')
    const given = base().onCouldNotEvaluate(Effect.Block).validate(0)
    expect(given.ok && given.value.onCouldNotEvaluate).toBe(Effect.Block)
    const none = base().onViolation(Effect.Block).validate(0)
    expect(none.ok).toBe(true)
    expect(none.ok && none.value.onCouldNotEvaluate).toBeUndefined()
  })

  it('leaves approvers undefined when none are set', () => {
    const r = rule()
      .resource(AwsResource.DbInstance)
      .denyWhenTrue(AwsAttribute.PubliclyAccessible)
      .message('m')
      .validate(0)
    expect(r.ok && r.value.approvers).toBeUndefined()
  })
})
