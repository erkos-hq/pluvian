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
    .resource(AwsResource.LambdaFunction)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('function security groups should not be shared with load balancers'),
  rule()
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('DB security groups should not be shared with load balancers'),
]
