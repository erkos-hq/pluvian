import { rule, AwsResource, Effect, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-public-admin')
    .resource(
      AwsResource.SecurityGroup,
      AwsResource.NetworkAcl,
      AwsResource.NetworkAclRule,
    )
    .denyIngress(Port.SSH, Port.RDP)
    .onViolation(Effect.Block)
    .message('SSH and RDP must not be open to the internet')
    .rationale('A rule for all traffic opens them too'),
]
