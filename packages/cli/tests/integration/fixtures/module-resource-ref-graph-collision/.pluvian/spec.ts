import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.S3Bucket)
    .denyIfReachableAttr(AwsResource.KmsKey, AwsAttribute.KeyManager, 'AWS')
    .message('buckets must be encrypted with a customer-managed key'),
]
