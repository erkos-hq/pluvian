import { rule, AwsResource, AwsAttribute } from '@erkos/pluvian'

// A Terraform module spans every .tf file in its directory. These rules link
// resources declared in DIFFERENT files of one root / one module call.
export const spec = [
  rule()
    .id('efs-not-public')
    .resource(AwsResource.EfsMountTarget, AwsResource.DbInstance)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('Must not be in a public subnet (reachable to an Internet Gateway)'),
  rule()
    .id('s3-sse')
    .resource(AwsResource.S3Bucket)
    .mustHaveAssociated(
      AwsResource.S3BucketServerSideEncryptionConfiguration,
      AwsAttribute.Bucket,
    )
    .message('S3 buckets must have a server-side encryption configuration'),
]
