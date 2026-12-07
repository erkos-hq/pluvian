import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c gates round 25: who wrote a module's text. A module's own text that
// reads the same as its call's is its own; text a collection the call passed
// holds is the call's, wherever the module reads it.
export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyLiteral(AwsAttribute.Password)
    .message('a database password must be a reference, not a literal'),
]
