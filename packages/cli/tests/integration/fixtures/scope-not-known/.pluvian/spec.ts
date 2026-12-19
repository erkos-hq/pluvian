import {
  rule,
  AwsResource,
  AwsAttribute,
  Effect,
  Environment,
} from '../../../../../src/index'

// A rule for one environment or for some regions, and resources whose
// environment or region pluvian cannot tell: `live/` has each case, `billing/`
// gets its environment from pluvian.json and has no provider block.
export const spec = [
  rule()
    .id('prod-db-encrypted')
    .resource(AwsResource.DbInstance)
    .environment(Environment.Production)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('A production database must be encrypted at rest'),
  rule()
    .id('eu-db-kept')
    .resource(AwsResource.DbInstance)
    .region('eu-west-1', 'eu-central-1')
    .mustBeTrue(AwsAttribute.DeletionProtection)
    .onCouldNotEvaluate(Effect.Block)
    .message('A database in the EU must have deletion protection'),
]
