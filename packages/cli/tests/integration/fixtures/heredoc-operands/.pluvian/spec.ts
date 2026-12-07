import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c security gate round 6: a conditional whose last operand is a heredoc
// (hcl2json writes it `…EOT}`), a heredoc operand in parentheses, and a
// literal in parentheses — each was a pass.
export const spec = [
  rule()
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('IAM users must not carry inline policies'),
  rule()
    .resource(AwsResource.DbInstance)
    .denyLiteral(AwsAttribute.Password)
    .message('a database password must be a reference, not a literal'),
]
