import { rule, AwsResource, AwsAttribute, Port } from '../../../../../src/index'

enum OrgTag {
  Owner = 'owner',
}

export const spec = [
  rule()
    .resource(AwsResource.S3Bucket)
    .mustHaveTags(OrgTag.Owner)
    .message('buckets must carry an owner tag'),
  rule()
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('IAM users must not carry inline policies'),
  rule()
    .resource(AwsResource.VpcSecurityGroupIngressRule, AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
  rule()
    .resource(AwsResource.EbsVolume)
    .mustBeTrue(AwsAttribute.Encrypted)
    .message('EBS volumes must be encrypted'),
]
