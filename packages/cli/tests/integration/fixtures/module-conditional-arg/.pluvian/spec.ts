import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.S3Bucket)
    .mustHaveAssociated(
      AwsResource.S3BucketServerSideEncryptionConfiguration,
      AwsAttribute.Bucket,
    )
    .message('buckets must have server-side encryption configured'),
  rule()
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('IAM users must not carry inline policies'),
  rule()
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('DB security groups should not be shared with load balancers'),
]
