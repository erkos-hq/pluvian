import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// 7c quality gate round 6: a reference in parentheses, or beside a comment,
// is that reference for every reader — a module-call argument, a root value
// with no default, a list a `local` holds. Each was a pass.
export const spec = [
  rule()
    .resource(AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('EFS must not be reachable from the internet'),
  rule()
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('IAM users must not carry inline policies'),
  rule()
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('a database must not share a security group with a public load balancer'),
]
