import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// Terraform takes a name in `provider`, not a text, so `aws . west` is
// `aws.west`. Each resource here names its provider in another spelling.
export const spec = [
  rule()
    .id('west-encrypted')
    .resource(AwsResource.DbInstance)
    .providerAlias('west')
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('A database in the west account must be encrypted at rest'),
  rule()
    .id('eu-only')
    .resource(AwsResource.DbInstance)
    .denyNonApprovedRegion('eu-west-1', 'eu-central-1')
    .message('A database must stay in the EU'),
]
