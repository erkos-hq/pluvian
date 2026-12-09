import {
  rule,
  Acl,
  AwsAttribute,
  AwsResource,
  Port,
  Tag,
} from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-public-ssh')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
  rule()
    .id('no-public-acl')
    .resource(AwsResource.S3Bucket)
    .denyAcl(Acl.PublicRead, Acl.PublicReadWrite)
    .message('S3 buckets must not have a public ACL'),
  rule()
    .id('require-storage-encryption')
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('RDS instances must encrypt storage at rest'),
  rule()
    .id('required-tags')
    .resource(AwsResource.DbInstance)
    .mustHaveTags(Tag.Team)
    .message('Required tag: team'),
]
