import { rule, AwsResource, Effect, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-public-admin')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .onViolation(Effect.Block)
    .message('SSH must not be open to the internet')
    .rationale('An attacker can try passwords on it'),
]
