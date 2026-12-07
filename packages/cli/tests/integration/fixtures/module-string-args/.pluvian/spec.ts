import { rule, AwsResource, AwsAttribute, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
  rule()
    .resource(AwsResource.DbInstance)
    .denyWhenTrue(AwsAttribute.PubliclyAccessible)
    .message('databases must not be public'),
  rule()
    .resource(AwsResource.DbInstance)
    .mustBeAtLeast(AwsAttribute.BackupRetentionPeriod, 7)
    .message('keep backups for at least 7 days'),
]
