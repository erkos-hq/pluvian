import {
  rule,
  AwsAttribute,
  AwsResource,
  Effect,
  Port,
} from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-ssh')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
  rule()
    .id('encrypted-db')
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .onViolation(Effect.RequireApproval)
    .approvers('security')
    .message('Databases must be encrypted'),
]
