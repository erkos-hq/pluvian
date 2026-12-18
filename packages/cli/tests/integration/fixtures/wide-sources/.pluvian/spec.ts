import {
  rule,
  AwsResource,
  AzureResource,
  GcpResource,
  Port,
} from '../../../../../src/index'

// A port is open to the internet when a source is wide, not only when it is
// `0.0.0.0/0`: `terraform/open.tf` breaks each rule, `terraform/closed.tf` none.
export const spec = [
  rule()
    .id('no-public-ssh')
    .resource(
      AwsResource.SecurityGroup,
      AwsResource.VpcSecurityGroupIngressRule,
      AwsResource.NetworkAcl,
      AzureResource.NetworkSecurityGroup,
      GcpResource.ComputeFirewall,
    )
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
  rule()
    .id('no-ssh-out')
    .resource(AwsResource.SecurityGroup)
    .denyEgress(Port.SSH)
    .message('SSH must not go out to the internet'),
]
