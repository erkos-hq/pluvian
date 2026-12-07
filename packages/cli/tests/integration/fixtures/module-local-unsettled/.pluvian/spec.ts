import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c gates round 24 (test F1, F2): a caller `local` that does not settle,
// passed into a module, reached it as an unknown — a hardcoded template
// passed `denyLiteral` (`main` flagged it), and so did a conditional that
// may be a constant.
export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyLiteral(AwsAttribute.Password)
    .message('a database password must be a reference, not a literal'),
  rule()
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('IAM users must not carry inline policies'),
]
