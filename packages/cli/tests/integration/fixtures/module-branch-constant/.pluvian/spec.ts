import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c security gate round 24 (Q2), the user's decision: a conditional
// pluvian cannot decide, a branch of which names a value written in the
// file, may be hardcoded. Passed into a module it read as a reference, and
// `denyLiteral` passed.
export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyLiteral(AwsAttribute.Password)
    .message('a database password must be a reference, not a literal'),
]
