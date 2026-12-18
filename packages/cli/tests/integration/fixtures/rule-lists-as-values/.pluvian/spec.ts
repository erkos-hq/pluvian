import {
  rule,
  AwsResource,
  AzureResource,
  Effect,
  Port,
} from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-public-ssh')
    .resource(
      AwsResource.SecurityGroup,
      AwsResource.NetworkAcl,
      AzureResource.NetworkSecurityGroup,
    )
    .denyIngress(Port.SSH)
    .onCouldNotEvaluate(Effect.Block)
    .message('SSH must not be open to the internet'),
  rule()
    .id('efs-private')
    .resource(AwsResource.EfsMountTarget)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('EFS mount targets must not be in a public subnet'),
]
