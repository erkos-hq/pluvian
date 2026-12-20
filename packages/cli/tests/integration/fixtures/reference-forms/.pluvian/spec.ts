import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

// Terraform takes `aws_subnet . a . id`, `resource.aws_subnet.a.id` and
// `(aws_subnet.a.id)` for the same reference as `aws_subnet.a.id`. Each
// resource here is written in one of these forms.
export const spec = [
  rule()
    .id('not-public')
    .resource(AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('A mount target must not be in a public subnet'),
  rule()
    .id('no-shared-group')
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('A database must not share a security group with a balancer'),
  rule()
    .id('no-inline-policy')
    .resource(AwsResource.IamUser)
    .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
    .message('A user must not have an inline policy'),
  rule()
    .id('versioned')
    .resource(AwsResource.S3Bucket)
    .mustHaveAssociated(AwsResource.S3BucketVersioning, AwsAttribute.Bucket)
    .message('A bucket must be versioned'),
  rule()
    .id('secret-output')
    .allResources()
    .denyInsensitiveSecretOutput('aws_db_instance.master_password')
    .message('An output of a secret must be sensitive'),
  rule()
    .id('encrypted')
    .resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted)
    .message('A database must be encrypted at rest'),
]
