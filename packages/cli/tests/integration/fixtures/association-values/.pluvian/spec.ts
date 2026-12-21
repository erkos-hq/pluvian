import { rule, AwsAttribute, AwsResource } from '@erkos/pluvian'

export const spec = [
  rule()
    .id('no-inline-role-policy')
    .resource(AwsResource.IamRole)
    .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role)
    .message('A role must not have an inline policy'),
  rule()
    .id('no-inline-user-policy')
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('A user must not have an inline policy'),
  rule()
    .id('versioned-buckets')
    .resource(AwsResource.S3Bucket)
    .mustHaveAssociated(AwsResource.S3BucketVersioning, AwsAttribute.Bucket)
    .message('A bucket must be versioned'),
]
