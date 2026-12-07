import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c security gate round 24 (S2): a module's `for_each` over an
// object-typed variable read each element with no type, and every verdict
// came out the other way round.
export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('database storage must be encrypted'),
]
