import { rule, AwsResource } from '@erkos/pluvian'

export const spec = [
  rule()
    .id('no-public-workload')
    .resource(AwsResource.Instance, AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('Workloads must not be in a public subnet'),
  rule()
    .id('no-shared-group')
    .resource(AwsResource.DbInstance)
    .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
    .message('A database must not share a security group with a load balancer'),
]
