import { rule, AwsResource } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('DB security groups should not be shared with load balancers'),
]
