import { rule, AwsResource, AwsAttribute } from '@erkos/pluvian'
export const spec = [
  rule()
    .id('s3-sse')
    .resource(AwsResource.S3Bucket)
    .mustHaveAssociated(
      AwsResource.S3BucketServerSideEncryptionConfiguration,
      AwsAttribute.Bucket,
    )
    .message('S3 buckets must have a server-side encryption configuration'),
]
